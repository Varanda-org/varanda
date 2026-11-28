/* global WebSocket, navigator, location */
// Entry of the browser node bundle (scripts/build.js writes it as
// varanda-node.js; the app's web build serves it next to the page and
// apps/app src/client/browser.js loads it). It defines ONE global:
//
//   VarandaWebNode = { version: 1, start(config) }
//   start({ association, seederUrl }) -> Promise<handle>, a frozen
//   { connect(send, { onClose }), close(), identity, media, follows }:
//
//   identity.status()   -> Promise<{ exists, publicKey, legacy, unlocked, synced,
//                          webauthn, prf, hybrid, platform, signal (each
//                          'yes'|'no'|'unknown'), rpId, rpIdError?,
//                          passkeyKnown, credentialId, resumed, confirmNeeded,
//                          pending, refused: [{ userId, code, cleaned, created }] }>
//   identity.unlock({ register = false, any = false, phone = false, check = false } = {})
//                       -> Promise<{ publicKey, created, sessionSaved? } | { pending: true }>
//                          | { wrapped: true, lookupId } | { check: true, publicKey, lookupId }
//   identity.unlockDirect() -> Promise<{ publicKey, created, sessionSaved? }>
//   identity.complete() -> Promise<{ publicKey, created, sessionSaved? }>
//                          (or the addPasskey/finishRecovery result when the
//                          pending creation was one of those)
//   identity.unlockWrapped({ blob, member })
//                       -> Promise<{ publicKey, created, sessionSaved? } | { needsPasskey: true }>
//   identity.unlockWithCode({ code }) -> Promise<{ wrapped: true, lookupId }>
//   identity.cancelRecovery() -> Promise
//   identity.finishRecovery({ phone }) / identity.addPasskey({ phone })
//                       -> Promise<{ credentialId, userId, lookupId, blob, sessionSaved? } | { pending: true }>
//                          (addPasskey's also carries the creation's
//                          attestationObject when the browser gave one, for
//                          the new passkey's key at the account service)
//   identity.bindPasskey({ credentialId, userId }) -> Promise<{ sessionSaved? }>
//   identity.makeRecoveryCode() -> Promise<{ code, lookupId, blob }>
//   identity.confirm({ challenge })
//                       -> Promise<{ ok: true, assertion }>  (a fresh user
//                          verification with the bound passkey while unlocked,
//                          over the account service's nonce; changes nothing)
//   identity.enrolment() -> Promise<{ credentialId, attestationObject } | null>
//   identity.dropEnrolment() -> Promise  (the passkey enrolment of Excluir conta)
//   identity.lock()     -> Promise   (the keys are zero-filled; reads still
//                                     work; the stored session SURVIVES it)
//   identity.signOut()  -> Promise   ('Sair': lock AND forget the stored
//                                     session; rejects SIGNOUT_INCOMPLETE when
//                                     it could not be deleted, still locked)
//   identity.reset()    -> Promise   (the diary, the passkey record and the
//                                     stored session are gone)
//   media.upload({ bytes, mime, width, height, sealed, onProgress })
//                       -> Promise<descriptor>  (lib/node.js mediaUpload;
//                          errors keep their .code and .message)
//   media.putDm({ bytes, mime, width, height, to })
//                       -> Promise<media item>  (lib/node.js dmPutMedia: the
//                          photo sealed and put on the blob channel; the item
//                          goes back unchanged in dm.send `media`)
//   media.readDm({ from, id, index, page })
//                       -> Promise<{ bytes, mime }>  (lib/node.js dmReadMedia:
//                          the opened photo of a kept message, of a Página's
//                          conversation with `page`; errors keep
//                          .code and .message, 'mídia indisponível' when gone)
//   media.readGroup({ diary, item })
//                       -> Promise<{ bytes, mime, w, h }>  (lib/node.js
//                          groupReadMedia: a private group item fetched from
//                          the node's own seeder and opened; 'mídia
//                          indisponível' on any failure)
//   media.putMoment({ bytes, mime, width, height })
//                       -> Promise<media item>  (lib/node.js momentPutMedia:
//                          a momento's photo sealed in a fresh blob; the item
//                          goes back unchanged in moment.create `media`)
//   media.sealPage({ page, bytes, mime, width, height, kind, ms })
//                       -> Promise<{ cipher, item }>  (lib/node.js
//                          pageSealMedia: a Página's photo or voice note
//                          sealed for one of its private groups; cipher is
//                          what the app uploads as the page, item the
//                          private item without core and start)
//   media.readMoment({ author, seq })
//                       -> Promise<{ bytes, mime, w, h }>  (lib/node.js
//                          momentReadMedia: the momento's photo opened with
//                          its public key; 'foto indisponível' when gone)
//   follows.legacy()    -> Promise<{ keys }>  (the follows kept from before
//                          `follow` records existed, awaiting confirmation)
//   follows.confirmLegacy(keys)
//                       -> Promise<{ published }>  (publishes exactly those;
//                          the rest leave the list; errors keep .code)
//
// start() opens the node over IndexedDB (database 'varanda-node') and
// returns the lib/node.js handle; nothing else of the node (session,
// storage, cores, keys) is reachable from the page.
//
// The diary's key pair is derived from the PRF output of the member's
// passkey (../lib/passkey.js) and lives only in the session's memory: it is
// never stored, and no getter or signing call hands it to the page. The
// media key pair (the signer of this DEVICE's media cores) comes from the
// same PRF output and a random 32-byte nonce drawn once per device and kept
// in kv 'mediaDevice' ({ v: 1, nonce }, not a secret: useless without the
// PRF output); it lives in the session's memory beside the identity pair and
// is zeroed with it. A reset forgets the nonce, so the next identity's media
// cores have new keys. The kv
// entry 'passkey' holds only { v: 1, credentialId, rpId, userId } (no
// secret, no email); it is read ONCE at start() so unlock() reaches
// navigator.credentials.create/get without any await, inside the click that
// called it. unlock({ register: true }) creates a passkey; when the
// authenticator only reports PRF as enabled it resolves { pending: true }
// and complete() (a second click) fetches the PRF. created is true when the
// call ended a passkey creation. lock(), reset() and close() cancel a
// ceremony in flight (its result is zeroed and it rejects CANCELLED); one
// unlock/complete runs at a time (LOCKED). Errors carry a `.code`
// (UNSUPPORTED, NO_PRF, NOT_SYNCED, CANCELLED, EXISTS, WEBAUTHN, MISMATCH,
// LOCKED) and a pt-BR message; a NO_PRF or NOT_SYNCED from a passkey that
// exists anyway also carries `.credentialId` and `.userId` (hex), and that
// passkey is excluded from every later creation; when the create ceremony of
// this page load refused it (never at 'concluir' or at sign-in, when it may
// already be an identity elsewhere) the browser is asked to drop it
// (passkey.forgetCredential) and `.cleaned` says whether that call went
// through (not that the passkey is gone). MISMATCH (the stored
// diary belongs to another key) also carries `.legacy` (a store from before
// the passkeys: only reset() leaves it).
// unlock({ any: true }) signs in with any Varanda passkey (a discoverable
// get), for a stored record whose passkey is gone; unlock({ phone: true })
// narrows the hints to ['hybrid'] (the phone QR) for that call only.
// The kv entry 'passkeyAttempts' ({ v: 1, rpId, pending, refused }, no
// secret) keeps the pending creation and the refused passkeys across
// reloads: refused ids stay excluded from creation, never from sign-in,
// except a creation of this page refused NOT_SYNCED (it never signs in). A
// sign-in with another passkey moves the pending creation to SUPERSEDED.
// Each refused entry says whether this page created it (`created`). A new
// creation replaces a pending one only once it is bound; if its install
// fails, the old pending stays and the new id is refused INSTALL_FAILED.
// reset() drops it; signOut() keeps it.
// A sign-up creation also leaves `intent` ({ userId, phone }, no credential
// id), queued before create() so a page that dies before the pending write
// still knows the user handle of the passkey it asked for. status() reports
// it as pending; 'concluir' then offers every passkey and only the one with
// that handle is the creation (OTHER_PASSKEY otherwise, the trace kept),
// and a sign-in with that handle takes the creation checks (BE flag, PRF)
// before any other route. A separate field: a build without it reads the
// entry as before, and no null id reaches an exclude or allow list.
//
// confirm() is the gate before a step the stored session alone must not
// authorize (deleting the account): someone holding an unlocked device must
// still pass the passkey's biometrics or PIN. Only while unlocked (LOCKED
// otherwise), it runs a get with userVerification 'required' and no PRF,
// restricted to the bound passkey (NONE when no record is known),
// navigator.credentials.get before any await. `challenge` is the account
// service's nonce (base64url of 32 bytes, USAGE otherwise; random when
// absent), and the answer carries the assertion the service verifies with
// the public key it keeps (docs/protocol.md "Account deletion"). The answer
// must carry the UV flag (WEBAUTHN otherwise) and be the bound passkey
// (MISMATCH otherwise). A PRF output handed back anyway is wiped unread;
// nothing is installed, bound, saved or refused, and the session stays as
// it was. It counts as a ceremony for LOCKED, and lock/signOut/reset/close
// cancel it (CANCELLED). The one thing a passed confirm() records is for an
// unlock that came from the stored session (status().resumed): until a
// confirm() passes on it, addPasskey() and makeRecoveryCode() reject CONFIRM
// ('confirme com a passkey deste aparelho antes de continuar') and
// status().confirmNeeded is true. A passkey sign-in in this open needs no
// confirm(); the mark goes with the root (lock, signOut, reset, close, the
// next install).
//
// The passkey enrolment: a passkey created here that becomes the identity
// leaves its creation's attestation object (public: the credential id and
// the public key) in kv 'passkeyEnrol' = { v: 1, rpId, credentialId,
// publicKey, attestationObject }, publicKey being the diary key it derived.
// The app sends it to the account service right after the link
// (/account/passkey/add) and then calls dropEnrolment(). enrolment() answers
// it only while unlocked with that same diary key; a pending creation keeps
// its attestation object with it in kv 'passkeyAttempts' until 'concluir'.
// reset() drops it.
//
// Member recovery (../lib/recovery.js; the app talks to the account
// service, this file never fetches): while unlocked a copy of the installed
// root (the PRF output the diary key derives from) stays in memory, zeroed
// by lock, signOut, reset and close. A recovery passkey has a marked user id
// (recovery.isWrapUserId: the returned user handle, or the bound record's);
// its own PRF output is NEVER installed, so it can never create a diary. A
// sign-in with one resolves { wrapped: true, lookupId } and holds the wrap
// key for 120 s; the app fetches the blob and calls unlockWrapped, which
// requires it to open to a root whose key is `member` and installs that
// root bound to the passkey (RECOVERY_BAD when it does not open, the node
// stays locked). A passkey that returned no handle is marked only when it
// is the bound one or a refused entry here names a marked user id for it;
// any other passkey installs directly, as before recovery: a lookup id is
// never derived from a PRF output not known to be a wrapping passkey's (it
// would send a value derived from a member root to the account service).
// The one exception is unlock({ check: true }), which the hosted app passes:
// such an unknown passkey without a handle is held instead, and the call
// resolves { check: true, publicKey, lookupId }, the diary key its PRF output
// would install and the lookup id it would have as an added passkey. The app
// reads the account status of publicKey and sends lookupId to the account
// service only when that key has no account (docs/protocol.md "Web member
// storage (B2)"); then unlockWrapped opens the member's blob as for a marked
// passkey (bound with record.wrapped), and unlockDirect() installs the held
// PRF output as before (RECOVERY_BAD when nothing is held). Both the PRF copy
// and the wrap key are zeroed by cancelRecovery, a sign-in that installs, the
// next held passkey or code, lock, signOut, reset, close and after 120 s.
// unlockWrapped consumes and zeroes the wrap key whenever it runs; after a
// blob that does not open only the PRF copy stays held, for unlockDirect. A
// ceremony that fails leaves both held.
// unlockWithCode() does the same for a code; unlockWrapped then holds the root for 120 s ({ needsPasskey: true })
// and finishRecovery(), in a click, creates a recovery passkey, wraps the
// root under it and only then installs the root bound to it (a failed
// install refuses the new passkey INSTALL_FAILED). addPasskey() creates a
// recovery passkey and wraps the root under it (the session stays as it
// is); bindPasskey() binds this device to it and re-seals the session
// ('Trocar'). makeRecoveryCode() wraps the root under a new code.
// cancelRecovery() also stops a recovery step already in flight, or only
// called (the epoch is read when unlock/complete/unlockWithCode is called):
// nothing it started holds, binds, installs or saves after it. Any successful sign-in, a
// new unlockWithCode, lock, signOut and reset drop (zeroed) a held wrap key
// or root. A recovery passkey creation that can no longer be completed is
// refused SUPERSEDED, so later creations exclude it. A recovery creation
// without PRF yet is also refused ADD_PENDING (dropped once concluded), so
// it stays excluded after a reload, which never offers it for 'concluir'.
//
// Stay signed in until 'Sair': after a successful unlock (and only then: a
// MISMATCH or any other failure saves nothing) the 32-byte PRF output is
// kept by ../lib/session-store.js in its own IndexedDB database
// ('varanda-session'), sealed with AES-GCM-256 under a non-extractable
// CryptoKey and bound to this rp.id and the identity's public key. start()
// reopens it, with no WebAuthn call, when the stored passkey record is for
// this rp.id, the stored diary exists (not legacy) and the stored session
// names the same passkey and public key; then status().resumed is true.
// Anything else (another passkey, a tampered record, a key that does not
// open the diary) clears the stored session and leaves the node locked;
// start() never fails because of it. What this protects: no secret is on
// disk in clear, and a copied record opens nowhere else. What it does NOT:
// a script on this origin can use the stored CryptoKey and so act as the
// member, and anyone holding the unlocked device (or the browser profile)
// can post until 'Sair'. signOut() ('Sair') and reset() erase it; lock()
// does not (a memory-only lock, the next start() resumes). A failure to save
// still unlocks: the result then carries sessionSaved: false.
// Two independent barriers make 'Sair' stick: signOut() and reset() first
// write the kv marker 'signedOut' (node storage), which makes start() refuse
// (and clear again) any stored session until the next successful ceremony
// saves a new one; then they delete the record (sessionStore.clear(), and
// failing that the whole 'varanda-session' database). When both deletions
// fail they reject SIGNOUT_INCOMPLETE ('não foi possível sair por completo
// neste aparelho: tente de novo'); the node is locked either way.
//
// One node per browser profile: start() takes the exclusive Web Lock
// 'varanda-node' (ifAvailable) and holds it until close(), so a second tab
// is refused with LOCKED instead of two tabs rewriting the same diary. A
// browser without the Web Locks API runs unguarded.
const b4a = require('b4a')
const { createBrowserNode } = require('../lib/node')
const { idbNodeStorage } = require('../lib/node-storage')
const passkey = require('../lib/passkey')
const recovery = require('../lib/recovery')
const store = require('../lib/node-store')
const { createSessionStore } = require('../lib/session-store')

const DB_NAME = 'varanda-node'
const LOCK_NAME = 'varanda-node'
const PASSKEY_KEY = 'passkey'
const PASSKEY_ATTEMPTS_KEY = 'passkeyAttempts'
const PASSKEY_ENROL_KEY = 'passkeyEnrol'
const ATTESTATION_RE = /^[A-Za-z0-9_-]{1,2731}$/
const USER_ID_RE = /^[0-9a-f]{64}$/
const USER_ID_BYTES = 32
const REFUSED_MAX = 32
const PHONE_HINTS = ['hybrid']
const NONCE_BYTES = 32
const SIGNED_OUT_KEY = 'signedOut'
const SESSION_DB = 'varanda-session'
const NO_BOUND_MESSAGE = 'nenhuma passkey ligada a esta sessão: entre de novo com a passkey'
const RECOVERY_TTL_MS = 120000
const LOCKED_MESSAGE = 'identidade bloqueada: entre com a passkey'
const CONFIRM_FIRST_MESSAGE = 'confirme com a passkey deste aparelho antes de continuar'

let current = null

function noop () {}

function codedError (code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

// node.identityStatus() of a stored diary of another key, or of a legacy
// store: the pair is refused (MISMATCH).
function otherDiary (status, publicKey) {
  return status.exists && (status.publicKey !== publicKey || status.legacy)
}

function lockedError () {
  return codedError('LOCKED', 'outra aba já usa o Varanda neste navegador')
}

// -> Promise<release()>; rejects LOCKED when another tab holds the lock.
function takeLock () {
  const locks = typeof navigator === 'object' && navigator !== null ? navigator.locks : undefined
  if (!locks || typeof locks.request !== 'function') return Promise.resolve(() => {})
  return new Promise((resolve, reject) => {
    locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
      if (lock === null) {
        reject(lockedError())
        return undefined
      }
      // Held until the returned promise settles, i.e. until release().
      return new Promise((_resolve) => resolve(_resolve))
    }).catch(reject)
  })
}

// The stored passkey record, or null for anything else.
function passkeyRecord (value) {
  if (value === null || typeof value !== 'object' || value.v !== 1) return null
  if (typeof value.credentialId !== 'string' || value.credentialId === '') return null
  if (typeof value.rpId !== 'string' || value.rpId === '') return null
  const userId = typeof value.userId === 'string' ? value.userId : null
  const record = { v: 1, credentialId: value.credentialId, rpId: value.rpId, userId }
  // A recovery passkey whose user handle the browser did not return: the
  // flag keeps the next sign-in on the wrapped path.
  if (value.wrapped === true) record.wrapped = true
  return record
}

function nonEmptyString (value) {
  return typeof value === 'string' && value !== ''
}

// The check passkey.fromBase64Url applies: a stored id that fails it would
// make every later creation (its excludeCredentials) throw before WebAuthn
// until a reset, so the loader drops it.
function credentialIdOk (value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && value.length % 4 !== 1
}

// A passkey this page created and refused as bound to one device: only its
// entry keeps it from signing in, so the cap and reset() never drop it.
function isDeviceBound (e) {
  return e.code === 'NOT_SYNCED' && e.created === true
}

// Caps refused at REFUSED_MAX, evicting the oldest other entries first.
// Device-bound entries are never evicted, even past the cap: each one took a
// creation by the person, so the list stays small.
function capRefused (refused) {
  if (refused.length <= REFUSED_MAX) return refused
  const bound = refused.filter(isDeviceBound).length
  if (bound >= REFUSED_MAX) return refused.filter(isDeviceBound)
  let drop = refused.length - REFUSED_MAX
  return refused.filter((e) => {
    if (drop > 0 && !isDeviceBound(e)) {
      drop--
      return false
    }
    return true
  })
}

// The stored attempts record for this rp.id -> { pending, refused, intent };
// a record for another rp.id, or anything malformed, reads as empty.
function attemptsRecord (value, rpId) {
  const empty = { pending: null, refused: [], intent: null }
  if (value === null || typeof value !== 'object' || value.v !== 1 || value.rpId !== rpId) return empty
  let pending = null
  const p = value.pending
  if (p !== null && typeof p === 'object' && credentialIdOk(p.credentialId)) {
    pending = { credentialId: p.credentialId, userId: typeof p.userId === 'string' ? p.userId : null, phone: p.phone === true, attestationObject: attestationOk(p.attestationObject) ? p.attestationObject : null }
  }
  const refused = []
  if (Array.isArray(value.refused)) {
    for (const e of value.refused) {
      if (e === null || typeof e !== 'object' || !credentialIdOk(e.credentialId) || !nonEmptyString(e.code)) continue
      // An entry from before `created` existed reads as not created here.
      refused.push({ credentialId: e.credentialId, userId: typeof e.userId === 'string' ? e.userId : null, code: e.code, cleaned: e.cleaned === true, created: e.created === true })
    }
  }
  return { pending, refused: capRefused(refused), intent: intentOf(value.intent) }
}

// The creation intent: the user id (hex, 32 bytes) and the phone choice of a
// sign-up creation, written before create() so a passkey made by a page that
// died before its result was recorded can still be recognized by its user
// handle. Its own field, not a pending without an id: a build from before it
// ignores the field and still reads the pending creation as before.
function intentOf (value) {
  if (value === null || typeof value !== 'object' || typeof value.userId !== 'string' || !USER_ID_RE.test(value.userId)) return null
  return { userId: value.userId, phone: value.phone === true }
}

// The 'concluir' of a creation intent met another passkey: never that
// creation, so nothing is installed and the trace stays.
function otherPasskey (target) {
  return codedError('OTHER_PASSKEY', 'essa não é a passkey criada agora; escolha a passkey "Varanda ' + target.userId.slice(0, 6) + '"')
}

function attestationOk (value) {
  return typeof value === 'string' && ATTESTATION_RE.test(value)
}

function credentialsContainer () {
  return typeof navigator === 'object' && navigator !== null && navigator.credentials ? navigator.credentials : null
}

// Synchronous: the unlock path cannot await supportStatus().
function webauthnPresent () {
  return typeof globalThis.PublicKeyCredential === 'function' && globalThis.isSecureContext === true &&
    credentialsContainer() !== null
}

function zero (bytes) {
  if (bytes) bytes.fill(0)
}

function recoveryBad (message = 'entrada de recuperação inválida') {
  return codedError('RECOVERY_BAD', message)
}

// A timer that never keeps a Node process (the tests) alive.
function unrefTimer (fn, ms) {
  const timer = setTimeout(fn, ms)
  if (timer && typeof timer.unref === 'function') timer.unref()
  return timer
}

function zeroPair (kp) {
  if (kp === null) return
  kp.secretKey.fill(0)
  kp.publicKey.fill(0)
}

// -> true once the database is deleted; false on an error, a block (another
// connection holds it) or no IndexedDB.
function deleteDatabase (idb, name) {
  return new Promise((resolve) => {
    let req
    try {
      req = idb.deleteDatabase(name)
    } catch {
      resolve(false)
      return
    }
    req.onsuccess = () => resolve(true)
    req.onerror = () => resolve(false)
    req.onblocked = () => resolve(false)
  })
}

function createIdentity (node, storage, sessionStore, idb) {
  let rpId = null
  let rpIdError = null
  try {
    rpId = passkey.rpIdFor(typeof location === 'object' && location !== null ? location.hostname : '')
  } catch (err) {
    rpIdError = err
  }
  let known = null // the stored record, for this rp.id only
  let stored = null // the kv entry as last read or written (any rp.id)
  // { credentialId, userId, phone } of a creation without PRF yet, and the
  // passkeys Varanda refused ({ credentialId, userId, code, cleaned, created }): both
  // mirrored in kv 'passkeyAttempts' so a reload still excludes them.
  let pending = null
  let refused = []
  // The creation intent ({ userId, phone }) of a sign-up creation whose
  // result is not recorded yet, mirrored in kv 'passkeyAttempts' too: a
  // later 'concluir' or sign-in with that user handle finishes it as a
  // creation (finishIntent).
  let intent = null
  // The passkey the person chose when the stored diary turned out to be
  // another identity's (MISMATCH): after "recomeçar" (reset) the next
  // "entrar" asks for that passkey only, not any Varanda passkey.
  let chosen = null
  // Credential ids register() returned since this start(): only those may be
  // dropped from the manager, never one restored from kv after a reload.
  const createdHere = new Set()
  let persisting = Promise.resolve()
  let generation = 0
  let resets = 0 // reset() emptied pending and refused (but device-bound): never refill them
  let finishing = Promise.resolve() // the post-ceremony part (or the resume) in flight
  let busy = false
  let resumed = false // the current unlock came from the stored session
  // A confirm() passed on that resumed unlock: only then may it make a
  // recovery code or add a passkey. Dropped with the root.
  let resumeConfirmed = false
  // A copy of the installed root (the PRF output the diary key derives from)
  // and its public key, held only while unlocked: recovery entries wrap it.
  let root = null
  let rootMember = null
  // A wrapped sign-in waiting for its blob: { kind, wrapKey, credentialId,
  // userId, timer }.
  let awaiting = null
  // A code recovery whose blob opened, waiting for the new passkey:
  // { root, member, timer }.
  let held = null
  // The PRF output of an unknown passkey without a handle held by
  // unlock({ check: true }) beside its wrap key (awaiting), until the app
  // picks unlockDirect or unlockWrapped: { prf, credentialId, timer }.
  let direct = null
  // A recovery passkey creation without PRF yet ({ credentialId, userId,
  // phone, mode: 'add' | 'recover', epoch }): memory only, complete() ends it.
  let addPending = null
  // Bumped by cancelRecovery and unlockWithCode: a recovery step that
  // captured an older value never holds, binds, installs or saves after it.
  let recoveryEpoch = 0

  // A step started at `gen` (and, for a recovery, at recovery epoch `rec`)
  // that must not commit anymore.
  function stale (gen, rec) {
    return gen !== generation || (rec !== undefined && rec !== recoveryEpoch)
  }

  function dropRoot () {
    zero(root)
    root = null
    rootMember = null
    resumeConfirmed = false
  }

  function dropAwaiting () {
    dropDirect()
    if (awaiting === null) return
    clearTimeout(awaiting.timer)
    zero(awaiting.wrapKey)
    awaiting = null
  }

  function dropDirect () {
    if (direct === null) return
    clearTimeout(direct.timer)
    zero(direct.prf)
    direct = null
  }

  function dropHeld () {
    if (held === null) return
    clearTimeout(held.timer)
    zero(held.root)
    held = null
  }

  // The held root's 120 s timer stops while finishRecovery (and a pending
  // creation's 'concluir') may still need it, and restarts when that fails.
  function pauseHeld () {
    if (held === null) return
    clearTimeout(held.timer)
    held.timer = null
  }

  function rearmHeld () {
    if (held === null || held.timer !== null) return
    const entry = held
    entry.timer = unrefTimer(() => { if (held === entry) dropHeld() }, RECOVERY_TTL_MS)
  }

  // A recovery passkey creation that can no longer be completed here exists
  // in the manager anyway: it is refused SUPERSEDED (never signalled) so
  // excluded() keeps it out of later creations, across reloads too.
  function dropAddPending (target) {
    if (target === null || addPending !== target) return
    addPending = null
    addRefused({ credentialId: target.credentialId, userId: target.userId, code: 'SUPERSEDED', cleaned: false, created: true })
    const writing = persist()
    const before = finishing
    finishing = Promise.all([before, writing]).then(noop, noop)
  }

  function invalidate () {
    generation++
    dropRoot()
    dropAwaiting()
    dropHeld()
    dropAddPending(addPending)
  }

  // -> an Error to reject with, or null when a ceremony may start.
  function precheck () {
    if (rpIdError !== null) return rpIdError
    if (!webauthnPresent()) return codedError('UNSUPPORTED', passkey.MESSAGES.UNSUPPORTED)
    if (busy) return codedError('LOCKED', 'outra entrada com a passkey em andamento')
    return null
  }

  function cancelled () {
    return codedError('CANCELLED', passkey.MESSAGES.CANCELLED)
  }

  // Writes the current attempts (null when there are none) after any write
  // already queued. Never rejects: a failed write keeps the memory copy.
  function persist () {
    persisting = persisting.then(() => {
      let value = null
      if (pending !== null || refused.length > 0 || intent !== null) {
        value = { v: 1, rpId, pending, refused }
        if (intent !== null) value.intent = intent
      }
      return storage.writeJson(PASSKEY_ATTEMPTS_KEY, value)
    }).catch(noop)
    return persisting
  }

  function addRefused (entry) {
    // A device-bound refusal is never downgraded: a later NO_PRF (or any other
    // code) for the same passkey would otherwise let it sign in once the
    // manager starts returning PRF, binding the account to one device.
    const prev = refused.find((e) => e.credentialId === entry.credentialId)
    if (prev && prev.code === 'NOT_SYNCED' && prev.created === true) {
      entry = { ...entry, userId: typeof entry.userId === 'string' && entry.userId !== '' ? entry.userId : prev.userId, code: 'NOT_SYNCED', created: true, cleaned: prev.cleaned === true || entry.cleaned === true }
    }
    refused = refused.filter((e) => e.credentialId !== entry.credentialId)
    refused.push(entry)
    refused = capRefused(refused)
  }

  // Publishes the passkey of a successful unlock: the in-memory record and
  // the kv entry. Any failure (the write, or a lock/close meanwhile) puts the
  // previous record and pending creation back, in memory and in kv, so a
  // passkey that never unlocked is never remembered. A reset meanwhile has
  // already replaced both (known is no longer this record): left alone.
  // -> an undo for a recovery cancelled after the bind (same restore).
  async function bind (gen, record, rec) {
    const prevKnown = known
    const prevPending = pending
    const prevIntent = intent
    const prevStored = stored
    known = record
    pending = null
    // Any bound passkey ends the creation intent: its own (finishIntent), or
    // another identity that leaves that creation unknown, with no id to refuse.
    intent = null
    try {
      await storage.writeJson(PASSKEY_KEY, record)
      if (stale(gen, rec)) throw cancelled()
      stored = record
      refused = refused.filter((e) => e.credentialId !== record.credentialId)
      // Unlocking with another passkey orphans the pending creation: keep it
      // refused (excluded from creation, named for deletion) instead of
      // forgetting it was made here.
      if (prevPending !== null && prevPending.credentialId !== record.credentialId) {
        addRefused({ credentialId: prevPending.credentialId, userId: prevPending.userId, code: 'SUPERSEDED', cleaned: false, created: true })
      }
      await persist()
    } catch (err) {
      if (known === record) {
        known = prevKnown
        if (pending === null) pending = prevPending
        if (intent === null) intent = prevIntent
        await storage.writeJson(PASSKEY_KEY, prevStored).catch(() => {})
      }
      throw err
    }
    return async () => {
      if (known !== record) return
      known = prevKnown
      stored = prevStored
      if (pending === null && prevPending !== null && prevPending.credentialId !== record.credentialId) {
        pending = prevPending
        refused = refused.filter((e) => !(e.credentialId === prevPending.credentialId && e.code === 'SUPERSEDED'))
      }
      if (intent === null) intent = prevIntent
      await storage.writeJson(PASSKEY_KEY, prevStored).catch(() => {})
      await persist()
    }
  }

  // This device's media nonce (kv 'mediaDevice'), drawn and written once;
  // the session draws a new one when it rotates to a new media core.
  async function mediaNonce () {
    const device = await store.readMediaDevice(storage)
    if (device !== null) return new Uint8Array(b4a.from(device.nonce, 'hex'))
    const nonce = new Uint8Array(NONCE_BYTES)
    globalThis.crypto.getRandomValues(nonce)
    await store.writeMediaDevice(storage, b4a.toString(nonce, 'hex'))
    return nonce
  }

  // A PRF output -> the unlocked node, for a finished ceremony (resumed
  // false: the passkey record is bound) and for the stored session (resumed
  // true). Saves the session only once everything else succeeded; any
  // failure leaves the node locked. Zeroes prf. A recovery install (`recovery`,
  // the recovery epoch it started at) cancelled by cancelRecovery, or
  // stopped by a generation change, after the bind or the save undoes both.
  async function install (gen, prf, { credentialId, userId, created, resumed: fromSession, wrapped, recovery: rec, attestationObject }) {
    let kp = null
    let media = null
    let nonce = null
    let installed = false
    let done = false
    let undoBind = null
    let saved = false
    try {
      if (stale(gen, rec)) throw cancelled()
      kp = await passkey.keyPairFromPrf(prf)
      if (stale(gen, rec)) throw cancelled()
      nonce = await mediaNonce()
      media = await passkey.mediaKeyPairFromPrf(prf, nonce)
      if (stale(gen, rec)) throw cancelled()
      const publicKey = b4a.toString(kp.publicKey, 'hex')
      const mismatch = (status) => {
        const err = codedError('MISMATCH', 'passkey não corresponde ao diário guardado')
        err.legacy = status.legacy === true
        // A wrapping (recovery) passkey is never chosen: its own PRF output
        // must never install, and the next discoverable 'entrar' carries the
        // handle that routes it to the wrapped path.
        if (!fromSession) chosen = wrapped === true ? null : credentialId
        return err
      }
      // A diary of another key is refused before the pairs and the PRF go
      // in, and the node is locked, as a refusal after them leaves it. With
      // the PRF the session opens the direct message store under this
      // passkey's key, and a store of another key is replaced by an empty
      // one (lib/dm-store.js unlock): a wrong passkey must not erase the
      // stored identity's messages, nor its opened media.
      const before = await node.identityStatus()
      if (stale(gen, rec)) throw cancelled()
      if (otherDiary(before, publicKey)) {
        dropRoot()
        await node.clearKeyPair({ keepMedia: true }).catch(() => {})
        throw mismatch(before)
      }
      // setKeyPair copies both pairs and the PRF (group writer keys derive
      // from it) synchronously: the local copies are zeroed below. `fresh`
      // (a ceremony, not the stored session) lets a disconnected device run
      // device.reconnect.
      const setting = node.setKeyPair(kp, { media, prf, fresh: fromSession !== true })
      zeroPair(kp)
      zeroPair(media)
      installed = true
      await setting
      const status = await node.identityStatus()
      if (stale(gen, rec)) throw cancelled()
      if (otherDiary(status, publicKey)) throw mismatch(status)
      if (stale(gen, rec)) throw cancelled()
      if (!fromSession) {
        const record = { v: 1, credentialId, rpId, userId }
        if (wrapped === true && !recovery.isWrapUserId(userId)) record.wrapped = true
        undoBind = await bind(gen, record, rec)
        chosen = null
      }
      if (rec !== undefined && rec !== recoveryEpoch) throw cancelled()
      let sessionSaved = true
      try {
        await sessionStore.save(prf, { rpId, credentialId, publicKey })
        saved = true
      } catch {
        sessionSaved = false
      }
      // A ceremony that saved a new session lifts the sign-out barrier (a
      // failed save keeps it: an older record may still be there).
      if (!fromSession && sessionSaved) await storage.writeJson(SIGNED_OUT_KEY, null).catch(() => {})
      // A lock/signOut/reset during the save: still locked (signOut and
      // reset wait for this to settle before they clear the stored session).
      if (stale(gen, rec)) throw cancelled()
      // A new identity keeps its creation's public key for the enrolment
      // at the account service. Best effort: without it the account has no
      // stored key, and a deletion waits its 7 days.
      if (created === true && !fromSession && wrapped !== true && attestationOk(attestationObject)) {
        await storage.writeJson(PASSKEY_ENROL_KEY, { v: 1, rpId, credentialId, publicKey, attestationObject }).catch(() => {})
      }
      resumed = fromSession === true
      resumeConfirmed = false
      zero(root)
      root = new Uint8Array(prf)
      rootMember = publicKey
      // Any recovery left armed can never install over this sign-in.
      dropAwaiting()
      dropHeld()
      done = true
      const out = { publicKey, created }
      if (!sessionSaved) out.sessionSaved = false
      return out
    } finally {
      // Any failure after the pairs went in leaves the node locked.
      if (installed && !done) {
        dropRoot()
        await node.clearKeyPair().catch(() => {})
      }
      // A recovery install stopped by cancelRecovery or by a generation
      // change (lock, signOut, reset, close, another tab): nothing of it
      // stays, so no device is bound to a recovery passkey whose blob was
      // never registered. Ordinary installs keep the lock semantics (the
      // stored session survives a lock).
      if (!done && rec !== undefined && stale(gen, rec)) {
        if (saved) await sessionStore.clear().catch(() => {})
        if (undoBind !== null) await undoBind()
      }
      prf.fill(0)
      if (nonce !== null) nonce.fill(0)
      zeroPair(kp)
      zeroPair(media)
    }
  }

  // The PRF output of a finished ceremony -> the unlocked node. Zeroes prf.
  // A recovery passkey's own PRF output never becomes an identity: only the
  // root its blob opens to installs (wrapped).
  function finish (gen, prf, details) {
    if (details.wrapped !== true && recovery.isWrapUserId(details.userId)) {
      prf.fill(0)
      return Promise.reject(recoveryBad())
    }
    return install(gen, prf, { ...details, resumed: false })
  }

  // start(): reopens the stored session without WebAuthn, when it names the
  // stored passkey and the stored diary's key. Never rejects; any failure
  // clears the stored session and leaves the node locked.
  async function resume () {
    if (known === null) return
    const gen = generation
    busy = true
    const attempt = (async () => {
      let opened = null
      try {
        const mark = await storage.readJson(SIGNED_OUT_KEY)
        if (mark !== null && mark !== undefined) {
          // Signed out: whatever record survived is never used.
          await forgetSession()
          return
        }
        const status = await node.identityStatus()
        if (!status.exists || status.legacy || typeof status.publicKey !== 'string') return
        opened = await sessionStore.load({ rpId, publicKey: status.publicKey })
        if (opened === null) return
        if (gen !== generation || known === null || opened.credentialId !== known.credentialId) {
          throw cancelled()
        }
        const prf = opened.prf
        opened = null
        await install(gen, prf, { credentialId: known.credentialId, userId: known.userId, created: false, resumed: true })
      } catch {
        if (opened !== null) opened.prf.fill(0)
        await sessionStore.clear().catch(() => {})
      }
    })()
    finishing = attempt.then(noop, noop)
    try {
      await attempt
    } finally {
      busy = false
    }
  }

  // Runs one ceremony: `ceremony()` must call navigator.credentials first
  // thing (the ../lib/passkey.js functions do), so nothing here awaits
  // before it.
  // `onFail` (the refusal bookkeeping: refused entry, persist, drop request)
  // runs inside the locked section, so a new ceremony is LOCKED until it has
  // settled and no overlapping persist can commit a transient state. The
  // ceremony itself still starts before the first await (user activation).
  async function run (ceremony, after, onFail) {
    const err = precheck()
    if (err !== null) throw err
    busy = true
    const gen = generation
    try {
      try {
        const result = await ceremony(credentialsContainer())
        if (gen !== generation) {
          if (result.prf) result.prf.fill(0)
          throw cancelled()
        }
        const settling = Promise.resolve(after(gen, result))
        finishing = settling.then(noop, noop)
        return await settling
      } catch (failure) {
        if (typeof onFail !== 'function') throw failure
        const noting = Promise.resolve().then(() => onFail(failure))
        finishing = noting.then(noop, noop)
        throw await noting
      }
    } finally {
      busy = false
    }
  }

  function excluded () {
    const ids = new Set(refused.map((e) => e.credentialId))
    if (known !== null) ids.add(known.credentialId)
    if (pending !== null) ids.add(pending.credentialId)
    if (addPending !== null) ids.add(addPending.credentialId)
    return [...ids]
  }

  // A NO_PRF or NOT_SYNCED from a passkey that now exists in the manager:
  // remember it as refused and name it on the error (the page tells the
  // person which one it was, label 'Varanda ' + userId.slice(0, 6)). Only
  // the create ceremony itself (mayDrop) asks the manager to drop it: later
  // the passkey may be an identity elsewhere. `created` (a
  // creation by this page, even before a reload) is kept on the entry: the
  // screen names for deletion only passkeys Varanda made.
  async function noteUnusable (err, credentialId, userId, mayDrop, created, epoch) {
    if (!err || (err.code !== 'NO_PRF' && err.code !== 'NOT_SYNCED') || typeof credentialId !== 'string') return err
    // A reset since the ceremony began emptied pending and refused: never
    // refill them with a passkey from before it.
    if (epoch !== resets) return err
    // The pending creation, or a passkey already recorded as made here, was
    // created by this page even when it fails at sign-in.
    const madeHere = created === true ||
      (pending !== null && pending.credentialId === credentialId) ||
      refused.some((e) => e.credentialId === credentialId && e.created)
    const entry = { credentialId, userId: typeof userId === 'string' ? userId : null, code: err.code, cleaned: false, created: madeHere }
    addRefused(entry)
    if (pending !== null && pending.credentialId === credentialId) pending = null
    err.credentialId = credentialId
    err.userId = userId
    await persist()
    const isKnown = known !== null && known.credentialId === credentialId
    if (mayDrop === true && createdHere.has(credentialId) && !isKnown) {
      entry.cleaned = (await passkey.forgetCredential(globalThis, { rpId, credentialId })) === true
      err.cleaned = entry.cleaned
      if (entry.cleaned) await persist()
    }
    return err
  }

  // A get answered by the passkey of the creation intent `target` (its user
  // handle): the checks of a creation apply, as in passkey.register. Bound
  // to one device -> NOT_SYNCED (refused by the caller's onFail through
  // refuseIntent); otherwise it installs as a creation, and the bind ends
  // the intent. It has no attestation object (none was ever stored), so no
  // passkey enrolment follows. Zeroes result.prf.
  function finishIntent (gen, result, target) {
    const known = refused.find((e) => e.credentialId === result.credentialId && isDeviceBound(e))
    if (result.sync === 'bound' || known !== undefined) {
      result.prf.fill(0)
      const err = codedError('NOT_SYNCED', passkey.MESSAGES.NOT_SYNCED)
      err.credentialId = result.credentialId
      err.userId = target.userId
      err.cleaned = false
      throw err
    }
    return finish(gen, result.prf, { credentialId: result.credentialId, userId: target.userId, created: true })
  }

  // A NO_PRF or NOT_SYNCED that names the passkey of the creation intent
  // `target`: that creation is refused here (created true, never asked to be
  // dropped: it may already be the account on another device) and its trace
  // goes. A NO_PRF from a passkey whose data says it is bound to one device
  // is NOT_SYNCED, as register() orders them: a NO_PRF entry would let it
  // sign in once its manager returns PRF. -> the error to throw, or null
  // when `err` is not that passkey's.
  async function refuseIntent (err, target, epoch) {
    if (!err || typeof err.credentialId !== 'string' || err.userId !== target.userId) return null
    if (err.code !== 'NO_PRF' && err.code !== 'NOT_SYNCED') return null
    let out = err
    if (err.code === 'NO_PRF' && err.sync === 'bound') {
      out = codedError('NOT_SYNCED', passkey.MESSAGES.NOT_SYNCED)
      out.cleaned = false
    }
    if (epoch === resets && intent === target) intent = null
    return noteUnusable(out, err.credentialId, target.userId, false, true, epoch)
  }

  function unlock ({ register = false, any = false, phone = false, check = false } = {}) {
    const hints = phone === true ? PHONE_HINTS : undefined
    const epoch = resets
    if (register) {
      let deviceBound = null
      // The intent this creation writes and the one it replaces: a create()
      // that ends with no passkey (or one refused at once) puts the old one
      // back, so the record is as it was before the attempt.
      const prevIntent = intent
      let mine = null
      let made = false
      // Ids this request asks the manager to leave alone (the stored, the
      // pending and every refused passkey, any of which may be an account
      // somewhere): if an authenticator ignores the list and hands one back,
      // it is never treated as made here, so it is never asked to be dropped.
      const excludedNow = excluded()
      const wasExcluded = new Set(excludedNow)
      return run(
        (credentials) => {
          const userId = new Uint8Array(USER_ID_BYTES)
          globalThis.crypto.getRandomValues(userId)
          mine = { userId: b4a.toString(userId, 'hex'), phone: phone === true }
          intent = mine
          // Queued, not awaited: create() below still runs inside the click.
          // The write lands long before the person finishes the passkey
          // sheet, so a page that dies once create() resolved has the trace.
          persist()
          return passkey.register(credentials, { rpId, userId, excludeCredentialIds: excludedNow, hints }).then((r) => {
            made = true
            return r
          })
        },
        async (gen, result) => {
          const bound = refused.find((e) => e.credentialId === result.credentialId && isDeviceBound(e))
          if (bound !== undefined) {
            // An authenticator that ignored excludeCredentials handed back a
            // passkey refused here as bound to one device, whose data no
            // longer says so: it never becomes an identity, and its entry stays.
            if (result.prf) result.prf.fill(0)
            deviceBound = codedError('NOT_SYNCED', passkey.MESSAGES.NOT_SYNCED)
            deviceBound.credentialId = result.credentialId
            // The stored entry names the passkey's own user handle; the
            // creation's user id is the one this request asked for.
            deviceBound.userId = bound.userId !== null ? bound.userId : result.userId
            deviceBound.cleaned = false
            throw deviceBound
          }
          if (!wasExcluded.has(result.credentialId)) createdHere.add(result.credentialId)
          // A pending creation this one replaces can no longer be completed
          // here: its passkey is orphaned in the manager, never offered again.
          const old = pending !== null && pending.credentialId !== result.credentialId ? pending : null
          const supersede = () => addRefused({ credentialId: old.credentialId, userId: old.userId, code: 'SUPERSEDED', cleaned: false, created: true })
          if (result.pending === true) {
            if (old !== null) supersede()
            pending = { credentialId: result.credentialId, userId: result.userId, phone: phone === true, attestationObject: attestationOk(result.attestationObject) ? result.attestationObject : null }
            // The pending creation, with its id, takes the place of the trace.
            if (intent === mine) intent = null
            await persist()
            // A lock/signOut/reset during the write: the caller must not be
            // told to 'concluir' (reset already dropped this pending).
            if (gen !== generation) throw cancelled()
            return { pending: true }
          }
          if (old === null) return finish(gen, result.prf, { credentialId: result.credentialId, userId: result.userId, created: true, attestationObject: result.attestationObject })
          // The old pending is replaced only once the new passkey is bound:
          // until then 'concluir' must still reach it.
          try {
            const out = await finish(gen, result.prf, { credentialId: result.credentialId, userId: result.userId, created: true, attestationObject: result.attestationObject })
            supersede()
            await persist()
            return out
          } catch (err) {
            if (epoch === resets) {
              if (known !== null && known.credentialId === result.credentialId) {
                // Bound, then cancelled while saving the session: the old
                // pending is gone for good.
                supersede()
              } else {
                addRefused({ credentialId: result.credentialId, userId: result.userId, code: 'INSTALL_FAILED', cleaned: false, created: true })
              }
              await persist()
            }
            throw err
          }
        },
        async (err) => {
          // A passkey made, then a lock, sign-out or close before its result
          // was recorded: the trace stays, as after a crash, so 'concluir'
          // can still reach it. Any other end of this attempt drops it.
          if (epoch === resets && intent === mine && mine !== null && !(made && err && err.code === 'CANCELLED')) {
            intent = prevIntent
            await persist()
          }
          if (err === deviceBound) return err
          const id = err && err.credentialId
          // A handed-back excluded id was not made by this request: it may be
          // an account, so it is neither dropped nor named as made here.
          const madeNow = typeof id === 'string' && !wasExcluded.has(id)
          if (madeNow && (err.code === 'NO_PRF' || err.code === 'NOT_SYNCED')) createdHere.add(id)
          if (err && typeof id === 'string' && !madeNow) err.created = false
          return noteUnusable(err, id, err && err.userId, true, madeNow, epoch)
        })
    }
    const allow = any === true ? [] : (known ? [known.credentialId] : (chosen ? [chosen] : []))
    const rec = recoveryEpoch
    const target = intent
    let deviceBound = null
    return run(
      (credentials) => passkey.signIn(credentials, { rpId, allowCredentialIds: allow, hints }),
      (gen, result) => {
        const bound = refused.find((e) => e.credentialId === result.credentialId && e.code === 'NOT_SYNCED' && e.created)
        if (bound !== undefined) {
          // This page created it and refused it as bound to one device: it
          // never became an identity, so signing in with it must not make it
          // one. Passkeys made elsewhere keep signing in.
          result.prf.fill(0)
          deviceBound = codedError('NOT_SYNCED', passkey.MESSAGES.NOT_SYNCED)
          deviceBound.credentialId = result.credentialId
          deviceBound.userId = result.userHandle !== null ? result.userHandle : bound.userId
          deviceBound.cleaned = false
          throw deviceBound
        }
        // The passkey of the creation intent: the person's own new creation,
        // so it takes the creation checks before any recovery or account
        // check (a check: true sign-in included).
        if (target !== null && result.userHandle === target.userId) return finishIntent(gen, result, target)
        const isBound = known !== null && known.credentialId === result.credentialId
        const credentialId = result.credentialId
        // No handle and not the bound passkey: an abandoned recovery or added
        // passkey refused here still names its wrap-marked user id, so it is
        // never taken for a plain one (installing its PRF would make a diary).
        const marked = result.userHandle === null && !isBound
          ? refused.find((e) => e.credentialId === credentialId && recovery.isWrapUserId(e.userId))
          : undefined
        const userId = result.userHandle !== null
          ? result.userHandle
          : (isBound ? known.userId : (marked !== undefined ? marked.userId : null))
        // A recovery passkey: its PRF output only opens the blob the app
        // fetches next (unlockWrapped). Any other passkey installs directly:
        // the account service never decides whether a passkey is a diary.
        if (recovery.isWrapUserId(userId) || (isBound && known.wrapped === true)) {
          return hold(gen, result.prf, { kind: 'passkey', credentialId, userId, rec })
        }
        // Unknown and without a handle, on a hosted app: it may be an added
        // passkey whose manager dropped the handle. Held for the app's
        // status-gated lookup, never installed yet.
        if (check === true && userId === null && !isBound) return holdCheck(gen, result.prf, { credentialId, rec })
        return finish(gen, result.prf, { credentialId, userId, created: false })
      },
      async (err) => {
        if (err === deviceBound) return err
        if (target !== null) {
          const refusal = await refuseIntent(err, target, epoch)
          if (refusal !== null) return refusal
        }
        // A chosen passkey without PRF: name it like a fresh one (userId from
        // its userHandle, or the stored record when it is that passkey). It is
        // refused for creation only, and never dropped from the manager.
        const id = err && err.credentialId
        const userId = err && err.userId ? err.userId : (known && known.credentialId === id ? known.userId : null)
        return noteUnusable(err, id, userId, false, false, epoch)
      })
  }

  function complete () {
    if (addPending !== null) return completeWrapped()
    if (pending === null && intent !== null) return completeIntent()
    if (pending === null) return Promise.reject(codedError('CANCELLED', 'nenhuma criação de passkey pendente'))
    const target = pending
    const epoch = resets
    const rec = recoveryEpoch
    const hints = target.phone === true ? PHONE_HINTS : undefined
    return run(
      (credentials) => passkey.completeRegistration(credentials, { rpId, credentialId: target.credentialId, hints }),
      (gen, result) => recovery.isWrapUserId(target.userId)
        ? hold(gen, result.prf, { kind: 'passkey', credentialId: result.credentialId, userId: target.userId, rec })
        : finish(gen, result.prf, { credentialId: result.credentialId, userId: target.userId, created: true, attestationObject: target.attestationObject }),
      // Never dropped from the manager: between creation and 'concluir' the
      // synced passkey may already have become the account on another device.
      (err) => noteUnusable(err, target.credentialId, target.userId, false, true, epoch))
  }

  // 'concluir' of a creation intent: its credential id was never recorded, so
  // the get offers every Varanda passkey and only the one whose user handle
  // is the intent's finishes it (finishIntent). Any other passkey is zeroed
  // and refused OTHER_PASSKEY, the trace kept; a cancel keeps it too.
  function completeIntent () {
    const target = intent
    const epoch = resets
    const hints = target.phone === true ? PHONE_HINTS : undefined
    return run(
      (credentials) => passkey.signIn(credentials, { rpId, allowCredentialIds: [], hints }),
      (gen, result) => {
        if (result.userHandle !== target.userId) {
          result.prf.fill(0)
          throw otherPasskey(target)
        }
        return finishIntent(gen, result, target)
      },
      async (err) => {
        const refusal = await refuseIntent(err, target, epoch)
        if (refusal !== null) return refusal
        // Another passkey without PRF: not this creation, nothing recorded.
        if (err && typeof err.credentialId === 'string' && (err.code === 'NO_PRF' || err.code === 'NOT_SYNCED')) return otherPasskey(target)
        return err
      })
  }

  // A recovery secret (a passkey's PRF output or a code secret) -> its
  // lookup id, holding the wrap key for RECOVERY_TTL_MS until unlockWrapped,
  // cancelRecovery or a lock. Zeroes secret. `rec` is the recovery epoch read
  // when the caller was called (before WebAuthn or decodeCode): a
  // cancelRecovery() since then leaves nothing armed.
  async function hold (gen, secret, { kind, credentialId, userId, rec }) {
    let keys = null
    try {
      if (stale(gen, rec)) throw cancelled()
      keys = await recovery.deriveRecoveryKeys(secret, kind)
      if (stale(gen, rec)) throw cancelled()
      dropAwaiting()
      dropHeld()
      const entry = { kind, wrapKey: keys.wrapKey, credentialId, userId, timer: null }
      entry.timer = unrefTimer(() => { if (awaiting === entry) dropAwaiting() }, RECOVERY_TTL_MS)
      awaiting = entry
      const out = { wrapped: true, lookupId: keys.lookupId }
      keys = null
      return out
    } finally {
      zero(secret)
      if (keys !== null) zero(keys.wrapKey)
    }
  }

  // unlock({ check: true }) of an unknown passkey without a handle: its PRF
  // output -> { check: true, publicKey, lookupId }, holding a copy for
  // unlockDirect and the wrap key for unlockWrapped. Zeroes prf.
  async function holdCheck (gen, prf, { credentialId, rec }) {
    let copy = new Uint8Array(prf)
    let kp = null
    try {
      if (stale(gen, rec)) throw cancelled()
      kp = await passkey.keyPairFromPrf(copy)
      const publicKey = b4a.toString(kp.publicKey, 'hex')
      zeroPair(kp)
      kp = null
      const out = await hold(gen, prf, { kind: 'passkey', credentialId, userId: null, rec })
      // A cancelRecovery, lock or newer ceremony while hold() settled has
      // dropped the wrap key: the copy is not armed either.
      if (stale(gen, rec) || awaiting === null) throw cancelled()
      const entry = { prf: copy, credentialId, timer: null }
      entry.timer = unrefTimer(() => { if (direct === entry) dropDirect() }, RECOVERY_TTL_MS)
      direct = entry
      copy = null
      return { check: true, publicKey, lookupId: out.lookupId }
    } finally {
      zero(prf)
      zero(copy)
      zeroPair(kp)
    }
  }

  // After { check: true }: the held PRF output installs as the identity, as
  // a plain passkey's does (the account check found nothing to open).
  function unlockDirect () {
    if (busy) return Promise.reject(busyError())
    const entry = direct
    if (entry === null) return Promise.reject(recoveryBad('nenhuma entrada em andamento'))
    direct = null
    clearTimeout(entry.timer)
    dropAwaiting()
    return local((gen) => finish(gen, entry.prf, { credentialId: entry.credentialId, userId: null, created: false }))
  }

  // A non-ceremony step that must not overlap a ceremony (LOCKED otherwise);
  // `finishing` tracks it like a ceremony's post-WebAuthn part.
  async function local (fn) {
    busy = true
    const gen = generation
    try {
      const settling = Promise.resolve().then(() => fn(gen))
      finishing = settling.then(noop, noop)
      return await settling
    } finally {
      busy = false
    }
  }

  function busyError () {
    return codedError('LOCKED', 'outra entrada com a passkey em andamento')
  }

  // The blob the app fetched for the held lookup id: it must open to a root
  // whose diary key is `member`. A passkey recovery then installs the root
  // bound to that passkey; a code recovery holds the root for
  // finishRecovery() and resolves { needsPasskey: true }.
  function unlockWrapped ({ blob, member } = {}) {
    if (busy) return Promise.reject(busyError())
    const entry = awaiting
    if (entry === null) return Promise.reject(recoveryBad('nenhuma recuperação em andamento'))
    clearTimeout(entry.timer)
    awaiting = null
    const rec = recoveryEpoch
    return local(async (gen) => {
      let opened = null
      try {
        opened = typeof member === 'string' ? recovery.openRoot(blob, entry.wrapKey, { member }) : null
        zero(entry.wrapKey)
        if (opened === null || opened.member !== member) throw recoveryBad()
        const kp = await passkey.keyPairFromPrf(opened.root)
        const derived = b4a.toString(kp.publicKey, 'hex')
        zeroPair(kp)
        if (stale(gen, rec)) throw cancelled()
        if (derived !== member) throw recoveryBad()
        if (entry.kind === 'code') {
          const status = await node.identityStatus()
          if (stale(gen, rec)) throw cancelled()
          if (status.exists && (status.publicKey !== member || status.legacy)) {
            const err = codedError('MISMATCH', 'passkey não corresponde ao diário guardado')
            err.legacy = status.legacy === true
            throw err
          }
          dropHeld()
          const next = { root: opened.root, member, timer: null }
          next.timer = unrefTimer(() => { if (held === next) dropHeld() }, RECOVERY_TTL_MS)
          held = next
          opened = null
          return { needsPasskey: true }
        }
        const rootBytes = opened.root
        opened = null
        return await finish(gen, rootBytes, { credentialId: entry.credentialId, userId: entry.userId, created: false, wrapped: true, recovery: rec })
      } finally {
        zero(entry.wrapKey)
        if (opened !== null) zero(opened.root)
      }
    })
  }

  // Ends every recovery step in flight or armed: the held wrap key and root
  // (zeroed) and a pending recovery creation.
  function abortRecovery () {
    recoveryEpoch++
    dropAwaiting()
    dropHeld()
    if (addPending !== null && addPending.mode === 'recover') dropAddPending(addPending)
  }

  function unlockWithCode ({ code } = {}) {
    if (busy) return Promise.reject(busyError())
    const secret = recovery.decodeCode(code)
    if (secret === null) return Promise.reject(codedError('USAGE', 'código de recuperação inválido'))
    abortRecovery()
    // Read now, in the call: a cancelRecovery() right after it must win.
    const rec = recoveryEpoch
    return local((gen) => hold(gen, secret, { kind: 'code', credentialId: null, userId: null, rec }))
  }

  function cancelRecovery () {
    abortRecovery()
    return Promise.resolve()
  }

  // An authenticator that ignored excludeCredentials handed back a passkey
  // refused here as bound to one device: -> the NOT_SYNCED to throw, or null.
  function deviceBoundCreation (result) {
    const bound = refused.find((e) => e.credentialId === result.credentialId && isDeviceBound(e))
    if (bound === undefined) return null
    if (result.prf) result.prf.fill(0)
    const err = codedError('NOT_SYNCED', passkey.MESSAGES.NOT_SYNCED)
    err.credentialId = result.credentialId
    err.userId = bound.userId !== null ? bound.userId : result.userId
    err.cleaned = false
    return err
  }

  // A new recovery passkey's PRF output -> { credentialId, userId, lookupId,
  // blob }, the root wrapped under it. 'recover' builds the blob from the
  // held root first and only then installs that root bound to the new
  // passkey (the normal bind and sealed session): a failure or a cancel
  // before the blob exists binds and saves nothing. Zeroes prf. A failed
  // install drops the held root (that recovery is over) and refuses the new
  // passkey INSTALL_FAILED unless it ended up bound. `resetEpoch`: the
  // resets count when the creation began (a reset since then records nothing).
  async function wrappedCreated (gen, mode, prf, { credentialId, userId, epoch, resetEpoch, attestationObject = null }) {
    let keys = null
    let rootCopy = null
    try {
      if (mode === 'recover') {
        // Cancelled (or locked) before the blob exists: the new passkey is in
        // the manager anyway, so it stays excluded and is never offered for
        // 'concluir', across reloads too.
        const supersede = async (err) => {
          if (resetEpoch === resets) {
            if (addPending !== null && addPending.credentialId === credentialId) addPending = null
            addRefused({ credentialId, userId, code: 'SUPERSEDED', cleaned: false, created: true })
            await persist()
          }
          throw err
        }
        if (stale(gen, epoch)) await supersede(cancelled())
        const entry = held
        if (entry === null) await supersede(recoveryBad('nenhuma recuperação em andamento'))
        keys = await recovery.deriveRecoveryKeys(prf, 'passkey')
        if (stale(gen, epoch)) await supersede(cancelled())
        if (held !== entry) await supersede(recoveryBad('nenhuma recuperação em andamento'))
        const blob = recovery.wrapRoot({ root: entry.root, member: entry.member, kind: 'passkey', wrapKey: keys.wrapKey })
        rootCopy = new Uint8Array(entry.root)
        const installing = finish(gen, rootCopy, { credentialId, userId, created: true, wrapped: true, recovery: epoch })
        rootCopy = null
        let installed
        try {
          installed = await installing
        } catch (err) {
          if (epoch === recoveryEpoch) dropHeld()
          const bound = known !== null && known.credentialId === credentialId
          if (!bound && resetEpoch === resets) {
            // It exists in the manager with no entry: never concluded or
            // offered again, and kept out of later creations.
            if (addPending !== null && addPending.credentialId === credentialId) addPending = null
            addRefused({ credentialId, userId, code: 'INSTALL_FAILED', cleaned: false, created: true })
            await persist()
          }
          throw err
        }
        dropHeld()
        const out = { credentialId, userId, lookupId: keys.lookupId, blob }
        if (installed.sessionSaved === false) out.sessionSaved = false
        return out
      }
      if (gen !== generation || root === null) throw cancelled()
      keys = await recovery.deriveRecoveryKeys(prf, 'passkey')
      if (gen !== generation || root === null) throw cancelled()
      const blob = recovery.wrapRoot({ root, member: rootMember, kind: 'passkey', wrapKey: keys.wrapKey })
      const out = { credentialId, userId, lookupId: keys.lookupId, blob }
      if (attestationOk(attestationObject)) out.attestationObject = attestationObject
      return out
    } finally {
      zero(prf)
      zero(rootCopy)
      if (keys !== null) zero(keys.wrapKey)
    }
  }

  // Creates a recovery passkey (a marked user id): same register() and
  // exclusions as unlock({ register: true }), WebAuthn before any await. The
  // new passkey's PRF output is never installed. A creation refused after the
  // manager stored it is named on the error (as PR 1 does) and never dropped.
  function createWrapped (mode, phone, rec) {
    const hints = phone === true ? PHONE_HINTS : undefined
    const epoch = resets
    let wrapUserId
    try {
      wrapUserId = recovery.newWrapUserId()
    } catch (err) {
      return Promise.reject(err)
    }
    let deviceBound = null
    const excludedNow = excluded()
    const wasExcluded = new Set(excludedNow)
    return run(
      (credentials) => passkey.register(credentials, { rpId, userId: wrapUserId, excludeCredentialIds: excludedNow, hints }),
      async (gen, result) => {
        deviceBound = deviceBoundCreation(result)
        if (deviceBound !== null) throw deviceBound
        if (!wasExcluded.has(result.credentialId)) createdHere.add(result.credentialId)
        if (mode === 'recover' && rec !== recoveryEpoch) {
          // Cancelled during the ceremony: the new passkey exists anyway.
          if (result.prf) result.prf.fill(0)
          addRefused({ credentialId: result.credentialId, userId: result.userId, code: 'SUPERSEDED', cleaned: false, created: true })
          await persist()
          throw cancelled()
        }
        if (result.pending === true) {
          if (addPending !== null && addPending.credentialId !== result.credentialId) dropAddPending(addPending)
          const next = { credentialId: result.credentialId, userId: result.userId, phone: phone === true, mode, epoch: rec, attestationObject: result.attestationObject }
          addPending = next
          // addPending is memory only: the refused entry keeps the passkey
          // out of later creations after a reload, which never offers it
          // for 'concluir'.
          addRefused({ credentialId: result.credentialId, userId: result.userId, code: 'ADD_PENDING', cleaned: false, created: true })
          await persist()
          if (gen !== generation || addPending !== next) throw cancelled()
          return { pending: true }
        }
        return wrappedCreated(gen, mode, result.prf, { credentialId: result.credentialId, userId: result.userId, epoch: rec, resetEpoch: epoch, attestationObject: result.attestationObject })
      },
      (err) => {
        if (err === deviceBound) return err
        const id = err && err.credentialId
        const madeNow = typeof id === 'string' && !wasExcluded.has(id)
        if (madeNow && (err.code === 'NO_PRF' || err.code === 'NOT_SYNCED')) createdHere.add(id)
        if (err && typeof id === 'string' && !madeNow) err.created = false
        return noteUnusable(err, id, err && err.userId, false, madeNow, epoch)
      })
  }

  // 'concluir' of a recovery passkey creation that came without PRF. The
  // pending add stays until it succeeds, or until a failure records its
  // passkey as refused (NO_PRF / NOT_SYNCED, or SUPERSEDED once the held
  // root of a recovery is gone), so 'concluir' can be tried again.
  function completeWrapped () {
    const target = addPending
    const epoch = resets
    const hints = target.phone === true ? PHONE_HINTS : undefined
    const recovering = target.mode === 'recover'
    // Like finishRecovery: the held root (rearmed by a failed 'concluir')
    // does not expire during this ceremony.
    if (recovering && target.epoch === recoveryEpoch) pauseHeld()
    return run(
      (credentials) => passkey.completeRegistration(credentials, { rpId, credentialId: target.credentialId, hints }),
      async (gen, result) => {
        const out = await wrappedCreated(gen, target.mode, result.prf, { credentialId: result.credentialId, userId: target.userId, epoch: target.epoch, resetEpoch: epoch, attestationObject: target.attestationObject })
        if (addPending === target) addPending = null
        // It is an entry now (and, for a recovery, the bound passkey).
        const before = refused.length
        refused = refused.filter((e) => !(e.credentialId === target.credentialId && e.code === 'ADD_PENDING'))
        if (refused.length !== before) await persist()
        return out
      },
      (err) => {
        if (err && (err.code === 'NO_PRF' || err.code === 'NOT_SYNCED') && addPending === target) addPending = null
        if (recovering && held === null) dropAddPending(target)
        return noteUnusable(err, target.credentialId, target.userId, false, true, epoch)
      }).catch((err) => {
      if (recovering && target.epoch === recoveryEpoch) rearmHeld()
      throw err
    })
  }

  // A new way into the account (an added passkey, a recovery code) from an
  // unlock that came from the stored session needs the bound passkey first:
  // -> an Error to reject with, or null.
  function confirmFirst () {
    return resumed && !resumeConfirmed ? codedError('CONFIRM', CONFIRM_FIRST_MESSAGE) : null
  }

  function addPasskey ({ phone = false } = {}) {
    if (root === null) return Promise.reject(codedError('USAGE', LOCKED_MESSAGE))
    const err = confirmFirst()
    if (err !== null) return Promise.reject(err)
    return createWrapped('add', phone)
  }

  // Ends a code recovery: called in the click, it creates the passkey the
  // held root is bound to. The held root does not expire while this runs,
  // nor while its pending creation waits for 'concluir'; a failure gives it
  // a fresh 120 s.
  function finishRecovery ({ phone = false } = {}) {
    if (held === null) return Promise.reject(recoveryBad('nenhuma recuperação em andamento'))
    const epoch = recoveryEpoch
    pauseHeld()
    return createWrapped('recover', phone, epoch).catch((err) => {
      if (epoch === recoveryEpoch) rearmHeld()
      throw err
    })
  }

  // 'Trocar': after the app stored the new passkey's blob, this device binds
  // to it and re-seals the session with the root.
  function bindPasskey ({ credentialId, userId } = {}) {
    if (root === null) return Promise.reject(codedError('USAGE', LOCKED_MESSAGE))
    if (busy) return Promise.reject(busyError())
    if (!credentialIdOk(credentialId) || typeof userId !== 'string' || !/^[0-9a-f]{64}$/.test(userId) || !recovery.isWrapUserId(userId)) {
      return Promise.reject(codedError('USAGE', 'passkey de recuperação inválida'))
    }
    const copy = new Uint8Array(root)
    const publicKey = rootMember
    return local(async (gen) => {
      try {
        await bind(gen, { v: 1, credentialId, rpId, userId })
        chosen = null
        // bind() dropped its ADD_PENDING entry from refused.
        if (addPending !== null && addPending.credentialId === credentialId) addPending = null
        let sessionSaved = true
        try {
          await sessionStore.save(copy, { rpId, credentialId, publicKey })
        } catch {
          sessionSaved = false
        }
        if (sessionSaved) await storage.writeJson(SIGNED_OUT_KEY, null).catch(() => {})
        if (gen !== generation) throw cancelled()
        return sessionSaved ? {} : { sessionSaved: false }
      } finally {
        zero(copy)
      }
    })
  }

  // A fresh user verification with the bound passkey (the record read at
  // start), over the account service's nonce, for a step the stored session
  // alone must not authorize. It is a check only: nothing is derived,
  // installed, bound, saved or refused, and `finishing` is left alone; a pass
  // only marks the current root as confirmed (confirmFirst). A lock,
  // signOut, reset or close meanwhile turns any answer into CANCELLED.
  function confirm ({ challenge } = {}) {
    if (root === null) return Promise.reject(codedError('LOCKED', LOCKED_MESSAGE))
    let bytes
    if (challenge !== undefined) {
      try {
        bytes = passkey.fromBase64Url(challenge)
      } catch {
        bytes = null
      }
      if (bytes === null || bytes.byteLength !== NONCE_BYTES) return Promise.reject(codedError('USAGE', 'desafio inválido'))
    }
    const err = precheck()
    if (err !== null) return Promise.reject(err)
    // Strict: only the bound passkey passes. Without a record a discoverable
    // get would accept any Varanda passkey the holder of the device has.
    if (known === null) return Promise.reject(codedError('NONE', NO_BOUND_MESSAGE))
    const expected = known.credentialId
    const gen = generation
    const checked = root
    busy = true
    let checking
    try {
      checking = passkey.verify(credentialsContainer(), { rpId, allowCredentialIds: [expected], challenge: bytes })
    } catch (failure) {
      checking = Promise.reject(failure)
    }
    return checking.then((result) => {
      if (gen !== generation) throw cancelled()
      if (result.credentialId !== expected) {
        throw codedError('MISMATCH', 'passkey não corresponde ao diário guardado')
      }
      if (root === checked) resumeConfirmed = true
      return { ok: true, assertion: result.assertion }
    }, (failure) => {
      throw gen !== generation ? cancelled() : failure
    }).finally(() => {
      busy = false
    })
  }

  // The creation's attestation object kept for the passkey enrolment, for
  // the unlocked identity only (another identity's entry reads as none).
  async function enrolment () {
    if (root === null || rootMember === null) return null
    const member = rootMember
    let value
    try {
      value = await storage.readJson(PASSKEY_ENROL_KEY)
    } catch {
      return null
    }
    if (value === null || typeof value !== 'object' || value.v !== 1 || value.rpId !== rpId || value.publicKey !== member) return null
    if (!credentialIdOk(value.credentialId) || !attestationOk(value.attestationObject)) return null
    return { credentialId: value.credentialId, attestationObject: value.attestationObject }
  }

  // The account service stored the key, or refused it for good.
  function dropEnrolment () {
    return storage.writeJson(PASSKEY_ENROL_KEY, null)
  }

  // -> { code, lookupId, blob }: the code string exists only in this value.
  function makeRecoveryCode () {
    if (root === null) return Promise.reject(codedError('USAGE', LOCKED_MESSAGE))
    const err = confirmFirst()
    if (err !== null) return Promise.reject(err)
    if (busy) return Promise.reject(busyError())
    return local(async (gen) => {
      const secret = new Uint8Array(recovery.CODE_BYTES)
      globalThis.crypto.getRandomValues(secret)
      let keys = null
      try {
        keys = await recovery.deriveRecoveryKeys(secret, 'code')
        if (gen !== generation || root === null) throw cancelled()
        const blob = recovery.wrapRoot({ root, member: rootMember, kind: 'code', wrapKey: keys.wrapKey })
        return { code: recovery.encodeCode(secret), lookupId: keys.lookupId, blob }
      } finally {
        zero(secret)
        if (keys !== null) zero(keys.wrapKey)
      }
    })
  }

  async function status () {
    const [stored, support] = await Promise.all([node.identityStatus(), passkey.supportStatus(globalThis)])
    const out = {
      ...stored,
      webauthn: support.webauthn && rpIdError === null && credentialsContainer() !== null,
      prf: support.prf,
      rpId,
      hybrid: support.hybrid,
      platform: support.platform,
      signal: support.signal,
      passkeyKnown: known !== null,
      credentialId: known !== null ? known.credentialId : null,
      resumed: resumed && stored.unlocked === true,
      confirmNeeded: root !== null && resumed && !resumeConfirmed && stored.unlocked === true,
      pending: pending !== null || addPending !== null || intent !== null,
      refused: refused.map(({ userId, code, cleaned, created }) => ({ userId, code, cleaned, created }))
    }
    if (rpIdError !== null) out.rpIdError = rpIdError.message
    return out
  }

  // A memory-only lock: the stored session and the sealed cache of opened
  // direct message media survive it (the next start() resumes). 'Sair' is
  // signOut().
  function lock () {
    invalidate()
    resumed = false
    return node.clearKeyPair({ keepMedia: true })
  }

  // Deletes the stored session: the record, or failing that the database.
  // -> true when one of them is gone.
  async function forgetSession () {
    try {
      await sessionStore.clear()
      return true
    } catch {}
    if (idb === undefined || idb === null) return false
    return deleteDatabase(idb, SESSION_DB)
  }

  // The barrier first, then the record.
  async function forgetSignedOut () {
    await storage.writeJson(SIGNED_OUT_KEY, { v: 1 }).catch(() => {})
    return forgetSession()
  }

  function incomplete () {
    return codedError('SIGNOUT_INCOMPLETE', 'não foi possível sair por completo neste aparelho: tente de novo')
  }

  // 'Sair': lock and forget the stored session. The node is locked even when
  // the session store fails; then it rejects SIGNOUT_INCOMPLETE.
  async function signOut () {
    invalidate()
    resumed = false
    let forgotten = false
    try {
      // A post-ceremony part in flight may still save: let it settle first.
      await finishing
      forgotten = await forgetSignedOut()
    } finally {
      await node.clearKeyPair()
    }
    if (!forgotten) throw incomplete()
  }

  async function reset () {
    // Stale answers of a ceremony in flight are cancelled at once. Then the
    // attempts record goes first, and its failure is reported: a reset that
    // cannot forget the refused passkeys leaves them, the record and the
    // unlocked node as they were. Device-bound refusals stay: they describe
    // this browser's password managers, not the account, and only they keep
    // such a passkey from signing in.
    invalidate()
    const kept = refused.filter(isDeviceBound)
    const clearing = persisting.then(() => storage.writeJson(PASSKEY_ATTEMPTS_KEY, kept.length === 0 ? null : { v: 1, rpId, pending: null, refused: kept }))
    persisting = clearing.catch(noop)
    await clearing
    resets++
    resumed = false
    known = null
    pending = null
    intent = null
    refused = kept
    stored = null
    await finishing
    const forgotten = await forgetSignedOut()
    await node.reset()
    // readJson parses the stored 'null' back to null: no record.
    await storage.writeJson(PASSKEY_KEY, null)
    await storage.writeJson(PASSKEY_ENROL_KEY, null).catch(() => {})
    // Only the kept device-bound refusals remain (null when none).
    await persist()
    if (!forgotten) throw incomplete()
  }

  return {
    // Reads the stored record once; the ceremonies use this copy.
    async load () {
      stored = await storage.readJson(PASSKEY_KEY)
      const record = passkeyRecord(stored)
      known = record !== null && record.rpId === rpId ? record : null
      const attempts = attemptsRecord(await storage.readJson(PASSKEY_ATTEMPTS_KEY), rpId)
      pending = attempts.pending
      refused = attempts.refused
      // Bound before the write that ends the intent landed: it is done.
      intent = attempts.intent !== null && known !== null && known.userId === attempts.intent.userId ? null : attempts.intent
    },
    resume,
    invalidate,
    // Resolves once a ceremony's post-WebAuthn part (key, diary check, kv
    // record or its restore, session save) or the resume has settled; never
    // waits on the browser.
    settled: () => finishing,
    api: Object.freeze({
      status,
      unlock,
      complete,
      lock,
      signOut,
      reset,
      unlockWrapped,
      unlockDirect,
      unlockWithCode,
      cancelRecovery,
      finishRecovery,
      addPasskey,
      bindPasskey,
      makeRecoveryCode,
      confirm,
      enrolment,
      dropEnrolment
    })
  }
}

async function start ({ association, seederUrl } = {}) {
  if (current !== null) await current.close()
  const release = await takeLock()
  let storage = null
  let node = null
  try {
    storage = await idbNodeStorage(DB_NAME)
    node = createBrowserNode({
      storage,
      association,
      seederUrl,
      createSocket: (url) => new WebSocket(url),
      // Lease off (lib/session.js header, docs/rpc.md 6.1): a visible hosted
      // page keeps its seeder link; the app stops it when the tab is hidden.
      // The lease stays as an escape hatch for seeder capacity.
      leaseHoldMs: 0
    })
    const sessionStore = createSessionStore({ indexedDB: globalThis.indexedDB, crypto: globalThis.crypto })
    const identity = createIdentity(node, storage, sessionStore, globalThis.indexedDB)
    await identity.load()
    await identity.resume()
    let closing = null
    const handle = Object.freeze({
      connect: (send, options) => node.connect(send, options),
      close () {
        if (closing !== null) return closing
        identity.invalidate()
        closing = identity.settled().then(() => node.close()).finally(() => {
          release()
          if (current === handle) current = null
        })
        return closing
      },
      identity: identity.api,
      media: Object.freeze({
        // Called synchronously so the node copies the bytes at once.
        upload (args) {
          try {
            return Promise.resolve(node.mediaUpload(args))
          } catch (err) {
            return Promise.reject(err)
          }
        },
        // Synchronous too: the node copies the photo before any await.
        putDm (args) {
          try {
            return Promise.resolve(node.dmPutMedia(args))
          } catch (err) {
            return Promise.reject(err)
          }
        },
        readDm (args) {
          try {
            return Promise.resolve(node.dmReadMedia(args))
          } catch (err) {
            return Promise.reject(err)
          }
        },
        readGroup (args) {
          try {
            return Promise.resolve(node.groupReadMedia(args))
          } catch (err) {
            return Promise.reject(err)
          }
        },
        // Synchronous as putDm: the node copies the photo before any await.
        putMoment (args) {
          try {
            return Promise.resolve(node.momentPutMedia(args))
          } catch (err) {
            return Promise.reject(err)
          }
        },
        // Synchronous as putDm: the node copies the bytes before any await.
        sealPage (args) {
          try {
            return Promise.resolve(node.pageSealMedia(args))
          } catch (err) {
            return Promise.reject(err)
          }
        },
        readMoment ({ author, seq } = {}) {
          try {
            return Promise.resolve(node.momentReadMedia({ author, seq }))
          } catch (err) {
            return Promise.reject(err)
          }
        }
      }),
      // The follows kept from before `follow` records existed: listed, and
      // published only for the keys the person confirms (lib/node.js).
      follows: Object.freeze({
        legacy: () => node.legacyFollows(),
        confirmLegacy (keys) {
          try {
            return Promise.resolve(node.confirmLegacyFollows(keys))
          } catch (err) {
            return Promise.reject(err)
          }
        }
      })
    })
    current = handle
    return handle
  } catch (err) {
    if (node !== null) await node.close().catch(() => {})
    else if (storage !== null) await storage.close().catch(() => {})
    release()
    throw err
  }
}

globalThis.VarandaWebNode = Object.freeze({ version: 1, start })

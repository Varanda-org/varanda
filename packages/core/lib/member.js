'use strict'

// Member operations (identity, certificate, profile, posts, follows, log,
// feed and profile reads) over a member data directory. Each operation takes a context
// ctx = { dataDir, association = null, storeOptions } and returns the result
// object; nothing here writes to stdout or stderr (feedRead reports its
// warnings through onWarn).

const fs = require('#fs')
const path = require('#path')
const process = require('#process')
const { mergeHeld } = require('./export')
const b4a = require('b4a')
const { discoveryKey, randomBytes, keyPair: newKeyPair } = require('hypercore-crypto')
const { certForKey, verifyUsernameRecord } = require('./cert')
const { linkNew } = require('./link-new')
const { latestUsernameRecord, latestUsername } = require('./username')
const { verifySnapshot, verifyHiddenList, blockedSet, revokedIssuerSet, hiddenPostMap, withoutHidden, exceptAuthor, snapshotStatus } = require('./blocklist')
const {
  decodeBlock,
  memberCertRecord,
  profileRecord,
  postRecord,
  followRecord,
  likeRecord,
  repostRecord,
  groupJoinRecord,
  groupCutRecord,
  groupConfirmRecord,
  deleteRecord,
  deleteRecords,
  listingRecord,
  listingStatusRecord,
  listingRateRecord,
  validRecordCopy,
  validateRecord,
  genesisReason,
  formatRef,
  latestProfile,
  nowIso,
  isCanonicalIso,
  MAX_LOG_BLOCKS,
  MAX_LOG_BYTES
} = require('./records')
const { followSet, latestMediaCores } = require('./media')
const { foldFollowsFile } = require('./follows-fold')
const { copyLinkCard } = require('./link-card')
const { deletedSeqs, applyDeletes, shownMedia, liveMediaRefs, overlaps, presentState, clearDeleted, tombstoneAt } = require('./deletion')
const { MAX_INVENTORY } = require('./net')
const postEdits = require('./post-edit')
const { foldListings, countLive, liveEditOf, editPlan, deletePlan, verifyConsent } = require('./listing')
// Called as storeLib.openStore so the store opening has a single seam.
const storeLib = require('./store')
const {
  storeExists,
  openDiary,
  openReplica,
  openGroupWriter,
  readGroups,
  writeGroups,
  replicaStored,
  purgeReplica,
  readAll,
  readRaw,
  readHeld,
  readBlocks,
  readHeldBlocks,
  appendRecord,
  appendRecords,
  readConfig,
  readFollows,
  writeFollows,
  readBlocklist,
  readHiddenList
} = storeLib
const { buildFeed, shortKey } = require('./feed')
const { pickAlt } = require('./post-alt')
const { engagementState } = require('./engagement')
const { safe } = require('./safe')
const { UsageError } = require('./errors')
const groups = require('./group')
const { pageState, signRoster, signAccept, signOffer, signOrigin, signClose, signMoved } = require('./page')
const { pageLifecycle, cutEntries, originOf, latestDelegate } = require('./page-lifecycle')
const { signPage, canonicalOp, opHash: pageOpHash, ACTIONS: PAGE_STATEMENTS } = require('./page-proof')
const { signTerms } = require('./terms')
const { signReport } = require('./report')
const { isDiaryOfSigner } = require('./diary-signer')
const { signActorBox } = require('./page-secrets')
const groupCrypto = require('./group-crypto')
const devices = require('./devices')
const rekeyPolicy = require('./group-rekey')
const { recordBoundRoot, storedPageRoots } = require('./sync')
const { COMMUNITY_LIST_MAX, GROUP_REACTIONS_MAX, GROUP_REACTORS_MAX, feira } = require('@varanda/rpc')

const HEX64 = /^[0-9a-fA-F]{64}$/
const GENESIS_REQUIRED = 'grave o certificado de membro antes de publicar'
const GROUP_FULL = 'limite do grupo atingido'
const MEDIA_WEB_ONLY = 'mídia disponível só na versão web'
const POLL_WEB_ONLY = 'enquete disponível só na versão web'
const EVENT_WEB_ONLY = 'evento disponível só na versão web'
const PROFILE_PHOTO_WEB_ONLY = 'perfil com foto: mude o nome e a bio na versão web ou tire a foto'
const BAD_USERNAME_RECORD = 'registro de nome inválido'
const SELF_REPORT = 'não é possível denunciar a própria chave'
const BAD_REPORT = 'denúncia inválida'
const OLD_USERNAME_RECORD = 'registro de nome antigo'
const USERNAME_RECORD_KEYS = ['type', 'username', 'member', 'date', 'association', 'issuer', 'issuerDate', 'issuerSignature', 'signature']
const NO_LOCAL_DATA = 'sem dados locais para este diário'
const BLOCKED_AUTHOR = 'autor bloqueado'

function hex (key) {
  return b4a.toString(key, 'hex')
}

// ctx.store: a session of the running sync's store (lib/session.js
// withOwnWrite), already open and holding the lock through the run; its
// close() closes only the session, and the run registered its hidden posts
// (store.js setHiddenPosts). A store opened here registers the enforced
// list's.
function openStore (ctx) {
  if (ctx.store) return ctx.store
  return storeLib.openStore(ctx.dataDir, ctx.storeOptions).then((store) => {
    storeLib.setHiddenPosts(store, enforcedHidden(ctx))
    return store
  })
}

// The enforced list's hidden posts, read once per store and only when a
// read first asks. A list that cannot be read passes no hole: the present
// walk stops there, as without the list (availability only; every read
// path that shows another author's posts reads the list itself).
function enforcedHidden (ctx) {
  let map = null
  return () => {
    if (map === null) {
      try {
        map = enforcedHiddenPosts(ctx.dataDir, trustRoot(ctx))
      } catch {
        map = new Map()
      }
    }
    return map
  }
}

// Exact structural equality of JSON values: objects compared by their own
// enumerable keys in any order (a '__proto__' key is plain data), arrays in
// order, primitives with ===.
function deepEqual (a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const arrA = Array.isArray(a)
  if (arrA !== Array.isArray(b)) return false
  if (arrA) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!deepEqual(a[k], b[k])) return false
  }
  return true
}

// The trust root is fixed by `id create` and read from config.json only.
function trustRoot (ctx) {
  const config = readConfig(ctx.dataDir)
  if (config === null) throw new Error('identidade não encontrada')
  if (config.role !== 'member') throw new Error('diretório não é de um membro')
  if (ctx.association && ctx.association !== config.association) {
    throw new Error('associação diferente da configurada')
  }
  return config.association
}

// Rollout kill switch: VARANDA_NO_CLEAR=1 keeps the bytes of deleted blocks
// (only the tombstone is written).
function clearingOff (ctx) {
  return ctx.noClear === true || (process.env || {}).VARANDA_NO_CLEAR === '1'
}

// Data dirs whose own diary was reconciled by this process.
const reconciled = new Set()

// Clears the own blocks the fold hides but this store still holds: a clear
// interrupted after its tombstone was appended, or a tombstone that arrived
// from elsewhere. Once per data dir and process; a failed clear is retried
// at the next open.
async function reconcileOwn (ctx, diary) {
  const dir = path.resolve(ctx.dataDir)
  if (reconciled.has(dir) || clearingOff(ctx)) return
  try {
    const { deleted } = await presentState(diary)
    if (await clearedAll(diary, deleted)) reconciled.add(dir)
  } catch {}
}

// clearDeleted skips a block it cannot read without throwing, so success is
// read back: true only when every deleted seq is gone, block 0 or a tombstone
// (both never cleared).
async function clearedAll (diary, deleted) {
  try {
    await clearDeleted(diary, deleted)
    for (const seq of deleted) {
      if (seq < 1 || seq >= diary.length || !(await diary.has(seq))) continue
      if (!(await tombstoneAt(diary, seq))) return false
    }
    return true
  } catch {
    return false
  }
}

// Opens the store and the diary, runs fn and always closes the store.
async function withIdentity (ctx, fn) {
  const association = trustRoot(ctx)
  const store = await openStore(ctx)
  try {
    const diary = await openDiary(store)
    await reconcileOwn(ctx, diary)
    return await fn({ store, diary, ownHex: hex(diary.key), association })
  } finally {
    await store.close()
  }
}

// The moderation snapshot this node enforces (blocklist.json, written by
// sync.js after createBlocklistState adopted it): { blocked, revokedIssuers }
// as Sets, both empty when there is none. A stored snapshot that no longer
// verifies for the trust root is ignored, as runSync ignores it. A read
// failure other than a torn file throws (fail closed: never show a diary
// because the list could not be read).
function enforcedBlocklist (dataDir, association) {
  const stored = readBlocklist(dataDir)
  const snapshot = stored !== null && verifySnapshot(stored.snapshot, association).ok ? stored.snapshot : null
  return { blocked: blockedSet(snapshot), revokedIssuers: revokedIssuerSet(snapshot) }
}

// The hidden posts this node enforces (hidden-posts.json, the same way):
// hiddenPostMap, author -> hidden post seqs, empty when there is none.
function enforcedHiddenPosts (dataDir, association) {
  const stored = readHiddenList(dataDir)
  return hiddenPostMap(stored !== null && verifyHiddenList(stored.snapshot, association).ok ? stored.snapshot : null)
}

// The enforced snapshot's number and dates (docs/rpc.md 5.177): the same
// snapshot enforcedBlocklist reads, all null when there is none.
function moderationStatus (dataDir, association) {
  const stored = readBlocklist(dataDir)
  return snapshotStatus(stored !== null && verifySnapshot(stored.snapshot, association).ok ? stored.snapshot : null)
}

// ---- id ----

// Publishes config.json only when it does not exist yet: a unique temp file
// linked into place (link-new.js), so a concurrent writer can never be clobbered.
// Returns false when another process published first (EEXIST).
function publishConfig (dataDir, config) {
  const file = path.join(dataDir, 'config.json')
  const tmp = file + '.' + process.pid + '.' + b4a.toString(randomBytes(6), 'hex') + '.tmp'
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(config, null, 2) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      linkNew(tmp, file)
    } catch (err) {
      if (err.code === 'EEXIST') return false
      throw err
    }
    fsyncDir(path.dirname(file))
    return true
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

// Makes the new directory entry durable; only the errors of platforms that
// cannot open or fsync a directory are ignored (as lib/store.js does).
const FSYNC_DIR_IGNORED = new Set(['EISDIR', 'EPERM', 'EINVAL'])

function fsyncDir (dir) {
  let fd
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY)
    fs.fsyncSync(fd)
  } catch (err) {
    if (!FSYNC_DIR_IGNORED.has(err.code)) throw err
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

// Called with the store lock held: reads or fixes the trust root once.
function ensureMemberConfig (ctx) {
  let config = readConfig(ctx.dataDir)
  if (config === null) {
    if (!ctx.association) throw new UsageError('informe --association ou VARANDA_ASSOCIATION')
    const fresh = { v: 1, role: 'member', association: ctx.association }
    if (publishConfig(ctx.dataDir, fresh)) return fresh
    config = readConfig(ctx.dataDir)
  }
  if (config.role !== 'member') throw new Error('diretório não é de um membro')
  if (ctx.association && ctx.association !== config.association) {
    throw new Error('associação diferente da configurada')
  }
  return config
}

async function idCreate (ctx) {
  // Fail fast on usage before touching the data dir; re-checked under the lock.
  if (!ctx.association && readConfig(ctx.dataDir) === null) {
    throw new UsageError('informe --association ou VARANDA_ASSOCIATION')
  }
  // The store's RocksDB lock is taken FIRST, so config.json is only ever
  // read and written by the single process that holds the data dir.
  const store = await openStore(ctx)
  try {
    const config = ensureMemberConfig(ctx)
    const diary = await openDiary(store)
    return { publicKey: hex(diary.key), association: config.association }
  } finally {
    await store.close()
  }
}

async function idShow (ctx) {
  if (readConfig(ctx.dataDir) === null || !storeExists(ctx.dataDir)) {
    throw new Error('identidade não encontrada')
  }
  return withIdentity(ctx, ({ ownHex, association }) => ({ publicKey: ownHex, association }))
}

// ---- cert ----

// cert is the parsed JSON value of the certificate file.
async function certAdd (ctx, cert) {
  return withIdentity(ctx, async ({ diary, ownHex, association }) => {
    // Block 0 can never be replaced: a certificate from an issuer the
    // association revoked (B2, R4) would leave the diary unusable forever.
    const { revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
    const r = certForKey(cert, ownHex, association, { revokedIssuers })
    if (!r.ok) throw new Error('certificado inválido (' + r.reason + ')')
    if (diary.length > 0) {
      const block0 = decodeBlock(await diary.get(0, { wait: false, raw: true }))
      if (!deepEqual(block0, { type: 'member-cert', cert })) {
        throw new Error('certificado já gravado')
      }
      return { seq: 0 }
    }
    await appendRecord(diary, memberCertRecord(cert))
    return { seq: 0 }
  })
}

// ---- profile / post / reply ----

// Builds the record before opening anything; record validation errors are
// user-facing failures, not crashes.
function buildRecord (make) {
  try {
    return make()
  } catch (err) {
    throw new Error('registro inválido: ' + err.message)
  }
}

async function publish (ctx, record, check = null) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (check !== null) await check({ diary, ownHex })
    try {
      const seq = await appendRecord(diary, record)
      return { seq, ref: formatRef({ author: ownHex, seq }) }
    } catch (err) {
      if (err.code === 'INVALID_RECORD' && /genesis-required/.test(err.message)) throw new Error(GENESIS_REQUIRED)
      throw err
    }
  })
}

// Only the browser node writes media cores, so here a photo can only be
// removed (avatar null). Keeping it requires re-sending its descriptor, which
// the profile.set caller does not hold: a plain name/bio change would drop
// the photo, so it is refused instead.
async function profileSet (ctx, { name, bio, avatar }) {
  if (avatar !== undefined && avatar !== null) throw new UsageError(MEDIA_WEB_ONLY)
  const record = buildRecord(() => profileRecord({ name, bio: bio || '' }))
  const check = avatar === null
    ? null
    : async ({ diary }) => {
      if ((latestProfile(await readAll(diary)) || {}).avatar != null) throw new UsageError(PROFILE_PHOTO_WEB_ONLY)
    }
  const { seq } = await publish(ctx, record, check)
  return { seq }
}

async function postCreate (ctx, { text, preview, poll, event }) {
  if (poll !== undefined) throw new UsageError(POLL_WEB_ONLY)
  if (event !== undefined) throw new UsageError(EVENT_WEB_ONLY)
  if (preview && preview.image !== null) throw new UsageError(MEDIA_WEB_ONLY)
  return publish(ctx, buildRecord(() => postRecord({ text, preview })))
}

// to is the parsed { author, seq } reference.
async function postReply (ctx, { to, text, preview }) {
  if (preview && preview.image !== null) throw new UsageError(MEDIA_WEB_ONLY)
  if (!(to.seq >= 1)) throw new UsageError('referência inválida')
  return publish(ctx, buildRecord(() => postRecord({ text, replyTo: to, preview })))
}

// to is the parsed { author, seq } reference of the quoted post (text only:
// the caller refuses media before anything opens).
async function postQuote (ctx, { to, text, preview }) {
  if (preview && preview.image !== null) throw new UsageError(MEDIA_WEB_ONLY)
  if (!(to.seq >= 1)) throw new UsageError('referência inválida')
  return publish(ctx, buildRecord(() => postRecord({ text, quote: to, preview })))
}

// ---- delete ----

const BAD_REF = 'referência inválida'
const NOT_A_POST = 'o registro não é uma publicação'
const NOT_A_PROFILE = 'o registro não é um perfil'
const NOT_DELETABLE = 'não é possível apagar este registro'
const NOT_EDITABLE = 'enquetes e eventos não podem ser editados'
const BAD_TEXT = 'texto inválido'

// The valid record of block `seq` as written, or null.
function recordAt (raw, seq) {
  const entry = raw[seq]
  if (!(seq >= 1) || entry === undefined || entry.record === null) return null
  return validRecordCopy(entry.record, seq)
}

// profileRecords writes a plain block followed by the same version with the
// avatar; only that order pairs, so two versions saved in the same
// millisecond never merge.
function isCompatPair (plain, withAvatar) {
  return plain !== null && withAvatar !== null &&
    plain.type === 'profile' && withAvatar.type === 'profile' &&
    plain.avatar === undefined && withAvatar.avatar !== undefined &&
    plain.name === withAvatar.name && plain.bio === withAvatar.bio && plain.at === withAvatar.at
}

// On the unfolded diary, so a half-deleted pair is still recognized as one
// version.
function targetedSeqs (raw, seq, copy) {
  if (copy.type !== 'profile') return [seq]
  if (copy.avatar === undefined) {
    if (isCompatPair(copy, recordAt(raw, seq + 1))) return [seq, seq + 1]
  } else if (isCompatPair(recordAt(raw, seq - 1), copy)) {
    return [seq - 1, seq]
  }
  return [seq]
}

// store.appendRecords takes at most this many records in one append.
const APPEND_MAX = 8

// The live `post-cover` blocks naming post `seq`, ascending: deleting the
// post tombstones them too, so their media ranges are freed with it. They
// go oldest first, so an append that has no room for all of them never
// leaves an older cover live under a tombstoned newer one; a repeat
// tombstones the rest.
function liveCoverSeqs (raw, deleted, seq) {
  const out = []
  for (let i = seq + 1; i < raw.length; i++) {
    if (deleted.has(i)) continue
    const copy = recordAt(raw, i)
    if (copy !== null && copy.type === 'post-cover' && copy.seq === seq) out.push(i)
  }
  return out
}

// Validated copies of the own diary with the tombstones applied, as the
// post-edit plan reads them (record null for a deleted or invalid block).
function liveCopies (raw) {
  return applyDeletes(raw).map((e, seq) => ({ seq, record: e.record === null || e.record === undefined ? null : validRecordCopy(e.record, seq) }))
}

// The live `post-edit` blocks naming post `seq`, ascending. Deleting the post
// tombstones them too, so no corrected text of a deleted post stays live.
function liveEditSeqsOf (raw, seq) {
  return postEdits.liveEditSeqs(liveCopies(raw), seq)
}

// The live `post-thumbs` block of post `seq`: the record right after it that
// names it (the writer appends it in the same append), or null. Deleting
// the post tombstones it with its ranges, in the same append.
function liveThumbsSeq (raw, deleted, seq) {
  const i = seq + 1
  if (i >= raw.length || deleted.has(i)) return null
  const copy = recordAt(raw, i)
  return copy !== null && copy.type === 'post-thumbs' && copy.seq === seq ? i : null
}

// The live `post-alt` block of post `seq`: the lowest valid one that names it
// among the next two blocks (the writer appends it in the same append), or
// null. Deleting the post tombstones it too, with no ranges.
function liveAltSeq (raw, deleted, seq) {
  const picked = pickAlt(seq, (i) => (i < raw.length && !deleted.has(i) ? recordAt(raw, i) : null))
  return picked === null ? null : picked.seq
}

// At most this many orphaned `post-thumbs` and `post-alt` records are tombstoned by one
// delete: a writer from before thumbnails deleted their post and left them.
const MAX_ORPHAN_THUMBS = 4

// Live `post-thumbs` and `post-alt` blocks whose post is deleted, ascending, up to
// MAX_ORPHAN_THUMBS, other than `skip`. Readers already hide their ranges
// (lib/deletion.js); this only tombstones the records themselves.
function orphanThumbSeqs (raw, deleted, skip) {
  const out = []
  for (let i = 2; i < raw.length && out.length < MAX_ORPHAN_THUMBS; i++) {
    if (deleted.has(i) || skip.has(i)) continue
    const copy = recordAt(raw, i)
    if (copy !== null && (copy.type === 'post-thumbs' || copy.type === 'post-alt') && deleted.has(copy.seq)) out.push(i)
  }
  return out
}

// The leading blocks of `candidates` whose tombstones fit in `room` records,
// in order and never skipping one: an older block is never left live under a
// tombstoned newer one. `live` is counted with every candidate gone.
function fitTombstones (raw, candidates, cores, live, at, room) {
  const out = []
  let left = room
  for (const seq of candidates) {
    const n = tombstonesOf(raw, [seq], cores, live, at).length
    if (n > left) break
    left -= n
    out.push(seq)
  }
  return out
}

// The version of a cleared profile block, read from its tombstones: the pair
// writer appends both tombstones in one append, in seq order and with one
// `at`, so only consecutive tombstones of seq n then n + 1 carrying the same
// `at` are taken as one pair. Two separate deletions of adjacent versions
// stay apart.
function clearedVersion (raw, deleted, seq) {
  const t = tombstoneOf(raw, deleted, [seq])
  if (t === null) return [seq]
  const tomb = (i) => {
    const copy = deleted.has(i) ? null : recordAt(raw, i)
    return copy !== null && copy.type === 'delete' ? copy : null
  }
  const own = tomb(t)
  const next = tomb(t + 1)
  if (next !== null && next.seq === seq + 1 && next.at === own.at) return [seq, seq + 1]
  const prev = tomb(t - 1)
  if (prev !== null && prev.seq === seq - 1 && prev.at === own.at) return [seq - 1, seq]
  return [seq]
}

// The highest effective tombstone that targets one of `seqs`, or null.
function tombstoneOf (raw, deleted, seqs) {
  for (let i = raw.length - 1; i >= 1; i--) {
    if (deleted.has(i)) continue
    const copy = recordAt(raw, i)
    if (copy !== null && copy.type === 'delete' && seqs.includes(copy.seq)) return i
  }
  return null
}

// Media ranges a tombstone of `copy` may carry: only in a core this diary
// declared, and only where no surviving own post or profile overlaps.
function freedRanges (copy, cores, live) {
  const descriptors = shownMedia(copy)
  const out = []
  for (const d of descriptors) {
    const r = { core: d.core, start: d.start, blocks: d.blocks }
    if (cores.has(r.core) && !live.some((l) => overlaps(l, r))) out.push(r)
  }
  return out
}

// Deletes one own post (reply and quote included) or profile version ->
// { seq, ref, changed, deleted } (docs/rpc.md 5.33, 5.34), checking in the
// same order as the browser writer (@varanda/web-member member-ops.js).
// The target is judged as written, so a deleted block keeps its kind.
// Idempotent: a version already deleted writes nothing and reports its
// existing tombstone; half of a pair already deleted gets only the missing
// tombstone. `to` is the parsed { author, seq } reference.
async function recordDelete (ctx, { to, kind }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (to.author !== ownHex || !Number.isSafeInteger(to.seq) || to.seq < 1 || to.seq >= diary.length) throw new UsageError(BAD_REF)
    const raw = await readRaw(diary)
    const deleted = deletedSeqs(raw)
    // A cleared target can no longer be judged; its tombstone answers.
    if (to.seq < raw.length && deleted.has(to.seq) && !(await diary.has(to.seq))) {
      const seqs = kind === 'profile' ? clearedVersion(raw, deleted, to.seq) : [to.seq]
      // Covers left live when the post was deleted (by an older writer, or
      // by an append with no room for them all): a repeat tombstones them
      // with their ranges, oldest first, one append's worth at a time.
      const thumbs = kind === 'post' ? liveThumbsSeq(raw, deleted, to.seq) : null
      const alt = kind === 'post' ? liveAltSeq(raw, deleted, to.seq) : null
      const pending = (thumbs === null ? [] : [thumbs]).concat(alt === null ? [] : [alt]).concat(kind === 'post' ? liveCoverSeqs(raw, deleted, to.seq).concat(liveEditSeqsOf(raw, to.seq)) : [])
      if (pending.length > 0) {
        const cores = declaredCores(raw, ownHex)
        const at = nowIso()
        const orphans = orphanThumbSeqs(raw, deleted, new Set(pending))
        const all = pending.concat(orphans)
        const picked = fitTombstones(raw, all, cores, liveMediaRefs(raw, all), at, APPEND_MAX)
        const covers = picked.length > 0 ? picked : pending.slice(0, 1)
        const records = tombstonesOf(raw, covers, cores, liveMediaRefs(raw, covers), at)
        const seq = await appendRecords(diary, records)
        await clearAfter(ctx, diary, covers)
        return { seq, ref: formatRef({ author: ownHex, seq }), changed: true, deleted: seqs }
      }
      const seq = tombstoneOf(raw, deleted, seqs)
      return { seq, ref: seq === null ? null : formatRef({ author: ownHex, seq }), changed: false, deleted: seqs }
    }
    const copy = recordAt(raw, to.seq)
    if (copy === null) throw new UsageError(BAD_REF)
    if (copy.type !== kind) {
      if (kind === 'listing') throw new UsageError(NOT_A_LISTING)
      if (copy.type === 'profile') throw new UsageError(NOT_A_POST)
      if (copy.type === 'post') throw new UsageError(NOT_A_PROFILE)
      throw new UsageError(NOT_DELETABLE)
    }
    let seqs = targetedSeqs(raw, to.seq, copy)
    // `deleted` still answers the named target only (docs/rpc.md 5.33).
    // The thumbnails go first, then the descriptions, then the covers.
    const thumbSeqs = kind === 'post' ? seqs.map((seq) => liveThumbsSeq(raw, deleted, seq)).filter((i) => i !== null) : []
    const altSeqs = kind === 'post' ? seqs.map((seq) => liveAltSeq(raw, deleted, seq)).filter((i) => i !== null) : []
    const allCovers = thumbSeqs.concat(altSeqs, kind === 'post' ? liveCoverSeqs(raw, deleted, to.seq).concat(liveEditSeqsOf(raw, to.seq)) : [])
    let covers = []
    const own = seqs.filter((seq) => !deleted.has(seq))
    if (own.length === 0 && allCovers.length === 0) {
      const seq = tombstoneOf(raw, deleted, seqs)
      return { seq, ref: seq === null ? null : formatRef({ author: ownHex, seq }), changed: false, deleted: seqs }
    }
    const cores = declaredCores(raw, ownHex)
    // One `at` for the whole append marks the tombstones of a pair as one.
    const at = nowIso()
    let records
    if (kind === 'listing') {
      // The root and its live edits go in one append (lib/listing.js).
      records = declaredOnly(buildRecord(() => deletePlan(raw, to.seq, at)), cores)
      seqs = records.map((r) => r.seq)
    } else {
      // A reader from before the 10-photo cap rejects a delete with more than
      // MAX_DELETE_RANGES ranges, so a post's ranges go in several tombstones
      // of one target, all in this one append. Its covers take only the room
      // left: counted with every cover gone, when the post frees the most
      // ranges, so the room is never overstated.
      // Orphaned thumbnails and descriptions of earlier deletes follow, up to four.
      const orphans = kind === 'post' ? orphanThumbSeqs(raw, deleted, new Set(allCovers)) : []
      const wanted = allCovers.concat(orphans)
      const everything = liveMediaRefs(raw, seqs.concat(wanted))
      const room = APPEND_MAX - tombstonesOf(raw, own, cores, everything, at).length
      covers = fitTombstones(raw, wanted, cores, everything, at, Math.max(0, room))
      const live = liveMediaRefs(raw, seqs.concat(covers))
      records = tombstonesOf(raw, own, cores, live, at).concat(tombstonesOf(raw, covers, cores, live, at))
    }
    const seq = await appendRecords(diary, records)
    // The tombstones are written, so the delete succeeded whatever the clear
    // does; a clear that is skipped or fails is finished by the next open.
    await clearAfter(ctx, diary, seqs.concat(covers))
    return { seq, ref: formatRef({ author: ownHex, seq }), changed: true, deleted: seqs }
  })
}

// The tombstones of blocks `seqs`, each freeing its ranges that `live` does
// not show, split per MAX_DELETE_RANGES.
function tombstonesOf (raw, seqs, cores, live, at) {
  return seqs.flatMap((seq) => {
    const media = freedRanges(recordAt(raw, seq), cores, live)
    return buildRecord(() => deleteRecords(media.length > 0 ? { seq, at, media } : { seq, at }))
  })
}

// The media cores this diary declared: a tombstone frees ranges only there.
function declaredCores (raw, ownHex) {
  return new Set(latestMediaCores(applyDeletes(raw), ownHex, Number.MAX_SAFE_INTEGER).map((c) => c.key))
}

async function clearAfter (ctx, diary, seqs) {
  const cleared = !clearingOff(ctx) && await clearedAll(diary, new Set(seqs))
  if (!cleared) reconciled.delete(path.resolve(ctx.dataDir))
}

// The listing plans free ranges by what the diary shows; a range in a core
// this diary never declared is dropped, as recordDelete does for a post.
function declaredOnly (records, cores) {
  return records.map((r) => {
    if (r.type !== 'delete' || !Array.isArray(r.media)) return r
    const media = r.media.filter((m) => cores.has(m.core))
    if (media.length === r.media.length) return r
    return buildRecord(() => deleteRecord(media.length > 0 ? { seq: r.seq, at: r.at, media } : { seq: r.seq, at: r.at }))
  })
}

function postDelete (ctx, { to }) {
  return recordDelete(ctx, { to, kind: 'post' })
}

// Edits the text of an own post (docs/rpc.md, post.edit): one append of the
// new post-edit and the tombstones of the post's older live edits. The post
// block itself is never touched.
function postEdit (ctx, { to, text }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (to.author !== ownHex || !Number.isSafeInteger(to.seq) || to.seq < 1 || to.seq >= diary.length) throw new UsageError(BAD_REF)
    const raw = await readRaw(diary)
    const plan = postEdits.editPlan({ copies: liveCopies(raw), to: to.seq, length: diary.length, text, at: nowIso() })
    const ref = formatRef({ author: ownHex, seq: to.seq })
    if (plan.refuse === 'bad-ref') throw new UsageError(BAD_REF)
    if (plan.refuse === 'not-a-post') throw new UsageError(NOT_A_POST)
    if (plan.refuse === 'not-editable') throw new UsageError(NOT_EDITABLE)
    if (plan.refuse === 'text') throw new UsageError(BAD_TEXT)
    if (plan.unchanged) return { seq: plan.seq, ref, changed: false }
    const last = await appendRecords(diary, plan.records)
    if (plan.supersede.length > 0) await clearAfter(ctx, diary, plan.supersede)
    return { seq: last - (plan.records.length - 1), ref, changed: true }
  })
}

function profileDelete (ctx, { to }) {
  return recordDelete(ctx, { to, kind: 'profile' })
}

// ---- Feira listings (docs/protocol.md, "Feira") ----

const NOT_A_LISTING = 'o registro não é um anúncio'
const LISTING_LIMIT = 'limite'
const LISTING_CONFLICT = 'conflito'
const PROCURA_RESERVED = 'uma procura não fica reservada'
const BAD_CONSENT = 'consentimento inválido'
const RATE_SENT = 'avaliação já enviada para esta oferta'
const LISTING_MINE_MAX = 20

// Opens the own diary and hands fn the raw blocks and the folded listing
// `to` (an own live root) -> fn's result.
function withOwnListing (ctx, to, fn) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (to.author !== ownHex || !Number.isSafeInteger(to.seq) || to.seq < 1 || to.seq >= diary.length) throw new UsageError(BAD_REF)
    const raw = await readRaw(diary)
    const item = foldListings(raw).bySeq.get(to.seq)
    if (item === undefined) throw new UsageError(NOT_A_LISTING)
    return fn({ diary, ownHex, raw, item })
  })
}

// Text only: the caller refuses media before anything opens.
async function listingCreate (ctx, { kind, title, text, price, unit, cat, place }) {
  const record = buildRecord(() => listingRecord({ kind, title, text, price, unit, cat, place }))
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (countLive(await readRaw(diary)) >= feira.MAX_LISTINGS) throw new UsageError(LISTING_LIMIT)
    const seq = await appendRecord(diary, record)
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

// A full snapshot of the content (photos dropped: the core node writes
// none). `expectedRevision` is the live edit's seq, 0 when there is none: a
// stale one means another device edited first, and nothing is written.
async function listingEdit (ctx, { to, expectedRevision, title, text, price, unit, cat, place }) {
  return withOwnListing(ctx, to, async ({ diary, ownHex, raw }) => {
    const live = liveEditOf(raw, to.seq)
    if (expectedRevision !== (live === null ? 0 : live.seq)) throw new UsageError(LISTING_CONFLICT)
    let plan
    try {
      plan = editPlan(raw, to.seq, { title, text, price, unit, cat, place, media: null })
    } catch (err) {
      if (err instanceof TypeError && err.message === 'unit-invalid') throw new UsageError('parâmetro inválido: unit')
      throw new Error('registro inválido: ' + err.message)
    }
    const records = declaredOnly(plan.records, declaredCores(raw, ownHex))
    const last = await appendRecords(diary, records)
    if (live !== null) await clearAfter(ctx, diary, [live.seq])
    return { seq: last - (records.length - 1), ref: formatRef({ author: ownHex, seq: to.seq }) }
  })
}

async function listingStatus (ctx, { to, status }) {
  const record = buildRecord(() => listingStatusRecord({ seq: to.seq, status }))
  return withOwnListing(ctx, to, async ({ diary, ownHex, item }) => {
    if (item.record.kind === 'procura' && status === 'reservado') throw new UsageError(PROCURA_RESERVED)
    const seq = await appendRecord(diary, record)
    return { seq, ref: formatRef({ author: ownHex, seq: to.seq }) }
  })
}

function listingDelete (ctx, { to }) {
  return recordDelete(ctx, { to, kind: 'listing' })
}

// Written only with the listing author's consent to this rater and offer;
// a self-rating never verifies. One rating per offer, never rewritten: a
// listing-rate already in the own diary for that offer (tombstoned or not)
// refuses, as readers count only the first one.
async function listingRate (ctx, { to, offer, consent, stars, text }) {
  const record = buildRecord(() => listingRateRecord({ to, offer, consent, stars, text }))
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (!verifyConsent({ listingAuthor: to.author, listingSeq: to.seq, rater: ownHex, offerId: offer, consent })) throw new UsageError(BAD_CONSENT)
    if (rateSent(await readRaw(diary), offer)) throw new UsageError(RATE_SENT)
    const seq = await appendRecord(diary, record)
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

// Whether a listing-rate for `offer` is in the raw blocks, deletes not
// applied (a tombstoned rating still holds its offer).
function rateSent (raw, offer) {
  return raw.some(({ seq, record }) => {
    if (record === null || typeof record !== 'object' || record.type !== 'listing-rate') return false
    const copy = validRecordCopy(record, seq)
    return copy !== null && copy.offer === offer
  })
}

// The own live listings, newest root first, folded -> { items, next };
// `before` is an exclusive root-seq bound and `next` the bound of the
// following page, null at the end.
async function listingMine (ctx, { before = null, limit = LISTING_MINE_MAX } = {}) {
  return withIdentity(ctx, async ({ diary }) => {
    const all = foldListings(await readRaw(diary)).items.filter((i) => before === null || i.seq < before)
    const page = all.slice(0, Math.max(0, Math.min(limit, LISTING_MINE_MAX)))
    const items = page.map(({ seq, record, editSeq, editedAt, status, statusSeq }) => ({
      seq,
      editSeq,
      statusSeq,
      kind: record.kind,
      status,
      title: record.title,
      text: record.text,
      price: record.price,
      unit: record.unit,
      cat: record.cat,
      place: record.place,
      media: Array.isArray(record.media) ? record.media : [],
      at: record.at,
      editedAt
    }))
    return { items, next: all.length > page.length && page.length > 0 ? page[page.length - 1].seq : null }
  })
}

// ---- likes / reposts ----

// The seq and `on` of the last valid `type` record about `ref` (replayed in
// seq order, as engagementState does), or null when there never was one.
function lastEngagement (entries, type, ref) {
  let last = null
  for (const { seq, record } of entries) {
    if (record === null || typeof seq !== 'number' || seq < 1) continue
    const copy = validRecordCopy(record, seq)
    if (copy === null || copy.type !== type || formatRef(copy.to) !== ref) continue
    if (last === null || seq > last.seq) last = { seq, on: copy.on }
  }
  return last
}

// Idempotent toggle of one engagement -> { seq, on, changed }: when the own
// diary is already in the requested state nothing is written and seq is that
// of the existing effective record (null if none ever). Self-engagement is
// allowed. `to` is the parsed { author, seq } reference.
async function engagementSet (ctx, type, make, { to, on }) {
  if (!(to.seq >= 1)) throw new UsageError('referência inválida')
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const last = lastEngagement(await readAll(diary), type, formatRef(to))
    if ((last !== null && last.on) === on) return { seq: last === null ? null : last.seq, on, changed: false }
    const record = buildRecord(() => make({ to, on }))
    try {
      return { seq: await appendRecord(diary, record), on, changed: true }
    } catch (err) {
      if (err.code === 'INVALID_RECORD' && /genesis-required/.test(err.message)) throw new Error(GENESIS_REQUIRED)
      throw err
    }
  })
}

function likeSet (ctx, params) {
  return engagementSet(ctx, 'like', likeRecord, params)
}

function repostSet (ctx, params) {
  return engagementSet(ctx, 'repost', repostRecord, params)
}

// Which of `refs` the own diary currently likes / reposts -> { liked,
// reposted }, each a subset of refs in request order.
async function engagementRead (ctx, { refs }) {
  return withIdentity(ctx, async ({ diary }) => {
    const state = engagementState(await readAll(diary))
    return {
      liked: refs.filter((ref) => state.liked.has(ref.toLowerCase())),
      reposted: refs.filter((ref) => state.reposted.has(ref.toLowerCase()))
    }
  })
}

// ---- username ----

// Appends an issuer-signed username record (docs/rpc.md 5.19) after
// verifying it for the own diary key and the trust root -> { changed, seq }.
// A record that already is the diary's latest verified one is not written
// again ({ changed: false }); one not newer (by `date`) than it is refused
// (OLD_USERNAME_RECORD): the newest record by seq is the displayed name, so
// an earlier name would revert a rename, and two records of the same instant
// cannot be ordered. A Hypercore 11 diary key is not the signing key, so the
// issuing service normally has no record for it.
async function usernameAdd (ctx, record) {
  return withIdentity(ctx, async ({ diary, ownHex, association }) => {
    // A record from a revoked issuer (B2, R4) is invalid for every reader.
    const opts = { revokedIssuers: enforcedBlocklist(ctx.dataDir, association).revokedIssuers }
    if (!verifyUsernameRecord(record, ownHex, association, opts).ok) throw new Error(BAD_USERNAME_RECORD)
    const latest = latestUsernameRecord(await readAll(diary), ownHex, association, opts)
    if (latest !== null && deepEqual(latest, record)) return { changed: false, seq: null }
    if (latest !== null && record.date <= latest.date) throw new Error(OLD_USERNAME_RECORD)
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const copy = {}
    for (const k of USERNAME_RECORD_KEYS) copy[k] = record[k]
    try {
      return { changed: true, seq: await appendRecord(diary, copy) }
    } catch (err) {
      if (err.code === 'INVALID_RECORD' && /genesis-required/.test(err.message)) throw new Error(GENESIS_REQUIRED)
      throw err
    }
  })
}

// ---- follows ----

// follows.json brought up to date with the own diary's `follow` records, which
// another device of the member may have appended (lib/follows-fold.js).
async function foldedFollows (ctx, diary, entries, ownHex) {
  return foldFollowsFile(ctx.dataDir, entries, ownHex, MAX_INVENTORY - 1, diary.length).follows
}

async function followChange (ctx, author, follow) {
  return withIdentity(ctx, async ({ diary, ownHex, association }) => {
    if (author === ownHex) throw new Error('não é possível seguir a própria chave')
    // A blocked author cannot be followed (B2); unfollowing one stays possible.
    // An existing follow of an author blocked later is kept in follows.json,
    // so an unblock needs no new follow (sync.js skips it while blocked).
    if (follow && typeof author === 'string' && enforcedBlocklist(ctx.dataDir, association).blocked.has(author.toLowerCase())) {
      throw new UsageError(BLOCKED_AUTHOR)
    }
    const current = await foldedFollows(ctx, diary, diary.length === 0 ? [] : await readAll(diary), ownHex)
    const listAgrees = follow === current.includes(author)
    // Block 0 exists: the diary must agree too. A retry after a failed
    // append finds follows.json already right and still writes the record.
    const diaryAgrees = diary.length === 0 || follow === followSet(await readAll(diary), ownHex).includes(author)
    if (listAgrees && diaryAgrees) return { follows: current, changed: false }
    // The inventory (own diary + follows) must fit a hello (MAX_INVENTORY).
    if (!listAgrees && follow && current.length >= MAX_INVENTORY - 1) throw new Error('limite de diários seguidos atingido')
    // Append first, then follows.json: a failed append leaves the local state
    // untouched, so a retry writes the record exactly once.
    if (!diaryAgrees) await appendRecord(diary, followRecord({ key: author, on: follow }))
    if (!listAgrees) writeFollows(ctx.dataDir, follow ? [...current, author] : current.filter((k) => k !== author))
    return { follows: readFollows(ctx.dataDir), changed: true }
  })
}

function followAdd (ctx, author) {
  return followChange(ctx, author, true)
}

function followRemove (ctx, author) {
  return followChange(ctx, author, false)
}

// A running sync (or any process) holding the data directory lock must not
// stop the listing: follows.json is read as it is, and that sync folded it at
// its start.
async function followList (ctx) {
  try {
    return await withIdentity(ctx, async ({ diary, ownHex }) => ({
      follows: await foldedFollows(ctx, diary, diary.length === 0 ? [] : await readAll(diary), ownHex)
    }))
  } catch (err) {
    if (err && (err.code === 'LOCKED')) {
      trustRoot(ctx)
      return { follows: readFollows(ctx.dataDir) }
    }
    throw err
  }
}

// ---- log ----

// The own diary for export.read: every held block, tombstones not applied
// (the export applies only those inside its snapshot), and the signed
// length. The prefix read keeps a hole a tombstone cleared as a null record,
// so it still reads as deleted; past the first other hole, readHeld adds the
// blocks this device holds.
async function exportBlocks (ctx) {
  return withIdentity(ctx, async ({ diary, ownHex }) => ({
    key: ownHex,
    entries: mergeHeld(await readRaw(diary), await readHeld(diary)),
    length: diary.length
  }))
}

async function logRead (ctx, { author = null } = {}) {
  let key
  let entries
  if (!author) {
    ;({ key, entries } = await withIdentity(ctx, async ({ diary, ownHex }) => ({
      key: ownHex,
      entries: await readAll(diary)
    })))
  } else {
    const association = trustRoot(ctx)
    const store = await openStore(ctx)
    try {
      const diary = await openDiary(store)
      key = author
      if (key === hex(diary.key)) {
        // The own diary is readable even when the association blocked it.
        entries = await readAll(diary)
      } else {
        // A blocked author answers exactly like a diary with no local data,
        // checked before anything is opened: a replica stored before the
        // block (sync.js purges it, but a run may not have happened yet) is
        // never read through this path.
        const { blocked, revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
        const hiddenPosts = enforcedHiddenPosts(ctx.dataDir, association)
        if (!HEX64.test(key) || blocked.has(key.toLowerCase())) throw new Error(NO_LOCAL_DATA)
        // Never create a core for a key with no local data (D).
        if (!(await store.storage.hasCore(discoveryKey(b4a.from(key.toLowerCase(), 'hex'))))) {
          throw new Error(NO_LOCAL_DATA)
        }
        const replica = await openReplica(store, key)
        entries = await readAll(replica)
        // An empty core must not linger in the main store.
        if (replica.contiguousLength === 0) await purgeReplica(store, key)
        // A diary certified by a revoked issuer is treated like a blocked
        // author (B2, R4). Other block-0 problems keep the raw read
        // (log.read is the diagnostic view of a stored log).
        if (revokedIssuers.size > 0 && revokedIssuerReason(entries, key.toLowerCase(), association, revokedIssuers)) {
          throw new Error(NO_LOCAL_DATA)
        }
        // A post the association hid (#225) reads as a block not held.
        entries = withoutHidden(entries, key, hiddenPosts)
      }
    } finally {
      await store.close()
    }
  }
  return { key, entries }
}

// ---- feed ----

// Whether block 0 of `entries` is a member certificate that fails ONLY
// because its issuer is revoked.
function revokedIssuerReason (entries, key, association, revokedIssuers) {
  const first = entries.length > 0 && entries[0].seq === 0 ? entries[0].record : null
  if (first === null || validateRecord(first, 0) !== null) return false
  return certForKey(first.cert, key, association, { revokedIssuers }).reason === 'revoked-issuer'
}

// Reason a followed log is not shown, or null when it is kept. A blocked key
// (B2) is reported 'blocked' before anything else; `revokedIssuers` makes a
// v2 certificate from a revoked issuer 'revoked-issuer' (cert.js).
function skipReason (core, entries, key, association, blocked = null, revokedIssuers = null) {
  if (blocked !== null && blocked.has(key)) return 'blocked'
  if (core.fork !== 0) return 'fork'
  if (entries.length === 0) return 'no-cert'
  const first = entries[0].record
  const g = genesisReason(first)
  if (g !== null) return g
  const r = certForKey(first.cert, key, association, { revokedIssuers })
  return r.ok ? null : r.reason
}

async function feedRead (ctx, { limit = Infinity, before = null, thumbs = false, alt = false, onWarn = () => {} } = {}) {
  const skipLog = (skippedLogs, key, reason) => {
    skippedLogs.push({ key, reason })
    onWarn('aviso: diário ' + shortKey(key) + ' ignorado (' + safe(reason) + ')')
  }
  return withIdentity(ctx, async ({ store, diary, ownHex, association }) => {
    const { blocked, revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
    const hiddenPosts = enforcedHiddenPosts(ctx.dataDir, association)
    // The own diary is always shown, even when the association blocked it.
    const kept = [{ key: ownHex, ...(await readFeedLog(diary)) }]
    const skippedLogs = []
    const incomplete = []
    const seen = new Set([ownHex])
    for (const raw of await foldedFollows(ctx, diary, kept[0].entries, ownHex)) {
      // Entries are hand-editable: skip the own key, bad entries and duplicates.
      if (typeof raw !== 'string' || !HEX64.test(raw)) {
        onWarn('aviso: entrada inválida em follows.json ignorada (' + safe(String(raw).slice(0, 80)) + ')')
        continue
      }
      const key = raw.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      // A blocked author is skipped before anything is opened (B2).
      if (blocked.has(key)) {
        skipLog(skippedLogs, key, 'blocked')
        continue
      }
      // Never create a core for a key with no local data (R5.4 a).
      if (!(await store.storage.hasCore(discoveryKey(b4a.from(key, 'hex'))))) {
        skipLog(skippedLogs, key, 'no-cert')
        continue
      }
      const replica = await openReplica(store, key)
      const { entries, raw: held } = await readFeedLog(replica)
      // The reason (fork check included) is computed BEFORE an empty core is
      // purged, so an empty forked replica is still reported 'fork'.
      const reason = skipReason(replica, entries, key, association, blocked, revokedIssuers)
      // Shown diaries with holes are reported so the app can keep syncing
      // them. readAll ends at the first hole no tombstone covers, so a
      // cleared deleted block is not one (contiguousLength would count it).
      if (reason === null && replica.length > entries.length) incomplete.push(key)
      // An empty core must not linger in the main store.
      if (replica.contiguousLength === 0) await purgeReplica(store, key)
      if (reason === null) {
        kept.push({ key, entries, raw: held })
      } else {
        skipLog(skippedLogs, key, reason)
      }
    }
    // Posts the association hid (#225) and their reposts leave the feed;
    // the rest of each diary stays, and the own posts stay for their author.
    const built = buildFeed({ logs: kept, limit: limit || Infinity, association, revokedIssuers, before, hiddenPosts: exceptAuthor(hiddenPosts, ownHex), thumbs: thumbs === true, alt: alt === true })
    for (const ref of built.future) onWarn('aviso: publicação ' + ref + ' ignorada (future)')
    return { items: built.items, skipped: skippedLogs, future: built.future, incomplete }
  })
}

// ---- profiles ----

// readAll and readRaw from one presentState: the raw blocks decide the page
// cut in buildFeed, so a tombstone naming a page-close or page-moved never
// moves it, whatever the fold does.
async function readFeedLog (core) {
  if (core.closing) {
    const err = new Error('SESSION_CLOSED: cannot read from a closed session')
    err.code = 'SESSION_CLOSED'
    throw err
  }
  const { raw, entries, present } = await presentState(core)
  return { entries: entries.slice(0, present), raw }
}

// Profiles of `authors` (docs/rpc.md 5.21) -> { profiles, missing }, one entry
// per distinct lowercase key in first-occurrence order. An author is readable
// exactly when feedRead would show its diary: the own key always (even when
// blocked); any other key only with local data that passes skipReason (not
// blocked, no fork, a valid block-0 certificate, issuer not revoked). The
// admission is feedRead's, NOT logRead's: logRead keeps raw reads of forked or
// uncertified diaries as a diagnostic view, which must never become a source
// of names. `missing` never says why. One store open and one lock for the
// whole batch; a key with no local data never gets a core (R5.4 a).
async function profileRead (ctx, { authors }) {
  return withIdentity(ctx, async ({ store, diary, ownHex, association }) => {
    const { blocked, revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
    const keys = []
    const seen = new Set()
    for (const raw of authors) {
      const key = raw.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      keys.push(key)
    }
    const profiles = []
    const missing = []
    for (const key of keys) {
      let entries
      if (key === ownHex) {
        entries = await readAll(diary)
      } else {
        if (blocked.has(key) || !(await store.storage.hasCore(discoveryKey(b4a.from(key, 'hex'))))) {
          missing.push(key)
          continue
        }
        const replica = await openReplica(store, key)
        entries = await readAll(replica)
        // The reason (fork check included) is computed BEFORE an empty core
        // is purged, as feedRead does.
        const reason = skipReason(replica, entries, key, association, blocked, revokedIssuers)
        // An empty core must not linger in the main store.
        if (replica.contiguousLength === 0) await purgeReplica(store, key)
        if (reason !== null) {
          missing.push(key)
          continue
        }
      }
      const profile = latestProfile(entries)
      profiles.push({
        author: key,
        name: profile === null ? null : profile.name,
        bio: profile === null ? null : profile.bio,
        avatar: profile === null ? null : profile.avatar,
        username: latestUsername(entries, key, association, { revokedIssuers })
      })
    }
    return { profiles, missing }
  })
}

// ---- pages (docs/rpc.md 5.85) ----

// PAGE_READ_FOLLOWS_MAX and PAGE_READ_LINKS_MAX of @varanda/rpc
// lib/methods.js, which the package index does not export.
const PAGE_READ_FOLLOWS_MAX = 64
const PAGE_READ_LINKS_MAX = 16 + 1

// The winning follow record's seq for each key of `follows`, newest first.
function pageFollows (entries, follows) {
  const wanted = new Set(follows)
  const winning = new Map()
  for (const entry of entries) {
    const copy = entry.record === null ? null : validRecordCopy(entry.record, entry.seq)
    if (copy === null || copy.type !== 'follow' || !wanted.has(copy.key)) continue
    const prev = winning.get(copy.key)
    if (prev === undefined || entry.seq > prev) winning.set(copy.key, entry.seq)
  }
  return [...winning].map(([key, seq]) => ({ key, seq })).sort((a, b) => (b.seq - a.seq) || (a.key < b.key ? -1 : 1))
}

// A page diary this store already holds, read whole: `full` changes
// nothing here, and `complete` is true only when every block up to the
// core's length was read. The roster and lifecycle folds run over the RAW
// blocks: a tombstone of a page-* record must not undo a close, a move or a
// roster. Follows are not page-* records, so their tombstones apply. A key
// not held, or a forked replica, answers like log.read and opens no core.
async function pageRead (ctx, { key }) {
  // The core diary key is a manifest hash, never a roster key: the own
  // roster key is the page delegate's, when there is one.
  let actorHex = null
  try {
    const pair = readDelegate(ctx)
    if (pair !== null) {
      actorHex = hex(pair.publicKey)
      pair.secretKey.fill(0)
    }
  } catch {}
  return withIdentity(ctx, async ({ store, diary, ownHex, association }) => {
    const pageHex = typeof key === 'string' ? key.toLowerCase() : ''
    if (!HEX64.test(pageHex)) throw new Error(NO_LOCAL_DATA)
    const { blocked, revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
    let raw
    let length
    if (pageHex === ownHex) {
      raw = await readRaw(diary)
      length = diary.length
    } else {
      if (blocked.has(pageHex) || !(await replicaStored(store, pageHex))) throw new Error(NO_LOCAL_DATA)
      const replica = await openReplica(store, pageHex)
      raw = await readRaw(replica)
      length = replica.length
      // Checked BEFORE an empty core is purged, as feedRead does.
      const forked = replica.fork !== 0
      if (replica.contiguousLength === 0) await purgeReplica(store, pageHex)
      if (forked) throw new Error(NO_LOCAL_DATA)
      if (revokedIssuers.size > 0 && revokedIssuerReason(raw, pageHex, association, revokedIssuers)) {
        throw new Error(NO_LOCAL_DATA)
      }
    }
    const opts = { revokedIssuers }
    const lifecycle = pageLifecycle(raw, pageHex, association, opts)
    const cut = cutEntries(raw, lifecycle)
    // The chain walk needs every block: a prefix that stops short (a moved
    // page's page-origin at seq 3 not stored yet) would reject a genesis
    // roster the bounded fold still verifies, as the browser node does.
    const whole = raw.length === length
    const state = pageState(cut, pageHex, association, { revokedIssuers, full: whole })
    const origin = originOf(cut, pageHex, association, opts)
    const live = applyDeletes(cut)
    const follows = pageFollows(live, followSet(live, pageHex))
    const roster = state.page ? [state.owner, ...state.admins] : []
    const links = new Map()
    for (const link of lifecycle.links) {
      if (roster.includes(link.actor)) links.set(link.actor, link)
    }
    return {
      page: pageHex,
      owner: state.owner,
      admins: state.admins,
      gen: state.page ? state.gen : null,
      seq: state.seq,
      isOwner: state.page && actorHex !== null && state.owner === actorHex,
      isAdmin: state.page && actorHex !== null && state.admins.includes(actorHex),
      complete: whole,
      follows: follows.slice(0, PAGE_READ_FOLLOWS_MAX),
      followsCount: follows.length,
      followsTruncated: follows.length > PAGE_READ_FOLLOWS_MAX,
      closed: lifecycle.closed !== null,
      movedTo: lifecycle.movedTo === null ? null : { to: lifecycle.movedTo.to, seq: lifecycle.movedTo.seq },
      movedFrom: origin === null ? null : { from: origin.from, fromSeq: origin.fromSeq },
      links: [...links.values()].sort((a, b) => b.seq - a.seq).slice(0, PAGE_READ_LINKS_MAX)
        .map((l) => ({ actor: l.actor, diary: l.diary, seq: l.seq }))
    }
  })
}

// ---- page delegate (docs/rpc.md 5.87) ----

const PAGE_KEY_INVALID = 'chave de página inválida'
const PAGE_KEY_MISSING = 'chave de página não registrada'
const BAD_PAGE = 'operação de página inválida'

function pageActorFile (dataDir) {
  return path.join(dataDir, 'private', 'page-actor.json')
}

// <dataDir>/private, 0o700 like store.js privateDir, except that a symlink
// there is refused: the key file must never land where a link points.
function pagePrivateDir (dataDir) {
  const dir = path.join(dataDir, 'private')
  const check = () => {
    try {
      if (!fs.lstatSync(dir).isDirectory()) throw new UsageError(PAGE_KEY_INVALID)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
  }
  check()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  check()
  fs.chmodSync(dir, 0o700)
}

// The page delegate's Ed25519 pair, or null when the file is absent. A
// symlink, a non-file, or a malformed or inconsistent file is a usage error
// whose message never carries the file's bytes.
function readDelegate (ctx) {
  const file = pageActorFile(ctx.dataDir)
  let text
  try {
    if (!fs.lstatSync(path.dirname(file)).isDirectory()) throw new UsageError(PAGE_KEY_INVALID)
    if (!fs.lstatSync(file).isFile()) throw new UsageError(PAGE_KEY_INVALID)
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      text = fs.readFileSync(fd, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw new UsageError(PAGE_KEY_INVALID)
  }
  let data = null
  try {
    data = JSON.parse(text)
  } catch {}
  if (data === null || typeof data !== 'object' || data.v !== 1 ||
      typeof data.publicKey !== 'string' || !/^[0-9a-f]{64}$/.test(data.publicKey) ||
      typeof data.secretKey !== 'string' || !/^[0-9a-f]{128}$/.test(data.secretKey)) {
    throw new UsageError(PAGE_KEY_INVALID)
  }
  const publicKey = b4a.from(data.publicKey, 'hex')
  const secretKey = b4a.from(data.secretKey, 'hex')
  // An Ed25519 secret key ends with its public key: a pair that cannot sign
  // for the stored public key is refused rather than used.
  if (!b4a.equals(secretKey.subarray(32), publicKey)) {
    secretKey.fill(0)
    throw new UsageError(PAGE_KEY_INVALID)
  }
  return { publicKey, secretKey }
}

// Registers this node's page delegate: a fresh pair kept in
// private/page-actor.json (0o600), named by a page-delegate in the own
// diary. A repeat, or a call after a crash between the file and the append,
// appends only when the newest live page-delegate does not name the stored
// key. -> { actor }, never the secret.
async function pageRegister (ctx) {
  let pair = readDelegate(ctx)
  try {
    return await withIdentity(ctx, async ({ diary }) => {
      if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
      if (pair === null) {
        const fresh = newKeyPair()
        pagePrivateDir(ctx.dataDir)
        storeLib.writeJsonAtomic(pageActorFile(ctx.dataDir), {
          v: 1,
          publicKey: hex(fresh.publicKey),
          secretKey: hex(fresh.secretKey)
        }, 0o600)
        pair = fresh
      }
      const actor = hex(pair.publicKey)
      if (latestDelegate(await readRaw(diary)) !== actor) {
        await appendRecord(diary, { type: 'page-delegate', actor, at: nowIso() })
      }
      return { actor }
    })
  } finally {
    if (pair !== null) pair.secretKey.fill(0)
  }
}

function hasOwn (o, k) {
  return Object.prototype.hasOwnProperty.call(o, k)
}

// Exactly `keys` as own keys of a plain object, else TypeError.
function exactOp (o, keys) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new TypeError('invalid page op')
  const own = Object.keys(o)
  if (own.length !== keys.length || !keys.every((k) => hasOwn(o, k))) throw new TypeError('invalid page op')
  return o
}

function copyList (v) {
  return Array.isArray(v) ? [...v] : v
}

// The association is the node's own: an op that names one at any depth is
// refused, as the RPC layer does for callers that skip it.
function namesAssociation (v) {
  if (Array.isArray(v)) return v.some(namesAssociation)
  if (v === null || typeof v !== 'object') return false
  return Object.keys(v).some((k) => k === 'association' || namesAssociation(v[k]))
}

// The browser node's rules (@varanda/web-member lib/session.js
// pageSignResult, which core cannot import), with the delegate as member,
// actor or owner. The record builders (lib/page.js) check every field the
// signer covers and that the pair is the record's signer, so a malformed op
// is a TypeError, never a signature.
function pageSignResult ({ action, nonce, page, op }, own, keyPair, association) {
  if (namesAssociation(JSON.parse(canonicalOp(op)))) throw new TypeError('invalid page op')
  const statement = (o) => signPage({ action, nonce, member: own, page, association, opHash: pageOpHash(o) }, keyPair)
  const roster = (f) => ({ type: 'page-roster', ...f, signature: signRoster(f, keyPair) })
  switch (action) {
    case 'accept': {
      exactOp(op, ['gen', 'rosterSignature', 'at', 'nonce'])
      const f = { page, gen: op.gen, rosterSignature: op.rosterSignature, at: op.at, nonce: op.nonce, actor: own }
      return { record: { type: 'page-accept', ...f, signature: signAccept(f, keyPair) } }
    }
    case 'remove':
    case 'transfer-accept':
      exactOp(op, ['gen', 'owner', 'admins', 'prev', 'at', 'nonce'])
      return { record: roster({ page, gen: op.gen, owner: op.owner, admins: copyList(op.admins), prev: op.prev, at: op.at, nonce: op.nonce, association }) }
    case 'offer': {
      exactOp(op, ['to', 'exp', 'gen', 'at', 'nonce'])
      const f = { page, to: op.to, exp: op.exp, gen: op.gen, at: op.at, nonce: op.nonce, actor: own }
      return { record: { type: 'page-offer', ...f, signature: signOffer(f, keyPair) } }
    }
    case 'close': {
      exactOp(op, ['gen', 'at', 'nonce'])
      const f = { page, gen: op.gen, at: op.at, nonce: op.nonce, actor: own, association }
      return { record: { type: 'page-close', ...f, signature: signClose(f, keyPair) } }
    }
    case 'move': {
      exactOp(op, ['to', 'gen', 'fromSeq', 'owner', 'admins', 'at', 'nonce'])
      if (op.to === page) throw new TypeError('invalid page op')
      const moved = { page, to: op.to, gen: op.gen, at: op.at, nonce: op.nonce, actor: own, association }
      const origin = { page: op.to, from: page, fromSeq: op.fromSeq, gen: op.gen, owner: op.owner, admins: copyList(op.admins), at: op.at, nonce: op.nonce, actor: own, association }
      return {
        record: { type: 'page-moved', ...moved, signature: signMoved(moved, keyPair) },
        origin: { type: 'page-origin', ...origin, signature: signOrigin(origin, keyPair) },
        roster: roster({ page: op.to, gen: 1, owner: op.owner, admins: copyList(op.admins), prev: null, at: op.at, nonce: op.nonce, association })
      }
    }
    case 'create': {
      exactOp(op, ['username', 'name', 'bio', 'roster'])
      const r = exactOp(op.roster, ['gen', 'admins', 'prev', 'at', 'nonce'])
      if (r.gen !== 1 || r.prev !== null || !Array.isArray(r.admins) || r.admins.length !== 0) throw new TypeError('invalid page op')
      const record = roster({ page, gen: 1, owner: own, admins: [], prev: null, at: r.at, nonce: r.nonce, association })
      return { signature: statement(op), record }
    }
    case 'invite': {
      exactOp(op, hasOwn(op, 'share') ? ['member', 'gen', 'rosterSignature', 'roster', 'share'] : ['member', 'gen', 'rosterSignature', 'roster'])
      const r = exactOp(op.roster, ['owner', 'admins', 'prev', 'at', 'nonce'])
      if (typeof op.rosterSignature !== 'string') throw new TypeError('invalid page op')
      if (hasOwn(op, 'share')) {
        const s = exactOp(op.share, ['sealed', 'sig'])
        if (typeof s.sealed !== 'string' || typeof s.sig !== 'string' || !/^[0-9a-f]{128}$/.test(s.sig)) throw new TypeError('invalid page op')
      }
      const record = roster({ page, gen: op.gen, owner: r.owner, admins: copyList(r.admins), prev: r.prev, at: r.at, nonce: r.nonce, association })
      return { signature: statement({ ...op, rosterSignature: record.signature }), record }
    }
    case 'terms': {
      // The service records the delegate's acceptance under the actor, so it
      // checks a terms signature (terms.js) with the actor as member.
      exactOp(op, ['version', 'diary'])
      const termsSignature = signTerms({ nonce, member: own, association, version: op.version }, keyPair)
      return { signature: statement(op), termsSignature }
    }
    default:
      if (!PAGE_STATEMENTS.includes(action)) throw new TypeError('invalid page action')
      return { signature: statement(op) }
  }
}

// page.sign with the page delegate (docs/rpc.md 5.84): no store opened and
// no append. The member or actor is always the delegate, never the caller's.
function pageSign (ctx, { action, nonce, page, op }) {
  const pair = readDelegate(ctx)
  if (pair === null) throw new UsageError(PAGE_KEY_MISSING)
  try {
    const association = trustRoot(ctx)
    return pageSignResult({ action, nonce, page, op }, hex(pair.publicKey), pair, association)
  } catch (err) {
    if (err instanceof TypeError || err instanceof SyntaxError) throw new UsageError(BAD_PAGE)
    throw err
  } finally {
    pair.secretKey.fill(0)
  }
}

// ---- direct messages (docs/protocol.md section 11) ----

const BAD_BOX = 'chave de caixa inválida'

// The newest valid dm-key of a diary's entries ({ seq, record }): highest
// gen, ties by highest seq; a weak box key is invalid (records.js). ->
// { box, gen, seq } | null. Same rule as the browser node (web-member
// member-ops.js), so both nodes answer dm.lookup alike.
function newestDmKey (entries) {
  let best = null
  for (const e of Array.isArray(entries) ? entries : []) {
    if (e === null || typeof e !== 'object' || e.record === null || typeof e.record !== 'object') continue
    if (e.record.type !== 'dm-key' || validateRecord(e.record, e.seq) !== null) continue
    if (best === null || e.record.gen > best.gen || (e.record.gen === best.gen && e.seq > best.seq)) {
      best = { box: e.record.box, gen: e.record.gen, seq: e.seq }
    }
  }
  return best
}

// Readers that hold no complete replica find a dm-key by a bounded
// newest-first scan (8 windows of 36 seqs), so the owner keeps its newest
// dm-key within the newest DM_KEY_REFRESH_BLOCKS blocks of its diary: an
// older one is appended again, same box and gen (a refresh, not a rotation).
const DM_KEY_REFRESH_BLOCKS = 256

function dmKeyCurrent (current, length, { box, gen }) {
  return current !== null && current.box === box && current.gen === gen && current.seq >= length - DM_KEY_REFRESH_BLOCKS
}

function dmKeyRecord ({ box, gen }) {
  const record = { type: 'dm-key', box, gen, at: nowIso() }
  if (typeof box !== 'string' || !/^[0-9a-f]{64}$/.test(box) || validateRecord(record, 1) !== null) throw new UsageError(BAD_BOX)
  return record
}

// Whether dmKeyEnsure would append (nothing written).
async function dmKeyStale (ctx, { box, gen }) {
  dmKeyRecord({ box, gen })
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) return false
    return !dmKeyCurrent(newestDmKey(await readAll(diary)), diary.length, { box, gen })
  })
}

// Appends a dm-key for { box, gen }, signed by the diary signer like every
// own record, unless the diary's newest valid one is exactly that and
// recent. -> { box, gen, seq | null }.
async function dmKeyEnsure (ctx, { box, gen }) {
  const record = dmKeyRecord({ box, gen })
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const current = newestDmKey(await readAll(diary))
    if (dmKeyCurrent(current, diary.length, { box, gen })) return { box, gen, seq: null }
    const seq = await appendRecord(diary, record)
    return { box, gen, seq }
  })
}

// The newest dm-key of `member` from local data (the local half of
// dm.lookup): the own diary -> { box, gen } (box and gen null without one);
// a stored replica -> { box, gen } | null. null means "not known here" (no
// replica, a partial one, or a blocked author, which answers like no local
// data): the caller then asks the network, never answering "none". Never
// creates a core and never deletes one.
async function dmLookup (ctx, member) {
  if (typeof member !== 'string' || !HEX64.test(member)) throw new UsageError('chave inválida')
  const key = member.toLowerCase()
  const association = trustRoot(ctx)
  const store = await openStore(ctx)
  try {
    const diary = await openDiary(store)
    if (hex(diary.key) === key) {
      const best = newestDmKey(await readAll(diary))
      return best === null ? { box: null, gen: null } : { box: best.box, gen: best.gen }
    }
    const { blocked, revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
    if (blocked.has(key)) return null
    if (!(await replicaStored(store, key))) return null
    const replica = await openReplica(store, key)
    const entries = await readAll(replica)
    // Checked BEFORE an empty core is purged, as pageRead does.
    const forked = replica.fork !== 0
    const empty = replica.contiguousLength === 0
    if (empty) await purgeReplica(store, key)
    if (forked || empty) return null
    // A dm-key rotation in a tail not downloaded yet must not be hidden by
    // an older one in the prefix.
    if (replica.contiguousLength < replica.length) return null
    if (revokedIssuers.size > 0 && revokedIssuerReason(entries, key, association, revokedIssuers)) return null
    const best = newestDmKey(entries)
    return best === null ? null : { box: best.box, gen: best.gen }
  } finally {
    await store.close()
  }
}

// The diary signer for the DM engine, which signs with it outside any
// member.* call (stamp link proof v2, blob uploads): { diary: hex64, keyPair }
// where diary is the Hypercore 11 diary key (the hash of the signer's
// manifest, ./diary-signer.js) and keyPair is a copy of the signer pair.
// Never reaches RPC; the caller keeps it in memory only while Conversas is
// unlocked and zeroes keyPair.secretKey when it locks or closes.
async function dmSigner (ctx) {
  return withIdentity(ctx, ({ diary, ownHex }) => {
    const { publicKey, secretKey } = diary.keyPair
    return { diary: ownHex, keyPair: { publicKey: b4a.from(publicKey), secretKey: b4a.from(secretKey) } }
  })
}

// report.sign for a post or account report (docs/rpc.md 5.20), v1 only. The
// diary key is the hash of the signer's manifest, not the signer, so the
// result names the signer too and the service checks isDiaryOfSigner.
// Nothing is appended; the secret key is used in place, never copied.
// -> { signature: hex128, signer: hex64 }.
async function reportSign (ctx, { nonce, target, seq, reason, text, quote }) {
  return withIdentity(ctx, ({ diary, ownHex, association }) => {
    if (target === ownHex) throw new UsageError(SELF_REPORT)
    if (!(diary.keyPair && diary.keyPair.secretKey)) throw new Error('o diário não tem a chave de assinatura')
    const signer = hex(diary.keyPair.publicKey)
    if (!isDiaryOfSigner(ownHex, signer)) throw new Error('a chave do diário não corresponde ao assinante')
    const fields = { nonce, member: ownHex, association, target, seq: seq === undefined ? null : seq, reason, text, quote }
    try {
      return { signature: signReport(fields, diary.keyPair), signer }
    } catch (err) {
      // A shape the RPC layer lets through but the statement refuses (a
      // control character or a lone surrogate in text or quote).
      if (err instanceof TypeError) throw new UsageError(BAD_REPORT)
      throw err
    }
  })
}

// dm.actorBox (docs/rpc.md 5.161): the page delegate's statement that `box`
// (the node's own DM box, gen `gen`) is its box, signed by the delegate key,
// which never leaves this function. -> { actor, box, gen, at, sig }.
function dmActorBox (ctx, { box, gen }) {
  trustRoot(ctx)
  const pair = readDelegate(ctx)
  if (pair === null) throw new UsageError(PAGE_KEY_MISSING)
  try {
    const statement = { actor: hex(pair.publicKey), box, gen, at: nowIso() }
    let sig
    try {
      sig = signActorBox(statement, pair)
    } catch (err) {
      if (err instanceof TypeError) throw new UsageError(BAD_BOX)
      throw err
    }
    return { ...statement, sig }
  } finally {
    pair.secretKey.fill(0)
  }
}

// ---- groups ----

function groupNotFound () {
  const err = new Error('grupo não encontrado')
  err.code = 'NOT_FOUND'
  return err
}

function groupPermission () {
  return new UsageError('sem permissão no grupo')
}

function localGroups (dataDir) {
  return readGroups(dataDir).filter((g) => g && HEX64.test(g.group) && HEX64.test(g.writer) &&
    typeof g.nonce === 'string' && /^[0-9a-f]{32}$/.test(g.nonce))
}

function groupRole (view, ownHex) {
  const state = view.members.get(ownHex) || 'left'
  if (state !== 'member') return state
  return ownHex === view.creator ? 'creator' : view.admins.has(ownHex) ? 'admin' : 'member'
}

function groupImageInfo (view) {
  const hidden = view.visibility === 'private' && (view.rekeyPending || view.epoch === null)
  return { image: hidden ? null : view.image, imageAuthor: hidden ? null : view.imageAuthor }
}

// group.info's about: hidden on the same terms as the image, so a private
// group shows no stale sealed description while its key is in question.
function groupAboutInfo (view) {
  const hidden = view.visibility === 'private' && (view.rekeyPending || view.epoch === null)
  return hidden || typeof view.about !== 'string' ? null : view.about
}

function groupSummary (group, view, ownHex) {
  return {
    group,
    name: view.name,
    ...groupImageInfo(view),
    join: view.join,
    role: groupRole(view, ownHex),
    members: [...view.members.values()].filter((s) => s === 'member').length
  }
}

const PENDING = 'pending'
const UNFOLDABLE = 'unfoldable'
const BLOCKED = 'blocked'

// The stored cores of the root `key` whose header is of `kind`: the root,
// every writer whose block 0 names it, and the diaries that bind them (join
// history for `key`, profiles). BLOCKED for a blocklisted key, PENDING while
// the root is not held, UNFOLDABLE for a fork or another header.
async function readCoreParts (identity, key, { blocked, revokedIssuers }, kind) {
  const { store, diary, ownHex, association } = identity
  if (blocked.has(key)) return BLOCKED
  if (!(await replicaStored(store, key))) return PENDING
  const rootCore = store.get({ key: b4a.from(key, 'hex'), writable: false, active: false })
  await rootCore.ready()
  if (rootCore.contiguousLength === 0) return PENDING
  const rootEntries = await readBlocks(rootCore)
  const header = rootEntries[0] && rootEntries[0].record
  if (rootCore.fork !== 0 || groups.validateGroupHeader(header) !== null || header.kind !== kind) return UNFOLDABLE
  // signed: the length the core's signature covers, blocks not downloaded
  // included (an admission or grant cut must lie above them).
  const logs = [{ key, diary: header.diary, entries: rootEntries, length: rootCore.contiguousLength, signed: rootCore.length }]
  const localDiaries = new Set([ownHex])
  // A fold as a page (loadGroup `as`): the page diary is read, and gated,
  // like any other stored diary.
  if (typeof identity.page === 'string') localDiaries.add(identity.page)
  // Block 0 of every other stored core, with the diary its header names when
  // it is a writer header for this root (group.js headerStubs).
  const firsts = new Map()
  // Discovery-key opens only inspect existing cores, including writers kept
  // after a leave or no longer present in this device's writer list.
  for await (const dk of store.list()) {
    if (b4a.equals(dk, rootCore.discoveryKey) || b4a.equals(dk, diary.discoveryKey)) continue
    const core = store.get({ discoveryKey: dk, writable: false, active: false })
    try {
      await core.ready()
      if (core.fork !== 0 || core.contiguousLength === 0) continue
      const k = hex(core.key)
      const h = decodeBlock(await core.get(0, { wait: false, raw: true }))
      if (validateRecord(h, 0) === null) localDiaries.add(k)
      const own = groups.validateWriterHeader(h) === null && h.group === key
      firsts.set(k, { entry: { seq: 0, record: h }, diary: own ? h.diary : null })
      if (!own) continue
      logs.push({ key: k, diary: h.diary, entries: await readHeldBlocks(core), length: core.contiguousLength, signed: core.length })
    } finally {
      await core.close()
    }
  }
  const profiles = new Map()
  const joins = new Map()
  // The diaries' group-cut marks for this group (the creator's end its
  // root's authority).
  const marks = new Map()
  // The diaries' group-confirm records: only a leave its diary confirmed
  // ends a device's powers by diary-backed evidence.
  const confirms = new Map()
  const diaryEntries = new Map()
  for (const d of new Set([...localDiaries, ...logs.map((l) => l.diary)])) {
    if (blocked.has(d) || !(await replicaStored(store, d))) continue
    const core = d === ownHex ? diary : await openReplica(store, d)
    const entries = await readAll(core)
    if (d !== ownHex && skipReason(core, entries, d, association, blocked, revokedIssuers) !== null) continue
    diaryEntries.set(d, entries)
    joins.set(d, groups.groupJoinHistory(entries, key))
    marks.set(d, groups.groupCutHistory(entries, key))
    confirms.set(d, groups.groupConfirmHistory(entries, key))
    const profile = latestProfile(entries)
    profiles.set(d, {
      name: profile === null ? null : profile.name,
      username: latestUsername(entries, d, association, { revokedIssuers })
    })
  }
  const accepted = logs.filter((l) => diaryEntries.has(l.diary))
  const root = { key, entries: diaryEntries.has(header.diary) ? rootEntries : rootEntries.slice(0, 1) }
  const writers = accepted.filter((l) => l.key !== key)
  // Keep only two-way bindings for observed lengths and record references.
  const bound = accepted.filter((l) => (joins.get(l.diary) || []).some((j) => j.writer === l.key && j.on))
  // Header stubs (#350): the fold settles, with a stored core's block 0, a
  // pair whose writer can never count for its diary, so it never waits for it.
  const heads = groups.headerStubs(joins, firsts)
  return { header, input: { root, writers, joins, marks, confirms, heads }, bound, profiles, diaryEntries }
}

// The local entry of this device in community `key` (its CW, or the root it
// created).
function communityEntry (dataDir, key) {
  return localGroups(dataDir).find((g) => g.kind === 'community' && g.group === key)
}

// This device's community writer when the fold takes a new record on it
// (C's liveWriters): { writer, nonce, length } or null.
function liveCw (cview, logs, local) {
  if (!cview || !local || !(cview.liveWriters instanceof Set) || !cview.liveWriters.has(local.writer)) return null
  const log = logs.find((l) => l.key === local.writer)
  return log ? { writer: local.writer, nonce: local.nonce, length: log.length } : null
}

// `secrets`: keep the device box key pair and the epoch keys this node
// opens on the result (loaded.secrets) for an operation that seals or
// distributes; the caller wipes them (wipeSecrets). Otherwise the box key
// is only used for the fold and wiped before returning.
// `as` ({ page, box }): fold as page `page` (docs/rpc.md 5.114) with its
// group box pair `box` (wiped as the device box would be): its writers
// are the page diary's whose header box is that box, and this device has
// no writer of its own there. The identity then carries `page` too.
async function loadGroup (ctx, identity, group, { secrets = false, as = null } = {}) {
  const { association } = identity
  const ownHex = as === null ? identity.ownHex : as.page
  const block = enforcedBlocklist(ctx.dataDir, association)
  const { blocked } = block
  if (typeof group !== 'string' || !HEX64.test(group)) throw groupNotFound()
  // Enforcing a group block: a snapshot naming the root key makes the group
  // unknown to every operation, and its local cores stay where they are.
  const parts = await readCoreParts(identity, group.toLowerCase(), block, 'group')
  if (parts === BLOCKED) throw groupNotFound()
  if (parts === PENDING) throw pendingGroup(ctx, group)
  if (parts === UNFOLDABLE) {
    // A stored root this node never folds (a community header, a v1 header,
    // a fork): leave and the groups.json room logic drop its entry.
    const err = groupNotFound()
    err.unfoldable = true
    throw err
  }
  const { header, profiles, diaryEntries } = parts
  const { root, writers, joins, marks, confirms, heads } = parts.input
  // The parent community named by the header, with its CWs and their
  // binding diaries; null while it is not held (or blocked, or no
  // community root): the fold then reads the group as incomplete. A
  // standalone root names no community, so there is no parent to read.
  const cparts = groups.isStandaloneHeader(header) ? null : await readCoreParts(identity, header.community, block, 'community')
  const parent = cparts === null || typeof cparts === 'string' ? null : cparts
  const input = { root, writers, joins, marks, confirms, heads, community: parent === null ? null : parent.input }
  const priv = header.visibility === 'private'
  let box = null
  let view
  let opened = null
  try {
    if (priv) {
      box = as === null ? storeLib.ensureBoxKeyPair(ctx.dataDir) : as.box
      const mine = ownBoxWriters(header, group, writers, ownHex, box)
      const keys = { writers: mine, unseal: foldUnseal(box) }
      // The epochs the fold accepted (its read-side distributor rule), each
      // a copy this node owns: only these are sealed under or handed on.
      const held = new Map()
      const recipients = new Map()
      if (secrets) {
        keys.onKey = (kid, key, list) => {
          const id = refId(kid)
          if (held.has(id)) return groupCrypto.wipe(key)
          held.set(id, { kid: { writer: kid.writer, seq: kid.seq }, key })
          recipients.set(id, new Set(list))
        }
      }
      try {
        view = groups.buildGroup({ ...input, keys })
        if (secrets) opened = { box, mine, held, recipients }
      } finally {
        if (opened === null) for (const { key } of held.values()) groupCrypto.wipe(key)
      }
    } else {
      view = groups.buildGroup(input)
    }
  } finally {
    if (box !== null && opened === null) groupCrypto.wipe(box.secretKey)
  }
  // The fold counts the root only when its creator's diary bound it: the
  // sync keeps that record for when the creator's replica is gone.
  if (view.writers.has(group) && !blocked.has(header.diary)) {
    try {
      recordBoundRoot(ctx.dataDir, group)
    } catch {}
  }
  const cw = view.community === null || as !== null ? null : liveCw(view.community, parent.bound, communityEntry(ctx.dataDir, header.community))
  return {
    group,
    input,
    view,
    logs: parts.bound,
    profiles,
    diaryEntries,
    private: priv,
    header,
    secrets: opened,
    local: as === null ? localGroups(ctx.dataDir).find((g) => g.group === group && g.kind !== 'community') : undefined,
    limits: logLimits(ctx),
    cw,
    // Key blocks written through community authority cite the CW length
    // (protocol, "Distributors").
    auth: cw !== null && view.community.authorityWriters.has(cw.writer) ? { writer: cw.writer, seq: cw.length } : null
  }
}

// A community for an operation: null while its root is not held,
// NOT_FOUND when the key is malformed, blocked or not a community root.
// The result has the shape of a loaded group, so the writer helpers
// (liveOwnWriter, countedCuts, ownGroupWriter) serve both.
async function loadCommunity (ctx, identity, community) {
  if (typeof community !== 'string' || !HEX64.test(community)) throw communityNotFound()
  const key = community.toLowerCase()
  const parts = await readCoreParts(identity, key, enforcedBlocklist(ctx.dataDir, identity.association), 'community')
  if (parts === PENDING) return null
  if (typeof parts === 'string') {
    const err = communityNotFound()
    // A stored root that never folds as a community (forked, v1, another
    // kind): the groups.json room logic may give its entry up.
    if (parts === UNFOLDABLE) err.unfoldable = true
    throw err
  }
  const view = groups.buildCommunity(parts.input)
  const local = communityEntry(ctx.dataDir, key)
  return {
    group: key,
    community: true,
    input: parts.input,
    view,
    logs: parts.bound,
    profiles: parts.profiles,
    diaryEntries: parts.diaryEntries,
    private: false,
    header: parts.header,
    local,
    limits: logLimits(ctx),
    cw: liveCw(view, parts.bound, local)
  }
}

// ---- private groups (docs/protocol.md, "Private groups") ----

const REKEY_PENDING = 'aguardando nova chave'
const refId = (r) => r.writer + ':' + r.seq

// The fold's unseal: the raw crypto_box_seal_open plaintext (key || tag),
// whose tag the fold checks against G and kid and then wipes.
function foldUnseal (box) {
  return (sealed) => groupCrypto.openFrom(b4a.from(sealed, 'base64'), box)
}

// This device's writers in the group: the ones whose header publishes this
// device's box key (the root too when this device created it). Retired
// writers of the device share the key, so they are listed as well.
function ownBoxWriters (header, group, writers, ownHex, box) {
  const pk = hex(box.publicKey)
  const mine = new Set()
  if (header.diary === ownHex && header.box === pk) mine.add(group)
  for (const l of writers) {
    const h = l.entries[0] && l.entries[0].record
    if (l.diary === ownHex && h && h.box === pk) mine.add(l.key)
  }
  return mine
}

// This device's box public key (hex); the secret is wiped at once.
function ownBoxPublic (ctx) {
  const box = storeLib.ensureBoxKeyPair(ctx.dataDir)
  groupCrypto.wipe(box.secretKey)
  return hex(box.publicKey)
}

function wipeSecrets (loaded) {
  if (!loaded || !loaded.secrets) return
  groupCrypto.wipe(loaded.secrets.box.secretKey)
  for (const { key } of loaded.secrets.held.values()) groupCrypto.wipe(key)
  loaded.secrets = null
}

async function withLoaded (ctx, identity, group, fn) {
  const loaded = await loadGroup(ctx, identity, group, { secrets: true })
  try {
    return await fn(loaded)
  } finally {
    wipeSecrets(loaded)
  }
}

// The fold input of a private group read as a public approval group with
// the same plaintext records: the probes (which writers the fold counts,
// which may post now) use plaintext posts, which a private fold skips.
// Membership, moderation and authority are plaintext in both.
function plainInput (loaded) {
  if (!loaded.private) return loaded.input
  const strip = (entries, root) => entries.map((e) => {
    if (!e || e.seq !== 0 || !e.record || typeof e.record !== 'object') return e
    return { ...e, record: root ? { ...e.record, visibility: 'public', name: null, box: null } : { ...e.record, box: null } }
  })
  return {
    ...loaded.input,
    root: { ...loaded.input.root, entries: strip(loaded.input.root.entries, true) },
    writers: loaded.input.writers.map((w) => ({ ...w, entries: strip(w.entries, false) }))
  }
}

// The probe posts of a fold in which every held log gets one more post.
function probePosts (loaded) {
  const input = plainInput(loaded)
  const probes = new Map(loaded.logs.map((l) => [l.key, l.length]))
  const record = groups.groupPost({ text: '.' })
  const add = (log) => probes.has(log.key)
    ? { ...log, entries: [...log.entries, { seq: probes.get(log.key), record }] }
    : log
  const view = groups.buildGroup({ ...input, root: add(input.root), writers: input.writers.map(add) })
  return view.posts.filter((p) => probes.get(p.writer) === p.seq)
}

// "Entitled writers": a counted writer of a member diary that may post now
// (the creator's bound writers, admin or community power, or admitted, ban
// layer off). A pending writer of a member diary is never entitled.
function entitledWriters (loaded) {
  if (Array.isArray(loaded.view.entitled)) return new Set(loaded.view.entitled)
  const out = new Set()
  for (const p of probePosts(loaded)) {
    if (!p.hidden && loaded.view.writers.has(p.writer) && loaded.view.members.get(p.diary) === 'member') out.add(p.writer)
  }
  return out
}

function writerBox (loaded, writer) {
  let h = null
  if (writer === loaded.group) h = loaded.header
  else {
    // Two-way bound logs first; this device's own writer may not be bound
    // yet (a crash between its creation and the diary join), so its header
    // comes from the accepted logs: it is rebound, never replaced.
    const log = loaded.logs.find((l) => l.key === writer) ||
      (loaded.local && loaded.local.writer === writer ? loaded.input.writers.find((l) => l.key === writer) : undefined)
    h = log && log.entries[0] ? log.entries[0].record : null
  }
  return h && typeof h.box === 'string' && HEX64.test(h.box) ? h.box : null
}

// Whether the held header of `writer` names a member other than `member`;
// false while the header is not held here.
function writerNamesOther (loaded, writer, member) {
  const log = loaded.logs.find((l) => l.key === writer) ||
    (loaded.local && loaded.local.writer === writer ? loaded.input.writers.find((l) => l.key === writer) : undefined)
  const h = log && log.entries[0] && log.entries[0].seq === 0 ? log.entries[0].record : null
  return h !== null && typeof h === 'object' && h.member !== member
}

// One sealed entry per recipient. A box sodium refuses (a low-order point)
// skips that writer only, like a writer with no held header.
function sealedEntries (loaded, key, kid, writers) {
  const out = []
  for (const w of [...writers].sort()) {
    const box = writerBox(loaded, w)
    if (box === null) continue
    let sealed
    try {
      sealed = groupCrypto.sealEpochKey(key, loaded.group, kid, b4a.from(box, 'hex'))
    } catch {
      continue
    }
    out.push({ writer: w, sealed: b4a.toString(sealed, 'base64') })
  }
  return out
}

function chunks (list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

// A first block (kid null) or continuations of `kid`, at most
// MAX_KEY_RECIPIENTS entries per block. Returns the epoch's kid. `commit`
// (hex) goes on a first block only.
async function appendKeyBlocks (core, group, kid, basis, entries, commit = null) {
  const writerHex = hex(core.key)
  const parts = chunks(entries, groupCrypto.MAX_KEY_RECIPIENTS)
  for (let i = 0; i < parts.length; i++) {
    const first = kid === null
    const expected = core.length
    const seq = await appendGroupRecord(core, group, groups.groupKey({ kid, basis: first ? basis : [], keys: parts[i], ...(first ? { commit } : {}) }), true)
    // The seq is part of the sealed tag: a block landing elsewhere is unreadable.
    if (seq !== expected) throw new Error('bloco de chave fora de ordem')
    if (first) kid = { writer: writerHex, seq }
  }
  return kid
}

// ctx.limits lowers the log budget in tests, as on the browser node.
function logLimits (ctx) {
  return { maxLogBlocks: MAX_LOG_BLOCKS, maxLogBytes: MAX_LOG_BYTES, ...ctx.limits }
}

// Key blocks are written whole or not at all: refused before the first one
// when they would not fit the writer's remaining log budget.
function checkLogRoom (loaded, core, blocks) {
  const { maxLogBlocks, maxLogBytes } = loaded.limits || logLimits({})
  let bytes = 0
  for (const b of blocks) bytes += b4a.byteLength(JSON.stringify(b))
  if (core.length + blocks.length > maxLogBlocks || core.byteLength + bytes > maxLogBytes) {
    throw new UsageError('rotação grande demais para o espaço do diário')
  }
}

async function appendKeyPlan (core, group, blocks) {
  for (const block of blocks) {
    const expected = core.length
    const at = await appendGroupRecord(core, group, block, true)
    // The seq is part of the sealed tag: a block landing elsewhere is unreadable.
    if (at !== expected) throw new Error('bloco de chave fora de ordem')
  }
}

// A rotation ("Rotation"): fresh epochs on `core` sealed to exactly the
// writers entitled now, each first block covering up to MAX_KEY_BASIS
// uncovered removals. Only the last epoch is sent under, so the earlier ones
// are sealed to the distributor's own writer alone. The whole rotation is
// planned and measured first: one that would not fit the writer's log is
// refused with nothing written.
async function rotateEpoch (loaded, core) {
  const recipients = entitledWriters(loaded)
  const writerHex = hex(core.key)
  const removals = basisRefs(loaded, writerHex)
  const bases = removals.length === 0 ? [[]] : chunks(removals, groups.MAX_KEY_BASIS)
  const keys = []
  try {
    const blocks = []
    let seq = core.length
    let kid = null
    for (let b = 0; b < bases.length; b++) {
      const basis = bases[b]
      const key = groupCrypto.newEpochKey()
      keys.push(key)
      kid = { writer: writerHex, seq }
      // Nobody sends under an earlier epoch: only the distributor keeps it.
      const entries = sealedEntries(loaded, key, kid, b === bases.length - 1 ? recipients : [writerHex])
      if (entries.length === 0) throw groupPermission()
      const parts = chunks(entries, groupCrypto.MAX_KEY_RECIPIENTS)
      // The commitment binds the first block to this one key, so a reader
      // never keeps another key that a forged entry opens to.
      const commit = hex(groupCrypto.keyCommit(key, loaded.group, kid))
      for (let i = 0; i < parts.length; i++) {
        blocks.push(groups.groupKey(i === 0 ? { kid: null, basis, keys: parts[i], auth: keyAuth(loaded, core), commit } : { kid, basis: [], keys: parts[i], auth: keyAuth(loaded, core) }))
      }
      seq += parts.length
    }
    checkLogRoom(loaded, core, blocks)
    await appendKeyPlan(core, loaded.group, blocks)
    return kid
  } finally {
    for (const key of keys) groupCrypto.wipe(key)
  }
}

// A rotation's basis: the fold's own requirement set (`removals`, the
// latest counted removal per writer core plus counted community removals),
// never a raw scan of peer records. Refs on the distributor's own writer,
// or in the basis of its earlier first blocks, are ancestors already. A
// community ref is never left out: the fold covers it only through first
// blocks it counted, and an earlier block written while this writer's
// authority was being cut is not counted.
function basisRefs (loaded, writerHex) {
  const ofGroup = new Set([loaded.group, ...loaded.input.writers.map((l) => l.key)])
  const covered = new Set()
  const own = writerHex === loaded.group ? loaded.input.root : loaded.input.writers.find((l) => l.key === writerHex)
  for (const e of (own && own.entries) || []) {
    const r = e && e.record
    if (!e || !Number.isSafeInteger(e.seq) || e.seq < 1 || !r) continue
    covered.add(refId({ writer: writerHex, seq: e.seq }))
    if (r.type === 'group-key' && r.kid === null &&
      groups.validateGroupRecord(r, e.seq, { root: writerHex === loaded.group, private: true }) === null) {
      for (const b of r.basis) if (ofGroup.has(b.writer)) covered.add(refId(b))
    }
  }
  const list = Array.isArray(loaded.view.removals) ? loaded.view.removals : []
  return list.filter((r) => r && !covered.has(refId(r))).map((r) => ({ writer: r.writer, seq: r.seq }))
}

// History on admit: every epoch key the fold accepted for this node, to
// every entitled writer its recipients do not list yet. This also recovers
// an earlier delivery that failed. Planned whole first: a hand-off that
// would not fit the log (a rogue distributor opening thousands of epochs)
// writes nothing.
async function handHistory (loaded, core) {
  if (!loaded.private || loaded.secrets === null) return
  const entitled = [...entitledWriters(loaded)]
  const blocks = []
  for (const [id, { kid, key }] of loaded.secrets.held) {
    const has = loaded.secrets.recipients.get(id) || new Set()
    const entries = sealedEntries(loaded, key, kid, entitled.filter((w) => !has.has(w)))
    for (const keys of chunks(entries, groupCrypto.MAX_KEY_RECIPIENTS)) blocks.push(groups.groupKey({ kid, basis: [], keys, auth: keyAuth(loaded, core) }))
  }
  if (blocks.length === 0) return
  checkLogRoom(loaded, core, blocks)
  await appendKeyPlan(core, loaded.group, blocks)
}

// The community citation of a key block: none on the root (the creator's
// authority), the own live CW's length for a community creator or admin.
function keyAuth (loaded, core) {
  return hex(core.key) === loaded.group || !loaded.auth ? null : { writer: loaded.auth.writer, seq: loaded.auth.seq }
}

// The core a distributor writes key blocks on: its own live writer, else
// the root it created; null when it may not distribute.
async function distributorCore (loaded, identity) {
  const { ownHex } = identity
  if (!loaded.private || loaded.view.members.get(ownHex) !== 'member' || !loaded.view.admins.has(ownHex)) return null
  const live = liveOwnWriter(loaded, ownHex)
  if (live && loaded.view.writers.has(live.writer)) {
    try {
      return await ownGroupWriter(loaded, identity)
    } catch {}
  }
  if (loaded.view.creator === ownHex && loaded.view.writers.has(loaded.group) && rootHasAuthority(loaded)) {
    try {
      return await ownGroupWriter(loaded, identity, { root: true })
    } catch {}
  }
  return null
}

// A plaintext group-post, group-hide or group-meta of `writerHex` sealed
// under the fold's epoch; refused while rekey-pending.
function sealGroupRecord (loaded, writerHex, record) {
  const { view } = loaded
  const held = view.epoch === null || loaded.secrets === null ? undefined : loaded.secrets.held.get(refId(view.epoch))
  if (view.rekeyPending || held === undefined) throw new UsageError(REKEY_PENDING)
  const inner = groups.sealedInner(record, { writer: writerHex, group: loaded.group, kid: view.epoch })
  let sealed
  try {
    sealed = groupCrypto.sealRecord(inner, held.key)
  } catch {
    throw new UsageError('texto muito longo')
  }
  return groups.groupSealed({ kid: view.epoch, nonce: sealed.nonce, box: sealed.box, at: record.at })
}

// A record for this node's own writer: sealed in a private group.
function groupRecordFor (loaded, core, record) {
  return loaded.private ? sealGroupRecord(loaded, hex(core.key), record) : record
}

// Key blocks after a record that is already written: never fail the call.
async function keySideEffect (fn) {
  try {
    await fn()
  } catch {}
}

function readState (view) {
  return {
    sealed: view.sealed || 0,
    epoch: view.epoch ? { writer: view.epoch.writer, seq: view.epoch.seq } : null,
    state: view.rekeyPending ? 'rekey-pending' : 'ok'
  }
}

// A join by key records the group before any sync fetched its root. Until
// the root arrives the group is pending: NOT_FOUND to every operation that
// needs the fold, with the local entry (or null) for the few that do not.
function pendingGroup (ctx, group) {
  const err = groupNotFound()
  const key = group.toLowerCase()
  err.pending = { group: key, local: localGroups(ctx.dataDir).find((g) => g.group === key) || null }
  return err
}

function withGroup (ctx, group, fn, { secrets = false } = {}) {
  return withIdentity(ctx, async (identity) => {
    const loaded = await loadGroup(ctx, identity, group, { secrets })
    try {
      return await fn(loaded, identity)
    } finally {
      wipeSecrets(loaded)
    }
  })
}

// withGroup, with `pending` answering for a pending group instead, and
// `unfoldable` (when given) for a stored root this node never folds.
function withGroupOrPending (ctx, group, fn, pending, unfoldable = null) {
  return withIdentity(ctx, async (identity) => {
    let loaded
    try {
      loaded = await loadGroup(ctx, identity, group)
    } catch (err) {
      if (unfoldable !== null && err.unfoldable === true) return unfoldable(identity)
      if (err.pending === undefined) throw err
      return pending(err.pending, identity)
    }
    return fn(loaded, identity)
  })
}

function requirePendingLocal ({ local }) {
  if (local === null) throw groupNotFound()
  return local
}

// This device's writer of a pending group -> { core, leave } or null when
// it was never written (a crash between its creation and its header).
async function pendingWriter (store, local) {
  const core = await openGroupWriter(store, local.nonce)
  if (hex(core.key) !== local.writer || core.length === 0) return null
  return { core, leave: (await readBlocks(core)).some(recordIsLeave) }
}

const PENDING_INFO = { name: null, image: null, imageAuthor: null, join: null, role: 'pending', members: 0 }

function recordIsLeave (entry) {
  return entry.seq >= 1 && entry.record !== null && typeof entry.record === 'object' && entry.record.type === 'group-leave'
}

// This device's writer while the fold takes a new record on it (its
// liveWriters: not retired by any leave of the diary, from any device, and
// in a group not gated off by the community). Two cases the fold does not
// list still stand, so the caller answers them: a writer of a pending
// request in a community (counted, with no leave since it was written) and
// a member's writer beyond the writer cap (requireCounted refuses it).
function liveOwnWriter (loaded, ownHex) {
  const local = loaded.local
  if (!local || markedRoot(loaded, local.writer)) return null
  const log = loaded.logs.find((l) => l.key === local.writer && l.diary === ownHex)
  if (!log) return null
  const live = loaded.view.liveWriters instanceof Set ? loaded.view.liveWriters : new Set()
  if (live.has(local.writer)) return local
  if (log.entries.some(recordIsLeave)) return null
  const status = loaded.view.members.get(ownHex)
  if (status === 'member' && !loaded.view.writers.has(local.writer)) return local
  if (status === 'requested' && loaded.view.writers.has(local.writer)) {
    const last = loaded.view.lastLeave instanceof Map ? loaded.view.lastLeave.get(ownHex) : undefined
    const h = log.entries[0] && log.entries[0].record
    const r = h && h.rejoin
    // A rejoin may name the counted leave of any own device (`leaveOf`,
    // community folds), not only the diary's latest.
    const own = r && loaded.view.leaveOf instanceof Map && [...loaded.view.leaveOf.values()].some((x) => x.writer === r.writer && x.seq === r.seq) &&
      loaded.logs.some((l) => l.key === r.writer && l.diary === ownHex)
    if (!last || own || (r && r.writer === last.writer && r.seq === last.seq)) return local
  }
  return null
}

// The writer a leave goes through: a live one, or a counted one that a ban
// layer still covers (an unban missed it), so a member is never locked in.
// A group root its creator's diary marked is never this device's writer
// again: whatever it appends carries no authority and gets no keys, so a
// returning creator joins through a new writer.
function markedRoot (loaded, writer) {
  return writer === loaded.group && loaded.view.rootCut !== null && loaded.view.rootCut !== undefined
}

function leavingWriter (loaded, ownHex) {
  const live = liveOwnWriter(loaded, ownHex)
  if (live || !loaded.local || markedRoot(loaded, loaded.local.writer) || !loaded.view.writers.has(loaded.local.writer)) return live
  const log = loaded.logs.find((l) => l.key === loaded.local.writer && l.diary === ownHex)
  return log && !log.entries.some(recordIsLeave) ? loaded.local : null
}

// A writer the fold did not count (beyond the writer cap) still looks live
// when another writer keeps the diary a member, but anything it writes is
// discarded by the fold.
function requireCounted (loaded, writer) {
  if (!loaded.view.writers.has(writer)) throw new UsageError(GROUP_FULL)
}

async function localWriterHasLeave (store, local) {
  let core
  try {
    core = await openGroupWriter(store, local.nonce)
  } catch {
    return true
  }
  try {
    if (hex(core.key) !== local.writer || core.length === 0) return true
    const entries = await readBlocks(core)
    return entries.some(recordIsLeave)
  } finally {
    await core.close()
  }
}

async function writerStillWrites (store, entry) {
  let core
  try {
    core = await openGroupWriter(store, entry.nonce)
  } catch {
    return false
  }
  try {
    if (hex(core.key) !== entry.writer || core.length === 0) return false
    const entries = await readBlocks(core)
    return !entries.some(recordIsLeave)
  } finally {
    await core.close()
  }
}

// The root's secret lives in this store. A replica of someone else's root
// is not writable, so that group was only joined.
async function rootOwnedHere (store, group) {
  if (!(await replicaStored(store, group))) return false
  const core = store.get({ key: b4a.from(group, 'hex') })
  try {
    await core.ready()
    return core.writable === true
  } finally {
    await core.close()
  }
}

// The fold reports the own diary as left, a leave from another device of
// the diary included. A group that does not load is not known to be left.
async function foldSaysLeft (ctx, identity, entry) {
  try {
    if (entry.kind === 'community') {
      const c = await loadCommunity(ctx, identity, entry.group)
      return c !== null && c.view.members.get(identity.ownHex) === 'left'
    }
    return (await loadGroup(ctx, identity, entry.group)).view.members.get(identity.ownHex) === 'left'
  } catch (err) {
    // Protecting the groups.json slots from a root that is never folded: it
    // counts as left, so a full list can give its entry up.
    if (err.unfoldable === true) return true
    if (err.code === 'NOT_FOUND') return false
    throw err
  }
}

// Room in groups.json for one new group. At most MAX_GROUPS_PER_DIARY
// writers still write. A full list gives up its oldest left entry of a group
// this device merely joined. A created group's entry is never dropped: it is
// the only copy of the nonce that opens the root. An entry is left when its
// writer holds a leave or the fold says the diary left; folds are only read
// for a full list.
// `need`: the slots asked for at once (two for a community and its Geral).
async function makeGroupRoom (ctx, identity, group, need = 1) {
  const { store } = identity
  const entries = localGroups(ctx.dataDir)
  if (group !== null && entries.some((e) => e.group === group)) return
  if (entries.length + need <= groups.MAX_GROUPS_PER_DIARY) return
  const left = []
  let writing = 0
  for (const entry of entries) {
    if (await writerStillWrites(store, entry) && !(await foldSaysLeft(ctx, identity, entry))) writing++
    else left.push(entry)
  }
  if (writing + need > groups.MAX_GROUPS_PER_DIARY) throw new UsageError('limite de grupos atingido')
  const victims = new Set()
  const wanted = entries.length + need - groups.MAX_GROUPS_PER_DIARY
  for (const entry of left) {
    if (victims.size >= wanted) break
    if (entry.writer === entry.group) continue
    if (await rootOwnedHere(store, entry.group)) continue
    victims.add(entry.group)
  }
  if (victims.size < wanted) throw new UsageError('limite de grupos atingido')
  writeGroups(ctx.dataDir, entries.filter((e) => !victims.has(e.group)))
}

// buildGroup does not list the writers it counted. A probe post asks the
// same fold (rejoin binding and the writer cap) so a cut names only those,
// never past the diary's own cut on a writer (#350). A writer the diary
// froze takes no probe once its cut is at or below its length, and is named
// from the fold's frozen set, as the browser node does: a ban, admission or
// demotion that left it out would cover it from seq 0. A released writer is
// never named (countedCuts); the fold's frozen set holds it too.
function groupCuts (loaded, member, { signed = false } = {}) {
  const accepted = new Set(probePosts(loaded).map((p) => p.writer))
  const frozen = loaded.view.frozen instanceof Set ? loaded.view.frozen : new Set()
  const released = loaded.view.released instanceof Set ? loaded.view.released : new Set()
  const cuts = loaded.view.cuts instanceof Map ? loaded.view.cuts : new Map()
  return loaded.logs.filter((l) => l.diary === member && !released.has(l.key) && (accepted.has(l.key) || (frozen.has(l.key) && loaded.view.writers.has(l.key))))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, groups.MAX_GROUP_CUTS)
    .map((l) => {
      const seq = cutLength(l, signed)
      const cut = cuts.get(l.key)
      return { writer: l.key, seq: Number.isSafeInteger(cut) && cut < seq ? cut : seq }
    })
}

// A positive admission or grant covers only records written after it: the
// cut sits at the signed length, so records signed but not downloaded here
// gain nothing. The same holds for an unban, whose restrictive side is the
// higher cut: records the member signed during the ban that this device has
// not downloaded stay banned once they arrive. A withdrawal, ban or leave
// keeps the contiguous length, the restrictive side for those.
function cutLength (log, signed) {
  return signed ? Math.max(log.length, log.signed || 0) : log.length
}

// Every writer of `diary` the fold counts, at its local length (never past
// the diary's own cut on it). A leave or a grant must list them all: the
// fold withdraws an unlisted writer's records from seq 0 on a leave and
// gives it no authority on a grant. `frozen: false` leaves out the writers
// a diary cut froze (#350): a new leave or grant never names them (their
// cut already fixes them), an admission or a demotion does. A writer the
// walk released (cut 0) is never named: only its block 0, leaves and key
// blocks count, and up to 16 of them would not fit MAX_GROUP_CUTS.
function countedCuts (loaded, diary, { signed = false, frozen = true } = {}) {
  const cuts = loaded.view.cuts instanceof Map ? loaded.view.cuts : new Map()
  const still = loaded.view.frozen instanceof Set ? loaded.view.frozen : new Set()
  const released = loaded.view.released instanceof Set ? loaded.view.released : new Set()
  return loaded.logs.filter((l) => l.diary === diary && loaded.view.writers.has(l.key) && !released.has(l.key) && (frozen || !still.has(l.key)))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((l) => {
      const seq = cutLength(l, signed)
      const cut = cuts.get(l.key)
      return { writer: l.key, seq: Number.isSafeInteger(cut) && cut < seq ? cut : seq }
    })
}

// The writers `diary` binds in this group that the fold awaits (the live,
// frozen and released writers of its slot walk, group.js slotWalk: a
// released one may hold a leave; a bound root of the creator always among
// them) and that this node does not hold. Null when the diary itself is
// not held.
function unheldCountedWriters (loaded, diary) {
  const joins = loaded.input.joins.get(diary)
  if (!joins) return null
  const marks = loaded.input.marks instanceof Map ? loaded.input.marks.get(diary) : undefined
  const walk = groups.slotWalk(joins, marks, loaded.group)
  const counted = [...walk.live, ...walk.frozen, ...walk.released]
  if (diary === loaded.view.creator && walk.rootSlot) counted.unshift(loaded.group)
  const held = new Set(loaded.logs.map((l) => l.key))
  // A private group: a writer the diary unbound (a boxless writer replaced
  // by group.join) is refused by seeders and sync, so it is never held and
  // must not block the admit. Public groups keep the rule for every writer.
  const unbound = new Set()
  if (loaded.private) {
    const last = new Map()
    for (const j of joins) if (!last.has(j.writer) || j.seq > last.get(j.writer).seq) last.set(j.writer, j)
    for (const [w, j] of last) if (!j.on) unbound.add(w)
  }
  return counted.filter((w) => !held.has(w) && !unbound.has(w))
}

// The off join and the cut that retire this device's writer of the group
// when a join replaces it (#350): retired by a leave, or naming a CW the
// gate retired, it would keep its live slot in the diary's walk for good.
// The cut sits at the length this device holds (retiredWriterCut), so every
// record it wrote keeps counting, and goes before the new writer's join.
// `own`: the own diary's entries. `leaving`: a community join appends a
// leave to it first (ownRejoinLeave), so the cut planned before anything is
// written sits past that leave, as the one written after it does.
// A writer the walk still has live gets the cut even when a mark is already
// there (written while the walk had no room to freeze or release it), so
// the walk can take it now; never above the lowest mark on it.
function retireLocalWriter (loaded, own, { leaving = false } = {}) {
  const local = loaded.local
  const group = loaded.group
  if (!local || local.writer === group) return []
  const joins = groups.groupJoinHistory(own, group)
  const marks = groups.groupCutHistory(own, group)
  if (!groups.slotWalk(joins, marks, group).live.has(local.writer)) return []
  const held = loaded.input.writers.find((l) => l.key === local.writer)
  let entries = held ? held.entries : null
  if (leaving && Array.isArray(entries)) entries = [...entries, { seq: entries.reduce((n, e) => Math.max(n, e.seq + 1), 0), record: null }]
  const cut = groups.retiredWriterCut(entries)
  if (cut === null) return []
  const out = []
  const last = joins.filter((j) => j.writer === local.writer).pop()
  if (last && last.on) out.push({ kind: 'join', writer: local.writer, on: false })
  out.push({ kind: 'cut', writer: local.writer, cut: lowestCut(marks, local.writer, cut) })
  return out
}

// `cut`, or the lowest mark `marks` (groupCutHistory items) hold on `writer`
// when that is lower.
function lowestCut (marks, writer, cut) {
  let low = cut
  for (const m of marks) if (m.writer === writer && Number.isSafeInteger(m.cut) && m.cut < low) low = m.cut
  return low
}

async function ownGroupWriter (loaded, identity, { root = false } = {}) {
  const { local } = loaded
  if (root) {
    const writer = identity.store.get({ key: b4a.from(loaded.group, 'hex'), valueEncoding: 'json' })
    await writer.ready()
    if (!writer.writable || loaded.view.creator !== identity.ownHex) throw groupPermission()
    return writer
  }
  if (!local) throw groupPermission()
  const writer = await openGroupWriter(identity.store, local.nonce)
  if (hex(writer.key) !== local.writer || !loaded.logs.some((l) => l.key === local.writer && l.diary === identity.ownHex)) throw groupPermission()
  return writer
}

// `community`: the core is a community core (its root or a CW).
function appendGroupRecord (core, group, record, priv = false, community = false) {
  return appendRecord(core, record, { validator: (r, seq) => groups.validateGroupRecord(r, seq, { root: hex(core.key) === group, private: priv, community }) })
}

// The parent checks every group write makes first (rpc.md 5.39). A
// standalone root has no parent to check.
function requireParent (loaded) {
  if (groups.isStandaloneHeader(loaded.header)) return
  if (loaded.view.orphan) throw new UsageError('grupo sem comunidade')
  if (loaded.view.community === null) throw new UsageError('aguarde a sincronização da comunidade')
}

// This device's live CW core in the group's community, or null.
async function openOwnCw (identity, cw) {
  if (cw === null) return null
  const core = await openGroupWriter(identity.store, cw.nonce)
  return hex(core.key) === cw.writer ? core : null
}

// Authority of this device inside G itself: the fold's authorityWriters
// lists its writer (the creator's live root, or a G grant on at the
// writer's next position). Community admins also show in `admins` but act
// only through their CW (protocol, "Community-authority actions"). An
// admin's writer beyond the writer cap passes here so requireCounted
// refuses it for the cap.
function holdsGroupAuthority (loaded, ownHex) {
  const { view, local } = loaded
  if (!local) return false
  if (view.authorityWriters instanceof Set && view.authorityWriters.has(local.writer)) return true
  return view.members.get(ownHex) === 'member' && view.admins.has(ownHex) && !view.writers.has(local.writer)
}

// This device acts by community authority in G: its live CW is in the
// parent's authorityWriters.
function communityActs (loaded) {
  const cview = loaded.view.community
  return loaded.cw !== null && cview !== null && cview.authorityWriters instanceof Set && cview.authorityWriters.has(loaded.cw.writer)
}

// A writer beyond the writer cap is not counted, so the fold may hold no
// state for the diary at all: that is never reported as 'member'.
function groupJoinState (view, ownHex, writer) {
  const state = view.members.get(ownHex)
  if (state === 'requested' || state === 'left') return { state }
  if (!view.writers.has(writer)) throw new UsageError(GROUP_FULL)
  return { state: 'member' }
}

// The cap keeps MAX_GROUP_WRITERS - 1 writers besides the root.
function groupWritersFull (view, group) {
  let n = 0
  for (const key of view.writers) if (key !== group) n++
  return n >= groups.MAX_GROUP_WRITERS - 1
}

// rpc.md 5.36: a community group is made only by the community's creator,
// on the device that holds C's root (owner decision; admins moderate). The
// header names C and the root as its CW, and the group-create in C's root
// lists it in the catalogue. A crash between the group root and the create
// leaves an orphan root nobody lists. Without `community` the group is
// standalone (protocol section 10): any member makes one, its header names
// neither a community nor a member, and no community record is written.
async function groupCreate (ctx, { name, join, visibility = 'public', community }) {
  return withIdentity(ctx, async (identity) => {
    const { store, diary, ownHex } = identity
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (visibility !== 'public' && visibility !== 'private') throw new UsageError('visibilidade inválida')
    await refuseOffDevice(ctx, identity)
    const standalone = community === undefined
    let c = null
    let C = null
    if (!standalone) {
      c = await loadCommunity(ctx, identity, community)
      if (c === null) throw new UsageError('aguarde a sincronização da comunidade')
      C = c.group
      if (c.view.creator !== ownHex) throw new UsageError('só quem criou a comunidade cria grupos')
      requireRootAuthority(c)
      if (!c.local || c.local.writer !== C) throw new UsageError('crie pelo aparelho que criou a comunidade')
      // The root must still act (the creator left C: no live root).
      requireCommunityAdmin(c)
      if (c.view.created.size >= groups.MAX_GROUPS_PER_COMMUNITY) throw new UsageError('a comunidade chegou ao limite de grupos')
    }
    const parent = standalone ? { community: null, member: null } : { community: C, member: c.cw.writer }
    const priv = visibility === 'private'
    let box = null
    let key = null
    try {
      let record
      let meta = null
      if (priv) {
        box = storeLib.ensureBoxKeyPair(ctx.dataDir)
        record = buildRecord(() => groups.groupHeader({ diary: ownHex, ...parent, visibility, join: 'approval', name: null, box: hex(box.publicKey) }))
        // The name is validated before anything is written.
        meta = buildRecord(() => groups.groupMeta({ name, join: 'approval' }))
      } else {
        record = buildRecord(() => groups.groupHeader({ diary: ownHex, ...parent, name, join }))
      }
      await makeGroupRoom(ctx, identity, null)
      const nonce = hex(randomBytes(16))
      const writer = await openGroupWriter(store, nonce)
      const group = hex(writer.key)
      await appendGroupRecord(writer, group, record)
      if (priv) {
        // Epoch 1 to the root box, then the title sealed under it.
        key = groupCrypto.newEpochKey()
        const kid = { writer: group, seq: writer.length }
        const sealed = b4a.toString(groupCrypto.sealEpochKey(key, group, kid, box.publicKey), 'base64')
        await appendKeyBlocks(writer, group, null, [], [{ writer: group, sealed }], hex(groupCrypto.keyCommit(key, group, kid)))
        const inner = groups.sealedInner(meta, { writer: group, group, kid })
        const env = groupCrypto.sealRecord(inner, key)
        await appendGroupRecord(writer, group, groups.groupSealed({ kid, nonce: env.nonce, box: env.box, at: meta.at }), true)
      }
      // The nonce is the only way back to this root. Record it before the
      // diary join so a crash cannot bind a root this device cannot write.
      writeGroups(ctx.dataDir, [...localGroups(ctx.dataDir), { group, writer: group, nonce }])
      await appendRecord(diary, groupJoinRecord({ group, writer: group, on: true }))
      if (standalone) return { group }
      // c.cw is C's root here (checked above).
      const root = await openOwnCw(identity, c.cw)
      if (root === null) throw communityPermission()
      await appendGroupRecord(root, C, groups.groupCreateRecord({ group, seen: c.view.last }), false, true)
      return { group }
    } finally {
      if (key !== null) groupCrypto.wipe(key)
      if (box !== null) groupCrypto.wipe(box.secretKey)
    }
  })
}

// The checks that need the fold (ban, membership, rejoin) wait for the
// root: the next sync fetches it and the fold then decides the state.
// `member`: the own CW the writer header names (null for a CW itself);
// `kind`: the local entry's kind ('community' for a CW).
async function pendingJoin (ctx, { group, local }, identity, member = null, kind = undefined) {
  const { diary, store, ownHex } = identity
  if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
  await refuseOffDevice(ctx, identity)
  const own = local === null ? null : await pendingWriter(store, local)
  if (own !== null && own.leave) throw new UsageError('o grupo ainda não chegou: entre de novo depois da sincronização')
  let writerKey = own === null ? null : local.writer
  // A reused CW's first on-join signs its header's rejoin, as ensureJoin
  // does: without it the fold takes the CW as generation 0.
  const rejoin = writerKey !== null && kind === 'community' ? await localHeaderRejoin(store, local) : null
  if (writerKey === null) {
    await makeGroupRoom(ctx, identity, group)
    const nonce = hex(randomBytes(16))
    const writer = await openGroupWriter(store, nonce)
    writerKey = hex(writer.key)
    await appendGroupRecord(writer, group, buildRecord(() => groups.writerHeader({ group, diary: ownHex, member, rejoin: null })))
    writeGroups(ctx.dataDir, [...localGroups(ctx.dataDir).filter((g) => g.group !== group), { group, writer: writerKey, nonce, kind }])
  }
  const joins = groups.groupJoinHistory(await readAll(diary), group)
  if (!joins.some((j) => j.writer === writerKey && j.on)) {
    await appendRecord(diary, groupJoinRecord({ group, writer: writerKey, on: true, ...(rejoin ? { rejoin } : {}) }))
    await noteDeviceWriter(ctx, diary, group, writerKey)
  }
  return { state: 'pending' }
}

// The leave a new writer names: the fold's causally latest counted leave of
// the diary (another device's included), or null.
function foldRejoin (view, ownHex) {
  const r = view.lastLeave instanceof Map ? view.lastLeave.get(ownHex) : undefined
  return r ? { writer: r.writer, seq: r.seq } : null
}

// The leave a new CW of a rejoin names (owner decision, cycle 10): a device
// that comes back names the leave of a device of its own, so a leave a
// stolen sibling appends never becomes the boundary of this device's
// history. Its local CW's counted leave (`leaveOf`); else, when that CW is
// bound, counted and holds no leave, one it writes (and the diary confirms)
// there first; else the first leave the diary confirmed (cycle 13); else the
// diary's latest leave. A failure after the extra leave surfaces like any
// other write of the join.
async function ownRejoinLeave (ctx, identity, c, C) {
  const { ownHex } = identity
  const leaveOfIn = (view) => view.leaveOf instanceof Map ? view.leaveOf : new Map()
  // Only a leave of the diary's latest set: an older one would make the new
  // CW a past generation.
  const current = (view, w) => {
    const sets = view.leaveSetOf instanceof Map ? view.leaveSetOf : new Map()
    const last = view.lastLeave instanceof Map ? view.lastLeave.get(ownHex) : undefined
    return last !== undefined && sets.has(w) && sets.get(w) === sets.get(last.writer)
  }
  const local = c.local
  const ref = (r) => ({ writer: r.writer, seq: r.seq })
  if (local && leaveOfIn(c.view).has(local.writer) && current(c.view, local.writer)) return { c, rejoin: ref(leaveOfIn(c.view).get(local.writer)) }
  if (await rejoinLeaveDue(identity, c, C)) {
    const writer = await ownGroupWriter(c, identity)
    const seen = foldRejoin(c.view, ownHex)
    // Every counted own CW held here, as any leave of the diary: the fold
    // withdraws an unlisted one from seq 0. Never C's root: a creator back
    // after a forged leave keeps its powers (cycle 14).
    const cuts = countedCuts(c, ownHex, { frozen: false }).filter((x) => x.writer !== C)
    const record = buildRecord(() => groups.groupLeave({ seen, cuts }))
    const seq = await appendCommunityRecord(writer, C, record)
    // The diary confirms it, as for any honest leave.
    await confirmLeave(identity, C, hex(writer.key), seq, record)
    await appendRecord(identity.diary, groupJoinRecord({ group: C, writer: local.writer, on: false }))
    c = await loadCommunity(ctx, identity, C)
    const mine = leaveOfIn(c.view).get(local.writer)
    if (mine && current(c.view, local.writer)) return { c, rejoin: ref(mine) }
  }
  // A new device: the first leave of the latest set this diary confirmed
  // (turned its writer off), never a later one a stolen device forged.
  const confirmed = c.view.confirmedLeaveOf instanceof Map ? c.view.confirmedLeaveOf.get(ownHex) : undefined
  if (confirmed) return { c, rejoin: ref(confirmed) }
  return { c, rejoin: foldRejoin(c.view, ownHex) }
}

// Whether ownRejoinLeave appends a leave to the own CW: bound by the own
// diary, still counted, and holding no leave of its own.
async function rejoinLeaveDue (identity, c, C) {
  const local = c.local
  if (!local || local.writer === C) return false
  if (!c.logs.some((l) => l.key === local.writer && l.diary === identity.ownHex)) return false
  return c.view.writers.has(local.writer) && !(await localWriterHasLeave(identity.store, local))
}

// The local writer exists but no diary join binds it yet.
function unboundLocal (loaded) {
  return !!loaded.local && loaded.local.writer !== loaded.group && !loaded.logs.some((l) => l.key === loaded.local.writer)
}

// A join of a loaded group through the own CW `cw` (its key).
async function joinLoaded (ctx, identity, loaded, cw) {
  const { diary, store, ownHex } = identity
  const group = loaded.group
  if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
  await refuseOffDevice(ctx, identity)
  // bans, not members: a diary banned before it had a writer is not listed.
  if (loaded.view.bans.has(ownHex)) throw groupPermission()
  // A blocked own diary binds none of its writers in the fold.
  if (!loaded.diaryEntries.has(ownHex)) throw groupPermission()
  // A writer made before the private root arrived (a join by key) has no
  // box, so the fold never counts it, and one whose box is not this
  // device's key can open nothing: its binding goes and a new writer with
  // this device's box takes its place.
  const boxStale = loaded.private && !!loaded.local && loaded.local.writer !== group && writerBox(loaded, loaded.local.writer) !== ownBoxPublic(ctx)
  // An own writer the fold does not count whose header names another member
  // than this join (a hint the arriving root contradicted) never counts
  // either: it goes the same way, or the diary, a member through another
  // device, would answer GROUP_FULL for ever. A counted writer is kept.
  const memberStale = !boxStale && !!loaded.local && loaded.local.writer !== group && !loaded.view.writers.has(loaded.local.writer) && writerNamesOther(loaded, loaded.local.writer, cw)
  // The off join keeps its slot in the slot walk: a cut before the new join
  // gives it back (#350). Both are written only once the room check passed.
  const replace = []
  if (boxStale || memberStale) {
    const own = await readAll(diary)
    const last = groups.groupJoinHistory(own, group).filter((j) => j.writer === loaded.local.writer).pop()
    if (last && last.on) replace.push({ kind: 'join', writer: loaded.local.writer, on: false })
    const held = loaded.input.writers.find((l) => l.key === loaded.local.writer)
    // Only a box-stale writer is cut at 0 when boxless; a member-stale one
    // keeps every record it holds (retiredWriterCut).
    const cut = boxStale ? groups.replacedWriterCut(held ? held.entries : null) : groups.retiredWriterCut(held ? held.entries : null)
    const marked = groups.groupCutHistory(own, group).some((m) => m.writer === loaded.local.writer && m.cut <= cut)
    if (last && cut !== null && !marked) replace.push({ kind: 'cut', writer: loaded.local.writer, cut })
  }
  // A writer the fold no longer takes (retired by a leave of any device, or
  // naming a CW the gate retired) is replaced by a new one naming the live
  // CW; the old one stays bound, so its earlier posts stay readable.
  const stale = boxStale || memberStale
  const live = stale ? null : liveOwnWriter(loaded, ownHex)
  if (live) {
    await ownGroupWriter(loaded, identity)
    return groupJoinState(loaded.view, ownHex, live.writer)
  }
  const left = loaded.view.members.get(ownHex) === 'left'
  let writerKey = null
  // Only a writer never bound (a crash before its diary join) is reused: a
  // bound one the fold does not take as live is retired for good.
  if (!stale && !left && unboundLocal(loaded) && !(await localWriterHasLeave(store, loaded.local))) writerKey = loaded.local.writer
  if (writerKey === null) {
    if (groupWritersFull(loaded.view, group)) throw new UsageError(GROUP_FULL)
    const own = await readAll(diary)
    if (!stale) replace.push(...retireLocalWriter(loaded, own))
    // The diary's own slot walk, after the off join and the cut above: a
    // new writer it would not count live never counts.
    if (!groups.walkHasRoom(groups.groupJoinHistory(own, group), groups.groupCutHistory(own, group), group, replace)) throw new UsageError(GROUP_FULL)
    // Before the off join and the cut, as communityJoin does.
    await makeGroupRoom(ctx, identity, group)
  }
  for (const e of replace) {
    if (e.kind === 'join') await appendRecord(diary, groupJoinRecord({ group, writer: e.writer, on: false }))
    else await appendRecord(diary, groupCutRecord({ group, writer: e.writer, cut: e.cut }))
  }
  if (writerKey === null) {
    const rejoin = foldRejoin(loaded.view, ownHex)
    const box = loaded.private ? ownBoxPublic(ctx) : null
    const nonce = hex(randomBytes(16))
    const writer = await openGroupWriter(store, nonce)
    writerKey = hex(writer.key)
    await appendGroupRecord(writer, group, buildRecord(() => groups.writerHeader({ group, diary: ownHex, member: cw, rejoin, box })))
    writeGroups(ctx.dataDir, [...localGroups(ctx.dataDir).filter((g) => g.group !== group), { group, writer: writerKey, nonce }])
  }
  await appendRecord(diary, groupJoinRecord({ group, writer: writerKey, on: true }))
  await noteDeviceWriter(ctx, diary, group, writerKey)
  const next = await loadGroup(ctx, identity, group)
  return groupJoinState(next.view, ownHex, writerKey)
}

// rpc.md 5.37: joining a community group needs a live CW in its community;
// `community` names it for a root not held yet. A standalone group is
// joined directly, its writer naming member = G; `standalone: true` says so
// for a root not held yet. A hint the held header contradicts is refused
// before anything is written; one an unheld root contradicts later only
// leaves a writer the fold never counts.
async function groupJoin (ctx, { group, community, standalone }) {
  const hint = typeof community === 'string' ? community.toLowerCase() : null
  const alone = standalone === true
  return withGroupOrPending(ctx, group, async (loaded, identity) => {
    if (identity.diary.length === 0) throw new Error(GENESIS_REQUIRED)
    await refuseOffDevice(ctx, identity)
    if (alone && community !== undefined) throw new UsageError('parâmetro inválido: standalone')
    if (groups.isStandaloneHeader(loaded.header)) {
      if (community !== undefined) throw new UsageError('parâmetro inválido: community')
      return joinLoaded(ctx, identity, loaded, loaded.group)
    }
    if (alone) throw new UsageError('parâmetro inválido: standalone')
    if (hint !== null && hint !== loaded.header.community) throw new UsageError('o grupo não é dessa comunidade')
    requireParent(loaded)
    if (loaded.cw === null) throw new UsageError('entre na comunidade primeiro')
    return joinLoaded(ctx, identity, loaded, loaded.cw.writer)
  }, async (pending, identity) => {
    if (identity.diary.length === 0) throw new Error(GENESIS_REQUIRED)
    await refuseOffDevice(ctx, identity)
    if (alone && community !== undefined) throw new UsageError('parâmetro inválido: standalone')
    if (alone) return pendingJoin(ctx, pending, identity, pending.group)
    if (hint === null) throw new UsageError('informe a comunidade do grupo')
    const c = await loadCommunity(ctx, identity, hint)
    if (c === null) throw new UsageError('aguarde a sincronização da comunidade')
    if (c.cw === null) throw new UsageError('entre na comunidade primeiro')
    return pendingJoin(ctx, pending, identity, c.cw.writer)
  })
}

async function groupLeave (ctx, { group }) {
  return withGroupOrPending(ctx, group, async (loaded, identity) => {
    // A ban outlives any leave in the fold (status 'banned' wins over
    // 'left'), so a banned leave would report a state that never takes
    // effect. The fold applies a leave whatever the ban layer says of the
    // writers, so a ban that lingers for a writer an unban missed must not
    // lock the member in.
    if (loaded.view.members.get(identity.ownHex) === 'banned') throw groupPermission()
    // Already left in the fold, through any device: nothing to write.
    if (loaded.view.members.get(identity.ownHex) === 'left') return { state: 'left' }
    const own = leavingWriter(loaded, identity.ownHex)
    if (!own) throw new UsageError('nada a alterar')
    requireCounted(loaded, own.writer)
    // The creator's bound root keeps the cut rule: a leave that does not list
    // it would withdraw every root record from seq 0, so the creator leaves
    // only from a device whose cuts list the root.
    const cuts = countedCuts(loaded, identity.ownHex, { frozen: false })
    const rootBound = (loaded.input.joins.get(identity.ownHex) || []).some((j) => j.on && j.writer === group)
    if (loaded.view.creator === identity.ownHex && rootBound && !cuts.some((c) => c.writer === group)) {
      throw new UsageError('saia pelo aparelho que criou o grupo')
    }
    const writer = await ownGroupWriter(loaded, identity)
    // seen orders the leave after everything this device folded, a rejoin of
    // another device of the diary included.
    await appendGroupRecord(writer, group, buildRecord(() => groups.groupLeave({ seen: loaded.view.last, cuts })))
    await appendRecord(identity.diary, groupJoinRecord({ group, writer: hex(writer.key), on: false }))
    return { state: 'left' }
  }, async (pending, identity) => {
    const local = requirePendingLocal(pending)
    const own = await pendingWriter(identity.store, local)
    if (own === null || own.leave) throw new UsageError('nada a alterar')
    // Without the root the fold is unknown, and a leave withdraws every
    // writer it does not list from seq 0: protecting the posts of the own
    // diary's other writers (another device, the creator's root), a pending
    // leave only goes when this device's writer is the only one bound.
    const joins = groups.groupJoinHistory(await readAll(identity.diary), pending.group)
    if (joins.some((j) => j.on && j.writer !== local.writer)) throw new UsageError('aguarde a sincronização do grupo para sair')
    await appendGroupRecord(own.core, pending.group, buildRecord(() => groups.groupLeave({ seen: null, cuts: [{ writer: local.writer, seq: own.core.length }] })))
    await appendRecord(identity.diary, groupJoinRecord({ group: pending.group, writer: local.writer, on: false }))
    return { state: 'left' }
  }, async (identity) => {
    // A root this node never folds keeps no slot: its entry goes. A created
    // group's entry is the only copy of the root nonce and stays.
    const key = group.toLowerCase()
    const entries = localGroups(ctx.dataDir)
    const entry = entries.find((g) => g.group === key)
    if (!entry || entry.writer === entry.group || entry.kind === 'community') throw groupNotFound()
    // Seeders stop counting the writer against the diary only after a leave
    // and a diary group-join off.
    let core = null
    try {
      core = await openGroupWriter(identity.store, entry.nonce)
      if (hex(core.key) === entry.writer && core.length > 0 && !(await readBlocks(core)).some(recordIsLeave)) {
        await appendGroupRecord(core, key, buildRecord(() => groups.groupLeave({ seen: null, cuts: [{ writer: entry.writer, seq: core.length }] })))
      }
    } finally {
      if (core !== null) await core.close()
    }
    const joins = groups.groupJoinHistory(await readAll(identity.diary), key).filter((j) => j.writer === entry.writer)
    if (joins.length > 0 && joins[joins.length - 1].on) await appendRecord(identity.diary, groupJoinRecord({ group: key, writer: entry.writer, on: false }))
    writeGroups(ctx.dataDir, entries.filter((g) => g.group !== key))
    return { state: 'left' }
  })
}

async function groupPost (ctx, { group, text, replyTo = null, fwd = 0, card = null }) {
  if (card && card.image !== null) throw new UsageError(MEDIA_WEB_ONLY)
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    const own = liveOwnWriter(loaded, identity.ownHex)
    if (!own || loaded.view.members.get(identity.ownHex) !== 'member') throw groupPermission()
    requireCounted(loaded, own.writer)
    const writer = await ownGroupWriter(loaded, identity)
    const record = buildRecord(() => groups.groupPost({ text, replyTo, fwd, card, seen: loaded.view.last }))
    return { seq: await appendGroupRecord(writer, group, groupRecordFor(loaded, writer, record), loaded.private) }
  }, { secrets: true })
}

function requireGroupAdmin (loaded, ownHex, root = false) {
  if (loaded.view.members.get(ownHex) !== 'member' || !loaded.view.admins.has(ownHex) || (root && loaded.view.creator !== ownHex)) throw groupPermission()
  // A root whose authority ended (its creator's diary marked it) writes
  // nothing the fold would count: refused rather than a silent success.
  if (root && !rootHasAuthority(loaded)) throw groupPermission()
}

// Whether the fold takes a `group: G` demotion through this creator's CW
// now: only from C's creator, once its diary marked G's root (a root void
// for a gap in that history alone gives none).
function gDemoteCounts (loaded, ownHex) {
  const C = loaded.view.community
  const marks = loaded.input.marks instanceof Map ? loaded.input.marks.get(ownHex) || [] : []
  return C !== null && C !== undefined && C.creator === ownHex &&
    marks.some((m) => m !== null && typeof m === 'object' && m.writer === loaded.group && Number.isSafeInteger(m.cut))
}

// A root its creator's diary marked (`group-cut`, written when it left C):
// whatever it appends now carries no authority.
function rootHasAuthority (loaded) {
  return loaded.view.rootCut === null || loaded.view.rootCut === undefined
}

// After a removal or an entitling record in a private group: a removal
// rotates, the rest hands the held epochs on (history on admit). The record
// stands on its own: a failure leaves the group rekey-pending (group.rekey
// retries) or a writer without history (the next admit, grant or
// group.rekey hands it).
function privateSideEffect (ctx, identity, group, removal, core = null) {
  return keySideEffect(() => withLoaded(ctx, identity, group, async (next) => {
    const writer = core !== null ? core : await distributorCore(next, identity)
    if (writer === null) return
    if (removal) await rotateEpoch(next, writer)
    else await handHistory(next, writer)
  }))
}

function groupModerate (ctx, type, { group, member, on }) {
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    const { ownHex } = identity
    // Charter records go through the root. Admit and ban need a writer that
    // still writes; a leave, including another device's, ends it. Without
    // authority in G, a creator or admin of the community admits and bans
    // through its CW (rpc.md 5.45).
    const viaGroup = type === 'groupAdmin' || (liveOwnWriter(loaded, ownHex) !== null && holdsGroupAuthority(loaded, ownHex))
    // A creator whose G root lost authority (back after leaving C) can only
    // demote, through its live CW (owner decision, cycle 16).
    const rootGone = type === 'groupAdmin' && !rootHasAuthority(loaded)
    if (rootGone && (on || loaded.view.creator !== ownHex || loaded.cw === null)) throw groupPermission()
    if (rootGone && !gDemoteCounts(loaded, ownHex)) throw new UsageError(DEMOTE_PENDING)
    if (viaGroup) {
      if (type !== 'groupAdmin' && !liveOwnWriter(loaded, ownHex)) throw groupPermission()
      requireGroupAdmin(loaded, ownHex, type === 'groupAdmin' && !rootGone)
    } else if (!communityActs(loaded)) {
      throw groupPermission()
    }
    if (member === loaded.view.creator || (type !== 'groupAdmin' && loaded.view.admins.has(member))) throw groupPermission()
    if (viaGroup && type !== 'groupAdmin') requireCounted(loaded, loaded.local.writer)
    // Protecting the member from an admit that misses a counted writer not
    // held here: the fold admits only the writers an admit lists, so that
    // writer would stay hidden behind an admission that looks complete. An
    // admit again is allowed: it lists the writers the last one missed.
    if (type === 'groupAdmit' && on === true) {
      const unheld = unheldCountedWriters(loaded, member)
      if (unheld === null || unheld.length > 0) throw new UsageError('aguarde a sincronização do grupo para admitir')
    }
    // A grant names the promoted diary's writers at their local lengths, so
    // only records written after it gain authority.
    const cuts = type === 'groupAdmin' && on
      ? countedCuts(loaded, member, { signed: true, frozen: false })
      : groupCuts(loaded, member, { signed: (type === 'groupAdmit' && on === true) || (type === 'groupBan' && !on) })
    if (cuts.length > groups.MAX_GROUP_CUTS) throw new UsageError(GROUP_FULL)
    let lifts = null
    if (type === 'groupBan' && !on) {
      // bans, not members: a diary banned before it joined, whose writer is
      // not held here, or with a counted writer an earlier unban did not
      // list, is still banned and liftable through the same latest ban.
      lifts = loaded.view.bans.get(member) || null
      if (lifts === null) throw new UsageError('nada a alterar')
    }
    let writer = null
    if (rootGone) {
      const cw = await openOwnCw(identity, loaded.cw)
      if (cw === null) throw groupPermission()
      await appendGroupRecord(cw, loaded.header.community, buildRecord(() => groups.communityDemote({ group, member, cuts, seen: loaded.view.last })), false, true)
    } else if (viaGroup) {
      writer = await ownGroupWriter(loaded, identity, { root: type === 'groupAdmin' })
      await appendGroupRecord(writer, group, buildRecord(() => groups[type]({ member, on, cuts, lifts, seen: loaded.view.last })))
    } else {
      const cw = await openOwnCw(identity, loaded.cw)
      if (cw === null) throw groupPermission()
      const make = type === 'groupAdmit' ? groups.communityAdmit : groups.communityBan
      await appendGroupRecord(cw, loaded.header.community, buildRecord(() => make({ group, member, on, cuts, lifts, seen: loaded.view.last })), false, true)
    }
    if (loaded.private) await privateSideEffect(ctx, identity, group, type === 'groupBan' ? on : !on, writer)
    return { ok: true }
  })
}

// rpc.md 5.61: a new epoch from an authorized distributor, after handing
// the held epochs to entitled writers that miss them.
async function groupRekey (ctx, { group }) {
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    if (!loaded.private) throw new UsageError('grupo público não usa chave')
    const core = await distributorCore(loaded, identity)
    if (core === null) throw groupPermission()
    await keySideEffect(() => handHistory(loaded, core))
    const epoch = await rotateEpoch(loaded, core)
    return { group: loaded.group, epoch: { writer: epoch.writer, seq: epoch.seq } }
  }, { secrets: true })
}

// ---- periodic rotation (docs/protocol.md "Rotation", ./group-rekey.js):
// the session runs the check, this node writes it. ----

// The policy's decision for `loaded` (with secrets) on distributor core
// `core`. jitter(group, epoch) -> [0, 1), fixed per epoch by the caller.
function periodicDecision (loaded, core, now, jitter) {
  const { view } = loaded
  const facts = rekeyPolicy.epochFacts({ logs: [loaded.input.root, ...loaded.input.writers], counted: view.writers, root: loaded.group, epoch: view.epoch, cuts: view.cuts })
  const mine = loaded.secrets === null ? new Set() : loaded.secrets.mine
  const entitled = entitledWriters(loaded)
  return rekeyPolicy.rekeyDue({
    rekeyPending: view.rekeyPending,
    epoch: view.epoch,
    ...facts,
    entitled: entitled.size,
    cutUnknown: rekeyPolicy.cutUnknownEntitled({ cutUnknown: view.cutUnknown, writers: loaded.input.writers, entitled }),
    ownEpoch: view.epoch !== null && mine.has(view.epoch.writer),
    now,
    jitter: view.epoch === null ? 0 : jitter(loaded.group, view.epoch),
    log: { length: core.length, bytes: core.byteLength, maxBlocks: loaded.limits.maxLogBlocks, maxBytes: loaded.limits.maxLogBytes }
  })
}

// The periodic check of this node's private groups (`groups`, or every
// local group): each group ready(group) allows is listed in `checked`
// whatever the outcome; where this node distributes and the epoch is due,
// it rotates by group.rekey's path (the history, then rotateEpoch).
// -> { checked, rotated, failed: [{ group, message }], next, public } (next:
// the earliest moment, ms, a group not due yet becomes due, or null; public:
// the checked groups that are public, which never need a check). As
// group.rekey on this node, a failed history hand-off does not stop the
// rotation (keySideEffect). Best
// effort: a failure is reported, never retried here, and a rotation is
// written whole or not at all.
async function periodicRekey (ctx, { groups: wanted = null, now = Date.now(), ready = () => true, jitter = () => 0 } = {}) {
  const out = { checked: [], rotated: [], failed: [], next: null, public: [] }
  const local = localGroups(ctx.dataDir).filter((g) => g.kind !== 'community').map((g) => g.group)
  const keys = wanted === null
    ? local
    : wanted.filter((g) => typeof g === 'string' && local.includes(g.toLowerCase())).map((g) => g.toLowerCase())
  for (const group of new Set(keys)) {
    if (!ready(group)) continue
    out.checked.push(group)
    try {
      await withGroup(ctx, group, async (loaded, identity) => {
        if (!loaded.private) {
          out.public.push(group)
          return
        }
        if (!groups.isStandaloneHeader(loaded.header) && (loaded.view.orphan || loaded.view.community === null)) return
        // A disconnected device hands no key on (rpc.md 5.152); a failed
        // read of its state throws, so nothing rotates then either.
        if (await deviceIsOff(ctx, identity)) return
        const core = await distributorCore(loaded, identity)
        if (core === null) return
        const d = periodicDecision(loaded, core, now, jitter)
        if (!d.due) {
          if (d.at !== null && (out.next === null || d.at < out.next)) out.next = d.at
          return
        }
        await keySideEffect(() => handHistory(loaded, core))
        await rotateEpoch(loaded, core)
        out.rotated.push(group)
      }, { secrets: true })
    } catch (err) {
      out.failed.push({ group, message: err && typeof err.message === 'string' ? err.message : String(err) })
    }
  }
  return out
}

function groupAdmit (ctx, params) {
  return groupModerate(ctx, 'groupAdmit', params)
}

function groupBan (ctx, params) {
  return groupModerate(ctx, 'groupBan', params)
}

function groupAdmin (ctx, params) {
  return groupModerate(ctx, 'groupAdmin', params)
}

// The author keeps the right to hide their own posts after leaving: the
// fold takes an author hide from any bound writer of the author's diary, so
// it goes to this device's bound writer even when that writer has left.
// Hiding anyone else's post needs an acting admin and a live writer.
async function groupHide (ctx, { group, target, on }) {
  return withGroup(ctx, group, async (loaded, identity) => {
    const { ownHex } = identity
    requireParent(loaded)
    if (target === null || typeof target !== 'object') throw groupPermission()
    const writerHex = target.writer === undefined || target.writer === null ? '' : String(target.writer).toLowerCase()
    const log = loaded.logs.find((l) => l.key === writerHex)
    let allowed
    if (log !== undefined && log.diary === ownHex) {
      allowed = liveOwnWriter(loaded, ownHex) !== null ||
        (!!loaded.local && loaded.logs.some((l) => l.key === loaded.local.writer && l.diary === ownHex))
    } else {
      allowed = liveOwnWriter(loaded, ownHex) !== null && holdsGroupAuthority(loaded, ownHex)
      // Without authority in G, a community creator or admin hides through
      // its CW; the hide names the post only, so it travels in the clear.
      if (!allowed && communityActs(loaded)) {
        const cw = await openOwnCw(identity, loaded.cw)
        if (cw === null) throw groupPermission()
        await appendGroupRecord(cw, loaded.header.community, buildRecord(() => groups.communityHide({ group, target, on, seen: loaded.view.last })), false, true)
        return { ok: true }
      }
    }
    if (!allowed) throw groupPermission()
    requireCounted(loaded, loaded.local.writer)
    const writer = await ownGroupWriter(loaded, identity)
    const record = buildRecord(() => groups.groupHide({ target, on, seen: loaded.view.last }))
    await appendGroupRecord(writer, group, groupRecordFor(loaded, writer, record), loaded.private)
    return { ok: true }
  }, { secrets: true })
}

// A visible post of the fold at `target`, or USAGE: hidden posts and posts
// of blocked diaries take no reactions and list no reactors.
function visiblePost (loaded, target) {
  const post = loaded.view.posts.find((p) => p.writer === target.writer && p.seq === target.seq)
  if (post === undefined || post.hidden || !loaded.profiles.has(post.diary)) throw new UsageError('mensagem não encontrada')
  return post
}

// Whether re-sending `emoji` for `diary` would change nothing. The fold
// cuts the list at GROUP_REACTIONS_MAX emojis, so a full list may hide the
// caller's reaction: only a list with room proves there is none.
function sameReaction (post, diary, emoji) {
  const list = Array.isArray(post.reactions) ? post.reactions : []
  const r = list.find((x) => x.by.includes(diary))
  if (r !== undefined) return r.emoji === emoji
  return emoji === '' && list.length < GROUP_REACTIONS_MAX
}

// group.read's compact summary: never the `by` lists, whose size the page
// maximum does not cover (docs/rpc.md section 2).
function reactionSummary (post, ownHex) {
  if (!Array.isArray(post.reactions) || post.reactions.length === 0) return {}
  return { reactions: post.reactions.map((r) => ({ emoji: r.emoji, count: r.count, mine: r.by.includes(ownHex) })) }
}

// Who may post may react (docs/rpc.md 5.117): a current member with a live
// writer, on any visible post. Re-sending the reaction the fold already
// counts writes nothing.
async function groupReact (ctx, { group, target, emoji }) {
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    const own = liveOwnWriter(loaded, identity.ownHex)
    if (!own || loaded.view.members.get(identity.ownHex) !== 'member') throw groupPermission()
    const post = visiblePost(loaded, target)
    if (sameReaction(post, identity.ownHex, emoji)) return { ok: true }
    requireCounted(loaded, own.writer)
    const writer = await ownGroupWriter(loaded, identity)
    const record = buildRecord(() => groups.groupReact({ target, emoji, seen: loaded.view.last }))
    await appendGroupRecord(writer, group, groupRecordFor(loaded, writer, record), loaded.private)
    return { ok: true }
  }, { secrets: true })
}

async function groupReactors (ctx, { group, target }) {
  return withGroup(ctx, group, async (loaded) => {
    const post = visiblePost(loaded, target)
    const reactions = Array.isArray(post.reactions) ? post.reactions : []
    return { reactions: reactions.map((r) => ({ emoji: r.emoji, count: r.count, by: r.by.slice(0, GROUP_REACTORS_MAX) })) }
  })
}

async function groupMeta (ctx, { group, name, join }) {
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    requireGroupAdmin(loaded, identity.ownHex, true)
    if (name === undefined && join === undefined) throw new UsageError('nada a alterar')
    // A private group is always approval: a sealed meta with another join
    // is skipped by every reader.
    if (loaded.private && join !== undefined && join !== 'approval') throw new UsageError('grupo privado exige aprovação')
    const writer = await ownGroupWriter(loaded, identity, { root: true })
    const record = buildRecord(() => groups.groupMeta({ name: name === undefined ? loaded.view.name : name, join: join === undefined ? loaded.view.join : join, seen: loaded.view.last }))
    await appendGroupRecord(writer, group, groupRecordFor(loaded, writer, record), loaded.private)
    return { ok: true }
  }, { secrets: true })
}

// rpc.md 5.174: root only, as group.meta; sealed in a private group. There
// a null about may hide a sealed description this node cannot open yet, so
// a clear is always written.
async function groupAbout (ctx, { group, about }) {
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    requireGroupAdmin(loaded, identity.ownHex, true)
    if ((loaded.view.about ?? null) === about && !(loaded.private && about === null)) return { ok: true }
    const writer = await ownGroupWriter(loaded, identity, { root: true })
    const record = buildRecord(() => groups.groupAbout({ about, seen: loaded.view.last, sealed: loaded.private }))
    await appendGroupRecord(writer, group, groupRecordFor(loaded, writer, record), loaded.private)
    return { ok: true }
  }, { secrets: true })
}

// rpc.md 5.71: the flag travels in the clear even in a private group, so a
// member who cannot open the epoch still knows whether it may invite. The
// group's creator or admin writes on its live writer (as admit and ban do),
// and a community creator or admin without a writer in G through its CW.
async function groupInvitePolicy (ctx, { group, members }, { affected = null } = {}) {
  return withGroup(ctx, group, async (loaded, identity) => {
    requireParent(loaded)
    if (loaded.view.memberInvite === members) throw new UsageError('nada a alterar')
    const { ownHex } = identity
    const make = () => groups.groupInvites({ on: members, seen: loaded.view.last })
    // The live writer, as admit and ban use: after a leave and rejoin the
    // fold counts the creator only on its rejoin writer, never the old root.
    if (liveOwnWriter(loaded, ownHex) !== null && holdsGroupAuthority(loaded, ownHex)) {
      requireGroupAdmin(loaded, ownHex)
      requireCounted(loaded, loaded.local.writer)
      const writer = await ownGroupWriter(loaded, identity)
      await appendGroupRecord(writer, group, buildRecord(make), loaded.private)
      noteAffected(affected, [group])
    } else if (communityActs(loaded)) {
      const cw = await openOwnCw(identity, loaded.cw)
      if (cw === null) throw groupPermission()
      const C = loaded.header.community
      await appendGroupRecord(cw, C, buildRecord(() => groups.communityInvites({ group, on: members, seen: loaded.view.last })), false, true)
      noteAffected(affected, [group, C])
    } else {
      throw groupPermission()
    }
    return { ok: true }
  })
}

// The posts older than `before`, in causal order. With the cursor post still
// in the fold, every post before it in the causal order, even if `at`
// differs. Without it (its diary was blocked between pages), each post whose
// order key (at, writer, seq) is below the cursor's, checked one by one in
// causal order: causal and key order can differ, so a count of such posts
// would not be a position in the causal array.
function groupOlder (posts, before) {
  if (before === null || before === undefined) return posts
  const i = posts.findIndex((p) => p.writer === before.writer && p.seq === before.seq)
  if (i >= 0) return posts.slice(0, i)
  const k = groups.orderKey(before.at, before.writer, before.seq)
  return posts.filter((p) => groups.compareOrder(groups.orderKey(p.at, p.writer, p.seq), k) < 0)
}

// One page of the fold's posts, newest first, as `ownHex` reads them.
function readFold (loaded, ownHex, { limit, before }) {
  const posts = groupOlder(loaded.view.posts.filter((p) => loaded.profiles.has(p.diary)), before)
  const start = Math.max(0, posts.length - limit)
  // A hidden post shows neither its text nor its media: a private item
  // carries its key, which must not reach the reader of a hidden post.
  // The fold's forum keys stay out (as the web node's page): `topic`
  // carries an uncapped voter list and a hidden root's poll, and the
  // unmarked page keeps its bytes. So does `event` (Eventos): its RSVP
  // lists are uncapped too.
  const items = posts.slice(start).reverse().map(({ media, reactions, topic, thread, event, ...p }) => ({
    ...p,
    ...reactionSummary({ reactions }, ownHex),
    text: p.hidden ? '' : p.text,
    media: !p.hidden && Array.isArray(media) ? media.map((d) => ({ ...d })) : null,
    card: p.hidden || !p.card ? null : copyLinkCard(p.card, (d) => ({ ...d })),
    ...loaded.profiles.get(p.diary)
  }))
  const last = items[items.length - 1]
  return {
    items,
    next: start > 0 && last ? { at: last.at, writer: last.writer, seq: last.seq } : null,
    hidden: items.filter((p) => p.hidden).length,
    incomplete: loaded.view.incomplete,
    ...readState(loaded.view)
  }
}

async function groupRead (ctx, { group, limit = 30, before = null }) {
  return withGroupOrPending(ctx, group, async (loaded, { ownHex }) => {
    const page = readFold(loaded, ownHex, { limit, before })
    // Newest page only, over the full readable list.
    if (before === null || before === undefined) {
      const posts = loaded.view.posts.filter((p) => loaded.profiles.has(p.diary))
      const mark = readSeenMarks(ctx.dataDir).filter((m) => m.group === group.toLowerCase()).pop() || null
      page.firstUnread = firstListedUnread(posts, mark, ownHex)
    }
    return page
  }, (pending) => {
    requirePendingLocal(pending)
    return { items: [], next: null, hidden: 0, incomplete: true, sealed: 0, epoch: null, state: 'ok' }
  })
}

// ---- a page's private groups (docs/rpc.md 5.114) ----

// Folds `group` as page `page` with the page's group box pair `box` (a
// copy the caller hands over, wiped here whatever happens): fn(loaded,
// pageHex). The epoch keys the fold opens stay on `loaded` for fn only,
// never in a file and never with this device's own groups.
async function withPageGroup (ctx, { group, page, box }, fn) {
  try {
    return await withIdentity(ctx, async (identity) => {
      const pageHex = page.toLowerCase()
      const loaded = await loadGroup(ctx, { ...identity, page: pageHex }, group, { secrets: true, as: { page: pageHex, box } })
      try {
        return await fn(loaded, pageHex)
      } finally {
        wipeSecrets(loaded)
      }
    })
  } finally {
    groupCrypto.wipe(box.secretKey)
  }
}

// The page's writer a sealed post goes in: counted live by the fold, of the
// page's diary and under the page's group box.
function pageLiveWriter (loaded, pageHex) {
  const { view } = loaded
  if (loaded.secrets === null || view.members.get(pageHex) !== 'member' || !(view.liveWriters instanceof Set)) return null
  for (const key of [...loaded.secrets.mine].sort()) {
    if (view.liveWriters.has(key) && view.writers.has(key)) return key
  }
  return null
}

// No epoch key opened here for the fold's epoch: a seal would fail.
function pageEpochMissing (loaded) {
  const { view } = loaded
  return view.rekeyPending || view.epoch === null || loaded.secrets === null || !loaded.secrets.held.has(refId(view.epoch))
}

// 'rekey-pending' also when no epoch held covers the page's live writer.
function pageKeyState (loaded, pageHex) {
  if (!loaded.private) return 'ok'
  if (loaded.view.rekeyPending) return 'rekey-pending'
  return pageLiveWriter(loaded, pageHex) !== null && pageEpochMissing(loaded) ? 'rekey-pending' : 'ok'
}

// group.read with `page` -> group.read's shape plus `role`, the page's,
// and `visibility`. A root not held here is NOT_FOUND (the next sync run
// pages the roots of the held pages' diaries).
async function pageGroupRead (ctx, { group, page, box, limit = 30, before = null }) {
  return withPageGroup(ctx, { group, page, box }, (loaded, pageHex) => ({
    ...readFold(loaded, pageHex, { limit, before }),
    state: pageKeyState(loaded, pageHex),
    role: groupRole(loaded.view, pageHex),
    // From the root header this fold verified, never from the service.
    visibility: loaded.private ? 'private' : 'public'
  }))
}

// group.read with `page` while this device holds no secrets for the page:
// the visibility of the stored root header (it needs no key), and nothing
// else. NOT_FOUND when the root is blocked, not held or never folds.
async function pageGroupNoKey (ctx, { group }) {
  if (typeof group !== 'string' || !HEX64.test(group)) throw groupNotFound()
  const key = group.toLowerCase()
  return withIdentity(ctx, async ({ store, association }) => {
    if (enforcedBlocklist(ctx.dataDir, association).blocked.has(key)) throw groupNotFound()
    if (!(await replicaStored(store, key))) throw groupNotFound()
    const root = store.get({ key: b4a.from(key, 'hex'), writable: false, active: false })
    let header = null
    try {
      await root.ready()
      if (root.fork === 0 && root.contiguousLength > 0) header = decodeBlock(await root.get(0, { wait: false, raw: true }))
    } finally {
      await root.close()
    }
    if (header === null || groups.validateGroupHeader(header) !== null || header.kind !== 'group') throw groupNotFound()
    return {
      items: [],
      next: null,
      hidden: 0,
      incomplete: false,
      sealed: 0,
      epoch: null,
      state: 'no-key',
      role: null,
      visibility: header.visibility === 'private' ? 'private' : 'public'
    }
  })
}

// group.seal: a group-post sealed under the epoch the fold holds eligible
// for the page's live writer -> { kid, nonce, box, at, writer, seq } (seq:
// that writer core's length here), for the owner or an admin to send as
// 'group-seal'. Writes nothing.
async function pageGroupSeal (ctx, { group, page, box, text, replyTo = null, fwd = 0 }) {
  return withPageGroup(ctx, { group, page, box }, (loaded, pageHex) => {
    if (!loaded.private) throw new UsageError('grupo público não usa chave')
    const writer = pageLiveWriter(loaded, pageHex)
    if (writer === null) {
      if (loaded.view.rekeyPending) throw new UsageError(REKEY_PENDING)
      throw groupPermission()
    }
    const record = buildRecord(() => groups.groupPost({ text, replyTo, fwd, seen: loaded.view.last, sealed: true }))
    const sealed = sealGroupRecord(loaded, writer, record)
    const log = loaded.logs.find((l) => l.key === writer) || loaded.input.writers.find((l) => l.key === writer)
    return {
      kid: { writer: sealed.kid.writer, seq: sealed.kid.seq },
      nonce: sealed.nonce,
      box: sealed.box,
      at: sealed.at,
      writer,
      seq: log.signed
    }
  })
}

// The roots `pages` are in, from each stored page diary's live group-join
// records: what a sync run pages for the pages held here. A page not stored
// here, or not admitted, adds nothing.
async function pageGroupRoots (ctx, pages) {
  return withIdentity(ctx, async ({ store, association }) => {
    const { blocked, revokedIssuers } = enforcedBlocklist(ctx.dataDir, association)
    return storedPageRoots(store, pages, { association, blocked, revokedIssuers })
  })
}

async function groupList (ctx, { offset = 0, limit = 30 } = {}) {
  return withIdentity(ctx, async (identity) => {
    // A blocked group (enforcing a group block) loads as NOT_FOUND, so it is
    // left out of the list and of `total`.
    const list = []
    for (const group of new Set(localGroups(ctx.dataDir).filter((g) => g.kind !== 'community').map((g) => g.group))) {
      try {
        const loaded = await loadGroup(ctx, identity, group)
        // An orphan (its community does not list it) is left out.
        if (loaded.view.orphan) continue
        list.push({ ...groupSummary(group, loaded.view, identity.ownHex), community: loaded.header.community })
      } catch (err) {
        if (err.code !== 'NOT_FOUND') throw err
        if (err.pending && err.pending.local !== null) list.push({ group, ...PENDING_INFO, community: null })
      }
    }
    return { groups: list.slice(offset, offset + limit), total: list.length }
  })
}

async function groupInfo (ctx, { group }) {
  return withGroupOrPending(ctx, group, async ({ view, header }, { ownHex }) => ({
    ...groupSummary(group, view, ownHex),
    about: groupAboutInfo(view),
    creator: view.creator,
    state: view.members.get(ownHex) || 'left',
    community: header.community,
    orphan: view.orphan === true,
    visibility: view.visibility === 'private' ? 'private' : 'public',
    memberInvite: view.memberInvite === true
  }), (pending) => {
    requirePendingLocal(pending)
    return { group: pending.group, ...PENDING_INFO, about: null, creator: null, state: 'pending', community: null, orphan: false, visibility: 'public', memberInvite: false }
  })
}

// Header times of the diary's bound writers, oldest first.
function writerHeaderTimes (loaded, member) {
  const times = []
  for (const log of loaded.logs) {
    if (log.diary !== member) continue
    const header = log.entries[0] && log.entries[0].record
    if (header && typeof header.at === 'string') times.push(header.at)
  }
  times.sort()
  return times
}

async function groupMembers (ctx, { group, offset = 0, limit = 100 }) {
  return withGroup(ctx, group, async (loaded) => {
    const members = [...loaded.view.members].filter(([key, state]) => loaded.profiles.has(key) && (state === 'member' || state === 'banned'))
    return {
      members: members.slice(offset, offset + limit).map(([member, state]) => ({
        member,
        ...loaded.profiles.get(member),
        admin: loaded.view.admins.has(member),
        banned: state === 'banned',
        joinedAt: writerHeaderTimes(loaded, member)[0] || null
      })),
      total: members.length
    }
  })
}

async function groupRequests (ctx, { group, offset = 0, limit = 100 }) {
  return withGroup(ctx, group, async (loaded, { ownHex }) => {
    requireGroupAdmin(loaded, ownHex)
    return {
      requests: loaded.view.requests.slice(offset, offset + limit).map((member) => {
        const times = writerHeaderTimes(loaded, member)
        return {
          member,
          ...loaded.profiles.get(member),
          // Newest header: a rejoin is a new request.
          at: times.length > 0 ? times[times.length - 1] : null
        }
      }),
      total: loaded.view.requests.length
    }
  })
}

// ---- communities (docs/protocol.md, "Communities contain groups") ----

const COMMUNITY_FULL = 'limite da comunidade atingido'
// A creator back in C whose demotion through its CW the fold would ignore
// (its leave is not confirmed yet): refused rather than a silent success.
const DEMOTE_PENDING = 'sem permissão: a saída anterior ainda não foi confirmada'
const GERAL_STAYS = 'o grupo Geral só sai com a comunidade'
const CREATE_FILE = 'community-create.json'
const LEAVE_FILE = 'community-leave.json'
const PENDING_COMMUNITY = { name: null, about: null, image: null, imageAuthor: null, join: null, creator: null, role: 'pending', state: 'pending', members: 0, admins: 0, groups: [], general: null, incomplete: true, leavePending: false, repair: false, dropped: [], memberInvite: false }

function communityNotFound () {
  const err = new Error('comunidade não encontrada')
  err.code = 'NOT_FOUND'
  return err
}

function communityPermission () {
  return new UsageError('sem permissão na comunidade')
}

// withGroup for a community: `pending` (when given) answers while the root
// is not held, else the call waits for the sync.
function withCommunity (ctx, community, fn, pending = null) {
  return withIdentity(ctx, async (identity) => {
    const c = await loadCommunity(ctx, identity, community)
    if (c === null) {
      if (pending !== null) return pending(community.toLowerCase(), identity)
      throw new UsageError('aguarde a sincronização da comunidade')
    }
    return fn(c, identity)
  })
}

function appendCommunityRecord (core, community, record) {
  return appendGroupRecord(core, community, record, false, true)
}

// The groups of community `key` in this device's local list (their headers
// name it); `affected` (a Set or null) receives them with the community.
async function localGroupsOf (ctx, identity, key) {
  const out = []
  for (const g of new Set(localGroups(ctx.dataDir).filter((e) => e.kind !== 'community').map((e) => e.group))) {
    try {
      const loaded = await loadGroup(ctx, identity, g)
      if (loaded.header.community === key) out.push(loaded)
    } catch (err) {
      if (err.code !== 'NOT_FOUND') throw err
    }
  }
  return out
}

function noteAffected (affected, keys) {
  if (affected === null) return
  for (const k of keys) affected.add(k)
}

// A community write that ends or grants key power: every held private group
// of C in which this node distributes rotates (`removal`) or hands its held
// epochs on, best effort after the community write.
async function communityKeyEffects (ctx, identity, held, removal) {
  for (const loaded of held) {
    if (loaded.private) await privateSideEffect(ctx, identity, loaded.group, removal)
  }
}

// ---- community.create (rpc.md 5.57) ----
//
// Two cores, the community root and Geral, written in steps a crash can
// interrupt. The keys are fixed before anything is written and kept in
// data/community-create.json, so the next community.create or
// community.info finishes the same community instead of making another.

function createFile (dataDir) {
  return path.join(dataDir, CREATE_FILE)
}

function readCreateResume (dataDir) {
  let data
  try {
    data = storeLib.readJson(createFile(dataDir), null)
  } catch {
    return null
  }
  if (data === null || typeof data !== 'object' || data.v !== 1) return null
  for (const k of ['community', 'group']) if (typeof data[k] !== 'string' || !/^[0-9a-f]{64}$/.test(data[k])) return null
  for (const k of ['communityNonce', 'groupNonce']) if (typeof data[k] !== 'string' || !/^[0-9a-f]{32}$/.test(data[k])) return null
  return data
}

function removeCreateResume (dataDir) {
  fs.rmSync(createFile(dataDir), { force: true })
}

// ---- the creator's own leave note ----
//
// When C's creator appends its C leave, data/community-leave.json keeps
// which block it wrote ({ community, writer, seq, hash } per community)
// until the diary confirms it. A later community.leave confirms only that
// block: a leave that reached the own CW by replication (anyone holding a
// copy of the CW key) is never confirmed by this device.

function leaveFile (dataDir) {
  return path.join(dataDir, LEAVE_FILE)
}

function readLeaveNotes (dataDir) {
  let data
  try {
    data = storeLib.readJson(leaveFile(dataDir), null)
  } catch {
    return []
  }
  if (data === null || typeof data !== 'object' || data.v !== 2 || !Array.isArray(data.notes)) return []
  return data.notes.filter(validLeaveNote)
}

// { community, writer, seq, digest, roots: [{ group, cut }] }: the C leave
// this creator device appends at `seq` on its CW `writer` (its leaveDigest),
// and the length of each group root of C it held at leave time.
function validLeaveNote (n) {
  return n !== null && typeof n === 'object' && HEX64.test(n.community) && HEX64.test(n.writer) &&
    typeof n.digest === 'string' && HEX64.test(n.digest) && Number.isSafeInteger(n.seq) && n.seq >= 1 &&
    Array.isArray(n.roots) && n.roots.every((r) => r !== null && typeof r === 'object' && HEX64.test(r.group) && Number.isSafeInteger(r.cut) && r.cut >= 1)
}

function writeLeaveNotes (dataDir, notes) {
  if (notes.length === 0) fs.rmSync(leaveFile(dataDir), { force: true })
  else storeLib.writeJsonAtomic(leaveFile(dataDir), { v: 2, notes }, 0o600)
}

function leaveNote (dataDir, C) {
  return readLeaveNotes(dataDir).find((n) => n.community === C) || null
}

function setLeaveNote (dataDir, note) {
  writeLeaveNotes(dataDir, [...readLeaveNotes(dataDir).filter((n) => n.community !== note.community), note])
}

function clearLeaveNote (dataDir, C) {
  const notes = readLeaveNotes(dataDir)
  if (notes.some((n) => n.community === C)) writeLeaveNotes(dataDir, notes.filter((n) => n.community !== C))
}

// Whether the block at `seq` of `core` is the group-leave of `digest`.
// The block itself, not the contiguous prefix: a forced leave of the
// creator lands past a held-back tail of its own root.
async function leaveAtMatches (core, seq, digest) {
  if (core.fork !== 0 || seq >= core.length || !(await core.has(seq))) return false
  let entry = null
  try {
    entry = { seq, record: decodeBlock(await core.get(seq, { wait: false, raw: true })) }
  } catch {}
  return entry !== null && recordIsLeave(entry) && groups.leaveDigest(entry.record) === digest
}

// Whether the own CW still holds, at the note's seq, the exact group-leave
// this device wrote. A forked CW never matches (the fold drops it too).
async function noteMatches (store, local, note) {
  if (note === null || note.writer !== local.writer) return false
  let core
  try {
    core = await openGroupWriter(store, local.nonce)
  } catch {
    return false
  }
  try {
    if (hex(core.key) !== local.writer) return false
    return await leaveAtMatches(core, note.seq, note.digest)
  } catch {
    return false
  } finally {
    await core.close()
  }
}

// The diary's group-confirm naming the community leave this call appended:
// the fold trusts a leave only through it, never through an off join.
function confirmLeave (identity, C, writer, seq, record) {
  const digest = groups.leaveDigest(record)
  if (digest === null) throw new Error('registro inválido: group-leave')
  return appendRecord(identity.diary, buildRecord(() => groupConfirmRecord({ group: C, writer, seq, digest })))
}

// Whether the diary already confirms the leave at `seq` on `writer`.
async function leaveConfirmed (identity, C, writer, seq, digest) {
  return groups.groupConfirmHistory(await readAll(identity.diary), C).some((e) => e.writer === writer && e.seq === seq && e.digest === digest)
}

function addLocalEntry (dataDir, entry) {
  const entries = localGroups(dataDir)
  if (!entries.some((e) => e.group === entry.group)) writeGroups(dataDir, [...entries, entry])
}

async function ensureJoin (diary, group, writer, rejoin = null) {
  const joins = groups.groupJoinHistory(await readAll(diary), group).filter((j) => j.writer === writer)
  if (joins.length === 0 || !joins[joins.length - 1].on) await appendRecord(diary, groupJoinRecord({ group, writer, on: true, ...(rejoin ? { rejoin } : {}) }))
}

// The rejoin the header of the own CW `local` names, or null.
async function localHeaderRejoin (store, local) {
  const core = await openGroupWriter(store, local.nonce)
  try {
    if (hex(core.key) !== local.writer || core.length === 0) return null
    const first = (await readBlocks(core))[0]
    const r = first && first.record !== null && typeof first.record === 'object' ? first.record.rejoin : null
    return r !== null && typeof r === 'object' ? { writer: r.writer, seq: r.seq } : null
  } finally {
    await core.close()
  }
}

// Steps 4 to 9 of community.create, each skipped when already done.
async function finishCommunityCreate (ctx, identity, rec) {
  const { store, diary, ownHex } = identity
  const C = rec.community
  const G = rec.group
  const root = await openGroupWriter(store, rec.communityNonce)
  const geral = await openGroupWriter(store, rec.groupNonce)
  if (hex(root.key) !== C || hex(geral.key) !== G) throw new Error('registro de criação de comunidade inválido')
  if (root.length === 0) {
    await appendCommunityRecord(root, C, buildRecord(() => groups.groupHeader({ kind: 'community', diary: ownHex, join: rec.join, name: rec.name, at: rec.at })))
  }
  // The nonce is the only way back to the root: recorded before the diary
  // binds it, as for a group.
  addLocalEntry(ctx.dataDir, { group: C, writer: C, nonce: rec.communityNonce, kind: 'community' })
  await ensureJoin(diary, C, C)
  if (geral.length === 0) {
    await appendGroupRecord(geral, G, buildRecord(() => groups.groupHeader({ kind: 'group', diary: ownHex, community: C, member: C, join: 'open', name: 'Geral', at: rec.at })))
  }
  addLocalEntry(ctx.dataDir, { group: G, writer: G, nonce: rec.groupNonce })
  await ensureJoin(diary, G, G)
  const entries = await readBlocks(root)
  if (!entries.some((e) => e.seq >= 1 && e.record && e.record.type === 'group-create' && e.record.group === G)) {
    await appendCommunityRecord(root, C, groups.groupCreateRecord({ group: G, seen: null }))
  }
  removeCreateResume(ctx.dataDir)
  return { community: C, group: G }
}

async function communityCreate (ctx, { name, join }, { affected = null } = {}) {
  return withIdentity(ctx, async (identity) => {
    const { store, diary, ownHex } = identity
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    await refuseOffDevice(ctx, identity)
    const pending = readCreateResume(ctx.dataDir)
    if (pending !== null) {
      // Started (the root has its header) or asked again the same way: the
      // same community. Otherwise the record of a create that wrote nothing
      // gives way.
      const root = await openGroupWriter(store, pending.communityNonce)
      if (root.length > 0 || (pending.name === name && pending.join === join)) {
        const done = await finishCommunityCreate(ctx, identity, pending)
        noteAffected(affected, [done.community, done.group])
        return done
      }
      removeCreateResume(ctx.dataDir)
    }
    buildRecord(() => groups.groupHeader({ kind: 'community', diary: ownHex, join, name }))
    await makeGroupRoom(ctx, identity, null, 2)
    const communityNonce = hex(randomBytes(16))
    const groupNonce = hex(randomBytes(16))
    const root = await openGroupWriter(store, communityNonce)
    const geral = await openGroupWriter(store, groupNonce)
    const rec = { v: 1, community: hex(root.key), communityNonce, group: hex(geral.key), groupNonce, name, join, at: nowIso() }
    storeLib.writeJsonAtomic(createFile(ctx.dataDir), rec, 0o600)
    const done = await finishCommunityCreate(ctx, identity, rec)
    noteAffected(affected, [done.community, done.group])
    return done
  })
}

// ---- membership ----

// The Geral step of community.join: a writer in Geral through the own CW
// when the caller has none that still writes. Geral full, or refusing the
// caller, leaves `group: null`; the community join stands. C's catalogue
// cannot see the header of the root it names: a held Geral whose header
// does not name C is treated as absent, and a pending one is checked again
// once its root arrives (its writer names the CW, which the fold of any
// other parent, or of none, never counts).
async function joinGeral (ctx, identity, c) {
  const G = c.view.general
  const own = liveOwnWriter(c, identity.ownHex)
  if (G === null || own === null) return null
  try {
    let loaded
    try {
      loaded = await loadGroup(ctx, identity, G)
    } catch (err) {
      if (err.pending === undefined) throw err
      await pendingJoin(ctx, err.pending, identity, own.writer)
      return G
    }
    if (loaded.header.community !== c.group) return null
    // A writer that still writes answers without a new one (joinLoaded).
    await joinLoaded(ctx, identity, loaded, own.writer)
    return G
  } catch (err) {
    if (err.code === 'USAGE' || err.code === 'NOT_FOUND') return null
    throw err
  }
}

// rpc.md 5.63.
async function communityJoin (ctx, { community }, { affected = null } = {}) {
  return withIdentity(ctx, async (identity) => {
    const { diary, store, ownHex } = identity
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    await refuseOffDevice(ctx, identity)
    let c = await loadCommunity(ctx, identity, community)
    const C = community.toLowerCase()
    if (c === null) {
      await pendingJoin(ctx, { group: C, local: communityEntry(ctx.dataDir, C) || null }, identity, null, 'community')
      noteAffected(affected, [C])
      return { state: 'pending', group: null }
    }
    // bans, not members: a diary banned before it had a writer is not listed.
    if (c.view.bans.has(ownHex)) throw communityPermission()
    if (!c.diaryEntries.has(ownHex)) throw communityPermission()
    // The creator's own leave this device noted but did not finish is
    // finished first: once the entry moves to a new CW it never can be,
    // and the root would keep its authority. A failure joins nothing.
    if (await leavePending(ctx, identity, c)) {
      await finishCreatorLeave(ctx, identity, c)
      c = await loadCommunity(ctx, identity, C)
      if (c === null) throw new UsageError('aguarde a sincronização da comunidade')
    }
    let writerKey = null
    const live = liveOwnWriter(c, ownHex)
    if (live) {
      writerKey = live.writer
    } else {
      const left = c.view.members.get(ownHex) === 'left'
      // Only a CW never bound (a crash before its diary join) is reused: a
      // bound CW the fold does not take as live (a leave of this or another
      // device of the diary ended it) is retired for good.
      let rejoin = null
      if (!left && unboundLocal(c) && !(await localWriterHasLeave(store, c.local))) {
        writerKey = c.local.writer
        rejoin = await localHeaderRejoin(store, c.local)
      }
      if (writerKey === null) {
        if (groupWritersFull(c.view, C)) throw new UsageError(COMMUNITY_FULL)
        // The own diary's slot walk, not the CWs held: a frozen or released
        // CW frees its slot, and one never counted holds none (#350). The
        // CW this join replaces is retired as in a group join: its off join
        // and its cut count in the check, before anything is written.
        const own = await readAll(diary)
        const planned = retireLocalWriter(c, own, { leaving: await rejoinLeaveDue(identity, c, C) })
        if (!groups.walkHasRoom(groups.groupJoinHistory(own, C), groups.groupCutHistory(own, C), C, planned)) throw new UsageError(COMMUNITY_FULL)
        // A held Geral whose header does not name C takes no slot: joinGeral
        // writes nothing there.
        const general = await heldGeneral(ctx, identity, c)
        const need = 1 + (general !== null && !localGroups(ctx.dataDir).some((e) => e.group === general) ? 1 : 0)
        await makeGroupRoom(ctx, identity, null, need)
        const named = await ownRejoinLeave(ctx, identity, c, C)
        c = named.c
        rejoin = named.rejoin
        // The cut goes after the leave ownRejoinLeave may have appended, so
        // that leave counts below it too, and before the new CW's join.
        const now = await readAll(diary)
        const retire = retireLocalWriter(c, now)
        if (!groups.walkHasRoom(groups.groupJoinHistory(now, C), groups.groupCutHistory(now, C), C, retire)) throw new UsageError(COMMUNITY_FULL)
        for (const e of retire) {
          if (e.kind === 'join') await appendRecord(diary, groupJoinRecord({ group: C, writer: e.writer, on: false }))
          else await appendRecord(diary, groupCutRecord({ group: C, writer: e.writer, cut: e.cut }))
        }
        const nonce = hex(randomBytes(16))
        const writer = await openGroupWriter(store, nonce)
        writerKey = hex(writer.key)
        await appendCommunityRecord(writer, C, buildRecord(() => groups.writerHeader({ group: C, diary: ownHex, member: null, rejoin })))
        writeGroups(ctx.dataDir, [...localGroups(ctx.dataDir).filter((g) => g.group !== C), { group: C, writer: writerKey, nonce, kind: 'community' }])
      }
      // The first on-join signs the header's rejoin: without it the fold
      // takes the CW as generation 0, retired by any earlier leave.
      await ensureJoin(diary, C, writerKey, rejoin)
      await noteDeviceWriter(ctx, diary, C, writerKey)
      c = await loadCommunity(ctx, identity, C)
    }
    // A root this node cannot bind (its creator's diary not held or not
    // admitted here) holds nobody yet: the next sync decides.
    if (c.view.creator === null) return { state: 'pending', group: null }
    const status = c.view.members.get(ownHex)
    if (status !== 'requested' && status !== 'left' && !c.view.writers.has(writerKey)) throw new UsageError(COMMUNITY_FULL)
    const state = status === 'requested' || status === 'left' ? status : 'member'
    const group = state === 'left' ? null : await joinGeral(ctx, identity, c)
    noteAffected(affected, group === null ? [C] : [C, group])
    return { state, group }
  })
}

// The group roots of C's catalogue the own diary bound (an on join with the
// root as writer: a copy of the C root key can name any group in the
// catalogue, never forge that), each held here at its length now: the cuts
// the creator's leave note records. A bound root held forked, or whose
// header is not a group of C created by this diary (a C root key copy can
// list a group of another community), is skipped; a bound root not held
// (or holding nothing) is `missing`: the creator waits for the sync, or
// leaves it unmarked with `force`. Once the fold bounds C's root by a
// confirmed creator leave (a finite `creatorConfirmSeq`), a root left
// unmarked stays unmarked: the fold ignores any later mark. A confirm that
// bounds nothing (a leave on another CW) never stops the marks.
async function catalogueRoots (identity, c) {
  const { store, ownHex } = identity
  const keys = c.view.created instanceof Map ? [...c.view.created.keys()] : c.view.groups
  const entries = await readAll(identity.diary)
  const confirmedBefore = Number.isFinite(c.view.creatorConfirmSeq)
  const roots = []
  let missing = 0
  for (const group of keys) {
    if (!groups.groupJoinHistory(entries, group).some((j) => j.on && j.writer === group)) continue
    if (confirmedBefore && !groups.groupCutHistory(entries, group).some((m) => m.writer === group)) continue
    if (!(await replicaStored(store, group))) {
      missing++
      continue
    }
    const core = store.get({ key: b4a.from(group, 'hex'), writable: false, active: false })
    try {
      await core.ready()
      if (core.fork !== 0) continue
      if (core.contiguousLength === 0) {
        missing++
        continue
      }
      let h = null
      try {
        h = decodeBlock(await core.get(0, { wait: false, raw: true }))
      } catch {}
      if (groups.validateGroupHeader(h) !== null || h.kind !== 'group' || h.community !== c.group || h.diary !== ownHex) continue
      roots.push({ group, cut: core.contiguousLength })
    } finally {
      await core.close()
    }
  }
  return { roots, missing }
}

// The creator's diary marks how far each group root of C went, at the cuts
// its leave note recorded (never at a length the root reached later):
// `missingOnly` skips a root this diary already marked. Every root is tried
// and the first failure is thrown after the rest. `ctx.onMark(group)`, when
// given, runs before each append (a test seam to simulate a failure).
async function markRoots (ctx, identity, roots, missingOnly) {
  const entries = missingOnly ? await readAll(identity.diary) : null
  let failed = null
  for (const { group, cut } of roots) {
    if (missingOnly && groups.groupCutHistory(entries, group).some((m) => m.writer === group)) continue
    try {
      if (typeof ctx.onMark === 'function') await ctx.onMark(group)
      await appendRecord(identity.diary, groupCutRecord({ group, writer: group, cut }))
    } catch (err) {
      if (failed === null) failed = err
    }
  }
  if (failed !== null) throw failed
}

// Whether the diary still has the own CW `local` turned on in C.
async function cwStillOn (identity, C, local) {
  const joins = groups.groupJoinHistory(await readAll(identity.diary), C).filter((j) => j.writer === local.writer)
  return joins.length > 0 && joins[joins.length - 1].on
}

// A creator out of C whose own CW holds the C leave this device noted
// while its diary has not finished it yet: writes the missing root marks
// at the noted cuts, the group-confirm of exactly that leave unless
// present, then the off join. -> whether it wrote anything.
async function finishCreatorLeave (ctx, identity, c) {
  const { ownHex, store } = identity
  const local = c.local
  if (c.view.creator !== ownHex || !local) return false
  if (!(await cwStillOn(identity, c.group, local))) return false
  const note = leaveNote(ctx.dataDir, c.group)
  if (!(await noteMatches(store, local, note))) return false
  await markRoots(ctx, identity, note.roots, true)
  if (!(await leaveConfirmed(identity, c.group, note.writer, note.seq, note.digest))) {
    await appendRecord(identity.diary, buildRecord(() => groupConfirmRecord({ group: c.group, writer: note.writer, seq: note.seq, digest: note.digest })))
  }
  await appendRecord(identity.diary, groupJoinRecord({ group: c.group, writer: local.writer, on: false }))
  clearLeaveNote(ctx.dataDir, c.group)
  return true
}

// group.leave's write on a group loaded before the community leave: a
// group-leave on the own live writer with cuts over the own counted
// writers (the root's own when this device created the group). Returns
// { group, writer, seq } of the leave, or null when there is no live
// writer or the creator's root would be left out of the cuts. The caller
// turns the diary join off after the community leave.
async function leaveHeldGroup (loaded, identity) {
  const { ownHex } = identity
  const group = loaded.group
  const own = liveOwnWriter(loaded, ownHex)
  if (!own || !loaded.view.writers.has(own.writer)) return null
  const cuts = countedCuts(loaded, ownHex, { frozen: false })
  const rootBound = (loaded.input.joins.get(ownHex) || []).some((j) => j.on && j.writer === group)
  if (loaded.view.creator === ownHex && rootBound && !cuts.some((c) => c.writer === group)) return null
  const writer = await ownGroupWriter(loaded, identity)
  const seq = await appendGroupRecord(writer, group, buildRecord(() => groups.groupLeave({ seen: loaded.view.last, cuts })))
  return { group, writer: hex(writer.key), seq }
}

const DEVICES_WAIT = 'aguarde a sincronização dos seus aparelhos nesta comunidade para sair'

// Whether a counted CW of `diary` in C other than the root is not held here
// or is held below its signed length.
function ownCwsBehind (c, diary) {
  const C = c.group
  if ((unheldCountedWriters(c, diary) || []).some((w) => w !== C)) return true
  return c.logs.some((l) => l.diary === diary && l.key !== C && c.view.writers.has(l.key) && l.length < (l.signed || 0))
}

// rpc.md 5.64: group-leave in the own CW (or the root for the creator's
// device) listing every counted CW of the diary. Nothing is written in the
// groups: the gate makes the diary leave them all.
async function communityLeave (ctx, { community, force = false }, { affected = null } = {}) {
  return withIdentity(ctx, async (identity) => {
    const { ownHex } = identity
    let c
    try {
      c = await loadCommunity(ctx, identity, community)
    } catch (err) {
      if (err.unfoldable !== true) throw err
      // A joined root that never folds keeps no slot: the CW ends where it
      // can and the entry goes. A created root's entry holds its only nonce.
      const C = community.toLowerCase()
      const entries = localGroups(ctx.dataDir)
      const local = entries.find((g) => g.group === C && g.kind === 'community')
      if (!local || local.writer === C) throw err
      const own = await pendingWriter(identity.store, local).catch(() => null)
      let ended = null
      if (own !== null && !own.leave) {
        try {
          const record = buildRecord(() => groups.groupLeave({ seen: null, cuts: [{ writer: local.writer, seq: own.core.length }] }))
          ended = { record, seq: await appendCommunityRecord(own.core, C, record) }
        } catch {}
      }
      // The diary confirms a leave on that CW (it bounds the diary's other
      // devices) only for a leave this call appended: a leave already there
      // may be one a cloned key wrote.
      if (ended !== null) await confirmLeave(identity, C, local.writer, ended.seq, ended.record)
      const joins = groups.groupJoinHistory(await readAll(identity.diary), C).filter((j) => j.writer === local.writer)
      if (ended !== null && joins.length > 0 && joins[joins.length - 1].on) await appendRecord(identity.diary, groupJoinRecord({ group: C, writer: local.writer, on: false }))
      writeGroups(ctx.dataDir, entries.filter((g) => g !== local))
      noteAffected(affected, [C])
      return { state: 'left' }
    }
    if (c === null) {
      const C = community.toLowerCase()
      const local = communityEntry(ctx.dataDir, C)
      if (!local) throw new UsageError('nada a alterar')
      const own = await pendingWriter(identity.store, local)
      if (own === null || own.leave) throw new UsageError('nada a alterar')
      const joins = groups.groupJoinHistory(await readAll(identity.diary), C)
      if (joins.some((j) => j.on && j.writer !== local.writer)) throw new UsageError('aguarde a sincronização da comunidade para sair')
      const record = buildRecord(() => groups.groupLeave({ seen: null, cuts: [{ writer: local.writer, seq: own.core.length }] }))
      const seq = await appendCommunityRecord(own.core, C, record)
      await confirmLeave(identity, C, local.writer, seq, record)
      await appendRecord(identity.diary, groupJoinRecord({ group: C, writer: local.writer, on: false }))
      noteAffected(affected, [C])
      return { state: 'left' }
    }
    const C = c.group
    const status = c.view.members.get(ownHex)
    if (status === 'banned') throw communityPermission()
    // C's creator whose leave is written but not confirmed (a mark failed, or
    // a crash after the note): the missing marks, then the off join, whatever
    // the diary's status now (a return from another device keeps the diary a
    // member, and this leave would otherwise stay unconfirmed for good).
    if (await leavePending(ctx, identity, c)) {
      await finishCreatorLeave(ctx, identity, c)
      noteAffected(affected, [C])
      return { state: 'left' }
    }
    if (status === 'left') return { state: 'left' }
    // A member leaves through its live CW, or through a bound, counted CW
    // holding no leave that C's ban layer still covers (an unban missed it):
    // a member is never locked in C.
    const own = liveOwnWriter(c, ownHex) || (status === 'member' ? leavingWriter(c, ownHex) : null)
    if (!own) throw new UsageError('nada a alterar')
    if (!c.view.writers.has(own.writer)) throw new UsageError(COMMUNITY_FULL)
    const cuts = countedCuts(c, ownHex, { frozen: false })
    const rootBound = (c.input.joins.get(ownHex) || []).some((j) => j.on && j.writer === C)
    if (c.view.creator === ownHex && rootBound && !cuts.some((x) => x.writer === C)) {
      throw new UsageError('saia pelo aparelho que criou a comunidade')
    }
    const creator = c.view.creator === ownHex
    // `force`: true skips every wait, a list only the waits it names.
    const skip = (name) => force === true || (Array.isArray(force) && force.includes(name))
    // The creator's leave lists C's root at the contiguous length held here:
    // a copy behind the root's signed length cuts it short, so the creator
    // waits for the sync unless it chose to leave anyway (a held-back tail
    // then never counts, the side that grants the root less).
    if (creator && rootBound && !skip('root')) {
      const rootLog = c.logs.find((l) => l.key === C)
      if (!rootLog || rootLog.length < (rootLog.signed || 0)) throw new UsageError('este aparelho ainda não baixou tudo da comunidade: aguarde para sair')
    }
    // A bound root not here yet would stay unmarked: the creator waits for
    // the sync unless it chose to leave anyway (the fold then voids what the
    // root did before, as for any unmarked root).
    // The same for its other counted CWs of C: one not held or held short
    // would be listed short, or not at all (the fold then withdraws it from
    // seq 0).
    if (creator && !skip('devices') && ownCwsBehind(c, ownHex)) {
      throw new UsageError(DEVICES_WAIT)
    }
    if (creator && !skip('groups') && (await catalogueRoots(identity, c)).missing > 0) {
      throw new UsageError('aguarde a sincronização dos grupos da comunidade para sair')
    }
    const held = await localGroupsOf(ctx, identity, C)
    const writer = await ownGroupWriter(c, identity)
    // The own live writer in each group of C ends there first: the G leave
    // cuts this device's later posts by seq. A departed device keeps no
    // authority in the groups whatever is written (the fold voids it), so
    // a group whose leave fails changes nothing but its posts' bound.
    const ended = []
    for (const loaded of held) {
      try {
        const ref = await leaveHeldGroup(loaded, identity)
        if (ref !== null) ended.push(ref)
      } catch {}
    }
    const record = buildRecord(() => groups.groupLeave({ seen: c.view.last, cuts }))
    const writerHex = hex(writer.key)
    // The creator's note goes before the append, so a crash right after it
    // still lets a later community.leave finish exactly this leave, with the
    // roots' lengths of now (read again after the group leaves, so a root's
    // own group leave lies below its cut).
    const note = creator ? { community: C, writer: writerHex, seq: writer.length, digest: groups.leaveDigest(record), roots: (await catalogueRoots(identity, c)).roots } : null
    if (note !== null) setLeaveNote(ctx.dataDir, note)
    if (typeof ctx.onLeaveNote === 'function') await ctx.onLeaveNote(C)
    const leaveSeq = await appendCommunityRecord(writer, C, record)
    if (note !== null && (leaveSeq !== note.seq || !(await leaveAtMatches(writer, leaveSeq, note.digest)))) {
      throw new Error('a saída gravada não confere; tente sair de novo')
    }
    // The creator's diary marks how far each group root it holds went: from
    // there on the root has no authority, even after a return (a stolen
    // creating device could otherwise act through it once the creator is
    // back). The marks go before the group-confirm, so a crash in between
    // never leaves a confirmed leave with roots unmarked; each root is
    // tried, and the first failure is reported after the rest. A failed
    // mark leaves the leave unconfirmed: a later community.leave writes the
    // missing marks, the group-confirm, then the off join.
    if (note !== null) await markRoots(ctx, identity, note.roots, false)
    await confirmLeave(identity, C, writerHex, leaveSeq, record)
    await appendRecord(identity.diary, groupJoinRecord({ group: C, writer: writerHex, on: false }))
    if (creator) clearLeaveNote(ctx.dataDir, C)
    for (const { group, writer: w } of ended) {
      try {
        await appendRecord(identity.diary, groupJoinRecord({ group, writer: w, on: false }))
      } catch {}
    }
    noteAffected(affected, [C, ...held.map((g) => g.group)])
    return { state: 'left' }
  })
}

// ---- moderation ----

function requireCommunityAdmin (c) {
  if (c.cw === null || !c.view.authorityWriters.has(c.cw.writer)) throw communityPermission()
}

// rpc.md 5.64: a confirmed leave of the creator ends the root's powers for
// good, so whatever the root appends after it the fold voids; refusing here
// keeps a returning creator from writing records that silently never count.
function requireRootAuthority (c) {
  if (c.view.rootAuthority !== true) throw communityPermission()
}

// rpc.md 5.67 / 5.68: admit and ban with `group: null` through the own live
// CW, cuts over the member's CWs.
function communityModerate (ctx, type, { community, member, on }, { affected = null } = {}) {
  return withCommunity(ctx, community, async (c, identity) => {
    const C = c.group
    requireCommunityAdmin(c)
    if (member === c.view.creator || c.view.admins.has(member)) throw communityPermission()
    if (type === 'admit' && on === true) {
      // Only a request (or a member a former admit missed) is admitted: a
      // diary that left, or never asked, has nothing to admit.
      const status = c.view.members.get(member)
      if (status !== 'requested' && status !== 'member') throw new UsageError('nada a alterar')
      const unheld = unheldCountedWriters(c, member)
      if (unheld === null || unheld.length > 0) throw new UsageError('aguarde a sincronização da comunidade para admitir')
    }
    const signed = (type === 'admit' && on === true) || (type === 'ban' && !on)
    const cuts = countedCuts(c, member, { signed }).slice(0, groups.MAX_GROUP_CUTS)
    let lifts = null
    if (type === 'ban' && !on) {
      lifts = c.view.bans.get(member) || null
      if (lifts === null) throw new UsageError('nada a alterar')
    }
    const record = type === 'admit'
      ? buildRecord(() => groups.communityAdmit({ group: null, member, on, cuts, seen: c.view.last }))
      : buildRecord(() => groups.communityBan({ group: null, member, on, cuts, lifts, seen: c.view.last }))
    const cw = await openOwnCw(identity, c.cw)
    if (cw === null) throw communityPermission()
    await appendCommunityRecord(cw, C, record)
    const held = await localGroupsOf(ctx, identity, C)
    const removal = type === 'ban' ? on : !on
    if (removal) await communityKeyEffects(ctx, identity, held, true)
    noteAffected(affected, [C, ...held.map((g) => g.group)])
    return { ok: true }
  })
}

function communityAdmit (ctx, params, opts) {
  return communityModerate(ctx, 'admit', params, opts)
}

function communityBan (ctx, params, opts) {
  return communityModerate(ctx, 'ban', params, opts)
}

// Whether C's creator, back after its root's powers ended, repairs C
// through its live CW (owner decision, cycle 24): the fold counts such a
// meta or drop only while `cwDemote` holds.
function cwRepair (c, ownHex) {
  return c.view.creator === ownHex && c.view.rootAuthority !== true && c.view.cwDemote === true
}

// rpc.md 5.69: the creator's root, or its live CW once the root's powers
// ended (cwRepair).
async function communityMeta (ctx, { community, name, join }, { affected = null } = {}) {
  return withCommunity(ctx, community, async (c, identity) => {
    if (c.view.creator !== identity.ownHex || c.view.members.get(identity.ownHex) !== 'member') throw communityPermission()
    if (name === undefined && join === undefined) throw new UsageError('nada a alterar')
    const fields = { name: name === undefined ? c.view.name : name, join: join === undefined ? c.view.join : join, seen: c.view.last }
    if (cwRepair(c, identity.ownHex)) {
      if (c.cw === null) throw communityPermission()
      const cw = await ownGroupWriter(c, identity).catch(() => { throw communityPermission() })
      await appendCommunityRecord(cw, c.group, buildRecord(() => groups.communityMetaCw(fields)))
    } else {
      requireRootAuthority(c)
      const writer = await ownGroupWriter(c, identity, { root: true }).catch(() => { throw communityPermission() })
      await appendCommunityRecord(writer, c.group, buildRecord(() => groups.groupMeta(fields)))
    }
    noteAffected(affected, [c.group])
    return { ok: true }
  })
}

// rpc.md 5.175: as community.meta, the root or (cwRepair) the live CW.
async function communityAbout (ctx, { community, about }, { affected = null } = {}) {
  return withCommunity(ctx, community, async (c, identity) => {
    if (c.view.creator !== identity.ownHex || c.view.members.get(identity.ownHex) !== 'member') throw communityPermission()
    if ((c.view.about ?? null) === about) return { ok: true }
    if (cwRepair(c, identity.ownHex)) {
      if (c.cw === null) throw communityPermission()
      const cw = await ownGroupWriter(c, identity).catch(() => { throw communityPermission() })
      await appendCommunityRecord(cw, c.group, buildRecord(() => groups.communityAboutCw({ about, seen: c.view.last })))
    } else {
      requireRootAuthority(c)
      const writer = await ownGroupWriter(c, identity, { root: true }).catch(() => { throw communityPermission() })
      await appendCommunityRecord(writer, c.group, buildRecord(() => groups.groupAbout({ about, seen: c.view.last })))
    }
    noteAffected(affected, [c.group])
    return { ok: true }
  })
}

// rpc.md 5.72: as community.meta for the creator (root, or its live CW
// once cwRepair), and a community admin through its own live CW.
async function communityInvitePolicy (ctx, { community, members }, { affected = null } = {}) {
  return withCommunity(ctx, community, async (c, identity) => {
    const { ownHex } = identity
    if (c.view.memberInvite === members) throw new UsageError('nada a alterar')
    if (c.view.members.get(ownHex) !== 'member') throw communityPermission()
    const record = () => groups.communityInvites({ group: null, on: members, seen: c.view.last })
    if (c.view.creator === ownHex && !cwRepair(c, ownHex)) {
      requireRootAuthority(c)
      const writer = await ownGroupWriter(c, identity, { root: true }).catch(() => { throw communityPermission() })
      await appendCommunityRecord(writer, c.group, buildRecord(record))
    } else {
      if (c.view.creator !== ownHex) requireCommunityAdmin(c)
      else if (c.cw === null) throw communityPermission()
      const cw = await ownGroupWriter(c, identity).catch(() => { throw communityPermission() })
      await appendCommunityRecord(cw, c.group, buildRecord(record))
    }
    noteAffected(affected, [c.group])
    return { ok: true }
  })
}

// rpc.md 5.70: C's creator, back after its root's powers ended, takes group
// `group` off C's catalogue through its live CW, or with `undo` puts a
// group it dropped back; the root itself keeps creating and listing while
// it has authority, so this is refused then.
async function communityRemoveGroup (ctx, { community, group, undo = false }, { affected = null } = {}) {
  return withCommunity(ctx, community, async (c, identity) => {
    if (c.view.creator !== identity.ownHex || c.view.members.get(identity.ownHex) !== 'member') throw communityPermission()
    if (!cwRepair(c, identity.ownHex) || c.cw === null) throw communityPermission()
    const G = typeof group === 'string' && HEX64.test(group) ? group.toLowerCase() : null
    if (G === null) throw new UsageError('nada a alterar')
    if (G === c.view.general) throw new UsageError(GERAL_STAYS)
    const on = undo !== true
    if (on ? !c.view.groups.includes(G) : !c.view.dropped.includes(G)) throw new UsageError('nada a alterar')
    const cw = await ownGroupWriter(c, identity).catch(() => { throw communityPermission() })
    await appendCommunityRecord(cw, c.group, buildRecord(() => groups.communityDrop({ group: G, on, seen: c.view.last })))
    noteAffected(affected, [c.group, G])
    return { ok: true }
  })
}

// Whether C's root holds an `on: true` group-admin for `member`.
function everGranted (c, member) {
  return c.input.root.entries.some((e) => e && e.seq >= 1 && e.record && e.record.type === 'group-admin' && e.record.member === member && e.record.on === true)
}

// rpc.md 5.60: a root group-admin of the creator, cuts over the member's
// counted CWs (a diary binds at most MAX_GROUP_WRITERS_PER_DIARY).
async function communitySetAdmin (ctx, { community, member, on }, { affected = null } = {}) {
  return withCommunity(ctx, community, async (c, identity) => {
    const { ownHex } = identity
    const C = c.group
    if (c.view.creator !== ownHex || c.view.members.get(ownHex) !== 'member') throw communityPermission()
    // A creator whose root lost authority (back after leaving C) can only
    // demote, through its live CW (owner decision, cycle 16).
    const rootGone = c.view.rootAuthority !== true
    if (rootGone && (on || c.cw === null)) throw communityPermission()
    if (rootGone && c.view.cwDemote !== true) throw new UsageError(DEMOTE_PENDING)
    if (member === c.view.creator) throw new UsageError('o criador da comunidade já administra')
    // A grant needs a member; a revocation works whatever the diary's state
    // (member, left or requested), so a departed admin's outstanding grant
    // never shields it from a ban or lets it rejoin as admin.
    if (on && c.view.members.get(member) !== 'member') throw new UsageError('a pessoa precisa ser membro da comunidade')
    if (!on && !everGranted(c, member)) throw new UsageError('nada a alterar')
    let cuts = countedCuts(c, member, { signed: on, frozen: !on })
    // A demotion is never refused for its size: the first writers by key
    // keep their length and the rest are cut at 0, the safe side.
    if (cuts.length > groups.MAX_GROUP_CUTS) {
      if (on) throw new UsageError(COMMUNITY_FULL)
      cuts = cuts.slice(0, groups.MAX_GROUP_CUTS)
    }
    if (rootGone) {
      const cw = await ownGroupWriter(c, identity).catch(() => { throw communityPermission() })
      await appendCommunityRecord(cw, C, buildRecord(() => groups.communityDemote({ member, cuts, seen: c.view.last })))
    } else {
      const writer = await ownGroupWriter(c, identity, { root: true }).catch(() => { throw communityPermission() })
      await appendCommunityRecord(writer, C, buildRecord(() => groups.groupAdmin({ member, on, cuts, seen: c.view.last })))
    }
    const held = await localGroupsOf(ctx, identity, C)
    await communityKeyEffects(ctx, identity, held, !on)
    noteAffected(affected, [C, ...held.map((g) => g.group)])
    return { community: C, member, on }
  })
}

// ---- reads ----

async function communityMembers (ctx, { community, offset = 0, limit = 100 }) {
  return withCommunity(ctx, community, async (c) => {
    const members = [...c.view.members].filter(([key, state]) => c.profiles.has(key) && (state === 'member' || state === 'banned'))
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    return {
      members: members.slice(offset, offset + limit).map(([member, state]) => ({
        member,
        ...c.profiles.get(member),
        admin: c.view.admins.has(member),
        banned: state === 'banned',
        joinedAt: writerHeaderTimes(c, member)[0] || null
      })),
      total: members.length
    }
  })
}

async function communityRequests (ctx, { community, offset = 0, limit = 100 }) {
  return withCommunity(ctx, community, async (c, { ownHex }) => {
    if (c.view.members.get(ownHex) !== 'member' || (c.view.creator !== ownHex && !c.view.admins.has(ownHex))) throw communityPermission()
    return {
      requests: c.view.requests.slice(offset, offset + limit).map((member) => {
        const times = writerHeaderTimes(c, member)
        return { member, ...c.profiles.get(member), at: times.length > 0 ? times[times.length - 1] : null }
      }),
      total: c.view.requests.length
    }
  })
}

function countMembers (view) {
  return [...view.members.values()].filter((s) => s === 'member').length
}

// rpc.md 5.82: this device's seen mark per group, local only.
const SEEN_FILE = 'group-seen.json'
const MAX_SEEN_MARKS = 512
const MAX_UNREAD = 99
const PREVIEW_CODE_POINTS = 140
const READER_ROLES = new Set(['creator', 'admin', 'member'])
const LOWER_HEX64 = /^[0-9a-f]{64}$/

function seenFile (dataDir) {
  return path.join(dataDir, SEEN_FILE)
}

// A mark always carries at, writer and seq: orderKey parses `at`, and
// compareOrder cannot order a NaN.
function validSeenMark (m) {
  return m !== null && typeof m === 'object' && typeof m.group === 'string' && LOWER_HEX64.test(m.group) &&
    typeof m.at === 'string' && isCanonicalIso(m.at) && typeof m.writer === 'string' && LOWER_HEX64.test(m.writer) &&
    Number.isSafeInteger(m.seq) && m.seq >= 1
}

function readSeenMarks (dataDir) {
  let data
  try {
    data = storeLib.readJson(seenFile(dataDir), null)
  } catch {
    return []
  }
  if (data === null || typeof data !== 'object' || data.v !== 1 || !Array.isArray(data.marks)) return []
  return data.marks.filter(validSeenMark).map(({ group, at, writer, seq }) => ({ group, at, writer, seq }))
}

// The posts group.read lists, oldest first.
function readablePosts (loaded) {
  return loaded.view.posts.filter((p) => loaded.profiles.has(p.diary))
}

function lastRow (loaded, posts, ownHex) {
  if (posts.length === 0) return null
  const p = posts[posts.length - 1]
  const profile = loaded.profiles.get(p.diary)
  const text = typeof p.text === 'string' ? p.text : ''
  return {
    name: typeof profile.name === 'string' ? profile.name : null,
    username: typeof profile.username === 'string' ? profile.username : null,
    preview: p.hidden ? '' : Array.from(text).slice(0, PREVIEW_CODE_POINTS).join(''),
    at: p.at,
    mine: p.diary === ownHex,
    hidden: p.hidden === true
  }
}

// Causal and group order can differ, so a mark still listed is found by
// (writer, seq) first, as group.read's `before` does.
function postsAfter (posts, mark) {
  if (mark === null) return posts
  const i = posts.findIndex((p) => p.writer === mark.writer && p.seq === mark.seq)
  if (i >= 0) return posts.slice(i + 1)
  const k = groups.orderKey(mark.at, mark.writer, mark.seq)
  return posts.filter((p) => groups.compareOrder(groups.orderKey(p.at, p.writer, p.seq), k) > 0)
}

function unreadCount (posts, mark, ownHex) {
  let n = 0
  for (const p of postsAfter(posts, mark)) {
    if (p.hidden || p.diary === ownHex) continue
    if (++n === MAX_UNREAD) break
  }
  return n
}

// The first post unreadCount would count after a stored mark. No mark has
// no cursor to walk past, so the newest page reports null.
function firstListedUnread (posts, mark, ownHex) {
  if (mark === null) return null
  for (const p of postsAfter(posts, mark)) {
    if (p.hidden || p.diary === ownHex) continue
    return { at: p.at, writer: p.writer, seq: p.seq }
  }
  return null
}

// Whether marking posts[target] moves the stored mark forward (rpc.md 5.82).
function seenForward (posts, stored, target) {
  const i = posts.findIndex((p) => p.writer === stored.writer && p.seq === stored.seq)
  if (i >= 0) return i < target
  const p = posts[target]
  return groups.compareOrder(groups.orderKey(p.at, p.writer, p.seq), groups.orderKey(stored.at, stored.writer, stored.seq)) > 0
}

// rpc.md 5.82.
async function groupSeen (ctx, { group, upTo = null }) {
  return withGroupOrPending(ctx, group, async (loaded) => {
    const posts = readablePosts(loaded)
    if (posts.length === 0) return { ok: true }
    const key = group.toLowerCase()
    // An unlisted cut-off is never stored: a client must not move the mark past
    // what this node holds, since a stored cursor ahead counts every later post as read.
    const target = upTo === null ? posts.length - 1 : posts.findIndex((p) => p.writer === upTo.writer && p.seq === upTo.seq)
    if (target < 0) return { ok: true }
    const marked = posts[target]
    const marks = readSeenMarks(ctx.dataDir)
    const stored = marks.filter((m) => m.group === key).pop() || null
    if (stored !== null && !seenForward(posts, stored, target)) return { ok: true }
    const next = marks.filter((m) => m.group !== key)
    next.push({ group: key, at: marked.at, writer: marked.writer, seq: marked.seq })
    storeLib.writeJsonAtomic(seenFile(ctx.dataDir), { v: 1, marks: next.slice(-MAX_SEEN_MARKS) }, 0o600)
    return { ok: true }
  }, (pending) => {
    requirePendingLocal(pending)
    return { ok: true }
  })
}

// The fields of a held group's community.info row (rpc.md 5.59), also
// group.standalone's (5.176).
function fillGroupRow (row, loaded, ownHex, seen) {
  row.name = loaded.view.name
  Object.assign(row, groupImageInfo(loaded.view))
  row.visibility = loaded.view.visibility === 'private' ? 'private' : 'public'
  row.join = loaded.view.join
  row.role = groupRole(loaded.view, ownHex)
  if (READER_ROLES.has(row.role)) {
    const posts = readablePosts(loaded)
    row.last = lastRow(loaded, posts, ownHex)
    row.unread = unreadCount(posts, seen.get(loaded.group) || null, ownHex)
  }
  return row
}

// rpc.md 5.176: the standalone groups of the local list whose root is held
// here, in key order as community.info's catalogue. Groups the caller left
// are not listed.
async function groupStandalone (ctx, { offset = 0, limit = 30 } = {}) {
  return withIdentity(ctx, async (identity) => {
    const seen = new Map(readSeenMarks(ctx.dataDir).map((m) => [m.group, m]))
    const keys = [...new Set(localGroups(ctx.dataDir).filter((g) => g.kind !== 'community').map((g) => g.group))].sort()
    const rows = []
    for (const g of keys) {
      let loaded
      try {
        loaded = await loadGroup(ctx, identity, g)
      } catch (err) {
        if (err.code !== 'NOT_FOUND') throw err
        continue
      }
      if (!groups.isStandaloneHeader(loaded.header)) continue
      const row = fillGroupRow({ group: g, name: null, image: null, imageAuthor: null, visibility: null, join: null, role: null, general: false, last: null, unread: 0 }, loaded, identity.ownHex, seen)
      if (row.role === 'left') continue
      rows.push(row)
    }
    return { groups: rows.slice(offset, offset + limit), total: rows.length }
  })
}

// rpc.md 5.59.
async function communityInfo (ctx, { community }) {
  return withIdentity(ctx, async (identity) => {
    if (typeof community !== 'string' || !HEX64.test(community)) throw communityNotFound()
    const key = community.toLowerCase()
    const pending = readCreateResume(ctx.dataDir)
    // A read never writes: a create interrupted on this device stays pending
    // until community.create finishes it.
    if (pending !== null && pending.community === key) return { community: key, ...PENDING_COMMUNITY }
    const c = await loadCommunity(ctx, identity, key)
    if (c === null) return { community: key, ...PENDING_COMMUNITY }
    const { view } = c
    const seen = new Map(readSeenMarks(ctx.dataDir).map((m) => [m.group, m]))
    const rows = []
    let general = view.general
    for (const g of view.groups) {
      const row = { group: g, name: null, image: null, imageAuthor: null, visibility: null, join: null, role: null, general: g === view.general, last: null, unread: 0 }
      try {
        const loaded = await loadGroup(ctx, identity, g)
        // The catalogue cannot see the header of the root a create names: a
        // held root that names another community, or none, is not C's.
        if (loaded.header.community !== key) {
          if (g === general) general = null
          continue
        }
        fillGroupRow(row, loaded, identity.ownHex, seen)
      } catch (err) {
        if (err.code !== 'NOT_FOUND') throw err
        // A held root that never folds here (another header, a fork, a
        // blocked root) is judged by its block 0 alone, as heldGeneral does;
        // a root not stored keeps its null row.
        if (await rootNamesOther(identity.store, g, key)) {
          if (g === general) general = null
          continue
        }
      }
      rows.push(row)
    }
    return {
      community: key,
      name: view.name,
      about: typeof view.about === 'string' ? view.about : null,
      image: view.image,
      imageAuthor: view.imageAuthor,
      join: view.join,
      creator: view.creator,
      role: groupRole(view, identity.ownHex),
      state: 'ready',
      members: countMembers(view),
      admins: view.admins.size,
      groups: rows,
      general,
      incomplete: view.incomplete,
      leavePending: await leavePending(ctx, identity, c),
      repair: cwRepair(c, identity.ownHex) && c.cw !== null,
      dropped: [...view.dropped],
      memberInvite: view.memberInvite === true
    }
  })
}

// community.info's leavePending: exactly what finishCreatorLeave would
// finish, so the app offers community.leave only when it writes something.
async function leavePending (ctx, identity, c) {
  const note = leaveNote(ctx.dataDir, c.group)
  if (note === null || !c.local || c.view.creator !== identity.ownHex) return false
  return (await cwStillOn(identity, c.group, c.local)) && noteMatches(identity.store, c.local, note)
}

const ROLE_ORDER = ['creator', 'admin', 'member']

function compareCommunities (a, b) {
  const ra = ROLE_ORDER.includes(a.role) ? ROLE_ORDER.indexOf(a.role) : ROLE_ORDER.length
  const rb = ROLE_ORDER.includes(b.role) ? ROLE_ORDER.indexOf(b.role) : ROLE_ORDER.length
  if (ra !== rb) return ra - rb
  if (a.name !== b.name) {
    if (a.name === null) return 1
    if (b.name === null) return -1
    return a.name < b.name ? -1 : 1
  }
  return a.community < b.community ? -1 : a.community > b.community ? 1 : 0
}

// Whether a held root's block 0 does not name community C (no header, not
// an object, or another community), as the browser node reads it: a root
// that never folds as a group (a community root, an invalid header) is not
// C's either. A root not stored here names nothing yet.
async function rootNamesOther (store, key, C) {
  if (!(await replicaStored(store, key))) return false
  const core = store.get({ key: b4a.from(key, 'hex'), writable: false, active: false })
  try {
    await core.ready()
    if (core.contiguousLength === 0) return false
    let h = null
    try {
      h = decodeBlock(await core.get(0, { wait: false, raw: true }))
    } catch {}
    return h === null || typeof h !== 'object' || h.community !== C
  } finally {
    await core.close()
  }
}

// C's Geral, or null when its root is held and its header does not name C
// (joinGeral writes nothing there); a root not held keeps the fold's.
async function heldGeneral (ctx, identity, c) {
  const G = c.view.general
  if (G === null) return null
  return await rootNamesOther(identity.store, G, c.group) ? null : G
}

// rpc.md 5.62: every community of the local list (created or joined).
async function communityList (ctx) {
  return withIdentity(ctx, async (identity) => {
    const list = []
    for (const key of new Set(localGroups(ctx.dataDir).filter((g) => g.kind === 'community').map((g) => g.group))) {
      let c
      try {
        c = await loadCommunity(ctx, identity, key)
      } catch (err) {
        if (err.code !== 'NOT_FOUND') throw err
        continue
      }
      if (c === null) {
        list.push({ community: key, name: null, image: null, imageAuthor: null, join: null, state: 'pending', role: 'pending', general: null })
        continue
      }
      list.push({
        community: key,
        name: typeof c.view.name === 'string' ? c.view.name : null,
        image: c.view.image,
        imageAuthor: c.view.imageAuthor,
        join: c.view.join,
        state: 'ready',
        role: groupRole(c.view, identity.ownHex),
        general: await heldGeneral(ctx, identity, c)
      })
    }
    return { communities: list.sort(compareCommunities).slice(0, COMMUNITY_LIST_MAX) }
  })
}

// ---- connected devices (docs/rpc.md 5.152 to 5.155, lib/devices.js) ----

const DEVICE_FILE = 'device.json'

function deviceFile (dataDir) {
  return path.join(dataDir, DEVICE_FILE)
}

// This device's id for the identity `own` (device.json, { v: 1, own, id }),
// or null: none yet, another identity's, or a torn file.
function readDeviceId (dataDir, own) {
  let data = null
  try {
    data = storeLib.readJson(deviceFile(dataDir), null)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  if (data === null || typeof data !== 'object' || data.v !== 1 || data.own !== own) return null
  return typeof data.id === 'string' && /^[0-9a-f]{64}$/.test(data.id) ? data.id : null
}

function writeDeviceId (dataDir, own, id) {
  storeLib.writeJsonAtomic(deviceFile(dataDir), { v: 1, own, id }, 0o600)
}

// This device's current writers (groups.json) as { group, writer }.
function deviceOwnPairs (dataDir) {
  return localGroups(dataDir).map((g) => ({ group: g.group, writer: g.writer }))
}

// fn({ identity, diary, ownHex, key, self, own, view }) under the device key
// (wiped afterwards): `self` this device's id or null, `view`
// devices.deviceView.
async function withDevices (ctx, fn) {
  return withIdentity(ctx, async (identity) => {
    const { diary, ownHex } = identity
    const key = devices.deviceKey(diary.keyPair.secretKey, diary.key)
    try {
      const entries = await readAll(diary)
      const self = readDeviceId(ctx.dataDir, ownHex)
      const own = deviceOwnPairs(ctx.dataDir)
      return await fn({ identity, diary, ownHex, key, self, own, view: devices.deviceView(entries, key, self, own) })
    } finally {
      devices.wipeKey(key)
    }
  })
}

// A disconnected device binds no new writer by hand either (group.join,
// community.join, group.create, community.create): only device.reconnect
// brings it back (rpc.md 5.154). Inside withIdentity, before anything is
// written.
async function refuseOffDevice (ctx, identity) {
  if (await deviceIsOff(ctx, identity)) throw new UsageError(devices.OFF_REFUSED)
}

// Whether this device is disconnected (devices.deviceView), inside
// withIdentity. A failed read throws.
async function deviceIsOff (ctx, identity) {
  const { diary, ownHex } = identity
  let key = null
  try {
    key = devices.deviceKey(diary.keyPair.secretKey, diary.key)
    return devices.deviceView(await readAll(diary), key, readDeviceId(ctx.dataDir, ownHex), deviceOwnPairs(ctx.dataDir)).off
  } finally {
    devices.wipeKey(key)
  }
}

function deviceName (name) {
  const canonical = devices.canonicalDeviceName(name)
  if (canonical === null) throw new UsageError('nome do aparelho inválido')
  return canonical
}

async function appendDevices (diary, records, key) {
  if (records.length > 0 && diary.length === 0) throw new Error(GENESIS_REQUIRED)
  for (const inner of records) await appendRecord(diary, devices.sealedRecord(inner, key))
}

// -> { id, registered, off }: rpc.md 5.152. A disconnected device registers
// nothing and creates no id (id null when it has none).
async function deviceHello (ctx, { name }) {
  const canonical = deviceName(name)
  return withDevices(ctx, async ({ diary, ownHex, key, self, own, view }) => {
    if (view.off) return { id: self, registered: false, off: true }
    let id = self
    if (id === null) {
      if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
      id = devices.newDeviceId()
      writeDeviceId(ctx.dataDir, ownHex, id)
    }
    const plan = devices.helloPlan({ fold: view.fold, self: id, id, name: canonical, own, cuts: view.cuts })
    await appendDevices(diary, plan.records, key)
    return { id, registered: plan.records.length > 0, off: false }
  })
}

// -> { off } for this device (devices.changed).
async function deviceOff (ctx) {
  return withDevices(ctx, async ({ view }) => ({ off: view.off }))
}

// -> rpc.md 5.153.
async function deviceList (ctx) {
  return withDevices(ctx, async ({ self, own, view }) => devices.listView({ fold: view.fold, self, linked: view.linked, cuts: view.cuts, own }))
}

// -> { id, registered: true, off: false }: rpc.md 5.155, only on a
// disconnected device. The node session has no passkey ceremony to ask for:
// the device's own data dir holds the identity.
async function deviceReconnect (ctx, { name }) {
  const canonical = deviceName(name)
  return withDevices(ctx, async ({ diary, ownHex, key, self, own, view }) => {
    const id = devices.newDeviceId()
    const plan = devices.reconnectPlan({ fold: view.fold, self, id, name: canonical, own, cuts: view.cuts })
    if (plan.error) throw new UsageError(plan.error)
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    writeDeviceId(ctx.dataDir, ownHex, id)
    await appendDevices(diary, plan.records, key)
    return { id, registered: true, off: false }
  })
}

// After an own on:true group-join of `writer` in `group`: the device record
// mapping the pair to this device's id (devices.joinRecord). Never throws
// and never fails the join: the next device.hello maps what is missing.
async function noteDeviceWriter (ctx, diary, group, writer) {
  let key = null
  try {
    if (group === writer) return
    const self = readDeviceId(ctx.dataDir, hex(diary.key))
    if (self === null) return
    key = devices.deviceKey(diary.keyPair.secretKey, diary.key)
    const inner = devices.joinRecord({ fold: devices.foldDevices(await readAll(diary), key), self, group, writer })
    if (inner !== null) await appendRecord(diary, devices.sealedRecord(inner, key))
  } catch {
  } finally {
    devices.wipeKey(key)
  }
}

// The contiguous length held here of writer core `key` (0 when not held).
async function heldContiguous (store, key) {
  if (!(await replicaStored(store, key))) return 0
  const core = store.get({ key: b4a.from(key, 'hex'), writable: false, active: false })
  try {
    await core.ready()
    return core.contiguousLength
  } finally {
    await core.close()
  }
}

// -> { cut, empty, groups }: rpc.md 5.154. The caller updated the writer
// cores first (bounded). Each linked pair is marked at the contiguous
// length held here unless it already carries a mark (never lowered); then, for `id`,
// the off record. `groups` lists the roots marked, for the caller's events.
// Then, best effort, a rotation in each private group this node distributes
// in (privateSideEffect, as after a ban). A failure after a first write
// throws devices.PARTIAL: the marks written stand, the call can be made
// again. `write: false` only runs the refusals -> { pairs }.
async function deviceDisconnect (ctx, { id = null, previous = false }, { write = true } = {}) {
  return withDevices(ctx, async ({ identity, diary, key, self, own, view }) => {
    const plan = devices.disconnectPlan({ fold: view.fold, self, id: typeof id === 'string' ? id.toLowerCase() : null, previous: previous === true, linked: view.linked, own, cuts: view.cuts })
    if (plan.error) throw new UsageError(plan.error)
    if (!write) return { pairs: plan.pairs.length }
    const written = []
    let cut = 0
    let empty = 0
    let wrote = false
    try {
      for (const pair of plan.pairs) {
        if (devices.alreadyCut(view.cuts, pair)) continue
        const length = await heldContiguous(identity.store, pair.writer)
        await appendRecord(diary, groupCutRecord({ group: pair.group, writer: pair.writer, cut: length }))
        wrote = true
        if (!written.includes(pair.group)) written.push(pair.group)
        cut++
        if (length === 0) empty++
      }
      if (plan.off !== null) {
        await appendRecord(diary, devices.sealedRecord({ v: 1, id: plan.off, name: null, on: false, writers: [] }, key))
      }
    } catch (err) {
      if (!wrote) throw err
      const e = new UsageError(devices.PARTIAL)
      e.cause = err
      throw e
    }
    for (const group of written) await privateSideEffect(ctx, identity, group, true)
    return { cut, empty, groups: written }
  })
}

// The groups of the local list whose root header names `community` (the
// groups.changed fan-out of a community write); [] when none or on any error.
async function communityGroups (ctx, { community }) {
  try {
    if (typeof community !== 'string' || !HEX64.test(community)) return []
    return await withIdentity(ctx, async (identity) => (await localGroupsOf(ctx, identity, community.toLowerCase())).map((l) => l.group))
  } catch {
    return []
  }
}

module.exports = {
  pageSignResult,
  PROFILE_PHOTO_WEB_ONLY,
  GENESIS_REQUIRED,
  BAD_USERNAME_RECORD,
  BLOCKED_AUTHOR,
  enforcedBlocklist,
  moderationStatus,
  trustRoot,
  withIdentity,
  ensureMemberConfig,
  publishConfig,
  fsyncDir,
  deepEqual,
  idCreate,
  idShow,
  certAdd,
  profileSet,
  postCreate,
  postReply,
  postQuote,
  postDelete,
  postEdit,
  profileDelete,
  listingCreate,
  listingEdit,
  listingStatus,
  listingDelete,
  listingRate,
  listingMine,
  likeSet,
  repostSet,
  engagementRead,
  usernameAdd,
  followAdd,
  followRemove,
  followList,
  logRead,
  exportBlocks,
  feedRead,
  profileRead,
  pageRead,
  pageRegister,
  pageSign,
  readDelegate,
  newestDmKey,
  DM_KEY_REFRESH_BLOCKS,
  dmKeyStale,
  dmKeyEnsure,
  dmLookup,
  dmSigner,
  reportSign,
  dmActorBox,
  groupCreate,
  groupJoin,
  groupLeave,
  groupPost,
  groupRead,
  pageGroupRead,
  pageGroupNoKey,
  pageGroupSeal,
  pageGroupRoots,
  groupList,
  groupStandalone,
  groupInfo,
  groupMembers,
  groupRequests,
  groupAdmit,
  groupBan,
  groupAdmin,
  groupHide,
  groupReact,
  groupReactors,
  groupMeta,
  groupAbout,
  groupInvitePolicy,
  groupRekey,
  periodicRekey,
  localGroups,
  communityCreate,
  communityJoin,
  communityLeave,
  communityAdmit,
  communityBan,
  communityMeta,
  communityAbout,
  communityInvitePolicy,
  communityRemoveGroup,
  communitySetAdmin,
  communityMembers,
  communityRequests,
  communityInfo,
  groupSeen,
  communityList,
  communityGroups,
  deviceHello,
  deviceList,
  deviceDisconnect,
  deviceReconnect,
  deviceOff,
  readDeviceId,
  // Pure helpers over a loaded group, for tests.
  countedCuts,
  groupCuts,
  unheldCountedWriters
}

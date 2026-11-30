'use strict'

const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { UsageError } = require('../cli')
const { readConfig, writeConfig, writeJsonAtomic, lockDataDir } = require('@varanda/core/lib/store')
const { loadKeyPairFile, saveKeyPairFile, refuseSymlinkDir, verifyModeratorCert } = require('@varanda/core/lib/cert')
const { createSnapshot, verifySnapshot, acceptSnapshot, createHiddenList, verifyHiddenList, acceptHiddenList, parseHiddenRef, hiddenRef, MAX_BLOCKED, MAX_REVOKED_ISSUERS, MAX_HIDDEN_POSTS } = require('@varanda/core/lib/blocklist')
const { PROTOCOL_HIDDEN, PROTOCOL_REVOKED_SEEDERS } = require('@varanda/core/lib/blocklist-net')
const { verifyRevokedSeeders, compareRevokedSeeders } = require('@varanda/core/lib/seeder-revocations')
const { appendPrivate, readRegularFile } = require('@varanda/core/lib/assoc')
const { safe, jsonLine } = require('@varanda/core/lib/safe')
// Called through the module object so a test can stand in for the network.
const modPublish = require('../mod-publish')

// `mod`: the moderation key on the operator's machine (README "Bloquear uma
// conta"). Its data dir holds config.json { v: 1, role: 'moderator',
// association[, seeder] }, the moderator key pair (moderator.json, 0o600,
// never printed and never sent anywhere), the certificate the association
// signed for it (moderator-cert.json), the last signed snapshot
// (blocklist.json, { v: 1, snapshot }) and an audit log (moderation.jsonl).
// A member, seeder, account or association dir is refused. The snapshot
// holds public keys only: the list says WHICH accounts are blocked, never
// why. Publishing goes to the association's seeder only, by its Noise key
// (--seeder, or `seeder` stored by `mod init --seeder`; mod-publish.js).
// `mod apply --server <origin>` signs the decisions taken in the account
// service's moderation panel (mod-apply.js). `mod hide|unhide <autor> <seq>`
// edit the hidden-posts list (#225), a separate signed document with its own
// seq (hidden-posts.json, { v: 1, list }): it names posts (author key and
// seq), never why. `mod publish --file <f>` delivers the association-signed
// list of revoked seeders (#68) that `assoc revoke-seeder` wrote: it is
// checked against the association and sent as is, with no moderator key.
const USAGE = 'node bin/varanda.js mod init|show|cert add|block|unblock|revoke-issuer|unrevoke-issuer|hide|unhide|publish|apply'
const NO_SEEDER = 'informe --seeder <chave do semeador> (seed status a mostra) ou use --no-publish'
const NO_LIST = 'este diretório não tem lista anterior; copie o blocklist.json da moderação anterior para cá ou, se é a primeira lista da associação, use --new-list'
const NO_HIDDEN_LIST = 'este diretório não tem lista de publicações ocultas; copie o hidden-posts.json da moderação anterior para cá ou, se é a primeira da associação, use --new-list'
const RESIGNED_HIDDEN = 'lista de publicações ocultas reassinada com o certificado atual, seq '
const RESIGNED_SNAPSHOT = 'lista de bloqueio reassinada com o certificado atual, seq '
const HEX64_RE = /^[0-9a-f]{64}$/
const KEY_FILE = 'moderator.json'
const CERT_FILE = 'moderator-cert.json'
const LIST_FILE = 'blocklist.json'
const HIDDEN_FILE = 'hidden-posts.json'
const LOG_FILE = 'moderation.jsonl'
const SOURCE_OPERATOR = 'operacao'
const SOURCE_PANEL = 'painel'
// Files that mark the dir as another role's (an association dir has no config.json).
const FOREIGN_FILES = ['association.json', 'seeder-key.json', 'issuer-key.json', 'store']

// op -> which list it edits, the jsonl field naming the key, whether it adds,
// and the two output lines (changed / unchanged).
const OPS = {
  block: { list: 'blocked', field: 'member', add: true, changed: 'conta bloqueada: ', same: 'já estava bloqueada: ' },
  unblock: { list: 'blocked', field: 'member', add: false, changed: 'conta desbloqueada: ', same: 'não estava bloqueada: ' },
  'revoke-issuer': { list: 'revokedIssuers', field: 'issuer', add: true, changed: 'emissor revogado: ', same: 'emissor já estava revogado: ' },
  'unrevoke-issuer': { list: 'revokedIssuers', field: 'issuer', add: false, changed: 'revogação desfeita: ', same: 'emissor não estava revogado: ' }
}
const LIMITS = { blocked: MAX_BLOCKED, revokedIssuers: MAX_REVOKED_ISSUERS }
// The same for the hidden-posts list; the key is the post's ref,
// '<author>:<seq>' (blocklist.js hiddenRef), in the jsonl field `post`.
const HIDE_OPS = {
  hide: { add: true, changed: 'publicação oculta: ', same: 'publicação já estava oculta: ' },
  unhide: { add: false, changed: 'publicação de volta: ', same: 'publicação não estava oculta: ' }
}

function print (flags, result, line) {
  process.stdout.write((flags.json ? jsonLine(result) : line) + '\n')
}

function notModDir () {
  return new Error('diretório não é da moderação')
}

function configuredAssociation (config, given) {
  if (config === null || typeof config !== 'object' || config.role !== 'moderator') throw notModDir()
  if (typeof config.association !== 'string' || !HEX64_RE.test(config.association)) throw notModDir()
  if (given !== null && given !== config.association) throw new Error('associação diferente da configurada')
  if (config.seeder !== undefined && (typeof config.seeder !== 'string' || !HEX64_RE.test(config.seeder))) {
    throw new Error('chave do semeador gravada inválida')
  }
  return config.association
}

// Read-only checks of `mod init`: the association of an existing mod dir, or
// null for a dir that may become one (no other role's files, so a member,
// seeder, account or association dir, and any dir with a corestore, is never
// locked or written by `mod`).
function initChecks (dataDir, given) {
  refuseSymlinkDir(dataDir)
  const config = readConfig(dataDir)
  if (config !== null) return configuredAssociation(config, given)
  for (const name of FOREIGN_FILES) {
    if (fs.existsSync(path.join(dataDir, name))) throw notModDir()
  }
  if (given === null) throw new UsageError('informe --association ou VARANDA_ASSOCIATION')
  return null
}

// `mod init` fixes the trust root in config.json (as `account key` does).
// `--seeder` stores the seeder's Noise key the publishing commands dial; on
// an existing dir it only sets or changes that field. Runs under the lock,
// so the checks are repeated there.
function ensureConfig (dataDir, given, seeder) {
  const association = initChecks(dataDir, given)
  if (association === null) {
    const config = { v: 1, role: 'moderator', association: given }
    if (seeder !== null) config.seeder = seeder
    writeConfig(dataDir, config)
    return given
  }
  if (seeder !== null) writeConfig(dataDir, { ...readConfig(dataDir), seeder })
  return association
}

// Every command that writes the mod dir holds the data-dir lock (the same
// one openStore takes, store.js lockDataDir) from its first read to its last
// write and through the publish: two `mod block` on one dir would otherwise
// both read seq N and sign different snapshots N+1, peers keep whichever
// arrives first and reject the other as stale, and one change is lost
// although its command reported success. A held lock fails at once.
async function withLock (dataDir, fn) {
  let release
  try {
    release = await lockDataDir(dataDir)
  } catch (err) {
    if (err.code === 'LOCKED') throw new Error('outra operação de moderação em andamento')
    throw err
  }
  try {
    return await fn()
  } finally {
    release()
  }
}

function checkConfig (dataDir, given) {
  refuseSymlinkDir(dataDir)
  const config = readConfig(dataDir)
  if (config === null) throw notModDir()
  return configuredAssociation(config, given)
}

// The seeder key a publishing command dials: --seeder, else the one stored
// by `mod init --seeder`. Resolved before the lock and before anything is
// signed, so a command that could not publish leaves the list untouched.
function resolveSeeder (dataDir, flags) {
  if (flags.seeder) return flags.seeder
  const config = readConfig(dataDir)
  if (config && typeof config.seeder === 'string') return config.seeder
  throw new Error(NO_SEEDER)
}

function loadKeyPair (dataDir) {
  try {
    return loadKeyPairFile(path.join(dataDir, KEY_FILE))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('chave da moderação ausente (use mod init)')
    throw err
  }
}

function publicKeyOrNull (dataDir) {
  try {
    return b4a.toString(loadKeyPairFile(path.join(dataDir, KEY_FILE)).publicKey, 'hex')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

// Idempotent and never clobbers: an existing key is kept and only its public
// half is printed (saveKeyPairFile publishes with a hard link, EEXIST on a race).
function createKey (dataDir) {
  const existing = publicKeyOrNull(dataDir)
  if (existing !== null) return existing
  const kp = crypto.keyPair()
  try {
    saveKeyPairFile(path.join(dataDir, KEY_FILE), kp)
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    return publicKeyOrNull(dataDir)
  }
  return b4a.toString(kp.publicKey, 'hex')
}

function readJsonFile (file, invalid) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(invalid)
  }
  // Only a missing file reads as absent: a parsed null would otherwise
  // restart the list at seq 1 and drop every block (peers keep the old one).
  if (value === null) throw new Error(invalid)
  return value
}

// The certificate must verify for this association and name this key.
function checkCert (certificate, publicKey, association) {
  const verdict = verifyModeratorCert(certificate, association)
  if (!verdict.ok) return verdict.reason
  if (certificate.moderator !== publicKey) return 'moderator-mismatch'
  return null
}

function addCert (dataDir, certFile, association) {
  let certificate
  try {
    certificate = JSON.parse(fs.readFileSync(certFile, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('arquivo não encontrado: ' + safe(certFile))
    throw new Error('certificado da moderação inválido (malformed)')
  }
  const publicKey = b4a.toString(loadKeyPair(dataDir).publicKey, 'hex')
  const reason = checkCert(certificate, publicKey, association)
  if (reason === 'moderator-mismatch') throw new Error('certificado da moderação é de outra chave')
  if (reason !== null) throw new Error('certificado da moderação inválido (' + safe(reason) + ')')
  writeJsonAtomic(path.join(dataDir, CERT_FILE), certificate, 0o600)
  return { moderator: certificate.moderator }
}

// 'ok', 'missing' or the reason the stored certificate fails.
function certificateState (dataDir, publicKey, association) {
  let certificate
  try {
    certificate = readJsonFile(path.join(dataDir, CERT_FILE), 'malformed')
  } catch {
    return 'malformed'
  }
  if (certificate === null) return 'missing'
  if (publicKey === null) return 'moderator-mismatch'
  return checkCert(certificate, publicKey, association) ?? 'ok'
}

function loadCert (dataDir, publicKey, association) {
  const certificate = readJsonFile(path.join(dataDir, CERT_FILE), 'certificado da moderação inválido (malformed)')
  if (certificate === null) throw new Error('certificado da moderação ausente (use mod cert add)')
  const reason = checkCert(certificate, publicKey, association)
  if (reason !== null) throw new Error('certificado da moderação inválido (' + safe(reason) + ')')
  return certificate
}

// The last snapshot this dir signed, or null when there is none yet. Unlike a
// node's readBlocklist (store.js, a torn file reads as absent), a damaged file
// here is an error: restarting at seq 1 would sign a list every node ignores
// as stale.
function loadSnapshot (dataDir, association) {
  const data = readJsonFile(path.join(dataDir, LIST_FILE), 'lista gravada inválida')
  if (data === null) return null
  if (typeof data !== 'object' || data.v !== 1 || !verifySnapshot(data.snapshot, association).ok) {
    throw new Error('lista gravada inválida')
  }
  return data.snapshot
}

// The last hidden-posts list this dir signed, or null; damaged is an error,
// as for loadSnapshot.
function loadHiddenList (dataDir, association) {
  const data = readJsonFile(path.join(dataDir, HIDDEN_FILE), 'lista de publicações ocultas gravada inválida')
  if (data === null) return null
  if (typeof data !== 'object' || data.v !== 1 || !verifyHiddenList(data.list, association).ok) {
    throw new Error('lista de publicações ocultas gravada inválida')
  }
  return data.list
}

function listKey (value) {
  if (value === undefined || value === null) throw new UsageError('informe a chave')
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new UsageError('chave inválida')
  return value.toLowerCase()
}

// `mod hide|unhide <autor> <seq>` -> the post's ref. Block 0 is the
// certificate, never a post, so the seq starts at 1.
function postRef (author, seq) {
  const key = listKey(author)
  if (seq === undefined || seq === null) throw new UsageError('informe o número (seq) da publicação')
  const ref = parseHiddenRef(key + ':' + seq)
  if (ref === null) throw new UsageError('número (seq) da publicação inválido')
  return hiddenRef(ref.author, ref.seq)
}

// After a moderator rotation the stored list of the other kind still carries
// the older certificate, and a node holding a document signed under the
// newer one refuses it (blocklist.js createBlocklistState: one certificate
// floor for both kinds). `previous` is that stored document (or null); when
// it predates `certificate`, -> the same contents re-signed under it (seq + 1,
// `date`), else null. No audit line: nothing in it changed.
function resignOlder (kind, previous, kp, certificate, date) {
  if (previous === null || !(Date.parse(previous.moderatorDate) < Date.parse(certificate.date))) return null
  if (kind === 'hidden') return createHiddenList({ seq: previous.seq + 1, date, hiddenPosts: previous.hiddenPosts }, kp, certificate)
  return createSnapshot({ seq: previous.seq + 1, date, blocked: previous.blocked, revokedIssuers: previous.revokedIssuers }, kp, certificate)
}

// Builds, signs and stores the next snapshot from `edits` ([{ op, key }],
// applied in order); the audit log gets one line per edit with the op, the
// key, the new seq, the date and the source: 'painel' for `mod apply` (a
// decision taken in the account service's panel), 'operacao' for the
// operator's own commands (never a signature or a secret). Lines written
// before the field existed read as 'operacao' (blockSources).
// A dir without a list starts one only with --new-list: after a moderator
// rotation (fresh dir, newer moderator certificate) a list signed from empty
// sets would be accepted everywhere as newer (blocklist.js acceptSnapshot)
// and silently undo every earlier block and issuer revocation. The rotation
// copies blocklist.json into the new dir and continues from it.
function signNext (dataDir, association, edits, newList, date, source = SOURCE_OPERATOR) {
  const kp = loadKeyPair(dataDir)
  const publicKey = b4a.toString(kp.publicKey, 'hex')
  const certificate = loadCert(dataDir, publicKey, association)
  const previous = loadSnapshot(dataDir, association)
  const storedHidden = loadHiddenList(dataDir, association)
  if (previous === null && !newList) throw new Error(NO_LIST)
  if (previous !== null && newList) throw new Error('este diretório já tem uma lista')
  const lists = {
    blocked: new Set(previous ? previous.blocked : []),
    revokedIssuers: new Set(previous ? previous.revokedIssuers : [])
  }
  const had = []
  for (const { op, key } of edits) {
    const spec = OPS[op]
    const set = lists[spec.list]
    had.push(set.has(key))
    if (spec.add) set.add(key)
    else set.delete(key)
  }
  // Only the final sets must fit: `mod apply` passes its blocks before its
  // unblocks, so a full list with an unblock and a replacement block would
  // overflow midway although the result fits (and retrying never helps).
  // A single-key command has one edit, so its check is unchanged.
  for (const list of ['blocked', 'revokedIssuers']) {
    if (lists[list].size > LIMITS[list]) throw new Error('lista cheia (máximo ' + LIMITS[list] + ')')
  }
  const snapshot = createSnapshot({
    seq: previous ? previous.seq + 1 : 1,
    date,
    blocked: [...lists.blocked],
    revokedIssuers: [...lists.revokedIssuers]
  }, kp, certificate)
  // A stored list from a newer moderator certificate would make ours stale everywhere.
  if (!acceptSnapshot(previous, snapshot, association).ok) throw new Error('a lista gravada é de uma moderação mais recente')
  const hiddenList = resignOlder('hidden', storedHidden, kp, certificate, date)
  writeJsonAtomic(path.join(dataDir, LIST_FILE), { v: 1, snapshot }, 0o600)
  if (hiddenList !== null) writeJsonAtomic(path.join(dataDir, HIDDEN_FILE), { v: 1, list: hiddenList }, 0o600)
  let lines = ''
  for (const { op, key } of edits) {
    lines += JSON.stringify({ op, [OPS[op].field]: key, seq: snapshot.seq, date: snapshot.date, source }) + '\n'
  }
  if (lines !== '') appendPrivate(path.join(dataDir, LOG_FILE), lines)
  return { snapshot, had, hiddenList }
}

function change (dataDir, association, op, key, newList) {
  const { snapshot, had, hiddenList } = signNext(dataDir, association, [{ op, key }], newList, new Date().toISOString())
  return { snapshot, hiddenList, changed: OPS[op].add ? !had[0] : had[0] }
}

// signNext for the hidden-posts list: `edits` are [{ op: 'hide' | 'unhide',
// ref }], one audit line each ({ op, post, seq, date, source }, seq being
// the list's). A dir without the list starts one only with --new-list, for
// the same reason as the snapshot: after a moderator rotation a list signed
// from empty would be accepted everywhere as newer and give back every
// hidden post.
function signNextHidden (dataDir, association, edits, newList, date, source = SOURCE_OPERATOR) {
  const kp = loadKeyPair(dataDir)
  const publicKey = b4a.toString(kp.publicKey, 'hex')
  const certificate = loadCert(dataDir, publicKey, association)
  const previous = loadHiddenList(dataDir, association)
  const storedSnapshot = loadSnapshot(dataDir, association)
  if (previous === null && !newList) throw new Error(NO_HIDDEN_LIST)
  if (previous !== null && newList) throw new Error('este diretório já tem uma lista de publicações ocultas')
  const posts = new Set(previous ? previous.hiddenPosts : [])
  const had = []
  for (const { op, ref } of edits) {
    had.push(posts.has(ref))
    if (HIDE_OPS[op].add) posts.add(ref)
    else posts.delete(ref)
  }
  if (posts.size > MAX_HIDDEN_POSTS) throw new Error('lista cheia (máximo ' + MAX_HIDDEN_POSTS + ')')
  const list = createHiddenList({ seq: previous ? previous.seq + 1 : 1, date, hiddenPosts: [...posts] }, kp, certificate)
  if (!acceptHiddenList(previous, list, association).ok) throw new Error('a lista gravada é de uma moderação mais recente')
  const snapshot = resignOlder('snapshot', storedSnapshot, kp, certificate, date)
  writeJsonAtomic(path.join(dataDir, HIDDEN_FILE), { v: 1, list }, 0o600)
  if (snapshot !== null) writeJsonAtomic(path.join(dataDir, LIST_FILE), { v: 1, snapshot }, 0o600)
  let lines = ''
  for (const { op, ref } of edits) {
    lines += JSON.stringify({ op, post: ref, seq: list.seq, date: list.date, source }) + '\n'
  }
  if (lines !== '') appendPrivate(path.join(dataDir, LOG_FILE), lines)
  return { list, had, snapshot }
}

// `mod apply` (mod-apply.js): ONE snapshot (seq + 1, as `mod block` and
// `mod unblock` do, so an unblock of an absent key still bumps it) with
// next = (current ∪ block) − unblock, one moderation.jsonl line per key,
// then the publish unless `publish` is null. The caller holds the data-dir
// lock (withLock) through the publish and the ack. Its audit lines carry
// source 'painel'. publish(snapshot) ->
// mod-publish.js { delivered, conflict, peers }.
// -> { snapshot, published, result } (result: the publish answer or null).
async function applySet (dataDir, { block = [], unblock = [] } = {}, { association, newList = false, publish = null, now = () => new Date() } = {}) {
  const edits = []
  for (const key of block) edits.push({ op: 'block', key: checkedKey(key) })
  for (const key of unblock) edits.push({ op: 'unblock', key: checkedKey(key) })
  // `publish(doc, protocol)`. A hidden-posts list re-signed after a rotation
  // (signNext) goes right after the snapshot, on channel 2: a node holding
  // the new snapshot refuses the older list (blocklist.js, one certificate
  // floor). Delivered only when both are. With nothing re-signed, the
  // stored list this moderator signed goes too: one re-signed by an earlier
  // run whose channel 2 publish failed would otherwise never be sent once
  // this run is acknowledged (a re-sent list the seeder holds is a no-op).
  const { snapshot, hiddenList } = signNext(dataDir, association, edits, newList, now().toISOString(), SOURCE_PANEL)
  if (publish === null) return { snapshot, hiddenList, published: false, result: null, failed: snapshot }
  let companion = hiddenList
  if (companion === null) {
    const stored = loadHiddenList(dataDir, association)
    if (stored !== null && stored.moderator === snapshot.moderator) companion = stored
  }
  return { snapshot, hiddenList, ...await publishBoth(publish, snapshot, companion) }
}

// `mod apply` for the panel's 'ocultar' decisions: ONE hidden-posts list
// (seq + 1 even with no edit, so a moderator rotation can re-sign it) with
// next = (current ∪ hide) − unhide, one audit line per ref with source
// 'painel'. Signs and writes only: the caller holds the data-dir lock and
// publishes. Every ref is checked before anything is read or written.
// -> { list, snapshot }, snapshot being the blocklist re-signed under the
// current certificate (resignOlder) or null.
function applyHidden (dataDir, { hide = [], unhide = [] } = {}, { association, newList = false, now = () => new Date() } = {}) {
  const edits = []
  for (const ref of hide) edits.push({ op: 'hide', ref: checkedRef(ref) })
  for (const ref of unhide) edits.push({ op: 'unhide', ref: checkedRef(ref) })
  const { list, snapshot } = signNextHidden(dataDir, association, edits, newList, now().toISOString(), SOURCE_PANEL)
  return { list, snapshot }
}

// Only the canonical form: a different spelling of the same post would make
// two audit lines (and two panel decisions) disagree on which post it was.
function checkedRef (ref) {
  const parsed = parseHiddenRef(ref)
  if (parsed === null || hiddenRef(parsed.author, parsed.seq) !== ref) throw new TypeError('invalid post ref')
  return ref
}

// `publish(doc, protocol)` the snapshot, then `hiddenList` (or null) on
// channel 2 once the snapshot is delivered. -> { published, result, failed },
// `failed` the document the last publish sent.
async function publishBoth (publish, snapshot, hiddenList) {
  let failed = snapshot
  let result = await publish(snapshot)
  if (result && result.delivered === true && hiddenList !== null) {
    failed = hiddenList
    result = await publish(hiddenList, PROTOCOL_HIDDEN)
  }
  return { published: !!(result && result.delivered === true), result, failed }
}

function checkedKey (key) {
  if (typeof key !== 'string' || !HEX64_RE.test(key)) throw new TypeError('invalid key')
  return key
}

function listLine (snapshot) {
  if (snapshot === null) return 'lista vazia'
  return 'lista seq ' + snapshot.seq + ' de ' + snapshot.date + ': ' + snapshot.blocked.length + ' contas bloqueadas, ' +
    snapshot.revokedIssuers.length + ' emissores revogados'
}

function hiddenLine (list) {
  if (list === null) return 'publicações ocultas: nenhuma lista'
  return 'publicações ocultas: lista seq ' + list.seq + ' de ' + list.date + ': ' + list.hiddenPosts.length + ' publicações'
}

function certificateLine (state) {
  if (state === 'ok') return 'certificado: válido'
  if (state === 'missing') return 'certificado: ausente (use mod cert add)'
  return 'certificado: inválido (' + safe(state) + ')'
}

async function run (flags) {
  const sub = flags.positionals[0]
  const dataDir = flags.dataDir
  if (sub === 'init') {
    if (initChecks(dataDir, flags.association) === null) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    return withLock(dataDir, () => {
      const association = ensureConfig(dataDir, flags.association, flags.seeder)
      const publicKey = createKey(dataDir)
      print(flags, { association, publicKey }, 'chave da moderação: ' + publicKey)
      return 0
    })
  }
  if (sub === 'cert') {
    if (flags.positionals[1] !== 'add') throw new UsageError(USAGE)
    if (!flags.certFile) throw new UsageError('informe --cert-file <arquivo>')
    const association = checkConfig(dataDir, flags.association)
    return withLock(dataDir, () => {
      const result = addCert(dataDir, flags.certFile, association)
      print(flags, result, 'certificado da moderação gravado')
      return 0
    })
  }
  if (sub === 'show') {
    const association = checkConfig(dataDir, flags.association)
    const publicKey = publicKeyOrNull(dataDir)
    const certificate = certificateState(dataDir, publicKey, association)
    const snapshot = loadSnapshot(dataDir, association)
    const hiddenList = loadHiddenList(dataDir, association)
    const lines = [
      'associação: ' + association,
      'chave da moderação: ' + (publicKey === null ? 'ausente (use mod init)' : publicKey),
      certificateLine(certificate),
      listLine(snapshot),
      hiddenLine(hiddenList)
    ]
    print(flags, { association, publicKey, certificate, snapshot, hiddenList }, lines.join('\n'))
    return 0
  }
  if (sub === 'publish') {
    if (flags.positionals.length > 1) throw new UsageError(USAGE)
    if (flags.noPublish) throw new UsageError('--no-publish não se aplica a mod publish')
    const files = flags.files || []
    if (files.length > 1) throw new UsageError(USAGE)
    const association = checkConfig(dataDir, flags.association)
    const seeder = resolveSeeder(dataDir, flags)
    if (files.length === 1) {
      const list = loadRevokedSeedersFile(files[0], association)
      // The lock only serializes this send with the other mod commands:
      // nothing in the mod dir is read or written for it.
      return withLock(dataDir, () => publishRevokedSeeders(flags, list, association, seeder, files[0]))
    }
    return withLock(dataDir, () => republish(flags, dataDir, association, seeder))
  }
  if (sub === 'apply') {
    if (flags.positionals.length > 1) throw new UsageError(USAGE)
    // apply exists to publish and then acknowledge: an ack for a list no
    // seeder holds would empty the panel's queue for nothing.
    if (flags.noPublish) throw new UsageError('apply publica; não aceita --no-publish')
    // Loaded here: mod-apply.js requires this module for applySet.
    const modApply = require('../mod-apply')
    const server = modApply.checkServer(flags.server)
    const association = checkConfig(dataDir, flags.association)
    const seeder = resolveSeeder(dataDir, flags)
    // Decided before the lock and before any request: without a terminal
    // to review the changes, only --yes runs (and it applies blocks only).
    const interactive = !!(process.stdin.isTTY && process.stdout.isTTY)
    modApply.checkMode({ yes: flags.yes, interactive })
    return withLock(dataDir, () => modApply.apply({
      dir: dataDir,
      association,
      server,
      newList: flags.newList,
      json: flags.json,
      yes: flags.yes,
      interactive,
      publish: (doc, protocol) => sendTo(flags, doc, association, seeder, protocol)
    }))
  }
  if (Object.prototype.hasOwnProperty.call(OPS, sub)) {
    const key = listKey(flags.positionals[1])
    if (flags.positionals.length > 2) throw new UsageError(USAGE)
    const association = checkConfig(dataDir, flags.association)
    const seeder = flags.noPublish ? null : resolveSeeder(dataDir, flags)
    return withLock(dataDir, () => changeAndPublish(flags, dataDir, association, sub, key, seeder))
  }
  if (Object.prototype.hasOwnProperty.call(HIDE_OPS, sub)) {
    const ref = postRef(flags.positionals[1], flags.positionals[2])
    if (flags.positionals.length > 3) throw new UsageError(USAGE)
    const association = checkConfig(dataDir, flags.association)
    const seeder = flags.noPublish ? null : resolveSeeder(dataDir, flags)
    return withLock(dataDir, () => hideAndPublish(flags, dataDir, association, sub, ref, seeder))
  }
  throw new UsageError(USAGE)
}

// `protocol`: undefined for the snapshot, PROTOCOL_HIDDEN for the
// hidden-posts list, PROTOCOL_REVOKED_SEEDERS (with `compare`
// compareRevokedSeeders) for the revoked-seeders list (mod-publish.js).
// `stopOnNewer` (channel 3 only) is passed only when set, so the options of
// channels 1 and 2 stay as they were.
function sendTo (flags, snapshot, association, seeder, protocol, compare, stopOnNewer) {
  const opts = {
    snapshot,
    protocol,
    compare,
    association,
    seeder,
    bootstrap: flags.bootstrap,
    host: flags.dhtHost,
    timeoutMs: flags.timeoutMs || modPublish.DEFAULT_TIMEOUT_MS
  }
  if (stopOnNewer) opts.stopOnNewer = true
  return modPublish.publish(opts)
}

function conflictMessage (snapshot) {
  return 'o semeador já tem outra lista com o mesmo número (seq ' + snapshot.seq + '); isto acontece ao restaurar uma cópia antiga da moderação'
}

// The one-line error `mod apply` exits with when a publish was not delivered.
function publishFailedMessage (result, snapshot) {
  if (result && result.unsupported) return 'o semeador ainda não recebe a lista de publicações ocultas; rode mod publish depois de atualizar o semeador'
  return result && result.conflict ? conflictMessage(snapshot) : 'não foi possível publicar a lista'
}

// The signed list stays in blocklist.json; `mod publish` re-sends it.
// A conflict (mod-publish.js header: the seeder holds another list with the
// same seq, typically after restoring an old backup of this dir) has its
// own message: re-sending the same list would never succeed.
function publishFailed (result, snapshot) {
  if (result && result.unsupported) {
    process.stderr.write('erro: o semeador ainda não recebe a lista de publicações ocultas\n')
    process.stderr.write('a lista ficou gravada; rode mod publish depois de atualizar o semeador\n')
    return 1
  }
  if (result && result.conflict) {
    process.stderr.write('erro: ' + conflictMessage(snapshot) + '\n')
    process.stderr.write('faça uma nova alteração (ela recebe um número maior) ou rode mod publish depois de recuperar a lista mais recente\n')
    return 1
  }
  process.stderr.write('erro: não foi possível publicar a lista\n')
  process.stderr.write('a lista ficou gravada; rode mod publish quando o semeador estiver no ar\n')
  return 1
}

async function changeAndPublish (flags, dataDir, association, sub, key, seeder) {
  const { snapshot, hiddenList, changed } = change(dataDir, association, sub, key, flags.newList)
  if (!flags.json) {
    process.stdout.write((changed ? OPS[sub].changed : OPS[sub].same) + key + '\n')
    process.stdout.write('lista seq ' + snapshot.seq + ' gravada\n')
    if (hiddenList !== null) process.stdout.write(RESIGNED_HIDDEN + hiddenList.seq + '\n')
  }
  let published = false
  let result = null
  let failed = snapshot
  if (!flags.noPublish) {
    result = await sendTo(flags, snapshot, association, seeder)
    published = result.delivered
    if (published && hiddenList !== null) {
      failed = hiddenList
      result = await sendTo(flags, hiddenList, association, seeder, PROTOCOL_HIDDEN)
      published = result.delivered
    }
  }
  if (flags.json) {
    process.stdout.write(jsonLine(hiddenList === null ? { op: sub, key, changed, published, snapshot } : { op: sub, key, changed, published, snapshot, hiddenList }) + '\n')
  } else if (flags.noPublish) {
    process.stdout.write('lista não publicada (--no-publish)\n')
  } else if (published) {
    process.stdout.write('lista publicada\n')
  }
  if (!flags.noPublish && !published) return publishFailed(result, failed)
  return 0
}

async function hideAndPublish (flags, dataDir, association, sub, ref, seeder) {
  const { list, had, snapshot } = signNextHidden(dataDir, association, [{ op: sub, ref }], flags.newList, new Date().toISOString())
  const changed = HIDE_OPS[sub].add ? !had[0] : had[0]
  if (!flags.json) {
    process.stdout.write((changed ? HIDE_OPS[sub].changed : HIDE_OPS[sub].same) + ref + '\n')
    process.stdout.write('lista de publicações ocultas seq ' + list.seq + ' gravada\n')
    if (snapshot !== null) process.stdout.write(RESIGNED_SNAPSHOT + snapshot.seq + '\n')
  }
  let published = false
  let result = null
  let failed = list
  if (!flags.noPublish) {
    if (snapshot !== null) {
      failed = snapshot
      result = await sendTo(flags, snapshot, association, seeder)
    }
    if (snapshot === null || result.delivered) {
      failed = list
      result = await sendTo(flags, list, association, seeder, PROTOCOL_HIDDEN)
    }
    published = result.delivered
  }
  if (flags.json) {
    process.stdout.write(jsonLine(snapshot === null ? { op: sub, post: ref, changed, published, list } : { op: sub, post: ref, changed, published, list, snapshot }) + '\n')
  } else if (flags.noPublish) {
    process.stdout.write('lista não publicada (--no-publish)\n')
  } else if (published) {
    process.stdout.write('lista publicada\n')
  }
  if (!flags.noPublish && !published) return publishFailed(result, failed)
  return 0
}

// `mod publish`: the stored lists, unchanged (no seq bump, no audit line):
// the snapshot, then the hidden-posts list when this dir has one.
async function republish (flags, dataDir, association, seeder) {
  const snapshot = loadSnapshot(dataDir, association)
  const hiddenList = loadHiddenList(dataDir, association)
  if (snapshot === null && hiddenList === null) throw new Error('nenhuma lista para publicar')
  if (snapshot !== null) {
    const result = await sendTo(flags, snapshot, association, seeder)
    if (!result.delivered) {
      if (flags.json) process.stdout.write(jsonLine({ op: 'publish', published: false, snapshot }) + '\n')
      return publishFailed(result, snapshot)
    }
    if (!flags.json) process.stdout.write('lista seq ' + snapshot.seq + ' publicada\n')
  }
  if (hiddenList !== null) {
    const result = await sendTo(flags, hiddenList, association, seeder, PROTOCOL_HIDDEN)
    if (!result.delivered) {
      if (flags.json) process.stdout.write(jsonLine({ op: 'publish', published: false, snapshot, hiddenList }) + '\n')
      return publishFailed(result, hiddenList)
    }
    if (!flags.json) process.stdout.write('lista de publicações ocultas seq ' + hiddenList.seq + ' publicada\n')
  }
  if (flags.json) process.stdout.write(jsonLine(hiddenList === null ? { op: 'publish', published: true, snapshot } : { op: 'publish', published: true, snapshot, hiddenList }) + '\n')
  return 0
}

// The revoked-seeders list in the { v: 1, list } file `assoc revoke-seeder`
// writes, verified for this association before anything is sent. Read as
// assoc.js reads it: never through a symlink, never blocking on a FIFO.
function loadRevokedSeedersFile (file, association) {
  let text
  try {
    text = readRegularFile(file)
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('arquivo não encontrado: ' + safe(file))
    if (err.code === 'NOT_REGULAR') throw new Error('não é um arquivo comum: ' + safe(file))
    throw err
  }
  let data = null
  try {
    data = JSON.parse(text)
  } catch {}
  const list = data !== null && typeof data === 'object' && data.v === 1 ? data.list : undefined
  const verdict = verifyRevokedSeeders(list, association)
  if (!verdict.ok) throw new Error('lista de semeadores revogados inválida (' + safe(verdict.reason) + ')')
  return list
}

// Why a channel 3 send was not delivered, for --json (a timeout has none).
function revokedSeedersReason (result) {
  if (!result) return null
  if (result.unsupported) return 'unsupported'
  if (result.conflict) return 'conflict'
  if (result.newer) return 'newer'
  return null
}

function targetIsRevoked (list, seeder) {
  if (typeof seeder !== 'string') return false
  const target = seeder.toLowerCase()
  return list.revokedSeeders.some((k) => k.toLowerCase() === target)
}

// `mod publish --file`: one send on channel 3, never retried. A seeder from
// before the channel refuses it, which no resend fixes; nor does a resend
// fix a seeder that holds another list under the same seq or a newer one
// (channel 3 orders by seq alone): only a higher seq from assoc
// revoke-seeder does.
async function publishRevokedSeeders (flags, list, association, seeder, file) {
  // Sending to a seeder the list revokes stays possible (an honest one
  // relays its own revocation, and an un-revoke must reach it), but a rogue
  // one, or a clone with its stolen key, can confirm and relay nothing.
  const targetRevoked = targetIsRevoked(list, seeder)
  if (targetRevoked) {
    process.stderr.write('aviso: esta lista revoga o próprio semeador de destino; a confirmação dele não prova que ela chegue aos outros\n')
    process.stderr.write('publique também por um semeador que a lista não revoga (mod publish --file ' + safe(file) + ' --seeder <chave>)\n')
  }
  const result = await sendTo(flags, list, association, seeder, PROTOCOL_REVOKED_SEEDERS, compareRevokedSeeders, true)
  const published = !!(result && result.delivered === true)
  if (flags.json) {
    const reason = published ? null : revokedSeedersReason(result)
    const out = { op: 'publish', published, revokedSeeders: list }
    if (targetRevoked) out.targetRevoked = true
    if (reason !== null) out.reason = reason
    if (reason === 'newer') out.seederSeq = result.newerSeq
    process.stdout.write(jsonLine(out) + '\n')
  } else if (published) {
    process.stdout.write('lista de semeadores revogados seq ' + list.seq + ' publicada\n')
  }
  if (published) return 0
  if (result && result.unsupported) {
    process.stderr.write('erro: o semeador ainda não recebe a lista de semeadores revogados\n')
    process.stderr.write('atualize o semeador e rode mod publish --file de novo\n')
    return 1
  }
  if (result && result.conflict) {
    process.stderr.write('erro: o semeador já tem outra lista de semeadores revogados com o mesmo número (seq ' + list.seq + ')\n')
    process.stderr.write('gere a próxima com assoc revoke-seeder (ela recebe um número maior) e publique essa\n')
    return 1
  }
  if (result && result.newer) {
    process.stderr.write('erro: o semeador já tem uma lista de semeadores revogados mais nova (seq ' + safe(String(result.newerSeq)) + ', esta é seq ' + list.seq + ')\n')
    process.stderr.write('publique a lista mais recente ou gere a próxima com assoc revoke-seeder\n')
    return 1
  }
  process.stderr.write('erro: não foi possível publicar a lista\n')
  process.stderr.write('rode mod publish --file de novo quando o semeador estiver no ar\n')
  return 1
}

// For mod-apply.js: key -> source ('operacao' | 'painel') of the LAST
// 'block' line of each of `keys` in moderation.jsonl. A key with no block
// line (a list copied from another dir, or older than the log) and a line
// without the field read as 'operacao': a block made outside the panel.
// Unreadable lines are skipped.
function blockSources (dataDir, keys) {
  return lastSources(dataDir, keys, 'block', 'member')
}

// hideSources is blockSources for the hidden-posts list: ref -> source of
// the LAST 'hide' line of each of `refs`.
function hideSources (dataDir, refs) {
  return lastSources(dataDir, refs, 'hide', 'post')
}

function lastSources (dataDir, values, op, field) {
  const wanted = new Set(values)
  const sources = new Map()
  for (const value of wanted) sources.set(value, SOURCE_OPERATOR)
  if (wanted.size === 0) return sources
  let text
  try {
    text = fs.readFileSync(path.join(dataDir, LOG_FILE), 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return sources
    throw err
  }
  for (const raw of text.split('\n')) {
    if (raw === '') continue
    let line
    try {
      line = JSON.parse(raw)
    } catch {
      continue
    }
    if (line === null || typeof line !== 'object' || line.op !== op || !wanted.has(line[field])) continue
    sources.set(line[field], line.source === SOURCE_PANEL ? SOURCE_PANEL : SOURCE_OPERATOR)
  }
  return sources
}

// For mod-apply.js: the key pair and the certificate, 'moderação não
// certificada' when either file is missing (a damaged or foreign one keeps
// its own message).
function loadModerator (dataDir, association) {
  let keyPair
  try {
    keyPair = loadKeyPairFile(path.join(dataDir, KEY_FILE))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('moderação não certificada')
    throw err
  }
  const publicKey = b4a.toString(keyPair.publicKey, 'hex')
  if (!fs.existsSync(path.join(dataDir, CERT_FILE))) throw new Error('moderação não certificada')
  return { keyPair, publicKey, certificate: loadCert(dataDir, publicKey, association) }
}

module.exports = {
  applySet,
  applyHidden,
  publishBoth,
  blockSources,
  hideSources,
  NO_LIST,
  NO_HIDDEN_LIST,
  SOURCE_OPERATOR,
  SOURCE_PANEL,
  loadModerator,
  loadSnapshot,
  loadHiddenList,
  publishFailedMessage,
  commands: {
    mod: { summary: 'chave da moderação e lista de bloqueio assinada', run }
  }
}

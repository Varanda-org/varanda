// Association data dir: key pair, certificate issuing and audit logs (docs/protocol.md section 1).
const fs = require('#fs')
const path = require('#path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const cert = require('./cert')
const revocations = require('./seeder-revocations')

const DAY_MS = 86400000
const MAX_VALID_DAYS = 400
const REVOKED_SEEDERS_FILE = 'revoked-seeders.json'
const REVOKED_SEEDERS_LOG = 'revoked-seeders.jsonl'
const FSYNC_DIR_IGNORED = new Set(['EISDIR', 'EPERM', 'EINVAL'])

function keyFile (dir) {
  return path.join(dir, 'association.json')
}

function codedError (message, code) {
  const err = new Error(message)
  err.code = code
  return err
}

// Appends one line to a private audit log (created 0o600, tightened if it already
// existed). Opened with O_NOFOLLOW and O_NONBLOCK (a planted FIFO is refused at
// once instead of blocking until a reader shows up: ENXIO with no reader, or
// the fstat check below) and checked on the descriptor BEFORE anything is
// written, so a planted symlink (or any non-regular file) is refused and its
// target never touched; a regular file is then written normally.
function appendPrivate (file, line) {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  let fd
  try {
    fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
  } catch (err) {
    if (err.code === 'ELOOP' || err.code === 'EMLINK') throw new Error('registro de auditoria é um link simbólico')
    if (err.code === 'ENXIO') throw new Error('registro de auditoria inválido')
    throw err
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('registro de auditoria inválido')
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, line)
  } finally {
    fs.closeSync(fd)
  }
}

function lstatExists (file) {
  try {
    fs.lstatSync(file)
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

function initAssociation (dir) {
  cert.refuseSymlinkDir(dir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  cert.refuseSymlinkDir(dir)
  fs.chmodSync(dir, 0o700)
  const file = keyFile(dir)
  if (lstatExists(file)) throw codedError('associação já existe', 'ALREADY_INITIALIZED')
  const kp = cert.generateAssociationKeyPair()
  try {
    // No-clobber publish (hard link): of two concurrent inits exactly one succeeds.
    cert.saveAssociationKeyPair(file, kp)
  } catch (err) {
    if (err.code === 'EEXIST') throw codedError('associação já existe', 'ALREADY_INITIALIZED')
    throw err
  }
  return { publicKey: b4a.toString(kp.publicKey, 'hex') }
}

function loadKeyPair (dir) {
  cert.refuseSymlinkDir(dir)
  const file = keyFile(dir)
  // lstat: a dangling planted symlink is not "not initialized", it is refused
  // by the O_NOFOLLOW read below.
  if (!lstatExists(file)) throw codedError('associação não inicializada', 'NOT_INITIALIZED')
  return cert.loadAssociationKeyPair(file)
}

function showAssociation (dir) {
  const kp = loadKeyPair(dir)
  return { publicKey: b4a.toString(kp.publicKey, 'hex') }
}

function issueCertificate (dir, { member, ageBand = '18+', method = 'stub' } = {}) {
  const kp = loadKeyPair(dir)
  const issued = cert.createCert({ member, ageBand, method }, kp)
  // TODO(phase1): the real age-check vendor decides here; today the operator asserts the age band.
  // Store only public key, age band, method and date — never a face image or a document.
  const line = JSON.stringify({
    member: issued.member,
    ageBand: issued.ageBand,
    method: issued.method,
    date: issued.date
  }) + '\n'
  appendPrivate(path.join(dir, 'members.jsonl'), line)
  return issued
}

// Without validDays the certificate stays v1 (no expiry), so scripts that
// never pass it keep today's output.
function issueSeederCertificate (dir, { seeder, validDays } = {}) {
  if (validDays !== undefined && validDays !== null &&
      (!Number.isSafeInteger(validDays) || validDays < 1 || validDays > MAX_VALID_DAYS)) {
    throw new TypeError('validDays must be an integer from 1 to ' + MAX_VALID_DAYS)
  }
  const kp = loadKeyPair(dir)
  let issued
  if (validDays === undefined || validDays === null) {
    issued = cert.createSeederCert({ seeder }, kp)
  } else {
    const date = new Date().toISOString()
    const expires = new Date(Date.parse(date) + validDays * DAY_MS).toISOString()
    issued = cert.createSeederCert({ seeder, date, expires }, kp)
  }
  // Only the seeder key and the dates are recorded: never a signature or a secret.
  const entry = { seeder: issued.seeder, date: issued.date }
  if (issued.expires !== undefined) entry.expires = issued.expires
  appendPrivate(path.join(dir, 'seeders.jsonl'), JSON.stringify(entry) + '\n')
  return issued
}

function invalidRevokedList () {
  return new Error('lista de semeadores revogados gravada inválida')
}

function notRegularFile () {
  const err = new Error('não é um arquivo comum')
  err.code = 'NOT_REGULAR'
  return err
}

// Reads a whole file without following a symlink and without blocking on a
// FIFO (O_NONBLOCK; the fstat check then refuses it). ENOENT keeps its code;
// a symlink, FIFO, socket or directory is NOT_REGULAR.
function readRegularFile (file) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  let fd
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch (err) {
    if (err.code === 'ELOOP' || err.code === 'EMLINK' || err.code === 'ENXIO' || err.code === 'EISDIR') throw notRegularFile()
    throw err
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw notRegularFile()
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}

// The stored list ({ v: 1, list }) verified for this association, or null
// when there is none. Anything else (a symlink, a torn or foreign file) is an
// error and the file is left as is: restarting at seq 1 would publish a list
// that every peer holding the old one ignores.
function readRevokedList (file, associationHex) {
  let raw
  try {
    raw = readRegularFile(file)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw invalidRevokedList()
  }
  let wrapper
  try { wrapper = JSON.parse(raw) } catch { throw invalidRevokedList() }
  if (!cert.isPlainObject(wrapper) || !cert.hasExactKeys(wrapper, ['v', 'list']) || wrapper.v !== 1) throw invalidRevokedList()
  if (!revocations.verifyRevokedSeeders(wrapper.list, associationHex).ok) throw invalidRevokedList()
  return wrapper.list
}

// Same publish as store.js writeJsonAtomic (exclusive temp file, never through
// a symlink, fsync, rename, fsync of the dir), kept here so assoc.js does not
// load the store.
function writePrivateAtomic (file, obj) {
  const dir = path.dirname(file)
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + b4a.toString(crypto.randomBytes(6), 'hex') + '.tmp')
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  let published = false
  try {
    try {
      fs.fchmodSync(fd, 0o600)
      fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
    published = true
  } finally {
    if (!published) {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
  let dirFd
  try {
    dirFd = fs.openSync(dir, fs.constants.O_RDONLY)
    fs.fsyncSync(dirFd)
  } catch (err) {
    // As store.js fsyncDir: only a platform that cannot fsync a directory.
    if (!FSYNC_DIR_IGNORED.has(err.code)) throw err
  } finally {
    if (dirFd !== undefined) {
      try { fs.closeSync(dirFd) } catch {}
    }
  }
}

// The seqs the audit log has a line for, and whether its last line is torn
// (no final newline: a crash mid-append), so the next line starts on its own.
// A torn or foreign line is skipped; a log that is not a regular file is
// refused here as appendPrivate refuses it.
function readAudit (logFile) {
  let text
  try {
    text = readRegularFile(logFile)
  } catch (err) {
    if (err.code === 'ENOENT') return { seqs: new Set(), torn: false }
    if (err.code === 'NOT_REGULAR') throw new Error('registro de auditoria inválido')
    throw err
  }
  const seqs = new Set()
  for (const raw of text.split('\n')) {
    if (raw === '') continue
    try {
      const line = JSON.parse(raw)
      if (line !== null && typeof line === 'object') seqs.add(line.seq)
    } catch {}
  }
  return { seqs, torn: text !== '' && !text.endsWith('\n') }
}

// Adds (or with undo removes) a seeder key in the association-signed list of
// revoked seeders. An unchanged set signs and writes nothing, so seq only
// moves when the list does. The audit log records the key, the operation, the
// seq and the date: never a signature or a secret. The whole read-modify-write
// holds the data-dir lock (store.js lockDataDir), so two concurrent revokes
// never sign the same seq; a held lock rejects with LOCKED. A retry after a
// crash between the list and its audit line finds the list already in the
// requested state and adds the missing line for that seq.
async function revokeSeeder (dir, { seeder, undo = false } = {}) {
  if (!cert.isHex(seeder, 32)) throw new TypeError('seeder must be 64 hex characters')
  const key = seeder.toLowerCase()
  const kp = loadKeyPair(dir)
  // Loaded here, not at the top: only this command needs the lock.
  const { lockDataDir } = require('./store')
  const release = await lockDataDir(dir)
  try {
    const associationHex = b4a.toString(kp.publicKey, 'hex')
    const file = path.join(dir, REVOKED_SEEDERS_FILE)
    const logFile = path.join(dir, REVOKED_SEEDERS_LOG)
    const op = undo ? 'unrevoke' : 'revoke'
    const previous = readRevokedList(file, associationHex)
    const audit = readAudit(logFile)
    const auditLine = (list) => (audit.torn ? '\n' : '') + JSON.stringify({ op, seeder: key, seq: list.seq, date: list.date }) + '\n'
    const keys = new Set(previous ? previous.revokedSeeders : [])
    if (undo ? !keys.has(key) : keys.has(key)) {
      if (previous && !audit.seqs.has(previous.seq)) appendPrivate(logFile, auditLine(previous))
      return { list: previous, changed: false, file }
    }
    if (undo) {
      keys.delete(key)
    } else {
      if (keys.size >= revocations.MAX_REVOKED_SEEDERS) throw new Error('lista cheia (máximo ' + revocations.MAX_REVOKED_SEEDERS + ')')
      keys.add(key)
    }
    const list = revocations.createRevokedSeeders({ seq: previous ? previous.seq + 1 : 1, revokedSeeders: [...keys] }, kp)
    writePrivateAtomic(file, { v: 1, list })
    appendPrivate(logFile, auditLine(list))
    return { list, changed: true, file }
  } finally {
    release()
  }
}

// The association signs a delegation to the account service's issuer key. Only the
// issuer key and the date are recorded: never a signature or a secret. No key is
// generated here: the issuer pair lives in the account volume.
function issueIssuerCertificate (dir, { issuer } = {}) {
  const kp = loadKeyPair(dir)
  // Checked before signing so a mistyped association key is a clear error (createIssuerCert refuses it too).
  if (typeof issuer === 'string' && issuer.toLowerCase() === b4a.toString(kp.publicKey, 'hex')) {
    throw new TypeError('issuer must differ from the association')
  }
  const issued = cert.createIssuerCert({ issuer }, kp)
  const line = JSON.stringify({ issuer: issued.issuer, date: issued.date }) + '\n'
  appendPrivate(path.join(dir, 'issuers.jsonl'), line)
  return issued
}

// The association signs a delegation to the moderation key (blocklist
// snapshots, packages/core/lib/blocklist.js). Only the moderator key and the
// date are recorded: never a signature or a secret. No key is generated here:
// the moderator pair lives in the moderation dir (`mod init`).
function issueModeratorCertificate (dir, { moderator } = {}) {
  const kp = loadKeyPair(dir)
  // Checked before signing so a mistyped association key is a clear error (createModeratorCert refuses it too).
  if (typeof moderator === 'string' && moderator.toLowerCase() === b4a.toString(kp.publicKey, 'hex')) {
    throw new TypeError('moderator must differ from the association')
  }
  const issued = cert.createModeratorCert({ moderator }, kp)
  const line = JSON.stringify({ moderator: issued.moderator, date: issued.date }) + '\n'
  appendPrivate(path.join(dir, 'moderators.jsonl'), line)
  return issued
}

module.exports = {
  initAssociation,
  showAssociation,
  issueCertificate,
  issueSeederCertificate,
  issueIssuerCertificate,
  issueModeratorCertificate,
  revokeSeeder,
  readRegularFile,
  appendPrivate
}

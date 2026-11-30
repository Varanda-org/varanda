'use strict'

const fs = require('#fs')
const path = require('#path')
const process = require('#process')
const { randomBytes, discoveryKey } = require('hypercore-crypto')
const b4a = require('b4a')
const sodium = require('sodium-universal')
const Corestore = require('corestore')
const { validateRecord, decodeBlock, MAX_BLOCK_BYTES, MAX_LOG_BLOCKS, MAX_LOG_BYTES } = require('./records')
const { presentState, tagHidden } = require('./deletion')
const { nextHeld } = require('./sparse-held')
const { linkNew } = require('./link-new')
const { ensureDataFormat } = require('./data-format')

// Private directory: created 0o700 and tightened to 0o700 when it exists.
// Follows symlinks: the data dir itself may be a symlink the user chose.
function privateDir (dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
}

// <dataDir>/store holds the Corestore primary key: a symlink there is
// refused (checked with lstat before and after the mkdir, so a link is never
// followed by the chmod), as is anything that is not a real directory.
function privateStoreDir (dir) {
  const refuse = () => {
    const err = new Error('store/ não é um diretório (link simbólico recusado): ' + dir)
    err.code = 'STORE_INVALID'
    return err
  }
  const check = () => {
    try {
      if (!fs.lstatSync(dir).isDirectory()) throw refuse()
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
  }
  check()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  check()
  fs.chmodSync(dir, 0o700)
}

const LOCK_DIR = '.varanda-lock'
const LOCK_PID = 'pid'
// A lock dir without a readable owner may be a peer between its mkdir and
// its owner write. It is stale only once the lock dir's own mtime is older
// than LOCK_GRACE_MS (measured from the directory, never from our call), so
// a lock another process created a moment ago is never taken over. Before
// giving up with LOCKED, a young owner-less lock is re-read for up to
// LOCK_WAIT_MS in case its owner publishes meanwhile.
const LOCK_GRACE_MS = 10000
const LOCK_WAIT_MS = 1000
// lockDir -> the owner token this process wrote into it.
const heldLocks = new Map()
let exitHookArmed = false

function lockedError () {
  const err = new Error('diretório de dados em uso')
  err.code = 'LOCKED'
  return err
}

function invalidLockError (lockDir) {
  const err = new Error('lock inválido (não é um diretório): ' + lockDir)
  err.code = 'LOCK_INVALID'
  return err
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Whether a lock pid can be a live owner. EPERM means the process belongs to
// another user: the data dir is 0o700 and ours, so such a process cannot own
// this lock and the lock is stale. Residual risk: a dead owner's pid reused
// by a live process of the same user reads as alive, and the lock then stays
// LOCKED until the user removes <dataDir>/.varanda-lock by hand (README).
function pidAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Whether a lock is held by a live owner. Our own pid is live only with a
// token this process holds: our pid with any other token (or none) was
// written by a dead process that had the same pid, e.g. the previous run of
// a restarted container, where the seeder is pid 1 every time.
function liveOwner (info) {
  if (info.pid === process.pid) return info.token !== null && [...heldLocks.values()].includes(info.token)
  return pidAlive(info.pid)
}

// The owner file holds `<pid> <token>` (token: 32 random hex). A bare pid
// (older format) still names a live or dead owner, without a token.
function parseOwner (raw) {
  const m = /^([1-9][0-9]{0,9})(?: ([0-9a-f]{32}))?$/.exec(raw === null ? '' : raw.trim())
  return m ? { pid: Number(m[1]), token: m[2] || null } : { pid: null, token: null }
}

function readOwnerRaw (lockDir) {
  try {
    return fs.readFileSync(path.join(lockDir, LOCK_PID), 'utf8')
  } catch {
    return null
  }
}

function readLockToken (lockDir) {
  return parseOwner(readOwnerRaw(lockDir)).token
}

// Snapshot of a lock dir: its identity (dev, ino), its mtime and the exact
// owner-file content. null when the lock path does not exist. Never follows
// a symlink: a lock path that is not a real directory (symlink, file,
// anything else) throws LOCK_INVALID.
function inspectLock (lockDir) {
  let st = null
  try {
    st = fs.lstatSync(lockDir)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  if (!st.isDirectory()) throw invalidLockError(lockDir)
  const raw = readOwnerRaw(lockDir)
  return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, raw, ...parseOwner(raw) }
}

function sameLock (a, b) {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino && a.raw === b.raw
}

// Whether the live lock is still the one inspected as stale. (dev, ino) does
// not identify a lock dir over time: a removed lock dir's inode is reused by
// the next mkdir (Linux does so at once), and a lock between its mkdir and
// its owner write has no owner content, exactly like an owner-less stale
// lock. The mtime tells them apart: an owner-less lock is stale only when its
// mtime is LOCK_GRACE_MS away from now, a fresh one's is not.
function sameStaleLock (current, stale) {
  return sameLock(current, stale) && current.mtimeMs === stale.mtimeMs
}

// Published by rename, so a reader never sees a partial owner. The temp
// name carries our token, so a failure only ever unlinks our own file.
function writeLockOwner (lockDir, token) {
  const tmp = path.join(lockDir, LOCK_PID + '.' + token + '.tmp')
  try {
    fs.writeFileSync(tmp, process.pid + ' ' + token + '\n', { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, path.join(lockDir, LOCK_PID))
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

// Removes the lock dir only when the token read back from it is ours.
function removeIfOurs (lockDir, token) {
  try {
    if (readLockToken(lockDir) === token) fs.rmSync(lockDir, { recursive: true, force: true })
  } catch {}
}

// Releases one acquisition: only the given token, never whatever token is
// current for the path (a later opener's lock is not ours to remove).
// Synchronous, so it also runs from the process 'exit' hook.
function releaseLock (lockDir, token) {
  if (heldLocks.get(lockDir) === token) heldLocks.delete(lockDir)
  removeIfOurs(lockDir, token)
}

function releaseAllLocks () {
  for (const [lockDir, token] of [...heldLocks]) releaseLock(lockDir, token)
}

// Takeover mutex: <lockDir>.takeover, a file created exclusively holding our
// token. Only its holder moves a stale lock, so two processes recovering the
// same stale lock never move each other's fresh lock. A mutex left by a
// crashed holder is removed once its mtime is LOCK_GRACE_MS old (and only if
// its content is still what was read).
function tryMutex (mutex, token) {
  try {
    fs.writeFileSync(mutex, token, { flag: 'wx', mode: 0o600 })
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  }
  try {
    const raw = fs.readFileSync(mutex, 'utf8')
    if (Date.now() - fs.statSync(mutex).mtimeMs >= LOCK_GRACE_MS && fs.readFileSync(mutex, 'utf8') === raw) {
      fs.unlinkSync(mutex)
    }
  } catch {}
  return false
}

function releaseMutex (mutex, token) {
  try {
    if (fs.readFileSync(mutex, 'utf8') === token) fs.unlinkSync(mutex)
  } catch {}
}

// Under the takeover mutex, re-checks that lockDir is still exactly the lock
// inspected as stale (same dir identity and mtime, same owner content: see
// sameStaleLock), moves it aside (atomic rename) and deletes the aside copy
// only if it is still that exact stale lock (same identity and owner
// content: nobody but the mutex holder replaces a stale lock, so only its
// content can change once checked). Anything else (e.g. a hung pid-less
// owner that published while we moved it) is renamed back, and the caller
// re-inspects. If renaming it
// back fails (a racer already made a new lock dir), the moved lock is never
// deleted: it stays at <lockDir>.stale-<hex> and we throw LOCKED. Its owner,
// if alive, keeps running; its release is then a no-op (the token at lockDir
// is not its own) and the RocksDB lock of store/ is the backstop. Returns
// false when another process holds the mutex (the caller waits and retries).
function takeOverLock (lockDir, stale, token) {
  const mutex = lockDir + '.takeover'
  if (!tryMutex(mutex, token)) return false
  try {
    if (!sameStaleLock(inspectLock(lockDir), stale)) return true
    const aside = lockDir + '.stale-' + b4a.toString(randomBytes(6), 'hex')
    try {
      fs.renameSync(lockDir, aside)
    } catch (err) {
      if (err.code === 'ENOENT') return true
      throw err
    }
    if (sameLock(inspectLock(aside), stale)) {
      fs.rmSync(aside, { recursive: true, force: true })
      return true
    }
    try {
      fs.renameSync(aside, lockDir)
    } catch {
      throw lockedError()
    }
    return true
  } finally {
    releaseMutex(mutex, token)
  }
}

// Exclusive data-dir lock: an atomic mkdir of <dataDir>/.varanda-lock holding
// `<pid> <token>`. A live owner (this process included, when the token is one
// it holds) means LOCKED; a dead owner (or another user's pid, or our own pid
// with a token we do not hold) is taken over; a missing or garbage owner is
// taken over only once the lock dir's mtime is LOCK_GRACE_MS in the past (or
// more than LOCK_GRACE_MS in the future: clock skew), else LOCKED after
// LOCK_WAIT_MS. A lock path that is not a real directory is LOCK_INVALID at
// once. Returns { lockDir, token } for this acquisition.
//
// lock 'worklet' (the app's Bare worklet, where pids mean nothing: every
// worklet shares the app's pid) never probes a pid: an existing lock is
// LOCKED, whether held by this process (heldLocks) or found on disk, unless
// `recover` is true, which runs the same takeover as a stale posix lock. The
// host passes recover only on a cold app start or after it terminated and
// awaited the previous worklet; there is no same-pid heuristic. The lock
// file content, heldLocks and the release are the same in both modes.
async function acquireLock (dataDir, { lock, recover }) {
  const lockDir = path.join(dataDir, LOCK_DIR)
  const token = b4a.toString(randomBytes(16), 'hex')
  const waitUntil = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 })
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const info = inspectLock(lockDir)
      if (info === null) {
        // Removed between our mkdir and our lstat: yield, then retry.
        await sleep(10)
        continue
      }
      if (lock === 'worklet') {
        // Held by this process under any spelling of the path (relative,
        // absolute, a symlink alias): the owner token on disk is one of ours.
        const ours = heldLocks.has(lockDir) || (info.token !== null && [...heldLocks.values()].includes(info.token))
        if (ours || !recover) throw lockedError()
        if (!takeOverLock(lockDir, info, token)) await sleep(20)
        continue
      }
      if (info.pid !== null && liveOwner(info)) throw lockedError()
      const age = Date.now() - info.mtimeMs
      if (info.pid === null && age < LOCK_GRACE_MS && age > -LOCK_GRACE_MS) {
        if (Date.now() >= waitUntil) throw lockedError()
        await sleep(50)
        continue
      }
      if (!takeOverLock(lockDir, info, token)) await sleep(20)
      continue
    }
    try {
      writeLockOwner(lockDir, token)
    } catch (err) {
      // Never removes a lock that is not ours: our owner-less dir is left
      // and ages out after LOCK_GRACE_MS like any crash leftover.
      removeIfOurs(lockDir, token)
      throw err
    }
    if (readLockToken(lockDir) !== token) throw lockedError()
    heldLocks.set(lockDir, token)
    if (!exitHookArmed) {
      exitHookArmed = true
      if (typeof process.on === 'function') process.on('exit', releaseAllLocks)
    }
    return { lockDir, token }
  }
}

// The data directory is single-process: openStore takes the data-dir lock
// BEFORE the Corestore (and its RocksDB) is constructed, so a second opener
// fails with LOCKED without touching <dataDir>/store. The lock is released
// when the store closes successfully, or synchronously on process exit. If
// the Corestore close fails, the lock stays held (the exit hook still
// releases it) and the error propagates. dataDir and <dataDir>/store are
// private (0o700): the Corestore primary key, from which the diary signing
// key derives, lives under <dataDir>/store (a symlink there is refused).
// Each openStore releases only its own acquisition (its token), at most
// once: closing a store again after a later openStore took the lock never
// touches that later lock.
//
// Options: `lock` is 'posix' (the default: pid probing and stale takeover,
// see acquireLock) or 'worklet' (no pid probing; `recover` lets the host
// take over a lock left by a previous worklet); anything else is refused
// before the disk is touched. `suspend`, when given, is passed to Corestore
// (corestore 7 suspends on Android only with `suspend: true`); when
// undefined, Corestore is constructed as before.
// `dataFormat` ({ target, migrations }) is a test and rollout seam for the
// data-dir format migration (lib/data-format.js); undefined means the module
// constants. There is no CLI flag.
async function openStore (dataDir, { lock = 'posix', recover = false, suspend, dataFormat } = {}) {
  if (lock !== 'posix' && lock !== 'worklet') throw new Error('lock inválido')
  privateDir(dataDir)
  const { lockDir, token } = await acquireLock(dataDir, { lock, recover })
  let released = false
  const release = () => {
    if (released) return
    released = true
    releaseLock(lockDir, token)
  }
  let store = null
  try {
    // After the lock and before the Corestore exists: a migration never
    // runs with the store open.
    await ensureDataFormat(dataDir, dataFormat)
    privateStoreDir(path.join(dataDir, 'store'))
    store = newCorestore(path.join(dataDir, 'store'), suspend)
    await store.ready()
  } catch (err) {
    let closed = true
    if (store !== null) {
      try { await store.close() } catch { closed = false }
    }
    // A failed close keeps the lock (released on exit); the ready() failure
    // is what gets rethrown either way.
    if (closed) release()
    throw err
  }
  const close = store.close.bind(store)
  store.close = async function (...args) {
    const result = await close(...args)
    release()
    return result
  }
  return store
}

// The data-dir lock alone, for a command that edits files in a data dir
// without a Corestore (apps/cli `mod`: read-modify-write of blocklist.json).
// Exactly the lock openStore takes in its default 'posix' mode (acquireLock),
// so such commands exclude each other and any openStore on the same dir.
// Rejects with LOCKED ('diretório de dados em uso') when held. Resolves an
// idempotent release() that frees only this acquisition (its token).
async function lockDataDir (dataDir) {
  privateDir(dataDir)
  const { lockDir, token } = await acquireLock(dataDir, { lock: 'posix', recover: false })
  let released = false
  return function release () {
    if (released) return
    released = true
    releaseLock(lockDir, token)
  }
}

// Read-only probe for status commands: whether a live process holds the
// data-dir lock, by the same rules acquireLock applies (an owner-less lock
// still inside its grace period counts as held). It never creates, takes
// over or removes anything; a lock path that is not a real directory throws
// LOCK_INVALID as on open.
function lockHeld (dataDir) {
  const info = inspectLock(path.join(dataDir, LOCK_DIR))
  if (info === null) return false
  if (info.pid !== null) return liveOwner(info)
  const age = Date.now() - info.mtimeMs
  return age < LOCK_GRACE_MS && age > -LOCK_GRACE_MS
}

function storeExists (dataDir) {
  return fs.existsSync(path.join(dataDir, 'store'))
}

// The hidden posts this node enforces (#225, blocklist.js hiddenPostMap),
// per Corestore and shared by its sessions: `get` returns the current map
// (author hex -> Set of seqs), so the sync registers its live state once.
// Every diary session opened below carries a lookup into it (lib/
// deletion.js tagHidden), so its present walk passes the holes a seeder
// left at the posts it hid.
const hiddenByStore = new WeakMap() // root Corestore -> () => Map

function storeRoot (store) {
  return store !== null && typeof store === 'object' && store.root ? store.root : store
}

function setHiddenPosts (store, get) {
  const root = storeRoot(store)
  if (root === null || typeof root !== 'object') return
  if (typeof get === 'function') hiddenByStore.set(root, get)
  else hiddenByStore.delete(root)
}

function hiddenLookup (store, hex) {
  const root = storeRoot(store)
  return () => {
    const get = hiddenByStore.get(root)
    const map = get === undefined ? null : get()
    return map instanceof Map ? map.get(hex) : undefined
  }
}

async function openDiary (store) {
  const core = store.get({ name: 'diary', valueEncoding: 'json' })
  await core.ready()
  return tagHidden(core, hiddenLookup(store, b4a.toString(core.key, 'hex')))
}

async function openGroupWriter (store, nonce) {
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error('nonce inválido')
  const core = store.get({ name: 'group:' + nonce, valueEncoding: 'json' })
  await core.ready()
  return core
}

async function openGroupReplica (store, hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('chave inválida')
  // Check ownership before making the read-only session, which would mask it.
  const probe = store.get({ key: b4a.from(hex.toLowerCase(), 'hex') })
  try {
    await probe.ready()
    if (probe.writable) throw new Error('chave do próprio grupo')
    const replica = probe.session({ writable: false })
    await replica.ready()
    return replica
  } finally {
    await probe.close()
  }
}

// Replicas are always read-only sessions: `writable: false` makes hypercore
// mark the session read-only (_readonly), even for a key whose secret this
// store holds (the own diary). The check below is a defensive backstop.
// allowFork is never passed (hypercore default true, see protocol R5.9).
async function openReplica (store, hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('chave inválida')
  const core = store.get({ key: b4a.from(hex.toLowerCase(), 'hex'), valueEncoding: 'json', writable: false })
  await core.ready()
  if (core.writable) {
    await core.close()
    throw new Error('chave do próprio diário')
  }
  return tagHidden(core, hiddenLookup(store, hex.toLowerCase()))
}

// A media core replica (lib/media.js): the same read-only session as
// openReplica but WITHOUT the JSON value encoding, since blocks 1.. are raw
// item bytes and block 0 is read raw and decoded by the caller. A key whose
// secret this store holds is refused like a diary's.
async function openMediaReplica (store, hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('chave inválida')
  const core = store.get({ key: b4a.from(hex.toLowerCase(), 'hex'), writable: false })
  await core.ready()
  if (core.writable) {
    await core.close()
    throw new Error('chave do próprio diário')
  }
  return core
}

// `suspend` undefined -> exactly the constructor call made before the
// option existed.
function newCorestore (dir, suspend) {
  return suspend === undefined ? new Corestore(dir) : new Corestore(dir, { suspend })
}

// Quarantine store: block-0 fetches only, wiped at open, never state.
async function openQuarantine (dataDir, { suspend } = {}) {
  const dir = path.join(dataDir, 'quarantine')
  fs.rmSync(dir, { recursive: true, force: true })
  const qstore = newCorestore(dir, suspend)
  await qstore.ready()
  return qstore
}

function removeQuarantine (dataDir) {
  try {
    fs.rmSync(path.join(dataDir, 'quarantine'), { recursive: true, force: true })
  } catch {}
}

// Fresh session, so it also works after hypercore closed the key's sessions
// on a conflict.
async function purgeReplica (store, hex) {
  const c = store.get({ key: b4a.from(hex.toLowerCase(), 'hex') })
  await c.ready()
  await c.purge()
}

// Only a decode failure becomes { seq, record: null } (decodeBlock never
// throws); an error from the core itself (closed session, storage error)
// propagates to the caller. A closed session is rejected explicitly instead
// of looking like an empty log. Blocks a
// tombstone deleted come back as { seq, record: null, deleted: true }, held
// or cleared. The result ends at the first hole no tombstone covers, so an
// unknown block never shows as a malformed one.
async function readAll (core) {
  assertOpen(core)
  const { entries, present } = await presentState(core)
  return entries.slice(0, present)
}

// Every block as decoded up to the same end, tombstones not applied (the
// delete writers check the targeted block itself); a cleared block is
// { seq, record: null }.
async function readRaw (core) {
  assertOpen(core)
  const { raw, present } = await presentState(core)
  return raw.slice(0, present)
}

// Every block held here, decoded, in seq order, holes skipped and
// tombstones not applied: unlike readRaw it goes past the first hole, so a
// device still filling its own diary exports what it already holds.
async function readHeld (core) {
  assertOpen(core)
  const limit = Math.min(core.length, MAX_LOG_BLOCKS)
  const out = []
  for (let i = 0; i < limit; i++) {
    if (!(await core.has(i))) continue
    const block = await core.get(i, { wait: false, raw: true })
    if (block === null) continue
    out.push({ seq: i, record: decodeBlock(block) })
  }
  return out
}

// The blocks of a group core (writer, root or community root), decoded,
// tombstones not applied, up to the first block not held locally (a
// decode failure is { seq, record: null }). Group logs are read without the
// diary deletion fold: deletion is a diary feature, a group hides a post
// with its own records, and every fold over a group core must see the
// blocks its author signed whatever another block of that core claims.
async function readBlocks (core) {
  assertOpen(core)
  const limit = Math.min(core.length, MAX_LOG_BLOCKS)
  const out = []
  for (let i = 0; i < limit; i++) {
    if (!(await core.has(i))) break
    const block = await core.get(i, { wait: false, raw: true })
    if (block === null) break
    out.push({ seq: i, record: decodeBlock(block) })
  }
  return out
}

// A group writer's blocks as readBlocks, then past the first hole only the
// leaves and key blocks held: a seeder clears the rest of a cut writer
// (#350), and the fold reads past a hole only what a cut keeps.
async function readHeldBlocks (core) {
  assertOpen(core)
  const limit = Math.min(core.length, MAX_LOG_BLOCKS)
  const out = []
  let hole = false
  for (let i = 0; i < limit; i++) {
    const block = (await core.has(i)) ? await core.get(i, { wait: false, raw: true }) : null
    if (block === null) {
      hole = true
      const next = await nextHeld(core, i + 1, limit)
      if (next === -1) break
      i = next - 1
      continue
    }
    const record = decodeBlock(block)
    if (hole && (record === null || (record.type !== 'group-leave' && record.type !== 'group-key'))) continue
    out.push({ seq: i, record })
  }
  return out
}

function assertOpen (core) {
  if (core.closing) {
    const err = new Error('SESSION_CLOSED: cannot read from a closed session')
    err.code = 'SESSION_CLOSED'
    throw err
  }
}

function invalidRecord (reason) {
  const err = new Error('registro inválido: ' + reason)
  err.code = 'INVALID_RECORD'
  return err
}

// Storage limits of the own diary (lib/records.js). `limits` (optional,
// per field) only exists so tests can use small values.
const DEFAULT_LIMITS = Object.freeze({
  maxBlockBytes: MAX_BLOCK_BYTES,
  maxLogBlocks: MAX_LOG_BLOCKS,
  maxLogBytes: MAX_LOG_BYTES
})

// Per-core append queue, keyed by the shared underlying core (session.core,
// known once the session is ready), so every session of the same log in this
// process is serialized: validation and append of one call complete before
// the next call computes its seq.
const appendQueues = new WeakMap()

async function enqueueAppend (core, run) {
  await core.ready()
  const queueKey = core.core !== null && typeof core.core === 'object' ? core.core : core
  const prev = appendQueues.get(queueKey) || Promise.resolve()
  const next = prev.then(run, run)
  appendQueues.set(queueKey, next.catch(() => {}))
  return next
}

async function appendRecord (core, record, limits) {
  return enqueueAppend(core, () => appendNow(core, record, { ...DEFAULT_LIMITS, ...limits }))
}

// One atomic append of 1..8 records (the profile compat pair): each is
// validated at its own seq, and either all are appended or none. Returns the
// seq of the last one.
async function appendRecords (core, records, limits) {
  return enqueueAppend(core, () => appendManyNow(core, records, { ...DEFAULT_LIMITS, ...limits }))
}

async function appendNow (core, record, limits) {
  await core.ready()
  // Validate and append a plain clone: the exact value that gets encoded,
  // so toJSON or accessors cannot change it after validation.
  let plain = null
  try {
    plain = decodeBlock(b4a.from(JSON.stringify(record)))
  } catch {}
  if (plain === null) throw invalidRecord('malformed')
  const reason = (limits.validator || validateRecord)(plain, core.length)
  if (reason) throw invalidRecord(reason)
  // The json value encoding stores JSON.stringify(plain); core.byteLength is
  // the byte total of the log so far.
  const blockBytes = b4a.byteLength(JSON.stringify(plain))
  if (blockBytes > limits.maxBlockBytes ||
      core.length >= limits.maxLogBlocks ||
      core.byteLength + blockBytes > limits.maxLogBytes) {
    throw new Error('limite do diário atingido')
  }
  await core.append(plain)
  return core.length - 1
}

async function appendManyNow (core, records, limits) {
  await core.ready()
  if (!Array.isArray(records) || records.length < 1 || records.length > 8) throw invalidRecord('malformed')
  const plains = []
  let bytes = 0
  for (let i = 0; i < records.length; i++) {
    let plain = null
    try {
      plain = decodeBlock(b4a.from(JSON.stringify(records[i])))
    } catch {}
    if (plain === null) throw invalidRecord('malformed')
    const reason = validateRecord(plain, core.length + i)
    if (reason) throw invalidRecord(reason)
    const blockBytes = b4a.byteLength(JSON.stringify(plain))
    bytes += blockBytes
    if (blockBytes > limits.maxBlockBytes ||
        core.length + i >= limits.maxLogBlocks ||
        core.byteLength + bytes > limits.maxLogBytes) {
      throw new Error('limite do diário atingido')
    }
    plains.push(plain)
  }
  await core.append(plains)
  return core.length - 1
}

function readJson (file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return fallback
    throw err
  }
}

// Atomic publish through a unique temporary name in the same directory
// (`.<base>.<pid>.<random>.tmp`), created exclusively (O_EXCL) and never
// through a symlink (O_NOFOLLOW), fsynced, then renamed over the target, and
// the parent directory is fsynced so the rename survives a crash. Two
// concurrent writers (even across processes) each use their own temp file,
// so both succeed and the last rename wins; a failure unlinks the temp file.
// `beforeRename`, when given, runs after the temp file is fsynced and closed
// and right before the rename: a throw from it leaves the target untouched,
// so a caller can re-check a lock as late as the write allows.
function writeJsonAtomic (file, obj, mode, { beforeRename } = {}) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + b4a.toString(randomBytes(6), 'hex') + '.tmp')
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode === undefined ? 0o666 : mode)
  let published = false
  try {
    try {
      if (mode !== undefined) fs.fchmodSync(fd, mode)
      fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (beforeRename) beforeRename()
    fs.renameSync(tmp, file)
    published = true
  } finally {
    if (!published) {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
  fsyncDir(dir)
}

// Makes a just-renamed directory entry durable (as lib/cert.js does).
// Platforms that cannot open or fsync a directory fail with EISDIR, EPERM or
// EINVAL: only those are ignored; any other error propagates.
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

function readConfig (dataDir) {
  return readJson(path.join(dataDir, 'config.json'), null)
}

function writeConfig (dataDir, config) {
  writeJsonAtomic(path.join(dataDir, 'config.json'), config)
}

function readFollows (dataDir) {
  const data = readJson(path.join(dataDir, 'follows.json'), null)
  return data && Array.isArray(data.follows) ? data.follows : []
}

function writeFollows (dataDir, list) {
  const follows = [...new Set(list.map((k) => k.toLowerCase()))].sort()
  writeJsonAtomic(path.join(dataDir, 'follows.json'), { v: 1, follows })
}

function readGroups (dataDir) {
  const data = readJson(path.join(dataDir, 'groups.json'), null)
  if (!data || data.v !== 1 || !Array.isArray(data.groups)) return []
  // An unknown kind skips that entry only: an empty read could make callers
  // rewrite the file and lose every other membership.
  return data.groups.filter((g) => !(g && typeof g === 'object' && g.kind !== undefined && g.kind !== 'community'))
}

function writeGroups (dataDir, groups) {
  writeJsonAtomic(path.join(dataDir, 'groups.json'), {
    v: 1,
    groups: groups.map(({ group, writer, nonce, kind }) => kind === 'community'
      ? { group, writer, nonce, kind }
      : { group, writer, nonce })
  }, 0o600)
}

// A block 0 of protocol v1 groups (docs/protocol.md, section 10): a
// group-header or group-writer with `v: 1`.
function legacyGroupBlock (block) {
  return block !== null && typeof block === 'object' && block.v === 1 &&
    (block.type === 'group-header' || block.type === 'group-writer')
}

async function blockZero (core) {
  if (core.fork !== 0 || core.contiguousLength === 0) return null
  try {
    return decodeBlock(await core.get(0, { wait: false, raw: true }))
  } catch {
    return null
  }
}

// Protocol v2 drops v1 groups: every stored core whose block 0 is a v1 group
// header or writer is purged, and every groups.json entry whose writer or
// root is such a core goes, created entries included (their roots are never
// folded again). `emit` receives { event: 'group-skipped', key, reason:
// 'legacy' } once per purged core or dropped group. Returns the purged keys.
// `keep` (a Set of keys, optional): header stubs, whose v1 block 0 is held
// only so a fold never waits for them (#350), stay.
async function sweepLegacyGroups (dataDir, store, emit = () => {}, keep = null) {
  const legacy = new Set()
  for await (const dk of store.list()) {
    const core = store.get({ discoveryKey: dk, writable: false, active: false })
    try {
      await core.ready()
      const key = b4a.toString(core.key, 'hex')
      if ((keep === null || !keep.has(key)) && legacyGroupBlock(await blockZero(core))) legacy.add(key)
    } finally {
      await core.close()
    }
  }
  const entries = readGroups(dataDir)
  const dropped = entries.filter((e) => e && (legacy.has(e.writer) || legacy.has(e.group)))
  const told = new Set()
  const tell = (key) => {
    if (told.has(key)) return
    told.add(key)
    emit({ event: 'group-skipped', key, reason: 'legacy' })
  }
  for (const key of legacy) {
    await purgeReplica(store, key)
    tell(key)
  }
  if (dropped.length > 0) {
    writeGroups(dataDir, entries.filter((e) => !dropped.includes(e)))
    for (const e of dropped) tell(e.group)
  }
  return [...legacy]
}

const BOX_FILE = 'group-box.json'
const HEX64 = /^[0-9a-f]{64}$/

function boxFileError (why) {
  return new Error('group-box.json is unusable (' + why + '): private group operations are refused and the file is left as it is')
}

// Parses the device's X25519 box key file. Errors never carry key material.
function parseBoxKeyPair (raw) {
  let data
  try { data = JSON.parse(raw) } catch { throw boxFileError('not JSON') }
  if (data === null || typeof data !== 'object' || Array.isArray(data) || data.v !== 1) throw boxFileError('wrong shape or version')
  if (typeof data.publicKey !== 'string' || !HEX64.test(data.publicKey) || typeof data.secretKey !== 'string' || !HEX64.test(data.secretKey)) {
    throw boxFileError('wrong key size')
  }
  const publicKey = b4a.from(data.publicKey, 'hex')
  const secretKey = b4a.from(data.secretKey, 'hex')
  const derived = b4a.alloc(sodium.crypto_scalarmult_BYTES)
  sodium.crypto_scalarmult_base(derived, secretKey)
  if (!b4a.equals(derived, publicKey)) throw boxFileError('public key does not match')
  return { publicKey, secretKey }
}

// The device's box key pair for private groups: created once with an
// exclusive create (never replaced) and read only by group operations. A
// malformed file throws and is never regenerated, since a new key would lose
// every epoch sealed to the old one.
function ensureBoxKeyPair (dataDir) {
  const file = path.join(dataDir, BOX_FILE)
  const read = () => {
    let raw
    try { raw = fs.readFileSync(file, 'utf8') } catch (err) {
      if (err.code === 'ENOENT') return null
      throw boxFileError('unreadable')
    }
    // A zero-length file can only be a crashed creation: it holds no key.
    if (raw === '') return null
    return parseBoxKeyPair(raw)
  }
  const existing = read()
  if (existing !== null) return existing
  const publicKey = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_box_SECRETKEYBYTES)
  sodium.crypto_box_keypair(publicKey, secretKey)
  const content = JSON.stringify({ v: 1, publicKey: b4a.toString(publicKey, 'hex'), secretKey: b4a.toString(secretKey, 'hex') }, null, 2) + '\n'
  fs.mkdirSync(dataDir, { recursive: true })
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  // Exclusive create of `target`; a failed write removes the partial file.
  const writeNew = (target) => {
    const fd = fs.openSync(target, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    let ok = false
    try {
      fs.fchmodSync(fd, 0o600)
      fs.writeFileSync(fd, content)
      fs.fsyncSync(fd)
      ok = true
    } finally {
      fs.closeSync(fd)
      if (!ok) { try { fs.unlinkSync(target) } catch {} }
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (typeof fs.linkSync === 'function') {
        // Complete content first, then link: never replaces a winner.
        const tmp = path.join(dataDir, '.' + BOX_FILE + '.' + process.pid + '.' + b4a.toString(randomBytes(6), 'hex') + '.tmp')
        writeNew(tmp)
        try { fs.linkSync(tmp, file) } finally { try { fs.unlinkSync(tmp) } catch {} }
      } else {
        writeNew(file)
      }
      fsyncDir(dataDir)
      return { publicKey, secretKey }
    } catch (err) {
      if (err.code !== 'EEXIST') throw boxFileError('cannot create')
      const winner = read()
      if (winner !== null) return winner
      // zero-length leftover of a crashed creation: remove it and retry once
      try { fs.unlinkSync(file) } catch {}
    }
  }
  throw boxFileError('cannot create')
}

function blocklistShape (data) {
  return data && typeof data === 'object' && !Array.isArray(data) && data.v === 1 &&
    data.snapshot && typeof data.snapshot === 'object' && !Array.isArray(data.snapshot)
    ? data
    : null
}

const BLOCKLIST_FILE = 'blocklist.json'
// The moderation's hidden-posts list (#225, blocklist.js createHiddenList):
// the same wrapper { v: 1, snapshot } and the same rules as blocklist.json,
// in a file of its own, so blocklist.json stays what every older build reads.
const HIDDEN_LIST_FILE = 'hidden-posts.json'
// The association-signed seeder revocation list
// (packages/core/lib/seeder-revocations.js): the same wrapper { v: 1, snapshot }
// and the same rules as hidden-posts.json, in a file of its own.
const REVOKED_SEEDERS_FILE = 'revoked-seeders.json'

// The copy `writeBlocklist` keeps next to blocklist.json; null when it is
// absent, torn or odd-shaped (any other read error is thrown).
function readBlocklistCopy (dataDir, name) {
  try {
    return blocklistShape(readJson(path.join(dataDir, name + '.prev'), null))
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    return null
  }
}

// The signed moderation snapshot, next to follows.json. Only the shape is
// checked here (the caller verifies the signature); anything else is absent.
// A torn or missing file reads as the copy `writeBlocklist` kept
// (blocklist.json.prev, the same snapshot), else as absent, so a peer resends
// the list. A caller holding the data-dir lock passes `onUnreadable`: a torn
// file is then moved aside to `blocklist.json.ilegivel-<ms>` (kept for
// inspection), the copy, if any, is put back as blocklist.json, and the
// callback gets the kept name (null for a missing file) and whether the copy
// was used. A missing file with no copy is a plain absent: no callback.
function readBlocklist (dataDir, opts = {}) {
  return readListFile(dataDir, BLOCKLIST_FILE, opts)
}

function readListFile (dataDir, name, { onUnreadable } = {}) {
  const file = path.join(dataDir, name)
  let data = null
  let torn = false
  try {
    data = readJson(file, null)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    torn = true
  }
  if (!torn && (data !== null || fs.existsSync(file))) return blocklistShape(data)
  const copy = readBlocklistCopy(dataDir, name)
  if (typeof onUnreadable === 'function') {
    let aside = null
    if (torn) {
      aside = file + '.ilegivel-' + Date.now()
      fs.renameSync(file, aside)
      fsyncDir(dataDir)
    }
    if (copy !== null) writeJsonAtomic(file, copy, 0o600)
    if (torn || copy !== null) onUnreadable(aside === null ? null : path.basename(aside), copy !== null)
  }
  return copy
}

// Whether an earlier start moved a torn blocklist.json aside
// (`blocklist.json.ilegivel-<ms>`): a list existed once. Names only, nothing
// is read or opened.
function hasUnreadableBlocklist (dataDir) {
  return fs.readdirSync(dataDir).some((name) => name.startsWith(BLOCKLIST_FILE + '.ilegivel-'))
}

// Written twice, the same bytes, so a file that later goes bad (disk error,
// hand edit) can be read back from the other one.
function writeBlocklist (dataDir, snapshot) {
  writeListFile(dataDir, BLOCKLIST_FILE, snapshot)
}

// `beforeRename` (writeJsonAtomic's) runs before each of the two renames.
function writeListFile (dataDir, name, snapshot, { beforeRename } = {}) {
  const data = { v: 1, snapshot }
  writeJsonAtomic(path.join(dataDir, name), data, 0o600, { beforeRename })
  writeJsonAtomic(path.join(dataDir, name + '.prev'), data, 0o600, { beforeRename })
}

// hidden-posts.json, read and written exactly as blocklist.json (a torn
// file is moved aside to `hidden-posts.json.ilegivel-<ms>`).
function readHiddenList (dataDir, opts = {}) {
  return readListFile(dataDir, HIDDEN_LIST_FILE, opts)
}

function writeHiddenList (dataDir, list) {
  writeListFile(dataDir, HIDDEN_LIST_FILE, list)
}

// revoked-seeders.json, read and written exactly as hidden-posts.json (a torn
// file is moved aside to `revoked-seeders.json.ilegivel-<ms>`). The caller
// verifies the signature.
function readRevokedSeeders (dataDir, opts = {}) {
  return readListFile(dataDir, REVOKED_SEEDERS_FILE, opts)
}

// `opts.beforeRename` lets the account service ask its lock again before
// each rename.
function writeRevokedSeeders (dataDir, list, opts = {}) {
  writeListFile(dataDir, REVOKED_SEEDERS_FILE, list, opts)
}

// The Conversas seed of a core node (docs/protocol.md section 11): it stands
// in for the browser's passkey PRF output, so the DM box pair and the local
// store key both derive from it. Losing it loses the conversations, so a
// file that exists but does not parse is an error and is never replaced.
const DM_SEED_FILE = 'dm-seed.json'
const DM_SEED_KEYS = ['seed', 'v']

function dmSeedError (why) {
  const err = new Error('dm-seed.json inutilizável (' + why + '): as conversas ficam recusadas e o arquivo fica como está')
  err.code = 'DM_SEED_INVALID'
  return err
}

// <dataDir>/private, 0o700; a symlink there is refused (as member.js
// pagePrivateDir) so the seed never lands where a link points. -> whether
// it exists (always true when `create`).
function dmSeedDir (dataDir, create) {
  const dir = path.join(dataDir, 'private')
  const exists = () => {
    let st
    try {
      st = fs.lstatSync(dir)
    } catch (err) {
      if (err.code === 'ENOENT') return false
      throw dmSeedError('private/ ilegível')
    }
    if (!st.isDirectory()) throw dmSeedError('private/ não é um diretório')
    return true
  }
  if (!exists() && !create) return false
  if (create) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    exists()
    fs.chmodSync(dir, 0o700)
  }
  return true
}

// Errors never carry the file's bytes.
function parseDmSeed (raw) {
  if (raw === '') throw dmSeedError('vazio')
  let data
  try { data = JSON.parse(raw) } catch { throw dmSeedError('não é JSON') }
  if (data === null || typeof data !== 'object' || Array.isArray(data) || data.v !== 1) throw dmSeedError('formato ou versão errados')
  if (Object.keys(data).sort().join(',') !== DM_SEED_KEYS.join(',')) throw dmSeedError('formato ou versão errados')
  if (typeof data.seed !== 'string' || !HEX64.test(data.seed)) throw dmSeedError('semente de tamanho errado')
  return b4a.from(data.seed, 'hex')
}

// The 32-byte seed, or null when the file does not exist. The caller zeroes
// the returned buffer once it has derived the keys.
function readDmSeed (dataDir) {
  if (!dmSeedDir(dataDir, false)) return null
  const file = path.join(dataDir, 'private', DM_SEED_FILE)
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw dmSeedError('ilegível')
  }
  let raw
  try {
    if (!fs.fstatSync(fd).isFile()) throw dmSeedError('não é um arquivo')
    raw = fs.readFileSync(fd, 'utf8')
  } catch (err) {
    if (err.code === 'DM_SEED_INVALID') throw err
    throw dmSeedError('ilegível')
  } finally {
    fs.closeSync(fd)
  }
  return parseDmSeed(raw)
}

// The seed, created once (0o600, exclusive create of the finished file, so a
// crash never leaves a partial one under the final name) when absent. Two
// concurrent creators both return the winner's seed.
function ensureDmSeed (dataDir) {
  const existing = readDmSeed(dataDir)
  if (existing !== null) return existing
  dmSeedDir(dataDir, true)
  const dir = path.join(dataDir, 'private')
  const file = path.join(dir, DM_SEED_FILE)
  const seed = randomBytes(32)
  const content = JSON.stringify({ v: 1, seed: b4a.toString(seed, 'hex') }) + '\n'
  const tmp = path.join(dir, '.' + DM_SEED_FILE + '.' + process.pid + '.' + b4a.toString(randomBytes(6), 'hex') + '.tmp')
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  try {
    const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    try {
      fs.fchmodSync(fd, 0o600)
      fs.writeFileSync(fd, content)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    linkNew(tmp, file)
  } catch (err) {
    seed.fill(0)
    if (err.code !== 'EEXIST') throw dmSeedError('não foi possível criar')
    const winner = readDmSeed(dataDir)
    if (winner === null) throw dmSeedError('não foi possível criar')
    return winner
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
  fsyncDir(dir)
  return seed
}

// Whether the store holds a core for this key (same probe as member.js and
// seeder.js), without opening or creating it.
function replicaStored (store, keyHex) {
  return store.storage.hasCore(discoveryKey(b4a.from(keyHex.toLowerCase(), 'hex')))
}

module.exports = {
  openStore,
  lockDataDir,
  lockHeld,
  storeExists,
  openDiary,
  setHiddenPosts,
  openGroupWriter,
  openGroupReplica,
  openReplica,
  openMediaReplica,
  openQuarantine,
  removeQuarantine,
  purgeReplica,
  readAll,
  readRaw,
  readHeld,
  readBlocks,
  readHeldBlocks,
  appendRecord,
  appendRecords,
  readConfig,
  writeConfig,
  readFollows,
  writeFollows,
  readGroups,
  writeGroups,
  sweepLegacyGroups,
  ensureBoxKeyPair,
  readDmSeed,
  ensureDmSeed,
  readBlocklist,
  hasUnreadableBlocklist,
  readHiddenList,
  writeHiddenList,
  REVOKED_SEEDERS_FILE,
  readRevokedSeeders,
  writeRevokedSeeders,
  writeBlocklist,
  replicaStored,
  readJson,
  writeJsonAtomic
}

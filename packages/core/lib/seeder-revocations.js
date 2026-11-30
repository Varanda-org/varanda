'use strict'

// The association-signed list of revoked seeder keys (#68): a numbered
// document naming the Noise keys whose seeder certificates no longer count.
// Unlike the blocklist snapshot there is no moderator: the association key
// signs it directly, and a higher seq replaces the whole list (an empty list
// un-revokes everything). Lists travel peer to peer on 'varanda/blocklist/3'
// (blocklist-net.js); this module only decides which list wins.
//
// Pure: b4a, hypercore-crypto and ./cert only (no '#fs', no network). The
// caller supplies `load`/`save` to createRevokedSeedersState.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const cert = require('./cert')

const LF = '\n'
const REVOKED_SEEDERS_PREFIX = 'varanda-revoked-seeders-v1'
const REVOKED_SEEDERS_KEYS = ['v', 'seq', 'date', 'revokedSeeders', 'association', 'signature']
const MAX_REVOKED_SEEDERS = 256
// 256 x 67 bytes (64 hex, two quotes, a comma) + the header (expanded-year
// date, seq MAX_SAFE_INTEGER, association, signature) is under 18 KB, so
// 24 KiB leaves room and fits blocklist-net's channel 3 message bound.
const MAX_REVOKED_SEEDERS_BYTES = 24576

// A sorted list of distinct lowercase hex64 keys, at most `max` long.
// Strictly increasing implies both sorted and distinct.
function validKeyList (list, max) {
  if (!Array.isArray(list) || list.length > max) return false
  for (let i = 0; i < list.length; i++) {
    if (!cert.isLowerHex(list[i], 32)) return false
    if (i > 0 && !(list[i - 1] < list[i])) return false
  }
  return true
}

// null for a valid list shape, else 'malformed'. Never throws.
function validateRevokedSeedersShape (l) {
  try {
    if (!cert.isPlainObject(l) || !cert.hasExactKeys(l, REVOKED_SEEDERS_KEYS)) return 'malformed'
    if (l.v !== 1) return 'malformed'
    if (!Number.isSafeInteger(l.seq) || l.seq < 1) return 'malformed'
    if (!cert.isCanonicalIso(l.date)) return 'malformed'
    if (!validKeyList(l.revokedSeeders, MAX_REVOKED_SEEDERS)) return 'malformed'
    if (!cert.isLowerHex(l.association, 32)) return 'malformed'
    if (!cert.isLowerHex(l.signature, 64)) return 'malformed'
    return null
  } catch {
    return 'malformed'
  }
}

// LF-joined, no trailing LF; seq in decimal; the keys joined by ',' ('' when
// empty).
function revokedSeedersPayload (l) {
  return b4a.from([
    REVOKED_SEEDERS_PREFIX,
    String(l.seq),
    l.date,
    l.revokedSeeders.join(','),
    l.association
  ].join(LF), 'utf8')
}

// Plain-data copy with a fresh array, so a caller (or a getter) can never
// change a list after it was checked.
function copyList (l) {
  const out = {}
  for (const k of REVOKED_SEEDERS_KEYS) {
    const v = l[k]
    out[k] = Array.isArray(v) ? Array.from(v) : v
  }
  return out
}

// A shape-checked plain copy, or null. Never throws.
function checkedCopy (l) {
  try {
    if (validateRevokedSeedersShape(l) !== null) return null
    const copy = copyList(l)
    return validateRevokedSeedersShape(copy) === null ? copy : null
  } catch {
    return null
  }
}

function isKeyBytes (buf, length) {
  return (b4a.isBuffer(buf) || buf instanceof Uint8Array) && buf.byteLength === length
}

function normalizeKeyList (list) {
  if (!Array.isArray(list)) throw new TypeError('revokedSeeders must be an array')
  const keys = new Set()
  for (const k of list) {
    if (!cert.isHex(k, 32)) throw new TypeError('revokedSeeders must hold 64 hex character keys')
    keys.add(k.toLowerCase())
  }
  if (keys.size > MAX_REVOKED_SEEDERS) throw new TypeError('revokedSeeders holds more than ' + MAX_REVOKED_SEEDERS + ' keys')
  return [...keys].sort()
}

// Keys are accepted in any case and order; they are stored lowercase, sorted
// and de-duplicated.
function createRevokedSeeders ({ seq, date = new Date().toISOString(), revokedSeeders = [] } = {}, associationKeyPair) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new TypeError('seq must be a safe integer >= 1')
  if (!cert.isCanonicalIso(date)) throw new TypeError('date must be a canonical ISO-8601 UTC string')
  const keys = normalizeKeyList(revokedSeeders)
  if (!associationKeyPair || !isKeyBytes(associationKeyPair.secretKey, 64) || !isKeyBytes(associationKeyPair.publicKey, 32)) {
    throw new TypeError('association key pair must have a 32-byte public key and a 64-byte secret key')
  }
  const list = {
    v: 1,
    seq,
    date,
    revokedSeeders: keys,
    association: b4a.toString(associationKeyPair.publicKey, 'hex'),
    signature: ''
  }
  list.signature = b4a.toString(crypto.sign(revokedSeedersPayload(list), associationKeyPair.secretKey), 'hex')
  if (b4a.byteLength(JSON.stringify(list)) > MAX_REVOKED_SEEDERS_BYTES) throw new Error('revoked-seeders list exceeds MAX_REVOKED_SEEDERS_BYTES')
  return list
}

// { ok: true } | { ok: false, reason } with the FIRST failing reason in the
// order 'malformed', 'untrusted-association', 'bad-signature'. The signature
// is checked over a plain copy, never over the object handed in. Never
// throws.
function verifyRevokedSeeders (list, associationHex) {
  try {
    const l = checkedCopy(list)
    if (l === null) return { ok: false, reason: 'malformed' }
    if (!cert.isHex(associationHex, 32)) return { ok: false, reason: 'malformed' }
    if (l.association !== associationHex.toLowerCase()) return { ok: false, reason: 'untrusted-association' }
    if (!crypto.verify(revokedSeedersPayload(l), b4a.from(l.signature, 'hex'), b4a.from(l.association, 'hex'))) {
      return { ok: false, reason: 'bad-signature' }
    }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'malformed' }
  }
}

function seqOf (x) {
  if (!x) return 0
  const seq = x.seq
  return Number.isSafeInteger(seq) ? seq : 0
}

// Order by seq alone: negative when `a` is older than `b`, 0 when equal,
// positive when newer. `a`/`b` may be lists, `have` messages ({ seq }) or
// null (= nothing, seq 0). Never throws.
function compareRevokedSeeders (a, b) {
  try {
    const sa = seqOf(a)
    const sb = seqOf(b)
    if (sa !== sb) return sa < sb ? -1 : 1
    return 0
  } catch {
    return 0
  }
}

// Whether `next` replaces `previous` (the list this node holds, trusted
// local state, or null). { ok: true } | { ok: false, reason } where reason is
// a verifyRevokedSeeders reason, 'same' (the very list already held: a
// no-op, not an error) or 'stale'. Accepted when `next` verifies and
// previous is null or next.seq is higher. An equal seq with another
// signature is 'stale': the first one stored wins. Never throws.
function acceptRevokedSeeders (previous, next0, associationHex) {
  try {
    // Verify and order the SAME plain copy: reading `next0` twice would let
    // an object with getters pass verification with one seq and the ordering
    // check with another.
    const next = checkedCopy(next0)
    if (next === null) return { ok: false, reason: 'malformed' }
    const verdict = verifyRevokedSeeders(next, associationHex)
    if (!verdict.ok) return verdict
    if (previous === null || previous === undefined) return { ok: true }
    if (next.seq === previous.seq && next.signature === previous.signature) return { ok: false, reason: 'same' }
    if (next.seq > previous.seq) return { ok: true }
    return { ok: false, reason: 'stale' }
  } catch {
    return { ok: false, reason: 'malformed' }
  }
}

function revokedSeederSet (list) {
  try {
    return new Set(list && Array.isArray(list.revokedSeeders) ? list.revokedSeeders : [])
  } catch {
    return new Set()
  }
}

// The Set of a stored wrapper { v: 1, snapshot } (store.js readListFile), or
// an empty Set for null or a wrapper whose list does not verify for
// `associationHex`. Never throws.
function revokedSeedersFrom (wrapper, associationHex) {
  try {
    if (!cert.isPlainObject(wrapper) || wrapper.v !== 1) return new Set()
    const l = checkedCopy(wrapper.snapshot)
    if (l === null || !verifyRevokedSeeders(l, associationHex).ok) return new Set()
    return revokedSeederSet(l)
  } catch {
    return new Set()
  }
}

function difference (a, b) {
  const out = new Set()
  for (const k of a) if (!b.has(k)) out.add(k)
  return out
}

// The node's current list. `load()` (sync or async) returns the stored list
// or null; a stored one that does not verify for `association` is ignored.
// `save(list)` (sync or async) persists one.
//
// offer(list) runs in ONE promise queue: inside the queue it re-runs
// acceptRevokedSeeders against the then-current list, awaits the save and
// only then swaps, so two offers racing each other can never both be adopted
// on a stale comparison. It resolves { adopted, reason, added, removed }
// (the Sets of keys that changed, empty unless adopted; reason null when
// adopted). A failing save rejects that offer and keeps the previous list; a
// failing load rejects ready() and every offer.
//
// revoked() is one Set for the life of the state, updated in place on each
// adoption, so a holder of it (a seeder certificate check) sees every later
// list.
function createRevokedSeedersState ({ association, load, save } = {}) {
  if (!cert.isHex(association, 32)) throw new TypeError('association must be 64 hex characters')
  if (typeof save !== 'function') throw new TypeError('save must be a function')
  const associationHex = association.toLowerCase()
  let list = null
  const revoked = new Set()

  function adopt (l) {
    list = l
    revoked.clear()
    for (const k of l.revokedSeeders) revoked.add(k)
  }

  // Adopt exactly the copy that was verified (never re-read `stored`).
  const ready = Promise.resolve().then(async () => {
    if (typeof load !== 'function') return
    const stored = await load()
    if (stored === null || stored === undefined) return
    const copy = checkedCopy(stored)
    if (copy !== null && verifyRevokedSeeders(copy, associationHex).ok) adopt(copy)
  })
  let queue = ready.catch(() => {})

  function enqueue (fn) {
    // A failed load fails every offer (fail closed): adopting on top of an
    // unknown stored list could replace a newer one with an older one.
    const run = queue.then(async () => {
      await ready
      return fn()
    })
    // The queue survives a failing load or save; the caller still sees it.
    queue = run.catch(() => {})
    return run
  }

  function offer (next) {
    return enqueue(async () => {
      const copy = checkedCopy(next)
      const verdict = copy === null ? { ok: false, reason: 'malformed' } : acceptRevokedSeeders(list, copy, associationHex)
      if (!verdict.ok) return { adopted: false, reason: verdict.reason, added: new Set(), removed: new Set() }
      const prev = new Set(revoked)
      await save(copy)
      adopt(copy)
      return {
        adopted: true,
        reason: null,
        added: difference(revoked, prev),
        removed: difference(prev, revoked)
      }
    })
  }

  return {
    ready: () => ready,
    current: () => list,
    revoked: () => revoked,
    offer
  }
}

module.exports = {
  REVOKED_SEEDERS_PREFIX,
  REVOKED_SEEDERS_KEYS,
  MAX_REVOKED_SEEDERS,
  MAX_REVOKED_SEEDERS_BYTES,
  revokedSeedersPayload,
  validateRevokedSeedersShape,
  createRevokedSeeders,
  verifyRevokedSeeders,
  compareRevokedSeeders,
  acceptRevokedSeeders,
  revokedSeederSet,
  revokedSeedersFrom,
  createRevokedSeedersState
}

'use strict'

// Rules for the copy of peeked diaries (strangers, not followed) the node
// keeps between opens, so a later peek.read skips refetching a diary that
// did not change. Pure: no I/O, no clock, no randomness.
//
// Trust: the length a seeder's discovery hints for a diary is unsigned. A
// kept diary is reused only when that hint equals the kept VERIFIED length
// (reusable), and a later window of it still checks sameHistory against the
// kept treeHash, so a hint can only make the node fetch, never make it trust
// something it did not verify. The kept copy holds records, never a verdict:
// refresh still applies the current follows, blocklist, hidden list and
// revoked issuers on every read.
//
// Stored value (JSON, under KEPT_KEY):
// { v: 1, association, owner, savedAt, diaries: [{ key, length, treeHash, seqs, records }] }
// key and treeHash are lowercase hex64, seqs strictly increasing, records
// exactly retainRecords output. Anything else, or an entry of another owner
// or association, or one older than the TTL, is ignored and cleared whole.

const b4a = require('b4a')
const { retainRecords } = require('@varanda/core/lib/peek')
const { validRecordCopy } = require('@varanda/core/lib/records')
const { isHiddenPost } = require('@varanda/core/lib/blocklist')

const KEPT_KEY = 'peekKept'
const KEPT_LIMITS = Object.freeze({
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  maxDiaries: 64,
  maxBytes: 4 * 1024 * 1024
})
// selectKept without an owner and association measures with empty strings
// and leaves this much room for them.
const ENVELOPE_RESERVE = 1024
// A savedAt no real millisecond clock exceeds, for measuring before saving.
const SAVED_AT_PLACEHOLDER = Number.MAX_SAFE_INTEGER
const HEX64 = /^[0-9a-f]{64}$/

function limitsOf (limits) {
  return { ...KEPT_LIMITS, ...(limits || {}) }
}

function isHex64 (v) {
  return typeof v === 'string' && HEX64.test(v)
}

function isObject (v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function byteLength (json) {
  return b4a.byteLength(json, 'utf8')
}

function nonEmpty (v) {
  return typeof v === 'string' && v.length > 0
}

// One stored diary, already plain data. -> true when it is exactly what
// buildKept writes for a verified diary.
function validDiary (d) {
  if (!isObject(d)) return false
  const keys = Object.keys(d)
  if (keys.length !== 5) return false
  for (const k of ['key', 'length', 'treeHash', 'seqs', 'records']) if (!keys.includes(k)) return false
  if (!isHex64(d.key) || !isHex64(d.treeHash)) return false
  if (!Number.isSafeInteger(d.length) || d.length < 1) return false
  if (!Array.isArray(d.seqs) || !Array.isArray(d.records)) return false
  let prev = -1
  for (const seq of d.seqs) {
    // Strictly increasing: one spelling per set, so equal sets store equal.
    if (!Number.isSafeInteger(seq) || seq <= prev || seq >= d.length) return false
    prev = seq
  }
  const fetched = new Set(d.seqs)
  const seen = new Set()
  for (const entry of d.records) {
    if (!isObject(entry)) return false
    const { seq, record } = entry
    // A record can only come from a fetched block, once.
    if (!fetched.has(seq) || seen.has(seq)) return false
    seen.add(seq)
    if (validRecordCopy(record, seq) === null) return false
  }
  // Nothing extra: no record retainRecords would drop, no extra field.
  return JSON.stringify(retainRecords(d.records)) === JSON.stringify(d.records)
}

// The stored value read once into plain data, or null. A getter, a proxy,
// a cycle or a toJSON runs only inside JSON.stringify; everything after
// checks the parsed copy.
function plainOf (value) {
  try {
    const json = JSON.stringify(value)
    if (typeof json !== 'string') return null
    return { json, data: JSON.parse(json) }
  } catch {
    return null
  }
}

// Map(keyHex -> { key, length, treeHash (32-byte buffer), seqs (Set), records })
// or null: ignore the stored value and clear it. A savedAt after `now`
// is rejected (no skew allowed): a clock that went back only costs a refetch.
// Never throws.
function parseKept (value, ctx) {
  try {
    const { association, owner, now, limits } = ctx || {}
    const lim = limitsOf(limits)
    if (!nonEmpty(association) || !nonEmpty(owner) || !Number.isFinite(now)) return null
    const plain = plainOf(value)
    if (plain === null) return null
    if (byteLength(plain.json) > lim.maxBytes) return null
    const v = plain.data
    if (!isObject(v) || Object.keys(v).length !== 5) return null
    if (v.v !== 1 || v.owner !== owner || v.association !== association) return null
    if (!Number.isFinite(v.savedAt) || v.savedAt > now || now - v.savedAt > lim.ttlMs) return null
    if (!Array.isArray(v.diaries) || v.diaries.length > lim.maxDiaries) return null
    const out = new Map()
    for (const d of v.diaries) {
      if (!validDiary(d) || out.has(d.key)) return null
      out.set(d.key, {
        key: d.key,
        length: d.length,
        treeHash: b4a.from(d.treeHash, 'hex'),
        seqs: new Set(d.seqs),
        records: d.records
      })
    }
    return out
  } catch {
    return null
  }
}

// Whether a stored value must be cleared without knowing who owns it: not a
// kept value at the top level, or outside the TTL. null or undefined is
// nothing stored: false, nothing to clear. A non-finite `now` cannot prove
// freshness: true. Never throws.
function expiredKept (value, now, limits) {
  if (value === null || value === undefined) return false
  try {
    const lim = limitsOf(limits)
    if (!Number.isFinite(now)) return true
    if (!isObject(value)) return true
    const v = value.v
    const savedAt = value.savedAt
    if (v !== 1 || !Number.isFinite(savedAt)) return true
    return savedAt > now || now - savedAt > lim.ttlMs
  } catch {
    return true
  }
}

// The lowercase hex keys of a Set or array: a stored follow list may spell a
// key in uppercase, and a kept key is always lowercase.
function lowerKeys (list) {
  const out = new Set()
  if (!list || typeof list === 'string' || typeof list[Symbol.iterator] !== 'function') return out
  for (const k of list) if (typeof k === 'string') out.add(k.toLowerCase())
  return out
}

function isTreeHash (v) {
  return v instanceof Uint8Array && v.byteLength === 32
}

// The stored form of one in-memory diary of the peeker, or null when it is
// not a verified, clean diary of this read.
function keptDiary (d) {
  if (!isObject(d)) return null
  const { key, length, treeHash, seqs, records, fail, reason, failed, changed, settled } = d
  if (!isHex64(key) || !Number.isSafeInteger(length) || length < 1 || !isTreeHash(treeHash)) return null
  if (fail !== null || reason !== null || failed !== false || changed !== false) return null
  // A window that ended early (page deadline, lost link, budget) left out
  // seqs it asked for: what it holds is verified but not a whole window.
  if (settled !== true) return null
  const out = {
    key,
    length,
    treeHash: b4a.toString(treeHash, 'hex'),
    seqs: Array.from(seqs).sort((a, b) => a - b),
    records: retainRecords(records)
  }
  // What parseKept would refuse is never written.
  return validDiary(out) ? out : null
}

// Records that carry content for the post at their `seq` field: the
// replacement text, the descriptions and the thumbnails of that post.
const POST_TARGETS = new Set(['post-edit', 'post-alt', 'post-thumbs'])

// Whether kept `records` of diary `key` hold a post the association hid
// (`hiddenPosts`: blocklist.js hiddenPostMap, author -> seqs), or a record
// carrying content for one (POST_TARGETS). Such a diary is never kept or
// reused: the copy would hold the hidden content on disk, and a reuse
// would save it again with a fresh savedAt. No Map (null) hides nothing.
// Never throws: records that cannot be read count as holding one, so the
// node fetches instead of keeping.
function holdsHiddenPost (key, records, hiddenPosts) {
  try {
    if (!(hiddenPosts instanceof Map) || hiddenPosts.size === 0) return false
    for (const e of records) {
      const r = e.record
      if (r === null || typeof r !== 'object') continue
      if (r.type === 'post' && isHiddenPost(hiddenPosts, key, e.seq)) return true
      if (POST_TARGETS.has(r.type) && isHiddenPost(hiddenPosts, key, r.seq)) return true
    }
    return false
  } catch {
    return true
  }
}

// The diaries to keep, in `order` (the peeker's snapshot order: candidates
// shuffled for fetching, per inventory or candidate page, not the page's
// display order, so the limits below cut a random set of diaries):
// verified, clean, settled and not followed, blocked or hidden (Sets or
// arrays of hex keys, any case), holding no post of `hiddenPosts`
// (holdsHiddenPost). The first maxDiaries of them, then dropped from the end until
// the stored JSON fits maxBytes. Without owner and association the size
// leaves ENVELOPE_RESERVE bytes for them. -> stored diaries for buildKept.
// Never throws: an unreadable order keeps nothing.
function selectKept (order, opts) {
  try {
    const { follows, blocked, hidden, hiddenPosts = null, limits, association = '', owner = '' } = opts || {}
    const lim = limitsOf(limits)
    const skip = new Set([...lowerKeys(follows), ...lowerKeys(blocked), ...lowerKeys(hidden)])
    const picked = []
    const keys = new Set()
    for (const d of order) {
      if (picked.length >= lim.maxDiaries) break
      let kept = null
      try { kept = keptDiary(d) } catch {}
      if (kept === null || keys.has(kept.key)) continue
      if (skip.has(kept.key) || holdsHiddenPost(kept.key, kept.records, hiddenPosts)) continue
      keys.add(kept.key)
      picked.push(kept)
    }
    const reserve = nonEmpty(association) && nonEmpty(owner) ? 0 : ENVELOPE_RESERVE
    const base = byteLength(JSON.stringify(buildKept([], { association, owner, now: SAVED_AT_PLACEHOLDER }))) + reserve
    const sizes = picked.map((d) => byteLength(JSON.stringify(d)))
    let total = base + sizes.reduce((a, b) => a + b, 0) + Math.max(0, picked.length - 1)
    while (picked.length > 0 && total > lim.maxBytes) {
      total -= sizes.pop() + (picked.length > 1 ? 1 : 0)
      picked.pop()
    }
    return picked
  } catch {
    return []
  }
}

// The stored value for selectKept's result.
function buildKept (selected, { association, owner, now }) {
  return {
    v: 1,
    association,
    owner,
    savedAt: now,
    diaries: selected.map((d) => ({
      key: d.key,
      length: d.length,
      treeHash: d.treeHash,
      seqs: d.seqs.slice(),
      records: d.records
    }))
  }
}

// The hex spelling of a treeHash: a 32-byte buffer (parseKept) or the
// stored hex string; null for anything else.
function hashHex (h) {
  if (isTreeHash(h)) return b4a.toString(h, 'hex')
  return isHex64(h) ? h : null
}

// key -> 'length:treeHash:seqs' of a parseKept Map, a selectKept list or a
// stored value, seqs sorted; null for anything else. null or undefined is
// nothing kept: empty.
function statesOf (x) {
  if (x === null || x === undefined) return new Map()
  let list
  if (x instanceof Map) list = Array.from(x.values())
  else if (Array.isArray(x)) list = x
  else if (isObject(x) && Array.isArray(x.diaries)) list = x.diaries
  else return null
  const out = new Map()
  for (const d of list) {
    if (!isObject(d) || out.has(d.key)) return null
    const hash = hashHex(d.treeHash)
    if (!Number.isSafeInteger(d.length) || hash === null || !d.seqs || typeof d.seqs === 'string' ||
      typeof d.seqs[Symbol.iterator] !== 'function') return null
    const seqs = Array.from(d.seqs)
    if (!seqs.every(Number.isSafeInteger)) return null
    out.set(d.key, d.length + ':' + hash + ':' + seqs.sort((a, b) => a - b).join(','))
  }
  return out
}

// Whether two kept states hold the same diaries: key, length, treeHash and
// fetched seqs, whatever their order. Each side is a parseKept Map, a
// selectKept list or a stored value (null or undefined: nothing kept). Lets
// the caller skip a write that would store the same diaries; a window that
// fetched more, or another history at the same length, is written. Never
// throws: unreadable input -> false.
function sameKept (a, b) {
  try {
    const x = statesOf(a)
    const y = statesOf(b)
    if (x === null || y === null || x.size !== y.size) return false
    for (const [key, state] of x) {
      if (!y.has(key) || y.get(key) !== state) return false
    }
    return true
  } catch {
    return false
  }
}

// Whether a kept diary stands for the length discovery hints now. Exact:
// no coercion, so '5', 5.0000001, NaN and null never match.
function reusable (entry, hint) {
  try {
    return Number.isSafeInteger(hint) && isObject(entry) && Number.isSafeInteger(entry.length) &&
      entry.length >= 1 && hint === entry.length
  } catch {
    return false
  }
}

module.exports = {
  KEPT_KEY,
  KEPT_LIMITS,
  parseKept,
  expiredKept,
  selectKept,
  buildKept,
  sameKept,
  reusable,
  holdsHiddenPost
}

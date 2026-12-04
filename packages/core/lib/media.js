'use strict'

// Media cores and follows, pure helpers (no I/O).
//
// A media core is a Hypercore whose block 0 is the JSON header
// { type: 'media-header', v: 1, diary, at } (exact keys, at most
// MAX_HEADER_BYTES) and whose blocks 1.. are raw item bytes, MEDIA_BLOCK_BYTES
// each (the last block of an item shorter). A diary declares its media cores
// with `media-core` records; a post points into one with media descriptors
// (lib/records.js). Its follows are `follow` records replayed in seq order.
// Every export here never throws, whatever the input (hostile getters
// included); mediaHeader, a builder, throws a TypeError on invalid input as
// the record builders do.

const b4a = require('b4a')
const {
  MAX_MEDIA_CORES,
  isHex64,
  isCanonicalIso,
  nowIso,
  validDescriptor,
  validRecordCopy
} = require('./records')

const MAX_HEADER_BYTES = 16384
const HEADER_KEYS = ['type', 'v', 'diary', 'at']

function isPlainObject (v) {
  if (v === null || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function hasExactKeys (obj, keys) {
  const own = Object.keys(obj)
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(obj, k))
}

// -> null when `d` is a valid media descriptor, else 'media-invalid'.
function validateDescriptor (d) {
  return validDescriptor(d) ? null : 'media-invalid'
}

// -> null when `h` is a valid media header, else a short reason.
function validateMediaHeader (h) {
  try {
    if (!isPlainObject(h) || !hasExactKeys(h, HEADER_KEYS)) return 'malformed'
    const { type, v, diary, at } = h
    if (type !== 'media-header' || v !== 1 || !isHex64(diary)) return 'malformed'
    if (!isCanonicalIso(at)) return 'date-invalid'
    if (b4a.byteLength(JSON.stringify({ type, v, diary, at })) > MAX_HEADER_BYTES) return 'too-large'
    return null
  } catch {
    return 'malformed'
  }
}

function mediaHeader ({ diary, at = nowIso() } = {}) {
  const header = { type: 'media-header', v: 1, diary, at }
  const reason = validateMediaHeader(header)
  if (reason) throw new TypeError(reason)
  return header
}

// Each entry read once ({ seq, record }), the record checked on a copy; only
// valid records at seq >= 1 are kept, in input order.
function validEntries (entries, type) {
  const out = []
  if (!Array.isArray(entries)) return out
  for (let i = 0; i < entries.length; i++) {
    try {
      const entry = entries[i]
      if (entry === null || typeof entry !== 'object') continue
      const seq = entry.seq
      if (!Number.isSafeInteger(seq) || seq < 1) continue
      const copy = validRecordCopy(entry.record, seq)
      if (copy !== null && copy.type === type) out.push({ seq, record: copy })
    } catch {}
  }
  return out
}

// The latest `n` declared media cores of a diary, newest first: [{ key, seq }]
// deduplicated by key (newest seq kept). The diary's own key is never a media
// core.
function latestMediaCores (entries, diaryHex, n = MAX_MEDIA_CORES) {
  try {
    if (!Number.isSafeInteger(n) || n < 0) return []
    const best = new Map()
    for (const { seq, record } of validEntries(entries, 'media-core')) {
      if (record.key === diaryHex) continue
      const prev = best.get(record.key)
      if (prev === undefined || seq > prev) best.set(record.key, seq)
    }
    return [...best].map(([key, seq]) => ({ key, seq })).sort((a, b) => b.seq - a.seq).slice(0, n)
  } catch {
    return []
  }
}

// A seeder keeps a core that fell out of the latest set while a live record of
// the diary still shows it, so the cores it holds per diary stay bounded.
const MAX_MEDIA_KEPT = 4
const MAX_MEDIA_BOUND = MAX_MEDIA_CORES + MAX_MEDIA_KEPT

// The declared cores outside `latest` worth keeping, newest seq first (ties to
// the smaller key), at most n: [{ key, seq }]. `decls` maps core hex -> { seq };
// `referenced` is a Map core hex -> count or a Set of core hex. With `held`
// null, the referenced candidates; with `held` (a Set or an array), only the
// held candidates, referenced first. Each mode iterates its own input, so the
// cost follows the referenced or held cores, never every declaration.
function keptMediaCores (latest, decls, referenced, opts = {}) {
  try {
    const { held = null, n = MAX_MEDIA_KEPT, first = null } = opts
    if (!Number.isSafeInteger(n) || n < 0) return []
    if (!Array.isArray(latest) || !(decls instanceof Map)) return []
    const refIsSet = referenced instanceof Set
    if (!refIsSet && !(referenced instanceof Map)) return []
    if (held !== null && !(held instanceof Set) && !Array.isArray(held)) return []
    const inLatest = new Set()
    for (const c of latest) {
      if (c !== null && typeof c === 'object' && typeof c.key === 'string') inLatest.add(c.key)
    }
    const isReferenced = (key) => {
      if (refIsSet) return referenced.has(key)
      const count = referenced.get(key)
      return typeof count === 'number' && count > 0
    }
    const picked = new Map()
    const consider = (key) => {
      if (typeof key !== 'string' || picked.has(key) || inLatest.has(key) || !decls.has(key)) return
      const decl = decls.get(key)
      if (decl === null || typeof decl !== 'object') return
      const seq = decl.seq
      if (!Number.isSafeInteger(seq)) return
      if (held === null && !isReferenced(key)) return
      picked.set(key, { key, seq, ref: held === null || isReferenced(key) })
    }
    if (held === null) {
      for (const key of referenced.keys()) consider(key)
    } else {
      for (const key of held) consider(key)
    }
    const list = [...picked.values()].sort((a, b) => {
      if (a.ref !== b.ref) return a.ref ? -1 : 1
      if (a.seq !== b.seq) return b.seq - a.seq
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    })
    // The avatar is the most visible item and its core is usually the oldest,
    // so it ranks first among kept cores. Only while referenced: a held avatar
    // core nothing shows must not push out a core a live record still shows.
    const at = typeof first === 'string' ? list.findIndex((c) => c.key === first) : -1
    if (at > 0 && list[at].ref) list.unshift(list.splice(at, 1)[0])
    return list.slice(0, n).map(({ key, seq }) => ({ key, seq }))
  } catch {
    return []
  }
}

// The followed keys, sorted: `follow` records replayed in seq order, the last
// one per key wins; the own key is ignored.
function followSet (entries, ownHex) {
  try {
    const state = new Map()
    const list = validEntries(entries, 'follow').sort((a, b) => a.seq - b.seq)
    for (const { record } of list) {
      if (record.key === ownHex) continue
      state.set(record.key, record.on)
    }
    return [...state].filter(([, on]) => on).map(([key]) => key).sort()
  } catch {
    return []
  }
}

// The keys any valid `follow` record names, on or off, the own key ignored.
function followRecordKeys (entries, ownHex) {
  try {
    const keys = new Set()
    for (const { record } of validEntries(entries, 'follow')) {
      if (record.key !== ownHex) keys.add(record.key)
    }
    return keys
  } catch {
    return new Set()
  }
}

function hasFollowRecords (entries) {
  try {
    return validEntries(entries, 'follow').length > 0
  } catch {
    return false
  }
}

// True when a valid descriptor points into one of the own media cores
// (`ownCores`: an array or a Set of hex keys).
function isOwnMediaCore (descriptor, ownCores) {
  try {
    if (!isPlainObject(descriptor)) return false
    const copy = {}
    for (const k of Object.keys(descriptor)) copy[k] = descriptor[k]
    if (!validDescriptor(copy)) return false
    if (ownCores instanceof Set) return ownCores.has(copy.core)
    return Array.isArray(ownCores) && ownCores.includes(copy.core)
  } catch {
    return false
  }
}

module.exports = {
  MAX_HEADER_BYTES,
  validateDescriptor,
  validateMediaHeader,
  mediaHeader,
  latestMediaCores,
  MAX_MEDIA_KEPT,
  MAX_MEDIA_BOUND,
  keptMediaCores,
  followSet,
  followRecordKeys,
  hasFollowRecords,
  isOwnMediaCore
}

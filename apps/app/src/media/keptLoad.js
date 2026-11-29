// The display URL of a post photo or an avatar, read from the kept store
// (./keep) when it holds a verified copy, so a restart shows the own and
// followed authors' photos with no fetch and no hash. Only bytes that passed
// the verified fetch (and validate, for avatars) are ever kept, and only for
// persist !== false and a lowercase hex author key: photos of strangers
// never reach the disk, except persist 'peek' (below).
//
// A purge (wipe, author drop, range revoke) bumps the cache generation
// (../localCaches.js); a fetch that started before it does not keep its
// bytes, so work in flight cannot recreate what the purge removed. A peek
// fetch tells a purge from keepOnlyAuthors' bump (loadKept).
//
// Defence in depth: once the registry knows the complete allowed set
// (../localCaches.js allowedAuthor), an author outside it is shown but never
// kept, whatever persist says.
//
// persist 'peek': a stranger shown by the Espiadinha. Its photos go to their
// own kinds (storeKindOf), with their own caps, and only once
// ../localCaches.js peekKeepAllowed says so: never before block.list
// answered in this run, never for a blocked author. A peek file is read
// back once a block list is known or was adopted from storage
// (peekReadAllowed), so a reopened Espiadinha draws its saved rows before
// block.list answers.
//
// persist 'copy': a photo a reopened screen may draw from its saved copy. A
// followed author's photo goes to the main kinds; a stranger's to the copy
// kinds (copyKindOf), on the same rule as a peek photo. A copy file is read
// back once a block list is known or was adopted from storage
// (copyReadAllowed), so a reopen draws it before block.list answers.
//
// No kept file, of any kind, answers for a denied author.
//
// Pure: no React, react-native or Node imports; the store is injected.

import { allowedAuthor, copyReadAllowed, deniedAuthor, followedAuthor, onPeekKeepOpen, peekKeepAllowed, peekKeepPending, peekReadAllowed, wipeEpoch } from '../localCaches.js'

const HEX64 = /^[0-9a-f]{64}$/
const COPY_KINDS = Object.freeze(['copyAvatars', 'copyPosts'])

// -> the store kind for a photo: the peek kinds for persist 'peek', so a peek
// file can never answer for a followed author's entry.
export function storeKindOf (kind, persist) {
  if (persist === 'peek') return kind === 'avatars' ? 'peekAvatars' : 'peekPosts'
  return kind
}

// -> the persist mode of a caller's prop: 'peek', 'copy', false (also for
// null and undefined) or true.
export function persistMode (p) {
  if (p === 'peek' || p === 'copy') return p
  if (p === false || p === null || p === undefined) return false
  return true
}

export function copyKindOf (kind) {
  return kind === 'avatars' ? 'copyAvatars' : 'copyPosts'
}

// -> whether the HTTP cache may hold the bytes of a fetch in `mode`: a copy
// mode stranger's photo never reaches a cache no purge can reach. Never on
// a platform whose registered store says its HTTP cache cannot be purged
// (./keep.web.js httpCacheKeeps false): there the stores hold every photo.
export function fetchPersist (mode, author) {
  if (bound !== null && bound.store && bound.store.httpCacheKeeps === false) return false
  if (mode === true) return true
  if (mode === 'copy') return followedAuthor(author)
  return false
}

// -> a display URL (kept file URI or urlFromBytes). Errors of fetchBytes pass
// through unchanged; bytes that fail validate are 'foto inválida'.
// requestedGeneration: the generation read when the photo was requested,
// before the load waited behind the cache's concurrency limit; a purge while
// it was queued must also prevent the keep. Defaults to the value at start.
// keptBytes (optional): the asynchronous read of a store that cannot hand
// out a URI (the web). Its bytes become a URL through urlFromBytes, owned
// and revoked by the caller's in-memory cache like any fetched photo.
export async function loadKept (args) {
  if (args.persist === 'copy') return loadCopy(args)
  const { kind, author, d, persist, keptUrl, keptBytes, keep, fetchBytes, urlFromBytes, generation, requestedGeneration, validate } = args
  const keepable = persist !== false && typeof author === 'string' && HEX64.test(author)
  const storeKind = storeKindOf(kind, persist)
  // A peek copy is read once a block list is known or seeded: a blocked
  // author's file never answers, even before its drop reached the store.
  const readable = keepable && (persist !== 'peek' || peekReadAllowed(author))
  if (readable && !deniedAuthor(author)) {
    const hit = keptUrl(storeKind, author, d)
    if (typeof hit === 'string' && hit !== '') return notePeekUri(persist, storeKind, author, d, hit)
    const held = await readHeld(storeKind, author, d, keptBytes, urlFromBytes, generation, validate)
    if (held !== null) return held
  }
  const g = !keepable ? null : Number.isSafeInteger(requestedGeneration) ? requestedGeneration : generation()
  const pg = peekRetains
  // Read before the fetch. A peek photo may also be kept when only a
  // generation bump without a purge (keepOnlyAuthors, which never deletes
  // peek files and often opens the gate) passed during the fetch: every
  // purge bumps revokes or the wipe epoch. Not after a purge while the load
  // was queued, which these values, read later, would miss.
  const rv = revokes
  const ep = wipeEpoch()
  const unqueued = g !== null && generation() === g
  const bytes = await fetchBytes(d)
  if (typeof validate === 'function' && !validate(bytes, d)) throw new Error('foto inválida')
  const quiet = generation() === g || (persist === 'peek' && bound !== null && unqueued && revokes === rv && wipeEpoch() === ep)
  const current = (persist !== 'peek' || peekRetains === pg || retainedLast(storeKind, author, d)) && (persist === 'peek' ? peekKeepAllowed(author) : allowedAuthor(author))
  if (keepable && quiet && current) {
    const uri = keep(storeKind, author, d, bytes)
    if (typeof uri === 'string' && uri !== '') return notePeekUri(persist, storeKind, author, d, uri)
  } else if (keepable && quiet && persist === 'peek' && (peekRetains === pg || retainedLast(storeKind, author, d)) && peekKeepPending(author)) {
    holdPeek(storeKind, author, d, bytes, keep, pg, rv, ep)
  }
  if (typeof urlFromBytes !== 'function') throw new Error('sem exibição')
  return urlFromBytes(bytes, d.mime)
}

// A peek photo fetched while the gate was not known yet (saved Espiadinha
// rows drawn before block.list or the follow list answered) waits here for
// it to open, so a reopen finds it on disk instead of fetching it again.
// Known limit: a gate that opens more than PEEK_HELD_MS after the fetch drops
// it, and the photo is fetched again next time.
const PEEK_HELD_MAX = 64
const PEEK_HELD_BYTES = 4 * 1024 * 1024
const PEEK_HELD_MS = 60 * 1000
const PEEK_HELD_SLICE = 4
// Entry id -> { kind, author, d, bytes, keep, pg, wipe, revoke, at }, oldest
// first. wipe and revoke are read before the fetch.
const peekHeld = new Map()
let peekHeldBytes = 0
let peekHeldTimer = null
// Drops the expired entries when nothing else touches the map, so a gate
// that never opens does not keep a stranger's bytes in memory past
// PEEK_HELD_MS.
let peekExpiryTimer = null
// Bumped by every purge that clears the memory caches and by a range revoke:
// an entry held before it is not written.
let revokes = 0
let clock = Date.now
let timers = null

// Tests only: now replaces Date.now for the held peek photos, and t
// ({ setTimeout, clearTimeout }) the expiry timer's functions; null restores.
export function setPeekHeldClockForTests (now, t = null) {
  clock = typeof now === 'function' ? now : Date.now
  timers = t !== null && typeof t === 'object' ? t : null
}

// Tests only: -> { size, bytes } of the held peek photos.
export function peekHeldForTests () {
  return { size: peekHeld.size, bytes: peekHeldBytes }
}

function stopExpiry () {
  if (peekExpiryTimer === null) return
  try { (timers ? timers.clearTimeout : clearTimeout)(peekExpiryTimer) } catch {}
  peekExpiryTimer = null
}

function armExpiry () {
  if (peekExpiryTimer !== null || peekHeld.size === 0) return
  const oldest = peekHeld.values().next().value
  const wait = Math.max(0, oldest.at + PEEK_HELD_MS - clock()) + 1
  peekExpiryTimer = (timers ? timers.setTimeout : setTimeout)(onExpiry, wait)
  // Node (the tests) would otherwise wait for it before exiting.
  if (peekExpiryTimer && typeof peekExpiryTimer.unref === 'function') peekExpiryTimer.unref()
}

function onExpiry () {
  peekExpiryTimer = null
  dropExpiredHeld(clock())
  armExpiry()
}

function dropHeld (id) {
  const e = peekHeld.get(id)
  if (e === undefined) return
  peekHeld.delete(id)
  peekHeldBytes -= e.bytes.byteLength
  if (peekHeld.size === 0) {
    peekHeldBytes = 0
    stopExpiry()
  }
}

function clearHeld () {
  peekHeld.clear()
  peekHeldBytes = 0
  if (peekHeldTimer !== null) clearTimeout(peekHeldTimer)
  peekHeldTimer = null
  stopExpiry()
}

function dropExpiredHeld (now) {
  for (const [id, e] of peekHeld) {
    if (now - e.at <= PEEK_HELD_MS) break
    dropHeld(id)
  }
}

function holdPeek (kind, author, d, bytes, keep, pg, rv, ep) {
  const id = entryId(kind, author, d)
  if (id === null || typeof keep !== 'function' || !(bytes instanceof Uint8Array) || bytes.byteLength > PEEK_HELD_BYTES) return
  const now = clock()
  dropHeld(id)
  dropExpiredHeld(now)
  peekHeld.set(id, { kind, author, d, bytes, keep, pg, wipe: ep, revoke: rv, at: now })
  peekHeldBytes += bytes.byteLength
  while (peekHeld.size > 0 && (peekHeld.size > PEEK_HELD_MAX || peekHeldBytes > PEEK_HELD_BYTES)) dropHeld(peekHeld.keys().next().value)
  armExpiry()
}

// The cache generation is not compared: keepOnlyAuthors, one of the calls
// that opens the gate, bumps it.
// An entry a load already handed out a kept URI for is skipped: a screen may
// hold that file, and releasing it would let trim delete it. If trim already
// did, the cost is one fetch on the next open. The store marks the
// written file in use, and no screen holds its URI (the load showed the
// bytes), so it is released at once, or trim would never delete it.
function writeHeld (e) {
  if (clock() - e.at > PEEK_HELD_MS || e.wipe !== wipeEpoch() || e.revoke !== revokes) return
  if (!peekKeepAllowed(e.author)) return
  if (peekRetains !== e.pg && !retainedLast(e.kind, e.author, e.d)) return
  const id = entryId(e.kind, e.author, e.d)
  if (peekUris.has(id)) return
  try {
    const out = e.keep(e.kind, e.author, e.d, e.bytes)
    if (out && typeof out.then === 'function') out.then((uri) => releaseHeld(id, uri), () => {})
    else releaseHeld(id, out)
  } catch {}
}

function releaseHeld (id, uri) {
  if (typeof uri !== 'string' || uri === '' || peekUris.has(id)) return
  const store = bound !== null ? bound.store : null
  if (!store || typeof store.releaseKept !== 'function') return
  try { store.releaseKept(uri) } catch {}
}

// A few entries per timer slice, so a full map never holds up a frame. An
// entry still pending (the gate closed again) stays for the next opening.
function flushHeldSlice () {
  peekHeldTimer = null
  let n = 0
  for (const [id, e] of [...peekHeld]) {
    if (n >= PEEK_HELD_SLICE) break
    if (!peekHeld.has(id)) continue
    if (clock() - e.at <= PEEK_HELD_MS && e.wipe === wipeEpoch() && e.revoke === revokes && peekKeepPending(e.author)) continue
    dropHeld(id)
    writeHeld(e)
    n++
  }
  if (n >= PEEK_HELD_SLICE && peekHeld.size > 0) peekHeldTimer = setTimeout(flushHeldSlice, 0)
}

onPeekKeepOpen(() => {
  if (peekHeld.size > 0 && peekHeldTimer === null) peekHeldTimer = setTimeout(flushHeldSlice, 0)
})

// -> a display URL of the bytes keptBytes holds for the entry, or null.
async function readHeld (kind, author, d, keptBytes, urlFromBytes, generation, validate) {
  if (typeof keptBytes !== 'function' || typeof urlFromBytes !== 'function') return null
  const before = generation()
  let held = null
  try { held = await keptBytes(kind, author, d) } catch {}
  // A purge during the read wins: its bytes are not shown.
  if (generation() === before && held instanceof Uint8Array && held.byteLength === d.bytes && (typeof validate !== 'function' || validate(held, d))) {
    return urlFromBytes(held, d.mime)
  }
  return null
}

// persist 'copy'. The peek retain counters are not consulted: a copy file
// is never retained by a screen (retainKept refuses the copy kinds). The
// main kind is read first, then the copy kind, each through keptUrl and then
// keptBytes (the web's stores).
async function loadCopy ({ kind, author, d, keptUrl, keptBytes, keep, fetchBytes, urlFromBytes, generation, requestedGeneration, validate }) {
  const keepable = typeof author === 'string' && HEX64.test(author)
  if (keepable && !deniedAuthor(author)) {
    const hit = keptUrl(kind, author, d)
    if (typeof hit === 'string' && hit !== '') return hit
    const mainHeld = await readHeld(kind, author, d, keptBytes, urlFromBytes, generation, validate)
    if (mainHeld !== null) return mainHeld
    if (copyReadAllowed(author)) {
      const copyKind = copyKindOf(kind)
      const copyHit = keptUrl(copyKind, author, d)
      if (typeof copyHit === 'string' && copyHit !== '') return copyHit
      const held = await readHeld(copyKind, author, d, keptBytes, urlFromBytes, generation, validate)
      if (held !== null) return held
    }
  }
  const g = !keepable ? null : Number.isSafeInteger(requestedGeneration) ? requestedGeneration : generation()
  const bytes = await fetchBytes(d)
  if (typeof validate === 'function' && !validate(bytes, d)) throw new Error('foto inválida')
  if (keepable && generation() === g) {
    const target = followedAuthor(author) ? kind : peekKeepAllowed(author) ? copyKindOf(kind) : null
    if (target !== null) {
      const uri = keep(target, author, d, bytes)
      if (typeof uri === 'string' && uri !== '') return uri
    }
  }
  if (typeof urlFromBytes !== 'function') throw new Error('sem exibição')
  return urlFromBytes(bytes, d.mime)
}

let registered = false
const memoryCaches = new Set()
// The registered store, for retainKept.
let bound = null
// Bumped by retainKept: only a peek fetch in flight checks it, so a retain of
// the peek kinds never stops another screen's keep or snapshot save.
let peekRetains = 0
// The entry ids the latest retain named: a peek fetch that overlapped it
// still keeps a photo the retain chose to keep.
let lastRetained = null
// Entry id -> the kept peek file URI this process handed out, so a retain can
// drop exactly the memory entries that point at files it deleted.
const peekUris = new Map()
const PEEK_URIS_MAX = 512

function entryId (kind, author, d) {
  if (!d || typeof d !== 'object' || typeof author !== 'string') return null
  return kind + '/' + author + '/' + d.core + ':' + d.start + ':' + d.blocks + ':' + d.sha256
}

function retainedLast (kind, author, d) {
  const id = entryId(kind, author, d)
  return lastRetained !== null && id !== null && lastRetained.has(id)
}

function notePeekUri (persist, kind, author, d, uri) {
  if (persist !== 'peek') return uri
  const id = entryId(kind, author, d)
  if (id === null) return uri
  peekUris.delete(id)
  peekUris.set(id, uri)
  while (peekUris.size > PEEK_URIS_MAX) peekUris.delete(peekUris.keys().next().value)
  return uri
}

function clearMemory () {
  revokes++
  clearHeld()
  peekUris.clear()
  for (const cache of memoryCaches) {
    try { cache.clear() } catch {}
  }
}

// Forgets the memory entries holding one of `uris` (kept files a keep-only
// deleted) and restarts the loads, so none stores a file read just before.
// A cache that cannot (no restartLoads or forgetUrl, or a throw) is cleared.
function forgetKept (uris) {
  if (uris.length === 0) return
  for (const cache of memoryCaches) {
    try {
      cache.restartLoads()
      for (const uri of uris) cache.forgetUrl(uri)
    } catch {
      try { cache.clear() } catch {}
    }
  }
}

// Wires the kept store into range revocation (../media/cache.js) and the
// local cache registry (../localCaches.js), once per run whatever the number
// of callers. Each caller also hands its in-memory URL cache (`cache`): a
// wipe or an author drop clears it whole, since post keys carry no author,
// so no entry keeps answering with a deleted kept file. A keep-only (the
// follow list arriving) forgets only the entries holding a file the store
// says it deleted: clearing would release the URLs already on screen (a
// revoked blob: URL or a deleted transient file draws a blank photo). A
// store that answers a promise (the web) hands out no file URI, so there is
// nothing to forget; one that cannot say (no list) gets the whole clear. A
// range revoke needs nothing here: revokeMedia already drops those entries.
// Clearing releases the URLs through the cache's revoke, which ignores kept
// files. A URL the cache evicts (or clears) releases the kept file's in-use
// mark, so the store's trim may delete it again. -> true when this call
// registered the store.
export function registerKeptStore ({ onRevokedRanges, bumpCacheGeneration, registerLocalCache, store, cache }) {
  if (cache && typeof cache.clear === 'function' && !memoryCaches.has(cache)) {
    memoryCaches.add(cache)
    if (typeof cache.onEvicted === 'function' && store && typeof store.releaseKept === 'function') {
      cache.onEvicted((url) => { try { store.releaseKept(url) } catch {} })
    }
  }
  if (registered) return false
  registered = true
  bound = { store, bumpCacheGeneration }
  onRevokedRanges((ranges) => {
    revokes++
    clearHeld()
    bumpCacheGeneration()
    store.dropKeptRanges(ranges)
  })
  registerLocalCache({
    wipe () {
      store.wipeKept()
      clearMemory()
    },
    dropAuthors (keys) {
      store.dropKeptAuthors(keys)
      clearMemory()
    },
    keepOnlyAuthors (allowed) {
      let deleted = null
      try { deleted = store.keepOnlyKeptAuthors(allowed) } catch {}
      if (Array.isArray(deleted)) forgetKept(deleted.filter((uri) => typeof uri === 'string'))
      else if (!deleted || typeof deleted.then !== 'function') clearMemory()
    }
  })
  return true
}

// Keeps only the files of `kinds` that `entries` ([{ kind, author, d }])
// names, through the registered store (./keep retainKept). It bumps only
// the peek counter and records the named entries first, so a peek fetch in
// flight keeps its photo only when the retain kept that entry. The global
// cache generation stays, and only the memory entries holding a peek file
// URI the retain deleted are forgotten: anything else would drop every other
// screen's save in flight and refetch every photo on screen.
// Does nothing before registerKeptStore.
export function retainKept (kinds, entries) {
  if (bound === null || typeof bound.store.retainKept !== 'function') return
  if (!Array.isArray(kinds) || !Array.isArray(entries)) return
  // The copy kinds hold photos any reopened screen may draw: no single
  // screen's retain may delete them.
  kinds = kinds.filter((k) => !COPY_KINDS.includes(k))
  if (kinds.length === 0) return
  const named = new Set()
  for (const e of entries) {
    const id = e && typeof e === 'object' ? entryId(e.kind, e.author, e.d) : null
    if (id !== null) named.add(id)
  }
  peekRetains++
  lastRetained = named
  try { bound.store.retainKept(kinds, entries) } catch {}
  for (const [id, uri] of [...peekUris]) {
    if (named.has(id) || !kinds.includes(id.slice(0, id.indexOf('/')))) continue
    peekUris.delete(id)
    for (const cache of memoryCaches) {
      if (typeof cache.forgetUrl !== 'function') continue
      try { cache.forgetUrl(uri) } catch {}
    }
  }
}

/* global URL, AbortController */

// A small LRU of displayable URLs for verified media (blob: on the web, cache
// file:// natively), pure (no React, no fetch). Callers pass revoke: the
// revokeUrl of ../media/display, which revokes a blob: URL or deletes the
// file; the default only revokes blob: URLs.
// Post keys are 'core:start:blocks:sha256'; profile photos use avatarKey
// (author plus the descriptor fields). A key has at most one load in flight
// (callers share its promise), at most `concurrency` loads run at once (the
// rest wait in order), and the least recently used URL is revoked when the
// cache grows past `max`. A failed load is not cached: the next get retries.
// revoke(ranges) drops every entry whose core and block interval overlap a
// freed range, in either key format. A load already running for that key is
// not stored, and a later get does not fetch it again: the blob was revoked
// and the seeder will not serve the range. One entry per content key serves
// both persisting and transient (persist: false, authors the device does not
// follow) loads: both produce the same verified bytes and only the network
// fetch mode differs (the caller's load passes persist to fetchMedia). This
// in-memory LRU is not persistent storage: its blob: URLs die with the page,
// its files are swept on the next start, and both are released on eviction.

import { avatarKeyRange } from './avatar.js'

const noopRevoke = (url) => {
  try { URL.revokeObjectURL(url) } catch {}
}

// Automatic retries of a failed load while its tile is shown: a post's
// blocks can reach the seeder a moment after the post itself, and an update
// takes the seeder away for a while (502 from Caddy until the new container
// listens), so a retryable failure is retried after 2 s, 5 s, 15 s, 30 s and
// 60 s (about two minutes in all), then the tile waits for a tap. A
// mismatch (length, SHA-256) is never retried automatically.
export const RETRY_DELAYS_MS = Object.freeze([2000, 5000, 15000, 30000, 60000])

// The delay before automatic retry number `done` + 1, or null to stop.
// A busy seeder answer (err.retryAfterMs) is global to the installation, so
// many tiles retrying on the same tick would hit the bound again: every retry
// waits at least what the seeder asked for (the first ones exactly that, the
// last one never less than its ladder step) plus a random 500-1500 ms spread
// added on top, so tiles that failed together do not retry together.
export function retryDelay (err, done, delays = RETRY_DELAYS_MS, random = Math.random) {
  if (!err || err.retryable !== true) return null
  if (!Number.isInteger(done) || done < 0 || done >= delays.length) return null
  if (Number.isFinite(err.retryAfterMs)) {
    const base = done < BUSY_RETRIES ? err.retryAfterMs : Math.max(err.retryAfterMs, delays[done])
    return base + 500 + Math.floor(random() * 1000)
  }
  return delays[done]
}
const BUSY_RETRIES = 2

// A same-origin 404 is retried with the tile ladder first: the blocks may
// arrive a moment later. The notice is for a photo still missing after that.
export function gaveUpMissing (err, done, delays = RETRY_DELAYS_MS) {
  try {
    if (!err || typeof err !== 'object' || err.missing !== true) return false
    return retryDelay(err, done, delays) === null
  } catch {
    return false
  }
}

// Remembered so the profile screen can show the notice without another
// fetch. Capped: a long session must not keep every key that came back missing.
export function createMissingKeys (max = 256) {
  const cap = Number.isSafeInteger(max) && max > 0 ? max : 256
  const keys = new Set()
  const listeners = new Set()

  // One listener must not hide the notice from the others.
  const changed = () => {
    for (const fn of [...listeners]) {
      try { fn() } catch {}
    }
  }

  const note = (key) => {
    if (typeof key !== 'string') return
    // Already listed: moving it would turn the FIFO into an LRU, and the
    // screen already knows.
    if (keys.has(key)) return
    keys.add(key)
    while (keys.size > cap) {
      keys.delete(keys.values().next().value)
    }
    changed()
  }

  const clear = (key) => {
    if (typeof key !== 'string' || !keys.delete(key)) return
    changed()
  }

  const has = (key) => typeof key === 'string' && keys.has(key)

  const subscribe = (fn) => {
    if (typeof fn !== 'function') return () => {}
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }

  return { note, clear, has, subscribe }
}

export const missingAvatars = createMissingKeys()

export function mediaKey (d) {
  return d.core + ':' + d.start + ':' + d.blocks + ':' + d.sha256
}

const HEX64 = /^[0-9a-f]{64}$/

// Matches LOG_LIMIT_MAX. revokeDeletedMedia swallows a refused log.read,
// so a larger default would leave the deleted photo cached. Inlined so
// this module stays off the rpc package.
const LOG_PAGE = 30

// How many newest pages to walk looking for an older tombstone. The one a
// delete just wrote is on the first page; past this the photo stays cached
// until the page is left, rather than reading a whole diary.
const REVOKE_READ_PAGES = 8

function canonicalInt (s) {
  if (typeof s !== 'string' || !/^[0-9]+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

function mediaKeyRange (key) {
  if (typeof key !== 'string') return null
  const parts = key.split(':')
  if (parts.length !== 4 || !HEX64.test(parts[0]) || !HEX64.test(parts[3])) return null
  const start = canonicalInt(parts[1])
  const blocks = canonicalInt(parts[2])
  if (start === null || start < 0 || blocks === null || blocks < 1) return null
  return { core: parts[0], start, blocks }
}

function rangeOfKey (key) {
  const avatar = avatarKeyRange(key)
  if (avatar !== null) return avatar
  return mediaKeyRange(key)
}

function asRange (m) {
  if (!m || typeof m !== 'object') return null
  if (typeof m.core !== 'string' || !HEX64.test(m.core)) return null
  if (!Number.isSafeInteger(m.start) || !Number.isSafeInteger(m.blocks)) return null
  if (m.start < 0 || m.blocks < 1) return null
  return { core: m.core, start: m.start, blocks: m.blocks }
}

function overlaps (a, b) {
  return a.core === b.core && a.start < b.start + b.blocks && b.start < a.start + a.blocks
}

function overlapsAny (key, ranges) {
  const part = rangeOfKey(key)
  if (part === null) return false
  for (const r of ranges) if (overlaps(part, r)) return true
  return false
}

function goneError () {
  return new Error('apagada')
}

// Every live cache, so a screen can drop a photo it does not hold the
// instance for (post tiles and avatars keep their own).
const caches = new Set()

export function createMediaCache ({ max = 64, concurrency = 4, revoke = noopRevoke, defer = setTimeout, cancelDefer = clearTimeout } = {}) {
  const release = revoke
  const entries = new Map()
  const inflight = new Map()
  const waiting = []
  const prefetches = new Map()
  const failedPrefetches = new Set()
  let prefetchActive = 0
  let prefetchTimer = null
  const dropped = []
  let active = 0
  // Bumped when ranges are freed. A load samples it at schedule time so a
  // key revoked while it is still queued is never fetched.
  let generation = 0
  // Bumped by clear() and restartLoads(). A load that was already running
  // then may hand back what the purge just removed (a kept file a wipe, an
  // author drop or a keep-only deleted after loadKept read it): it is not
  // stored and runs once more.
  let clears = 0
  // fn(url) for each URL let go by LRU eviction, replacement or clear(),
  // never by a range revoke: ./keptLoad.js releases the kept file's in-use
  // mark so ./keep's trim may delete it again.
  const evictedListeners = new Set()

  const evicted = (url) => {
    for (const fn of [...evictedListeners]) {
      try { fn(url) } catch {}
    }
  }

  const pump = () => {
    while (active < concurrency && waiting.length > 0) {
      const job = waiting.shift()
      active++
      Promise.resolve()
        .then(job.load)
        .then(job.resolve, job.reject)
        .finally(() => {
          active--
          pump()
        })
    }
    wakePrefetch()
  }

  const schedule = (load) => new Promise((resolve, reject) => {
    waiting.push({ load, resolve, reject })
    pump()
  })

  const store = (key, url) => {
    const old = entries.get(key)
    if (old !== undefined) {
      entries.delete(key)
      if (old !== url) {
        release(old)
        evicted(old)
      }
    }
    entries.set(key, url)
    while (entries.size > max) {
      const [oldest, oldUrl] = entries.entries().next().value
      entries.delete(oldest)
      release(oldUrl)
      evicted(oldUrl)
    }
  }

  // The cached URL (marked as recently used), or null.
  const peek = (key) => {
    if (!entries.has(key)) return null
    const url = entries.get(key)
    entries.delete(key)
    entries.set(key, url)
    return url
  }

  const blocked = (key) => overlapsAny(key, dropped)

  // Defer every batch so visible requests from this render enter first.
  // These two slots never count against the visible lane's concurrency.
  const wakePrefetch = () => {
    if (prefetchTimer !== null || waiting.length > 0 || prefetchActive >= 2 ||
      ![...prefetches.values()].some(job => !job.started)) return
    prefetchTimer = defer(() => {
      prefetchTimer = null
      for (const job of prefetches.values()) {
        if (waiting.length > 0 || prefetchActive >= 2) break
        if (job.started) continue
        job.started = true
        prefetchActive++
        job.clears = clears
        job.promise = Promise.resolve().then(() => {
          if (job.controller.signal.aborted) return null
          return job.load(job.controller.signal)
        }).then(url => {
          if (job.adopted) return url
          if (url === null) return
          if (job.controller.signal.aborted || blocked(job.key)) {
            release(url)
            evicted(url)
            return
          }
          store(job.key, url)
          return url
        }).catch(err => {
          if (!job.controller.signal.aborted && !err?.retryable && !err?.cancelled && err?.name !== 'AbortError' && err?.message !== 'cancelado') {
            failedPrefetches.add(job.key)
            if (failedPrefetches.size > 128) failedPrefetches.delete(failedPrefetches.values().next().value)
          }
          throw err
        }).finally(() => {
          if (prefetches.get(job.key) === job) prefetches.delete(job.key)
          prefetchActive--
          wakePrefetch()
        })
        job.promise.catch(() => {})
      }
    }, 0)
  }

  // A visible get adopts a running promise and detaches list cancellation.
  const prefetch = (key, load) => {
    // null: skipped, so the lane leaves the key uncovered and may retry it.
    if (blocked(key) || failedPrefetches.has(key) || entries.has(key) || inflight.has(key) || prefetches.has(key)) return null
    const job = { key, load, controller: new AbortController(), started: false }
    job.cancel = () => {
      if (job.adopted) return
      job.controller.abort()
      if (prefetches.get(key) === job) prefetches.delete(key)
      if (prefetches.size === 0 && prefetchTimer !== null) {
        cancelDefer(prefetchTimer)
        prefetchTimer = null
      }
    }
    prefetches.set(key, job)
    wakePrefetch()
    return job.cancel
  }

  const get = (key, load) => {
    if (blocked(key)) return Promise.reject(goneError())
    const hit = peek(key)
    if (hit !== null) return Promise.resolve(hit)
    const running = inflight.get(key)
    if (running) return running
    const job = prefetches.get(key)
    const adopted = job?.started ? job : null
    if (adopted) {
      adopted.adopted = true
      prefetches.delete(key)
    } else job?.cancel()
    const gen = generation
    const run = (again, adopted = null) => {
      let cleared = adopted ? adopted.clears : null
      const pending = adopted
        ? adopted.promise
        : schedule(() => {
          // Still queued when the range was freed: do not start the fetch.
          if (generation !== gen && blocked(key)) throw goneError()
          cleared = clears
          return load()
        })
      return pending.then((url) => {
        // The fetch finished after the range was freed: do not store it.
        if (blocked(key)) {
          if (typeof url === 'string') release(url)
          throw goneError()
        }
        if (clears !== cleared) {
          if (typeof url === 'string') {
            release(url)
            evicted(url)
          }
          if (!again) return run(true)
          throw Object.assign(new Error('indisponível'), { retryable: true })
        }
        store(key, url)
        return url
      })
    }
    const p = run(false, adopted).finally(() => {
      if (inflight.get(key) === p) inflight.delete(key)
    })
    inflight.set(key, p)
    return p
  }

  const clear = () => {
    clears++
    for (const job of prefetches.values()) job.cancel()
    const urls = [...entries.values()]
    entries.clear()
    for (const url of urls) {
      release(url)
      evicted(url)
    }
  }

  // What clear() does to loads, with every stored URL kept: for a purge that
  // deleted only some kept files (./keptLoad.js keep-only), whose entries are
  // forgotten one by one (forgetUrl).
  const restartLoads = () => {
    clears++
    for (const job of prefetches.values()) job.cancel()
  }

  // Lets go of `url` when it is still what `key` holds (a shown URL that no
  // longer renders): released and reported like an eviction. Unlike a range
  // revoke the key is not blocked, so the next get loads it again.
  // -> true when the entry was removed.
  const forget = (key, url) => {
    if (!entries.has(key) || entries.get(key) !== url) return false
    entries.delete(key)
    release(url)
    evicted(url)
    return true
  }

  // Lets go of every entry that holds `url` (a kept file a retain deleted),
  // like forget. -> how many entries were removed.
  const forgetUrl = (url) => {
    let n = 0
    for (const [key, held] of [...entries]) if (held === url && forget(key, url)) n++
    return n
  }

  // Registers fn(url) for evicted URLs; returns the unsubscribe.
  const onEvicted = (fn) => {
    if (typeof fn !== 'function') return () => {}
    const entry = (url) => fn(url)
    evictedListeners.add(entry)
    return () => { evictedListeners.delete(entry) }
  }

  // `ranges`: { core, start, blocks } (a descriptor's fields are enough).
  // A key is dropped when its interval overlaps, not when the strings match,
  // so an avatar key and a post key for the same bytes both go.
  const drop = (ranges) => {
    const list = []
    if (Array.isArray(ranges)) {
      for (const r of ranges) {
        const range = asRange(r)
        if (range !== null) list.push(range)
      }
    }
    if (list.length === 0) return
    dropped.push(...list)
    generation++
    for (const job of prefetches.values()) if (blocked(job.key)) job.cancel()
    for (const key of [...entries.keys()]) {
      if (!overlapsAny(key, list)) continue
      const url = entries.get(key)
      entries.delete(key)
      release(url)
    }
  }

  const api = {
    get,
    prefetch,
    peek,
    clear,
    restartLoads,
    forget,
    forgetUrl,
    onEvicted,
    revoke: drop,
    get size () { return entries.size },
    get active () { return active },
    get waiting () { return waiting.length }
  }
  caches.add(api)
  return api
}

// Called with the freed ranges by revokeMedia only, never on eviction or
// clear: an evicted photo is still valid, a deleted one must also leave any
// persistent copy (../media/keep).
const revokedListeners = new Set()

// Registers fn(ranges) for range revocations; returns the unsubscribe.
export function onRevokedRanges (fn) {
  if (typeof fn !== 'function') return () => {}
  const entry = (ranges) => fn(ranges)
  revokedListeners.add(entry)
  return () => { revokedListeners.delete(entry) }
}

// Drops overlapping entries in every cache createMediaCache has returned,
// then tells the listeners. A throwing listener does not stop the others.
export function revokeMedia (ranges) {
  for (const cache of caches) cache.revoke(ranges)
  const list = []
  if (Array.isArray(ranges)) {
    for (const r of ranges) {
      const range = asRange(r)
      if (range !== null) list.push(range)
    }
  }
  if (list.length === 0) return
  for (const listener of [...revokedListeners]) {
    try { listener(list.map((r) => ({ ...r }))) } catch {}
  }
}

// A post's photos or its link card thumbnail, a profile's avatar, a listing's
// or listing edit's photos, as shownMedia in
// packages/core/lib/deletion.js counts them.
function descriptorRanges (record) {
  if (!record || typeof record !== 'object') return []
  if (record.type === 'post' && Array.isArray(record.media)) return record.media
  if (record.type === 'post') {
    const image = record.preview !== null && typeof record.preview === 'object' ? record.preview.image : null
    return image !== null && typeof image === 'object' ? [image] : []
  }
  if (record.type === 'profile' && record.avatar !== null && typeof record.avatar === 'object') return [record.avatar]
  if (record.type === 'listing' || record.type === 'listing-edit') return Array.isArray(record.media) ? record.media : []
  return []
}

// Media ranges named by effective tombstones of `seqs`. A tombstone whose
// own block is deleted has no effect. A range overlapped by a post or
// profile that is still in the fold is omitted: that photo stays on screen.
// `entries` is any order of { seq, record } (log.read entries). Never throws.
export function tombstoneRanges (entries, seqs) {
  const want = new Set()
  if (Array.isArray(seqs)) {
    for (const s of seqs) if (Number.isSafeInteger(s)) want.add(s)
  }
  const tombs = []
  const rest = []
  const seen = new Set()
  if (Array.isArray(entries)) {
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue
      const seq = e.seq
      const record = e.record
      if (!Number.isSafeInteger(seq) || seen.has(seq) || !record || typeof record !== 'object') continue
      seen.add(seq)
      if (record.type === 'delete' && Number.isSafeInteger(record.seq)) {
        tombs.push({ seq, target: record.seq, media: record.media })
      } else {
        rest.push({ seq, record })
      }
    }
  }
  tombs.sort((a, b) => b.seq - a.seq)
  const deleted = new Set()
  const effective = []
  for (const t of tombs) {
    if (deleted.has(t.seq)) continue
    deleted.add(t.target)
    effective.push(t)
  }
  const recordAt = new Map(rest.map((e) => [e.seq, e.record]))
  const live = []
  for (const entry of rest) {
    if (deleted.has(entry.seq)) continue
    // An edit of a deleted listing shows nothing, so it keeps nothing live.
    if (entry.record.type === 'listing-edit' && deleted.has(entry.record.seq)) continue
    for (const d of descriptorRanges(entry.record)) {
      const range = asRange(d)
      if (range !== null) live.push(range)
    }
    // A post's thumbnails stay shown while the post does.
    if (entry.record.type === 'post-thumbs' && !deleted.has(entry.record.seq)) {
      for (const d of thumbsOf(entry.record)) {
        const range = asRange(d)
        if (range !== null) live.push(range)
      }
    }
  }
  // A post's thumbnails go with it: this build tombstones the post-thumbs
  // block at P + 1 separately, and an older writer left it live and unlisted
  // (packages/core/lib/deletion.js thumbsByPost).
  const hit = new Set(effective.filter((t) => want.has(t.target)).map((t) => t.target))
  const named = []
  for (const t of effective) {
    if (hit.has(t.target) || hit.has(t.target - 1)) named.push(...(Array.isArray(t.media) ? t.media : []))
  }
  for (const p of hit) {
    const companion = recordAt.get(p + 1)
    const target = recordAt.get(p)
    if (companion && companion.type === 'post-thumbs' && companion.seq === p && (target === undefined || target.type === 'post')) named.push(...thumbsOf(companion))
  }
  const out = []
  const have = new Set()
  for (const m of named) {
    const range = asRange(m)
    if (range === null || live.some((l) => overlaps(l, range))) continue
    const id = range.core + ':' + range.start + ':' + range.blocks
    if (have.has(id)) continue
    have.add(id)
    out.push(range)
  }
  return out
}

function thumbsOf (record) {
  return Array.isArray(record.thumbs) ? record.thumbs.filter((d) => d !== null && typeof d === 'object') : []
}

// True when every wanted seq has a tombstone that the fold still applies.
// A newer tombstone of that tombstone does not count: the older one may.
function foundEffective (entries, want) {
  const tombs = []
  for (const e of entries) {
    const record = e && e.record
    if (!record || record.type !== 'delete' || !Number.isSafeInteger(e.seq)) continue
    if (!Number.isSafeInteger(record.seq)) continue
    tombs.push({ seq: e.seq, target: record.seq })
  }
  tombs.sort((a, b) => b.seq - a.seq)
  const deleted = new Set()
  const hit = new Set()
  for (const t of tombs) {
    if (deleted.has(t.seq)) continue
    deleted.add(t.target)
    if (want.has(t.target)) hit.add(t.target)
  }
  for (const s of want) if (!hit.has(s)) return false
  return true
}

function pageSeqs (log) {
  const seqs = []
  const entries = log && Array.isArray(log.entries) ? log.entries : []
  const invalid = log && Array.isArray(log.invalid) ? log.invalid : []
  for (const e of entries) if (e && Number.isSafeInteger(e.seq)) seqs.push(e.seq)
  for (const e of invalid) if (e && Number.isSafeInteger(e.seq)) seqs.push(e.seq)
  return { entries, seqs }
}

// A delete of 5 to 10 photos writes 2 or 3 tombstones of one target at
// consecutive seqs, so a page that ends on one may cut that run short.
function runMayContinue (got, want) {
  if (got.seqs.length === 0) return false
  const oldest = Math.min(...got.seqs)
  const e = got.entries.find((x) => x && x.seq === oldest)
  const record = e && e.record
  return !!record && record.type === 'delete' && want.has(record.seq)
}

// Reads the own diary from the head until the tombstones of `seqs` are in
// hand (they are newer than their targets), then revokes those effective
// ranges in every live cache. Never throws: the delete already succeeded.
export async function revokeDeletedMedia (request, seqs, limit = LOG_PAGE) {
  try {
    const want = []
    if (Array.isArray(seqs)) {
      for (const s of seqs) if (Number.isSafeInteger(s) && s >= 1) want.push(s)
    }
    if (want.length === 0 || typeof request !== 'function') return
    const wantSet = new Set(want)
    const min = Math.min(...want)
    const page = Number.isSafeInteger(limit) && limit >= 1 ? limit : LOG_PAGE
    let before
    const entries = []
    for (let i = 0; i < REVOKE_READ_PAGES; i++) {
      const params = { limit: page }
      if (before !== undefined) params.before = before
      let log
      try {
        log = await request('log.read', params)
      } catch {
        // The ranges already in hand are still revoked.
        break
      }
      const got = pageSeqs(log)
      entries.push(...got.entries)
      // Newer blocks are already in hand, so the fold can judge these.
      if (foundEffective(entries, wantSet) && !runMayContinue(got, wantSet)) break
      if (got.seqs.length === 0 || !log || log.entriesTruncated === 0) break
      const oldest = Math.min(...got.seqs)
      if (oldest <= min) break
      before = oldest
    }
    const ranges = tombstoneRanges(entries, want)
    if (ranges.length > 0) revokeMedia(ranges)
  } catch {}
}

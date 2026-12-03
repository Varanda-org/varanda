'use strict'

// The blob URL LRU: eviction revokes, one shared load per key, and at most
// four loads at once. A deletion drops keys by media interval, including a
// load that is still in flight.
const test = require('brittle')
const { validateParams, LOG_LIMIT_MAX } = require('@varanda/rpc')
const load = () => import('../src/media/cache.js')

const tick = () => new Promise((resolve) => setImmediate(resolve))

function deferred () {
  const out = {}
  out.promise = new Promise((resolve, reject) => { out.resolve = resolve; out.reject = reject })
  return out
}

const hex = (ch) => ch.repeat(64)

function photo (core, start, blocks, sha) {
  return { core, start, blocks, sha256: hex(sha) }
}

test('retryDelay: 2 s, 5 s, 15 s, 30 s, 60 s for retryable failures, then stop', async (t) => {
  const { retryDelay, RETRY_DELAYS_MS } = await load()
  t.alike(Array.from(RETRY_DELAYS_MS), [2000, 5000, 15000, 30000, 60000])
  const notYet = Object.assign(new Error('indisponível'), { retryable: true })
  t.is(retryDelay(notYet, 0), 2000)
  t.is(retryDelay(notYet, 1), 5000)
  t.is(retryDelay(notYet, 2), 15000)
  t.is(retryDelay(notYet, 3), 30000)
  t.is(retryDelay(notYet, 4), 60000)
  t.is(retryDelay(notYet, 5), null, 'stops after five')
  t.ok(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) >= 100000, 'the ladder outlasts a seeder restart (about 70 s on the server)')
  t.is(retryDelay(notYet, -1), null)
  t.is(retryDelay(new Error('conteúdo não confere'), 0), null, 'mismatch never retried')
  t.is(retryDelay(null, 0), null)
})

test('retryDelay: a busy answer honours retryAfterMs with jitter, then the ladder, still five retries', async (t) => {
  const { retryDelay } = await load()
  const busy = Object.assign(new Error('indisponível'), { retryable: true, retryAfterMs: 1000 })
  t.is(retryDelay(busy, 0, undefined, () => 0), 1500, 'asked delay plus the smallest spread')
  t.is(retryDelay(busy, 0, undefined, () => 0.99), 2490, 'asked delay plus the largest spread')
  const quick = Object.assign(new Error('indisponível'), { retryable: true, retryAfterMs: 1 })
  t.is(retryDelay(quick, 1, undefined, () => 0), 501, 'the spread is added, never compared')
  const slow = Object.assign(new Error('indisponível'), { retryable: true, retryAfterMs: 3000 })
  t.not(retryDelay(slow, 0, undefined, () => 0), retryDelay(slow, 0, undefined, () => 0.5), 'a long Retry-After keeps the spread')
  t.is(retryDelay(busy, 2, undefined, () => 0), 15500, 'the ladder once the busy retries are spent, plus the spread')
  t.is(retryDelay(busy, 4, undefined, () => 0), 60500, 'ladder for the last retry, plus the spread')
  const late = Object.assign(new Error('indisponível'), { retryable: true, retryAfterMs: 30000 })
  t.is(retryDelay(late, 2, undefined, () => 0), 30500, 'a later retry still honours a long Retry-After')
  t.is(retryDelay(busy, 5, undefined, () => 0), null, 'stops after five')
})

test('gaveUpMissing: a 404 only after the ladder, never without missing', async (t) => {
  const { gaveUpMissing } = await load()
  const missing = Object.assign(new Error('indisponível'), { retryable: true, missing: true })
  for (const done of [0, 1, 2, 3, 4]) t.is(gaveUpMissing(missing, done), false, 'done ' + done)
  t.is(gaveUpMissing(missing, 5), true)
  const retryable = Object.assign(new Error('indisponível'), { retryable: true })
  t.is(gaveUpMissing(retryable, 0), false)
  t.is(gaveUpMissing(retryable, 5), false)
  t.is(gaveUpMissing(null, 0), false)
  t.is(gaveUpMissing(null, 5), false)
  t.is(gaveUpMissing(new Error('conteúdo não confere'), 0), false)
  t.is(gaveUpMissing(new Error('conteúdo não confere'), 1.5), false)
  const stuck = Object.assign(new Error('indisponível'), { missing: true })
  t.is(gaveUpMissing(stuck, 0), true, 'not retryable, so the ladder would not run')
  t.is(gaveUpMissing(missing, 2.5), true, 'a non-integer done does not throw')
  t.is(gaveUpMissing(missing, 0, [2000]), false)
  t.is(gaveUpMissing(missing, 1, [2000]), true, 'a shorter ladder ends sooner')
  t.is(gaveUpMissing(missing, 0, null), false, 'a bad ladder does not throw')
})

test('missing keys: note, has, clear, FIFO bound, subscribe', async (t) => {
  const { createMissingKeys, missingAvatars } = await load()
  const reg = createMissingKeys(2)
  let calls = 0
  reg.subscribe(() => { throw new Error('boom') })
  const stop = reg.subscribe(() => { calls++ })
  t.is(typeof reg.subscribe(null), 'function')
  reg.subscribe(null)()

  reg.note('a')
  t.is(reg.has('a'), true)
  t.is(calls, 1)
  reg.note('a')
  reg.note(1)
  reg.note(null)
  t.is(calls, 1, 'a repeated note and a non-string key are not changes')
  t.is(reg.has(1), false)
  t.is(reg.has(null), false)

  reg.note('b')
  reg.note('c')
  t.is(reg.has('a'), false, 'the oldest key leaves when max is passed')
  t.is(reg.has('b'), true)
  t.is(reg.has('c'), true)
  t.is(calls, 3)

  reg.note('b')
  t.is(calls, 3)
  reg.note('d')
  t.is(reg.has('b'), false, 'a repeated note stays oldest and leaves first')
  t.is(reg.has('c'), true)
  t.is(reg.has('d'), true)
  t.is(calls, 4)

  reg.clear('absent')
  reg.clear(1)
  t.is(calls, 4, 'clearing an absent key does not notify')
  reg.clear('c')
  t.is(reg.has('c'), false)
  t.is(calls, 5)

  stop()
  reg.note('e')
  reg.clear('d')
  t.is(calls, 5, 'unsubscribed')
  t.is(reg.has('e'), true)
  t.is(reg.has('d'), false)

  const wide = createMissingKeys()
  for (let i = 0; i < 256; i++) wide.note(String(i))
  t.is(wide.has('0'), true, 'the default bound still holds the first key')
  wide.note('256')
  t.is(wide.has('0'), false)
  t.is(wide.has('1'), true)
  t.is(wide.has('256'), true)

  const other = createMissingKeys()
  other.note('local')
  missingAvatars.note('shared')
  t.is(other.has('shared'), false)
  t.is(missingAvatars.has('local'), false)
  t.is(missingAvatars.has('shared'), true)
  missingAvatars.clear('shared')
  t.is(missingAvatars.has('shared'), false)
})

test('mediaKey joins core, start, blocks and sha256', async (t) => {
  const { mediaKey } = await load()
  t.is(mediaKey({ core: 'a', start: 1, blocks: 2, sha256: 'b' }), 'a:1:2:b')
})

test('the injected revokeUrl releases file: URLs on eviction, drop and clear', async (t) => {
  const { createMediaCache } = await load()
  const revoked = []
  const revokeUrl = (url) => revoked.push(url)
  const cache = createMediaCache({ max: 1, revoke: revokeUrl })
  await cache.get(hex('a') + ':1:1:' + hex('e'), async () => 'file:///c/varanda-media/1.jpg')
  await cache.get(hex('b') + ':1:1:' + hex('e'), async () => 'file:///c/varanda-media/2.jpg')
  t.alike(revoked, ['file:///c/varanda-media/1.jpg'], 'evicted')
  cache.revoke([{ core: hex('b'), start: 1, blocks: 1 }])
  t.alike(revoked, ['file:///c/varanda-media/1.jpg', 'file:///c/varanda-media/2.jpg'], 'dropped by range')
  await cache.get(hex('c') + ':1:1:' + hex('e'), async () => 'file:///c/varanda-media/3.jpg')
  cache.clear()
  t.is(revoked.length, 3, 'cleared')
})

test('LRU eviction revokes the least recently used URL', async (t) => {
  const { createMediaCache } = await load()
  const revoked = []
  const cache = createMediaCache({ max: 2, revoke: (url) => revoked.push(url) })
  await cache.get('a', async () => 'blob:a')
  await cache.get('b', async () => 'blob:b')
  t.is(cache.peek('a'), 'blob:a', 'a becomes most recent')
  await cache.get('c', async () => 'blob:c')
  t.alike(revoked, ['blob:b'])
  t.is(cache.peek('b'), null)
  t.is(cache.size, 2)
  cache.clear()
  t.alike(revoked.sort(), ['blob:a', 'blob:b', 'blob:c'])
})

test('one shared in-flight load per key; failures are not cached', async (t) => {
  const { createMediaCache } = await load()
  const cache = createMediaCache({ revoke: () => {} })
  let calls = 0
  const d = deferred()
  const loader = () => { calls++; return d.promise }
  const p1 = cache.get('k', loader)
  const p2 = cache.get('k', loader)
  t.is(p1, p2)
  await tick()
  d.resolve('blob:k')
  t.is(await p1, 'blob:k')
  t.is(calls, 1)
  t.is(await cache.get('k', loader), 'blob:k')
  t.is(calls, 1, 'hit does not reload')

  let fails = 0
  await t.exception(() => cache.get('bad', async () => { fails++; throw new Error('x') }))
  t.is(await cache.get('bad', async () => { fails++; return 'blob:ok' }), 'blob:ok')
  t.is(fails, 2, 'retried after a failure')
})

test('at most four loads run at once', async (t) => {
  const { createMediaCache } = await load()
  const cache = createMediaCache({ revoke: () => {} })
  const gates = []
  let running = 0
  let peak = 0
  const loader = (i) => () => {
    running++
    peak = Math.max(peak, running)
    const g = deferred()
    gates[i] = g
    return g.promise.finally(() => { running-- })
  }
  const all = []
  for (let i = 0; i < 6; i++) all.push(cache.get('k' + i, loader(i)))
  await tick()
  t.is(running, 4)
  t.is(cache.active, 4)
  t.is(cache.waiting, 2)
  gates[0].resolve('blob:0')
  await tick()
  await tick()
  t.is(running, 4, 'the fifth started')
  t.ok(gates[4], 'fifth loader called')
  t.absent(gates[5], 'sixth still waiting')
  for (let i = 1; i < 5; i++) gates[i].resolve('blob:' + i)
  await tick()
  await tick()
  gates[5].resolve('blob:5')
  t.alike(await Promise.all(all), ['blob:0', 'blob:1', 'blob:2', 'blob:3', 'blob:4', 'blob:5'])
  t.is(peak, 4)
})

test('a transient load is stored once per key and evicted and revoked as usual', async (t) => {
  const { createMediaCache } = await load()
  const revoked = []
  const cache = createMediaCache({ max: 2, revoke: (u) => revoked.push(u) })
  let loads = 0
  const transient = (u) => () => { loads++; return Promise.resolve(u) }
  t.is(await cache.get('a', transient('blob:a')), 'blob:a')
  t.is(await cache.get('a', transient('blob:a2')), 'blob:a', 'same key, one entry')
  t.is(loads, 1)
  t.is(cache.size, 1)
  await cache.get('b', transient('blob:b'))
  await cache.get('c', transient('blob:c'))
  t.alike(revoked, ['blob:a'], 'oldest evicted and revoked')
  t.is(cache.peek('a'), null)
})

test('revoke drops a cached hit and does not fetch that key again', async (t) => {
  const { createMediaCache, mediaKey } = await load()
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('1')
  const hit = photo(core, 4, 3, 'a')
  const near = photo(core, 7, 1, 'b')
  const other = photo(hex('2'), 4, 3, 'c')
  const hitKey = mediaKey(hit)
  const nearKey = mediaKey(near)
  const otherKey = mediaKey(other)
  await cache.get(hitKey, async () => 'blob:hit')
  await cache.get(nearKey, async () => 'blob:near')
  await cache.get(otherKey, async () => 'blob:other')
  // [6, 7) overlaps the hit [4, 7) and stops before the neighbour [7, 8).
  cache.revoke([{ core, start: 6, blocks: 1 }])
  t.is(cache.peek(hitKey), null)
  t.is(cache.peek(nearKey), 'blob:near', 'a range that does not overlap stays')
  t.is(cache.peek(otherKey), 'blob:other', 'another core stays')
  t.alike(revoked, ['blob:hit'])
  let calls = 0
  await t.exception(() => cache.get(hitKey, async () => { calls++; return 'blob:again' }))
  t.is(calls, 0, 'a revoked key is not fetched again')
  cache.revoke(null)
  cache.revoke([])
  cache.revoke([{ core: 'zz', start: 1, blocks: 1 }])
  t.is(cache.peek(nearKey), 'blob:near', 'junk ranges revoke nothing')
})

test('revoke drops an in-flight load and does not start a queued one', async (t) => {
  const { createMediaCache, mediaKey } = await load()
  const revoked = []
  const cache = createMediaCache({ concurrency: 1, revoke: (url) => revoked.push(url) })
  const core = hex('4')
  const gone = photo(core, 10, 2, 'a')
  const stay = photo(core, 20, 1, 'b')
  const mid = photo(core, 30, 2, 'c')
  const goneKey = mediaKey(gone)
  const stayKey = mediaKey(stay)
  const midKey = mediaKey(mid)

  const gate = deferred()
  let stayCalls = 0
  const staying = cache.get(stayKey, () => { stayCalls++; return gate.promise })
  await tick()
  t.is(stayCalls, 1, 'the only slot is taken')

  let goneCalls = 0
  const leaving = cache.get(goneKey, () => { goneCalls++; return Promise.resolve('blob:gone') })
  await tick()
  t.is(goneCalls, 0, 'still queued')
  cache.revoke([{ core, start: 11, blocks: 1 }])
  gate.resolve('blob:stay')
  t.is(await staying, 'blob:stay', 'an unrelated load is stored')
  await t.exception(() => leaving)
  t.is(goneCalls, 0, 'the queued load never started')
  t.is(cache.peek(goneKey), null)
  t.is(cache.peek(stayKey), 'blob:stay')

  const gate2 = deferred()
  let ran = 0
  const running = cache.get(midKey, () => { ran++; return gate2.promise })
  await tick()
  await tick()
  await tick()
  t.is(ran, 1, 'the load is in flight')
  cache.revoke([{ core, start: 30, blocks: 1 }])
  gate2.resolve('blob:late')
  await t.exception(() => running)
  t.is(cache.peek(midKey), null, 'the late URL is not stored')
  t.alike(revoked, ['blob:late'])
  let again = 0
  await t.exception(() => cache.get(midKey, async () => { again++; return 'blob:no' }))
  t.is(again, 0, 'not fetched again')
})

test('revoke matches an avatar key by the same core and interval', async (t) => {
  const { createMediaCache } = await load()
  const { avatarKey } = await import('../src/media/avatar.js')
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('6')
  const face = {
    core,
    mime: 'image/jpeg',
    start: 8,
    blocks: 2,
    bytes: 100,
    sha256: hex('e'),
    width: 512,
    height: 512
  }
  const keep = { ...face, start: 10, blocks: 1, sha256: hex('d') }
  const faceKey = avatarKey(hex('f'), face)
  const keepKey = avatarKey(hex('f'), keep)
  await cache.get(faceKey, async () => 'blob:face')
  await cache.get(keepKey, async () => 'blob:keep')
  cache.revoke([{ core, start: 9, blocks: 1 }])
  t.is(cache.peek(faceKey), null)
  t.is(cache.peek(keepKey), 'blob:keep', 'the next interval stays')
  t.alike(revoked, ['blob:face'])
})

test('tombstoneRanges keeps a range a surviving record shows', async (t) => {
  const { tombstoneRanges } = await load()
  const core = hex('8')
  const other = hex('9')
  const at = '2026-10-29T00:00:00.000Z'
  const range = { core, start: 1, blocks: 1 }
  const shared = { core, start: 5, blocks: 2 }
  // The lower tombstone is listed first: the fold walks the highest seq down.
  t.alike(tombstoneRanges([
    { seq: 4, record: { type: 'delete', seq: 2, at, media: [range] } },
    { seq: 6, record: { type: 'delete', seq: 4, at } }
  ], [2]), [], 'a deleted tombstone has no effect')

  const entries = [
    { seq: 2, record: { type: 'post', text: 'gone', media: [range, shared] } },
    { seq: 3, record: { type: 'post', text: 'stays', media: [{ core, start: 6, blocks: 1 }] } },
    { seq: 5, record: { type: 'profile', name: 'Ana', bio: '', at, avatar: { core, start: 20, blocks: 1 } } },
    { seq: 7, record: { type: 'delete', seq: 2, at, media: [range, shared, { core, start: 20, blocks: 1 }, range] } }
  ]
  t.alike(tombstoneRanges(entries, [2]), [range], 'the shared block and the live avatar stay')
  t.alike(tombstoneRanges(entries, [9]), [])
  t.alike(tombstoneRanges(null, [2]), [])
  const pair = [
    { seq: 9, record: { type: 'delete', seq: 1, at, media: [{ core: other, start: 1, blocks: 1 }] } },
    { seq: 10, record: { type: 'delete', seq: 2, at, media: [{ core: other, start: 3, blocks: 1 }] } }
  ]
  t.alike(tombstoneRanges(pair, [1, 2]).map((r) => r.start).sort(), [1, 3], 'both halves of a pair')
})

test('tombstoneRanges ignores a surviving edit of a deleted listing', async (t) => {
  const { tombstoneRanges } = await load()
  const core = hex('8')
  const at = '2026-10-29T00:00:00.000Z'
  const photo = { core, start: 3, blocks: 1 }
  const entries = [
    { seq: 2, record: { type: 'listing', media: [photo] } },
    { seq: 3, record: { type: 'listing-edit', seq: 2, media: [photo] } },
    { seq: 5, record: { type: 'delete', seq: 2, at, media: [photo] } }
  ]
  t.alike(tombstoneRanges(entries, [2]), [photo], 'the orphan edit keeps nothing live')
  const other = [{ seq: 2, record: { type: 'listing', media: [photo] } }, { seq: 3, record: { type: 'listing', media: [photo] } }, entries[2]]
  t.alike(tombstoneRanges([...other.slice(0, 2), { seq: 4, record: { type: 'listing-edit', seq: 3, media: [photo] } }, entries[2]], [2]), [], 'an edit of a live listing still keeps it')
})

test('tombstoneRanges keeps a link card thumbnail a surviving post shows', async (t) => {
  const { tombstoneRanges } = await load()
  const core = hex('8')
  const at = '2026-10-29T00:00:00.000Z'
  const thumb = { core, start: 7, blocks: 1 }
  const card = (image) => ({ url: 'https://example.com/a', host: 'example.com', title: 'Título', desc: '', image })
  const gone = { seq: 2, record: { type: 'post', text: 'gone', at, replyTo: null, preview: card(thumb) } }
  const tomb = { seq: 5, record: { type: 'delete', seq: 2, at, media: [thumb] } }
  t.alike(tombstoneRanges([gone, tomb], [2]), [thumb], 'the deleted card thumbnail goes')
  const live = { seq: 4, record: { type: 'post', text: 'live', at, replyTo: null, preview: card(thumb) } }
  t.alike(tombstoneRanges([gone, live, tomb], [2]), [], 'the live card thumbnail stays')
  const bare = { seq: 4, record: { type: 'post', text: 'live', at, replyTo: null, preview: card(null) } }
  t.alike(tombstoneRanges([gone, bare, tomb], [2]), [thumb], 'a card without an image keeps nothing')
})

test('tombstoneRanges counts listing and listing-edit photos', async (t) => {
  const { tombstoneRanges } = await load()
  const core = hex('9')
  const at = '2026-10-29T00:00:00.000Z'
  const photo = { core, start: 3, blocks: 1 }
  const gone = { seq: 2, record: { type: 'listing', media: [photo] } }
  const tomb = { seq: 6, record: { type: 'delete', seq: 2, at, media: [photo] } }
  t.alike(tombstoneRanges([gone, tomb], [2]), [photo], 'a deleted listing photo goes')
  const edit = { seq: 4, record: { type: 'listing-edit', media: [photo] } }
  t.alike(tombstoneRanges([gone, edit, tomb], [2]), [], 'a surviving edit keeps the photo')
  const live = { seq: 3, record: { type: 'listing', media: [photo] } }
  t.alike(tombstoneRanges([gone, live, tomb], [2]), [], 'a surviving listing keeps the photo')
})

test('revokeMedia releases the same range in every live cache', async (t) => {
  const { createMediaCache, mediaKey, revokeMedia } = await load()
  const revoked = []
  const a = createMediaCache({ revoke: (url) => revoked.push(url) })
  const b = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('7')
  const key = mediaKey(photo(core, 1, 1, 'a'))
  await a.get(key, async () => 'blob:a')
  await b.get(key, async () => 'blob:b')
  revokeMedia([{ core, start: 1, blocks: 1 }])
  t.is(a.peek(key), null)
  t.is(b.peek(key), null)
  t.alike(revoked, ['blob:a', 'blob:b'])
})

test('revokeDeletedMedia revokes tombstone ranges and leaves a survivor', async (t) => {
  const { createMediaCache, mediaKey, revokeDeletedMedia } = await load()
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('a')
  const freed = photo(core, 1, 1, 'b')
  const kept = photo(core, 4, 1, 'c')
  const freedKey = mediaKey(freed)
  const keptKey = mediaKey(kept)
  await cache.get(freedKey, async () => 'blob:freed')
  await cache.get(keptKey, async () => 'blob:kept')
  const at = '2026-10-29T00:00:00.000Z'
  let reads = 0
  await revokeDeletedMedia(async (method, params) => {
    t.is(method, 'log.read')
    reads++
    t.is(params.before, undefined)
    return {
      entries: [
        { seq: 3, record: { type: 'post', media: [{ core, start: 4, blocks: 2 }] } },
        { seq: 8, record: { type: 'delete', seq: 2, at, media: [{ core, start: 1, blocks: 1 }, { core, start: 4, blocks: 1 }] } }
      ],
      invalid: [{ seq: 2, reason: 'deleted' }],
      entriesTruncated: 2
    }
  }, [2])
  t.is(reads, 1, 'the tombstone is on the newest page')
  t.is(cache.peek(freedKey), null)
  t.is(cache.peek(keptKey), 'blob:kept', 'a block the survivor still shows stays')
  t.alike(revoked, ['blob:freed'])
})

test('revokeDeletedMedia reads on until the effective tombstone', async (t) => {
  const { createMediaCache, mediaKey, revokeDeletedMedia } = await load()
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('b')
  const key = mediaKey(photo(core, 2, 1, 'd'))
  await cache.get(key, async () => 'blob:old')
  const at = '2026-10-29T00:00:00.000Z'
  const calls = []
  await revokeDeletedMedia(async (method, params) => {
    t.is(method, 'log.read')
    calls.push(params.before)
    if (calls.length === 1) {
      return {
        entries: [{ seq: 40, record: { type: 'delete', seq: 30, at } }],
        invalid: [],
        entriesTruncated: 20
      }
    }
    return {
      entries: [
        { seq: 19, record: { type: 'post', text: 'oi' } },
        { seq: 20, record: { type: 'delete', seq: 4, at, media: [{ core, start: 2, blocks: 1 }] } }
      ],
      invalid: [],
      entriesTruncated: 10
    }
  }, [4], 36)
  t.alike(calls, [undefined, 40])
  t.is(cache.peek(key), null)
  t.alike(revoked, ['blob:old'])
})

test('revokeDeletedMedia ignores a failed read', async (t) => {
  const { createMediaCache, mediaKey, revokeDeletedMedia } = await load()
  const cache = createMediaCache({ revoke: () => {} })
  const key = mediaKey(photo(hex('c'), 1, 1, 'e'))
  await cache.get(key, async () => 'blob:keep')
  await revokeDeletedMedia(async () => { throw new Error('falhou') }, [1])
  t.is(cache.peek(key), 'blob:keep')
})

test('revokeDeletedMedia without a limit sends a log.read page validateParams accepts at LOG_LIMIT_MAX', async (t) => {
  const { revokeDeletedMedia } = await load()
  const seen = []
  await revokeDeletedMedia(async (method, params) => {
    t.is(method, 'log.read')
    seen.push(params)
    return { entries: [], invalid: [], entriesTruncated: 0 }
  }, [2])
  t.is(seen.length, 1)
  const checked = validateParams('log.read', seen[0])
  t.ok(checked.ok, checked.message || 'log.read params')
  t.is(seen[0].limit, LOG_LIMIT_MAX)
})

test('three tombstones of one target carrying 4, 4 and 2 ranges in one log page revoke all ten ranges', async (t) => {
  const { createMediaCache, mediaKey, revokeDeletedMedia } = await load()
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('d')
  const at = '2026-10-29T00:00:00.000Z'
  const ranges = Array.from({ length: 10 }, (_, i) => ({ core, start: i + 1, blocks: 1 }))
  const keys = []
  for (const range of ranges) {
    const key = mediaKey(photo(core, range.start, range.blocks, 'e'))
    keys.push(key)
    await cache.get(key, async () => 'blob:' + range.start)
  }
  const slice = (from, to) => ranges.slice(from, to).map((range) => ({ core: range.core, start: range.start, blocks: range.blocks }))
  let reads = 0
  await revokeDeletedMedia(async (method, params) => {
    t.is(method, 'log.read')
    reads++
    t.is(params.before, undefined, 'the ten ranges are on the first page')
    return {
      entries: [
        { seq: 11, record: { type: 'post', text: 'oi' } },
        { seq: 12, record: { type: 'delete', seq: 4, at, media: slice(0, 4) } },
        { seq: 13, record: { type: 'delete', seq: 4, at, media: slice(4, 8) } },
        { seq: 14, record: { type: 'delete', seq: 4, at, media: slice(8, 10) } }
      ],
      invalid: [],
      entriesTruncated: 10
    }
  }, [4])
  t.is(reads, 1, 'one log page')
  t.is(revoked.length, 10)
  for (const key of keys) t.is(cache.peek(key), null)
})

test('three tombstones of one target straddling two log pages revoke all ten ranges', async (t) => {
  const { createMediaCache, mediaKey, revokeDeletedMedia } = await load()
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('f')
  const at = '2026-10-29T00:00:00.000Z'
  const ranges = Array.from({ length: 10 }, (_, i) => ({ core, start: i + 1, blocks: 1 }))
  const keys = []
  for (const range of ranges) {
    const key = mediaKey(photo(core, range.start, range.blocks, 'e'))
    keys.push(key)
    await cache.get(key, async () => 'blob:' + range.start)
  }
  const slice = (from, to) => ranges.slice(from, to).map((range) => ({ core: range.core, start: range.start, blocks: range.blocks }))
  const calls = []
  await revokeDeletedMedia(async (method, params) => {
    t.is(method, 'log.read')
    t.is(params.limit, 2)
    calls.push(params.before)
    if (calls.length === 1) {
      return {
        entries: [
          { seq: 13, record: { type: 'delete', seq: 4, at, media: slice(4, 8) } },
          { seq: 14, record: { type: 'delete', seq: 4, at, media: slice(8, 10) } }
        ],
        invalid: [],
        entriesTruncated: 12
      }
    }
    return {
      entries: [
        { seq: 11, record: { type: 'post', text: 'oi' } },
        { seq: 12, record: { type: 'delete', seq: 4, at, media: slice(0, 4) } }
      ],
      invalid: [],
      entriesTruncated: 10
    }
  }, [4], 2)
  t.alike(calls, [undefined, 13], 'the oldest tombstone is on the second page')
  t.is(revoked.length, 10)
  for (const key of keys) t.is(cache.peek(key), null)
})

test('a failed read of the next log page still revokes the ranges already in hand', async (t) => {
  const { createMediaCache, mediaKey, revokeDeletedMedia } = await load()
  const revoked = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  const core = hex('f')
  const at = '2026-10-29T00:00:00.000Z'
  const ranges = Array.from({ length: 10 }, (_, i) => ({ core, start: i + 1, blocks: 1 }))
  const keys = []
  for (const range of ranges) {
    const key = mediaKey(photo(core, range.start, range.blocks, 'e'))
    keys.push(key)
    await cache.get(key, async () => 'blob:' + range.start)
  }
  const slice = (from, to) => ranges.slice(from, to).map((range) => ({ core: range.core, start: range.start, blocks: range.blocks }))
  let reads = 0
  await revokeDeletedMedia(async () => {
    reads++
    if (reads > 1) throw new Error('offline')
    return {
      entries: [
        { seq: 13, record: { type: 'delete', seq: 4, at, media: slice(4, 8) } },
        { seq: 14, record: { type: 'delete', seq: 4, at, media: slice(8, 10) } }
      ],
      invalid: [],
      entriesTruncated: 12
    }
  }, [4], 2)
  t.is(reads, 2)
  t.is(revoked.length, 6, 'the six ranges on the first page')
  for (const key of keys.slice(4)) t.is(cache.peek(key), null)
  for (const key of keys.slice(0, 4)) t.ok(cache.peek(key) !== null, 'ranges never read stay')
})

test('onRevokedRanges fires on a range revoke, not on eviction or clear, and unsubscribes', async (t) => {
  const { createMediaCache, mediaKey, onRevokedRanges, revokeMedia, revokeDeletedMedia } = await load()
  const seen = []
  const other = []
  const offBroken = onRevokedRanges(() => { throw new Error('boom') })
  const off = onRevokedRanges((ranges) => seen.push(ranges))
  const offOther = onRevokedRanges((ranges) => other.push(ranges))
  t.teardown(() => { offBroken(); offOther() })

  const cache = createMediaCache({ max: 1, revoke: () => {} })
  await cache.get(mediaKey(photo(hex('1'), 1, 1, 'a')), async () => 'blob:1')
  await cache.get(mediaKey(photo(hex('1'), 2, 1, 'b')), async () => 'blob:2')
  cache.clear()
  t.alike(seen, [], 'eviction and clear do not fire')

  cache.revoke([{ core: hex('1'), start: 1, blocks: 1 }])
  t.alike(seen, [], 'a single cache revoke does not fire')

  revokeMedia([{ core: hex('2'), start: 3, blocks: 2 }, { core: 'nope', start: 1, blocks: 1 }])
  t.alike(seen, [[{ core: hex('2'), start: 3, blocks: 2 }]], 'fires with the valid ranges')
  t.is(other.length, 1, 'a throwing listener does not stop the others')

  revokeMedia([])
  revokeMedia(null)
  t.is(seen.length, 1, 'no ranges, no call')

  const tomb = { seq: 2, record: { type: 'delete', seq: 1, media: [{ core: hex('3'), start: 1, blocks: 1 }] } }
  await revokeDeletedMedia(async () => ({ entries: [tomb], entriesTruncated: 0 }), [1])
  t.alike(seen[1], [{ core: hex('3'), start: 1, blocks: 1 }], 'the deletion path fires')

  off()
  revokeMedia([{ core: hex('4'), start: 1, blocks: 1 }])
  t.is(seen.length, 2, 'unsubscribed')
  t.is(other.length, 3)
})

test('onEvicted fires on LRU eviction, replacement and clear, never on a range revoke', async (t) => {
  const { createMediaCache, revokeMedia } = await load()
  const revoked = []
  const evicted = []
  const cache = createMediaCache({ max: 2, revoke: (url) => revoked.push(url) })
  const offBroken = cache.onEvicted(() => { throw new Error('boom') })
  const off = cache.onEvicted((url) => evicted.push(url))
  t.teardown(offBroken)
  t.is(typeof cache.onEvicted(null), 'function', 'a non-function is ignored')
  const ka = hex('a') + ':1:1:' + hex('e')
  const kb = hex('b') + ':1:1:' + hex('e')
  const kc = hex('c') + ':1:1:' + hex('e')
  await cache.get(ka, async () => 'file:///kept/a')
  await cache.get(kb, async () => 'file:///kept/b')
  await cache.get(kc, async () => 'file:///kept/c')
  t.alike(evicted, ['file:///kept/a'], 'LRU eviction, after the revoke')
  t.alike(revoked, ['file:///kept/a'])
  cache.revoke([{ core: hex('b'), start: 1, blocks: 1 }])
  revokeMedia([{ core: hex('c'), start: 1, blocks: 1 }])
  t.alike(evicted, ['file:///kept/a'], 'a range revoke is not an eviction')
  await cache.get(ka, async () => 'file:///kept/a2')
  cache.clear()
  t.alike(evicted, ['file:///kept/a', 'file:///kept/a2'], 'clear')
  t.is(cache.size, 0)
  off()
  await cache.get(ka, async () => 'file:///kept/a3')
  cache.clear()
  t.is(evicted.length, 2, 'unsubscribed')
})

test('forget lets go of the URL a key still holds, like an eviction, and the key loads again', async (t) => {
  const { createMediaCache } = await load()
  const revoked = []
  const evicted = []
  const cache = createMediaCache({ max: 4, revoke: (url) => revoked.push(url) })
  cache.onEvicted((url) => evicted.push(url))
  const ka = hex('a') + ':1:1:' + hex('e')
  const kb = hex('b') + ':1:1:' + hex('e')
  await cache.get(ka, async () => 'file:///kept/a')
  await cache.get(kb, async () => 'file:///kept/b')
  t.is(cache.forget(ka, 'file:///kept/other'), false, 'another URL than the cached one is not forgotten')
  t.is(cache.forget(hex('c') + ':1:1:' + hex('e'), 'file:///kept/a'), false, 'nor a key the cache does not hold')
  t.is(cache.peek(ka), 'file:///kept/a')
  t.alike(revoked, [])
  t.alike(evicted, [])
  t.is(cache.forget(ka, 'file:///kept/a'), true)
  t.is(cache.peek(ka), null, 'the entry is gone')
  t.alike(revoked, ['file:///kept/a'], 'released like an eviction')
  t.alike(evicted, ['file:///kept/a'], 'and reported to the eviction listeners')
  t.is(cache.forget(ka, 'file:///kept/a'), false, 'a second forget does nothing')
  t.is(cache.peek(kb), 'file:///kept/b', 'other keys stay')
  let loads = 0
  t.is(await cache.get(ka, async () => { loads++; return 'file:///kept/a2' }), 'file:///kept/a2', 'the key is not blocked: the next get loads it again')
  t.is(loads, 1)
})

// A kept-file read that runs into a purge (wipe, author drop, keep-only)
// must not leave the deleted file's URL in the cache or on screen (#462).
test('a load running when the cache is cleared is not stored and runs once more', async (t) => {
  const { createMediaCache } = await load()
  const revoked = []
  const evicted = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  cache.onEvicted((url) => evicted.push(url))
  const key = hex('a') + ':1:1:' + hex('e')
  const first = deferred()
  const urls = [first.promise, Promise.resolve('blob:fresh')]
  let calls = 0
  const got = cache.get(key, () => urls[calls++])
  await tick()
  t.is(calls, 1, 'the first load is running')
  cache.clear()
  first.resolve('file:///kept/deleted')
  t.is(await got, 'blob:fresh', 'the caller gets the second load')
  t.is(calls, 2)
  t.is(cache.peek(key), 'blob:fresh', 'only the second URL is cached')
  t.alike(revoked, ['file:///kept/deleted'], 'the stale URL is released')
  t.alike(evicted, ['file:///kept/deleted'], 'and its kept in-use mark too')
})

// A keep-only that deleted kept files forgets those entries one by one and
// restarts the loads: what is on screen keeps its URL.
test('restartLoads keeps the stored URLs and makes running loads run once more', async (t) => {
  const { createMediaCache } = await load()
  const revoked = []
  const evicted = []
  const cache = createMediaCache({ revoke: (url) => revoked.push(url) })
  cache.onEvicted((url) => evicted.push(url))
  const shown = hex('b') + ':1:1:' + hex('e')
  t.is(await cache.get(shown, async () => 'blob:shown'), 'blob:shown')
  const ahead = hex('c') + ':1:1:' + hex('e')
  const early = deferred()
  t.ok(cache.prefetch(ahead, () => early.promise), 'a prefetch is queued')
  await new Promise((resolve) => setTimeout(resolve, 5))
  const key = hex('a') + ':1:1:' + hex('e')
  const first = deferred()
  const urls = [first.promise, Promise.resolve('blob:fresh')]
  let calls = 0
  const got = cache.get(key, () => urls[calls++])
  await tick()
  t.is(calls, 1, 'the first load is running')
  cache.restartLoads()
  t.is(cache.peek(shown), 'blob:shown', 'a stored URL stays')
  early.resolve('file:///kept/early')
  first.resolve('file:///kept/deleted')
  t.is(await got, 'blob:fresh', 'the caller gets the second load')
  t.is(calls, 2)
  await tick()
  t.is(cache.peek(key), 'blob:fresh')
  t.is(cache.peek(ahead), null, 'a running prefetch is cancelled, not stored')
  t.alike(revoked.sort(), ['file:///kept/deleted', 'file:///kept/early'], 'only the late reads are released')
  t.alike(evicted.sort(), ['file:///kept/deleted', 'file:///kept/early'])
})

test('a load still queued when the cache is cleared runs once', async (t) => {
  const { createMediaCache } = await load()
  const cache = createMediaCache({ concurrency: 1 })
  const ka = hex('a') + ':1:1:' + hex('e')
  const kb = hex('b') + ':1:1:' + hex('e')
  const gate = deferred()
  let bCalls = 0
  const a = cache.get(ka, () => gate.promise)
  const b = cache.get(kb, async () => { bCalls++; return 'blob:b' })
  await tick()
  t.is(bCalls, 0, 'b waits behind a')
  cache.clear()
  gate.resolve('blob:a')
  t.is(await b, 'blob:b')
  t.is(bCalls, 1, 'b read nothing before the clear: no second load')
  t.is(cache.peek(kb), 'blob:b')
  t.is(await a, 'blob:a', 'a reloads once')
})

test('a load cleared twice gives up with a retryable error and stores nothing', async (t) => {
  const { createMediaCache, retryDelay } = await load()
  const cache = createMediaCache()
  const key = hex('a') + ':1:1:' + hex('e')
  const loads = [deferred(), deferred()]
  let calls = 0
  const got = cache.get(key, () => loads[calls++].promise)
  await tick()
  cache.clear()
  loads[0].resolve('file:///kept/one')
  await tick()
  t.is(calls, 2)
  cache.clear()
  loads[1].resolve('file:///kept/two')
  let err = null
  try { await got } catch (e) { err = e }
  t.ok(err && err.retryable === true, 'retryable, so the tile retries on its ladder')
  t.is(retryDelay(err, 0), 2000)
  t.is(cache.peek(key), null)
  t.is(cache.size, 0)
})

test('tombstoneRanges takes a deleted post\'s thumbnails in both writer layouts', async (t) => {
  const { tombstoneRanges } = await load()
  const core = hex('8')
  const at = '2026-10-29T00:00:00.000Z'
  const byStart = (ranges) => ranges.slice().sort((a, b) => a.start - b.start)
  const full = { core, start: 1, blocks: 2 }
  const thumb = { core, start: 3, blocks: 1 }
  const post = { seq: 2, record: { type: 'post', text: 'x', at, replyTo: null, media: [{ ...full, mime: 'image/jpeg' }] } }
  const companion = { seq: 3, record: { type: 'post-thumbs', seq: 2, thumbs: [{ ...thumb, mime: 'image/jpeg' }], at } }
  // This build: a tombstone of the post-thumbs block at P + 1 lists them.
  const current = [post, companion,
    { seq: 4, record: { type: 'delete', seq: 2, at, media: [full] } },
    { seq: 5, record: { type: 'delete', seq: 3, at, media: [thumb] } }]
  t.alike(byStart(tombstoneRanges(current, [2])), [full, thumb], 'separate companion tombstone')
  // An older writer: only the post is tombstoned, the companion stays.
  const older = [post, companion, { seq: 4, record: { type: 'delete', seq: 2, at, media: [full] } }]
  t.alike(byStart(tombstoneRanges(older, [2])), [full, thumb], 'live companion of a deleted post')
  t.alike(tombstoneRanges([post, companion], [2]), [], 'nothing without a tombstone of the post')
  const notPost = [{ seq: 2, record: { type: 'profile', name: 'A', bio: '', at, avatar: null } }, companion, { seq: 4, record: { type: 'delete', seq: 2, at } }]
  t.alike(tombstoneRanges(notPost, [2]), [], 'a companion beside a non-post binds to nothing')
  const otherLive = [...older, { seq: 6, record: { type: 'post', text: 'y', at, replyTo: null, media: [{ ...thumb, mime: 'image/jpeg' }] } }]
  t.alike(tombstoneRanges(otherLive, [2]), [full], 'a range a live post shows stays')
})

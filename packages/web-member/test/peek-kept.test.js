'use strict'

const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { createCert } = require('@varanda/core/lib/cert')
const { retainRecords } = require('@varanda/core/lib/peek')
const {
  KEPT_KEY, KEPT_LIMITS, parseKept, expiredKept, selectKept, buildKept, sameKept, reusable, holdsHiddenPost
} = require('../lib/peek-kept')

const AT = '2026-10-25T12:00:00.000Z'
const NOW = Date.parse(AT) + 60000
const OWNER = '11'.repeat(32)
const ASSOC_KP = crypto.keyPair()
const ASSOC = b4a.toString(ASSOC_KP.publicKey, 'hex')
const CTX = { association: ASSOC, owner: OWNER, now: NOW }

function keyOf (n) {
  return n.toString(16).padStart(2, '0').repeat(32)
}

function hashOf (n) {
  return b4a.alloc(32, n)
}

// A diary as lib/peek.js holds it after a clean window: block 0, a profile
// and posts, every record retained.
function peeked (n, { posts = 2, text = 'oi' } = {}) {
  const key = keyOf(n)
  const cert = createCert({ member: key, date: AT }, ASSOC_KP)
  const entries = [
    { seq: 0, record: { type: 'member-cert', cert } },
    { seq: 1, record: { type: 'profile', name: 'P' + n, bio: '', at: AT } }
  ]
  for (let i = 0; i < posts; i++) entries.push({ seq: 2 + i, record: { type: 'post', text, at: AT, replyTo: null } })
  const length = entries.length
  return {
    key,
    length,
    treeHash: hashOf(n),
    seqs: new Set(entries.map(({ seq }) => seq).reverse()),
    records: retainRecords(entries),
    bytes: 0,
    fail: null,
    failed: false,
    changed: false,
    settled: true,
    reason: null,
    name: 'P' + n,
    posts: [],
    scanned: true,
    capped: false,
    exhausted: true
  }
}

function stored (diaries, ctx = CTX) {
  return JSON.parse(JSON.stringify(buildKept(selectKept(diaries, {}), ctx)))
}

function sizeOf (value) {
  return b4a.byteLength(JSON.stringify(value), 'utf8')
}

test('constants', (t) => {
  t.is(KEPT_KEY, 'peekKept')
  t.alike({ ...KEPT_LIMITS }, { ttlMs: 7 * 24 * 60 * 60 * 1000, maxDiaries: 64, maxBytes: 4 * 1024 * 1024 })
})

test('round trip: buildKept, JSON, parseKept', (t) => {
  const a = peeked(1)
  const b = peeked(2, { posts: 4 })
  const value = stored([a, b])
  t.alike(Object.keys(value), ['v', 'association', 'owner', 'savedAt', 'diaries'])
  t.is(value.v, 1)
  t.is(value.savedAt, NOW)
  t.alike(value.diaries[0].seqs, [0, 1, 2, 3], 'seqs stored strictly increasing')
  t.is(value.diaries[0].treeHash, '01'.repeat(32))
  const map = parseKept(value, CTX)
  t.ok(map instanceof Map)
  t.alike(Array.from(map.keys()), [a.key, b.key])
  for (const d of [a, b]) {
    const e = map.get(d.key)
    t.is(e.key, d.key)
    t.is(e.length, d.length)
    t.ok(b4a.isBuffer(e.treeHash))
    t.is(e.treeHash.byteLength, 32)
    t.ok(b4a.equals(e.treeHash, d.treeHash))
    t.alike(e.seqs, d.seqs)
    t.alike(e.records, d.records)
  }
  t.alike(parseKept(buildKept([], CTX), CTX), new Map(), 'an empty kept value parses empty')
  t.ok(parseKept(value, { ...CTX, now: NOW + KEPT_LIMITS.ttlMs }), 'exactly at the TTL still parses')
  t.ok(parseKept(value, CTX), 'savedAt equal to now parses')
})

test('parseKept rejects every violation with null', (t) => {
  const good = () => stored([peeked(1), peeked(2)])
  const reject = (value, msg, ctx = CTX) => t.is(parseKept(value, ctx), null, msg)

  t.ok(parseKept(good(), CTX), 'the baseline parses')
  reject(null, 'null')
  reject(undefined, 'undefined')
  reject('x', 'a string')
  reject([], 'an array')
  reject({ ...good(), v: 2 }, 'wrong v')
  reject({ ...good(), v: '1' }, 'v as a string')
  reject({ ...good(), extra: 1 }, 'an extra top-level field')
  reject({ ...good(), owner: '22'.repeat(32) }, 'another owner')
  reject({ ...good(), association: '33'.repeat(32) }, 'another association')
  reject(good(), 'no owner passed', { ...CTX, owner: '' })
  reject(good(), 'no association passed', { ...CTX, association: undefined })
  reject(good(), 'no clock passed', { ...CTX, now: NaN })
  reject(good(), 'expired', { ...CTX, now: NOW + KEPT_LIMITS.ttlMs + 1 })
  reject({ ...good(), savedAt: NOW + 1 }, 'savedAt in the future')
  reject({ ...good(), savedAt: '1' }, 'savedAt not a number')
  reject({ ...good(), savedAt: null }, 'savedAt null')
  reject({ ...good(), diaries: {} }, 'diaries not an array')
  reject(good(), 'too many diaries', { ...CTX, limits: { maxDiaries: 1 } })
  reject(good(), 'too big', { ...CTX, limits: { maxBytes: sizeOf(good()) - 1 } })
  t.ok(parseKept(good(), { ...CTX, limits: { maxBytes: sizeOf(good()) } }), 'exactly maxBytes parses')

  const withDiary = (edit) => {
    const v = good()
    edit(v.diaries[0], v)
    return v
  }
  reject(withDiary((d) => { d.key = 'AB'.repeat(32) }), 'uppercase key')
  reject(withDiary((d) => { d.key = d.key.slice(2) }), 'short key')
  reject(withDiary((d) => { d.treeHash = 'zz'.repeat(32) }), 'bad treeHash')
  reject(withDiary((d) => { d.treeHash = d.treeHash + '00' }), 'long treeHash')
  reject(withDiary((d, v) => { v.diaries[1] = JSON.parse(JSON.stringify(d)) }), 'duplicate key')
  reject(withDiary((d) => { d.length = 0 }), 'length 0')
  reject(withDiary((d) => { d.length = 4.5 }), 'non-integer length')
  reject(withDiary((d) => { d.length = '4' }), 'length as a string')
  reject(withDiary((d) => { d.seqs.push(d.length) }), 'seq equal to length')
  reject(withDiary((d) => { d.seqs.reverse() }), 'unsorted seqs')
  reject(withDiary((d) => { d.seqs.splice(1, 0, d.seqs[1]) }), 'duplicate seq')
  reject(withDiary((d) => { d.seqs[0] = -1 }), 'negative seq')
  reject(withDiary((d) => { d.extra = true }), 'an extra diary field')
  reject(withDiary((d) => { delete d.records }), 'no records')
  reject(withDiary((d) => { d.records.push({ seq: 3, record: { type: 'like', to: { author: keyOf(9), seq: 1 }, on: true, at: AT } }) }),
    'a valid record retainRecords would drop')
  reject(withDiary((d) => { d.records[1].extra = 1 }), 'an extra field on a record entry')
  reject(withDiary((d) => { d.records[2].record.text = 7 }), 'an invalid record')
  reject(withDiary((d) => { d.records[1].record = d.records[2].record; d.records[1].seq = 0 }), 'a record invalid for its seq')
  reject(withDiary((d) => { d.records.push(d.records[2]) }), 'a record repeated')
  reject(withDiary((d) => { d.seqs = d.seqs.filter((s) => s !== 2) }), 'a record of an unfetched seq')
})

test('parseKept never throws on hostile input', (t) => {
  const base = stored([peeked(1)])
  const getter = { ...base }
  Object.defineProperty(getter, 'diaries', { enumerable: true, get () { throw new Error('boom') } })
  const cycle = { ...base }
  cycle.self = cycle
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  const trap = new Proxy(base, { ownKeys () { throw new Error('trap') } })
  const toJSON = { toJSON () { throw new Error('json') } }
  const big = { toJSON () { return 10n } }
  for (const value of [getter, cycle, proxy, trap, toJSON, big]) {
    t.execution(() => parseKept(value, CTX))
    t.is(parseKept(value, CTX), null)
  }
  t.execution(() => parseKept(base, null))
  t.execution(() => selectKept([peeked(1)], null))
  t.is(parseKept(base), null, 'no context')
  t.execution(() => expiredKept(getter, NOW))
  t.execution(() => expiredKept(proxy, NOW))
  t.is(expiredKept(proxy, NOW), true)
})

test('expiredKept', (t) => {
  const value = stored([peeked(1)])
  t.is(expiredKept(null, NOW), false, 'nothing stored: nothing to clear')
  t.is(expiredKept(undefined, NOW), false, 'nothing stored: nothing to clear')
  t.is(expiredKept(value, NOW), false)
  t.is(expiredKept(value, NOW + KEPT_LIMITS.ttlMs), false, 'at the TTL')
  t.is(expiredKept(value, NOW + KEPT_LIMITS.ttlMs + 1), true, 'past the TTL')
  t.is(expiredKept(value, NOW - 1), true, 'saved in the future')
  t.is(expiredKept(value, NOW + 10, { ttlMs: 5 }), true, 'a shorter TTL')
  t.is(expiredKept({ ...value, owner: 'someone else' }, NOW), false, 'owner is not its business')
  t.is(expiredKept('x', NOW), true)
  t.is(expiredKept([], NOW), true)
  t.is(expiredKept({ ...value, v: 2 }, NOW), true)
  t.is(expiredKept({ ...value, savedAt: Infinity }, NOW), true)
  t.is(expiredKept({ ...value, savedAt: '0' }, NOW), true)
  t.is(expiredKept(value, NaN), true, 'no clock')
})

test('selectKept keeps only verified, clean, unfollowed, unblocked, unhidden diaries', (t) => {
  const good = peeked(1)
  const fail = { ...peeked(2), fail: 'quota' }
  const reason = { ...peeked(3), reason: 'revoked-issuer' }
  const failed = { ...peeked(4), failed: true }
  const changed = { ...peeked(5), changed: true }
  const followed = peeked(6)
  const blocked = peeked(7)
  const hidden = peeked(8)
  const noLength = { ...peeked(9), length: null }
  const noHash = { ...peeked(10), treeHash: null }
  const shortHash = { ...peeked(11), treeHash: b4a.alloc(31) }
  const outOfRange = { ...peeked(12), seqs: new Set([0, 1, 2, 3, 4]) }
  const repeat = peeked(1, { text: 'outro' })
  const good2 = peeked(13)
  const unsettled = { ...peeked(14), settled: false }
  const noSettled = { ...peeked(15), settled: undefined }
  const order = [good, fail, reason, failed, changed, followed, blocked, hidden, noLength, noHash, shortHash, outOfRange, repeat, null, 7, unsettled, noSettled, good2]
  const sel = selectKept(order, { follows: new Set([followed.key]), blocked: [blocked.key], hidden: new Set([hidden.key]) })
  t.alike(sel.map((d) => d.key), [good.key, good2.key])
  t.is(sel[0].records[2].record.text, 'oi', 'the first of a repeated key wins')
  t.alike(sel[0].seqs, [0, 1, 2, 3])
  t.is(sel[0].treeHash, '01'.repeat(32))
  t.not(sel[0].records, good.records, 'records are copied')
  t.alike(selectKept(null, {}), [], 'an unreadable order keeps nothing')
  t.alike(selectKept([good]), [good].map((d) => sel[0]), 'no options')
})

test('selectKept: a window that ended early is never kept', (t) => {
  const d = peeked(1)
  t.is(selectKept([d]).length, 1, 'settled')
  t.alike(selectKept([{ ...d, settled: false }]), [], 'settled false')
  t.alike(selectKept([{ ...d, settled: 1 }]), [], 'settled must be exactly true')
  const { settled, ...without } = d
  t.alike(selectKept([without]), [], 'no settled flag')
})

test('selectKept compares follows, blocked and hidden keys in any case', (t) => {
  const a = peeked(0xab)
  const b = peeked(0xcd)
  const c = peeked(0xef)
  const d = peeked(0x12)
  const up = (x) => x.key.toUpperCase()
  t.is(a.key, 'ab'.repeat(32))
  const sel = selectKept([a, b, c, d], { follows: new Set([up(a)]), blocked: [up(b)], hidden: new Set([up(c)]) })
  t.alike(sel.map((x) => x.key), [d.key])
  t.alike(selectKept([a], { follows: 'ab'.repeat(32) }).map((x) => x.key), [a.key], 'a string is not a key list')
  t.alike(selectKept([a], { follows: new Set([7, null]) }).map((x) => x.key), [a.key], 'non-string entries are ignored')
})

test('selectKept leaves out a diary holding a post the association hid', (t) => {
  const a = peeked(0xab)
  const b = peeked(0xcd)
  const hiddenPosts = new Map([[a.key, new Set([3])]])
  t.alike(selectKept([a, b], { hiddenPosts }).map((x) => x.key), [b.key])
  t.alike(selectKept([a, b], { hiddenPosts: new Map([[a.key, new Set([1])]]) }).map((x) => x.key), [a.key, b.key], 'a listed seq that is not a post keeps it')
  t.alike(selectKept([a, b], { hiddenPosts: new Map([[a.key, new Set([9])]]) }).map((x) => x.key), [a.key, b.key], 'a seq it does not hold keeps it')
  t.alike(selectKept([a, b], { hiddenPosts: null }).map((x) => x.key), [a.key, b.key], 'no map hides nothing')
  t.ok(holdsHiddenPost(a.key.toUpperCase(), a.records, hiddenPosts), 'any case')
  t.absent(holdsHiddenPost(b.key, b.records, hiddenPosts))
  t.ok(holdsHiddenPost(a.key, null, hiddenPosts), 'unreadable records count as holding one')
})

test('holdsHiddenPost counts an edit, descriptions or thumbnails of a hidden post', (t) => {
  const key = keyOf(0xab)
  const hiddenPosts = new Map([[key, new Set([2])]])
  for (const type of ['post-edit', 'post-alt', 'post-thumbs']) {
    t.ok(holdsHiddenPost(key, [{ seq: 4, record: { type, seq: 2 } }], hiddenPosts), type + ' of the hidden post')
    t.absent(holdsHiddenPost(key, [{ seq: 4, record: { type, seq: 3 } }], hiddenPosts), type + ' of another post')
  }
  t.absent(holdsHiddenPost(key, [{ seq: 4, record: { type: 'like', seq: 2 } }], hiddenPosts), 'a record that carries no post content')
  t.absent(holdsHiddenPost(key, [{ seq: 4, record: null }], hiddenPosts), 'a deleted block')
})

test('selectKept cuts a deterministic prefix by count and by bytes', (t) => {
  const order = Array.from({ length: 10 }, (_, i) => peeked(i + 1))
  const byCount = selectKept(order, { limits: { maxDiaries: 4 } })
  t.alike(byCount.map((d) => d.key), order.slice(0, 4).map((d) => d.key))
  t.alike(selectKept(order, { limits: { maxDiaries: 4 } }), byCount, 'same input, same cut')

  // Exact measure with owner and association: the limit at the size of the
  // first six fits six, one byte less fits five.
  const six = buildKept(selectKept(order.slice(0, 6), {}), { ...CTX, now: Number.MAX_SAFE_INTEGER })
  const exact = { ...CTX, limits: { maxBytes: sizeOf(six) } }
  t.is(selectKept(order, exact).length, 6)
  t.is(selectKept(order, { ...exact, limits: { maxBytes: sizeOf(six) - 1 } }).length, 5)
  t.alike(selectKept(order, exact).map((d) => d.key), order.slice(0, 6).map((d) => d.key), 'dropped from the end')

  // Without owner and association a reserve is left for them.
  t.is(selectKept(order, { limits: { maxBytes: sizeOf(six) } }).length < 6, true)

  const value = buildKept(selectKept(order, exact), CTX)
  t.ok(sizeOf(value) <= sizeOf(six))
  t.ok(parseKept(value, { ...CTX, limits: exact.limits }), 'what was selected parses under the same limits')
  t.alike(selectKept(order, { limits: { maxBytes: 10 } }), [], 'nothing fits')
})

test('sameKept compares key, length, treeHash and seqs', (t) => {
  const a = peeked(1)
  const b = peeked(2)
  const sel = selectKept([a, b])
  const value = buildKept(sel, CTX)
  const map = parseKept(JSON.parse(JSON.stringify(value)), CTX)
  t.ok(sameKept(map, sel))
  t.ok(sameKept(sel, value))
  t.ok(sameKept(map, selectKept([b, a])), 'order does not matter')
  t.absent(sameKept(map, selectKept([a])), 'a diary less')
  t.absent(sameKept(map, selectKept([a, b, peeked(3)])), 'a diary more')
  t.absent(sameKept(map, selectKept([a, peeked(2, { posts: 3 })])), 'another length')
  t.absent(sameKept(map, selectKept([a, peeked(3)])), 'another key')
  t.ok(sameKept(null, []), 'nothing kept on both sides')
  t.ok(sameKept(undefined, new Map()))
  t.absent(sameKept(null, sel))
  t.absent(sameKept('x', sel), 'unreadable')
  t.absent(sameKept([1], [1]), 'unreadable entries')

  const otherHash = { ...b, treeHash: hashOf(0x77) }
  t.absent(sameKept(map, selectKept([a, otherHash])), 'another history at the same length')
  t.absent(sameKept(value, selectKept([a, otherHash])), 'another history, against the stored value')
  const fewer = { ...b, seqs: new Set([0, 1, 3]), records: b.records.filter((e) => e.seq !== 2) }
  t.absent(sameKept(map, selectKept([a, fewer])), 'other seqs at the same length')
  t.ok(sameKept(selectKept([a, fewer]), parseKept(JSON.parse(JSON.stringify(buildKept(selectKept([a, fewer]), CTX))), CTX)),
    'the same seqs in every form')
  const badHash = buildKept(sel, CTX)
  badHash.diaries[0].treeHash = 'zz'
  t.absent(sameKept(badHash, sel), 'an unreadable treeHash')
  const badSeqs = buildKept(sel, CTX)
  badSeqs.diaries[0].seqs = 'x'
  t.absent(sameKept(badSeqs, sel), 'unreadable seqs')
})

test('reusable takes only the exact verified length', (t) => {
  const map = parseKept(stored([peeked(1)]), CTX)
  const entry = map.get(keyOf(1))
  t.is(entry.length, 4)
  t.is(reusable(entry, 4), true)
  for (const hint of [3, 5, '4', 4.0000001, NaN, null, undefined, Infinity, 4n, [4], { valueOf: () => 4 }]) {
    t.is(reusable(entry, hint), false, String(typeof hint) + ' ' + String(hint))
  }
  t.is(reusable(null, 4), false)
  t.is(reusable({ length: '4' }, 4), false)
  t.is(reusable({ length: 0 }, 0), false)
})

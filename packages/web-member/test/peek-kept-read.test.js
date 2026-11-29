'use strict'

// The kept copy of peeked diaries (lib/peek-kept.js) through lib/peek.js: a
// second peeker on the same node storage reuses a diary whose hinted length
// equals its kept verified length, with no block request. Loopback only: a
// seeder stand-in (peek.test.js's pattern: role 'seeder' certified by the
// association, replicating and advertising Hypercore 10 cores) behind a
// WebSocket server on 127.0.0.1, never the public DHT.
const test = require('brittle')
const b4a = require('b4a')
const Hypercore = require('hypercore')
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const crypto = require('hypercore-crypto')
const { WebSocketServer, WebSocket } = require('ws')
const { createCert, createSeederCert, createModeratorCert, createIssuerCert, createIssuedCert, generateAssociationKeyPair } = require('@varanda/core/lib/cert')
const { memberCertRecord, profileRecord, postRecord, likeRecord, postEditRecord } = require('@varanda/core/lib/records')
const { attachAdmission } = require('@varanda/core/lib/admission')
const { createSnapshot, createHiddenList } = require('@varanda/core/lib/blocklist')
const { memoryNodeStorage } = require('../lib/node-storage')
const { memoryStorage } = require('../lib/storage')
const { wsStream } = require('../lib/ws-stream')
const { writeBlocklist, writeMemberBlocks, writeHiddenList } = require('../lib/node-store')
const { KEPT_KEY, KEPT_LIMITS } = require('../lib/peek-kept')
const { createPeeker } = require('../lib/peek')

const OWN = '00'.repeat(32)

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function iso (ms) {
  return new Date(ms).toISOString()
}

function association () {
  const kp = generateAssociationKeyPair()
  return { kp, hex: hex(kp.publicKey) }
}

function moderator (assocKp) {
  const keyPair = crypto.keyPair()
  return { keyPair, cert: createModeratorCert({ moderator: hex(keyPair.publicKey) }, assocKp) }
}

function issuer (assoc) {
  const keyPair = crypto.keyPair()
  return { keyPair, hex: hex(keyPair.publicKey), cert: createIssuerCert({ issuer: hex(keyPair.publicKey) }, assoc.kp) }
}

async function diary (t, records) {
  const core = new Hypercore(memoryStorage(), { valueEncoding: 'json' })
  await core.ready()
  t.teardown(() => core.close(), { force: true })
  for (const make of records) await core.append(make(hex(core.key)))
  return core
}

function author (assoc, name, ats, { text = null } = {}) {
  return [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name, bio: '' }),
    ...ats.map((ms, i) => () => postRecord({ text: text === null ? name + ' ' + (i + 1) : text, at: iso(ms) }))
  ]
}

// Advertises every core with its length at connection time and replicates
// it, unless `serve` is false (advertised, no block ever answered).
async function fakeSeeder (t, { signer, cores, serve = true }) {
  const keyPair = crypto.keyPair()
  const cert = createSeederCert({ seeder: hex(keyPair.publicKey) }, signer)
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => wss.once('listening', resolve))
  const seeder = { url: 'ws://127.0.0.1:' + wss.address().port + '/seeder', connections: 0 }
  t.teardown(() => {
    for (const s of wss.clients) s.terminate()
    return new Promise((resolve) => wss.close(() => resolve()))
  }, { force: true })
  wss.on('connection', (ws) => {
    const noise = new NoiseSecretStream(false, wsStream(ws), { keyPair })
    noise.on('error', () => {})
    noise.once('connect', () => {
      seeder.connections++
      Hypercore.createProtocolStream(noise)
      if (serve) for (const core of cores) core.replicate(noise)
      attachAdmission(noise, { role: 'seeder', cert, have: cores.map((core) => ({ key: hex(core.key), length: core.length })) })
    })
  })
  return seeder
}

// Records every peekKept read and write; `failRead` / `failWrite` make them
// throw or reject; `onRead` sees every key read.
function spyStorage (inner, { failRead = false, failWrite = false, onRead = null } = {}) {
  const ops = []
  return {
    ops,
    core: (...a) => inner.core(...a),
    hasCore: (...a) => inner.hasCore(...a),
    deleteCore: (...a) => inner.deleteCore(...a),
    close: () => inner.close(),
    async readJson (key) {
      if (onRead !== null) onRead(key)
      if (key === KEPT_KEY) {
        ops.push({ op: 'read' })
        if (failRead) throw new SyntaxError('Unexpected token')
      }
      return inner.readJson(key)
    },
    writeJson (key, value) {
      if (key === KEPT_KEY) {
        ops.push({ op: 'write', value })
        if (failWrite) return Promise.reject(new Error('quota'))
      }
      return inner.writeJson(key, value)
    }
  }
}

function peeker (t, assoc, seeder, storage, { unlocked = () => true, own = OWN, events = null, limits = {}, log = () => {}, createSocket = null } = {}) {
  const p = createPeeker({
    ownKey: async () => own,
    storage,
    association: assoc.hex,
    seederUrl: seeder.url,
    unlocked,
    log,
    createSocket: createSocket || ((u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    }),
    limits: { trace: (ev) => { if (events !== null) events.push(ev) }, ...limits }
  })
  t.teardown(() => p.close(), { force: true })
  return p
}

function gets (events, key = null) {
  return events.filter((ev) => ev.type === 'get' && (key === null || ev.key === key)).length
}

function tick () {
  return new Promise((resolve) => setImmediate(resolve))
}

async function keptKeys (storage) {
  const v = await storage.readJson(KEPT_KEY)
  return v === null ? null : v.diaries.map((d) => d.key).sort()
}

function sorted (keys) {
  return keys.slice().sort()
}

test('(a) a second peeker on the same storage asks no block of an unchanged diary and returns the same page', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000, now - 4000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const storage = memoryNodeStorage()
  const first = await peeker(t, assoc, seeder, storage).read({ limit: 30 })
  t.alike(sorted(first.items.map((i) => i.author)), sorted([hex(A.key), hex(A.key), hex(B.key)]))
  await tick()
  t.alike(await keptKeys(storage), sorted([hex(A.key), hex(B.key)]), 'both diaries kept')
  const stored = await storage.readJson(KEPT_KEY)
  t.is(stored.owner, OWN)
  t.is(stored.association, assoc.hex)

  const events = []
  const lines = []
  const second = await peeker(t, assoc, seeder, storage, { events, log: (l) => lines.push(l), limits: { now: (() => { let n = 0; return () => (n += 1500) })() } }).read({ limit: 30 })
  t.is(gets(events), 0, 'no block request at all')
  t.alike(second, first, 'the same page')
  t.is(seeder.connections, 2, 'the inventory still came from the seeder')
  t.ok(lines.some((l) => /, reusados 2, total /.test(l)), 'the slow-read line counts the reused diaries')
  t.absent(lines.some((l) => l.includes(hex(A.key).slice(0, 8))), 'no key in the log')
})

test('(a2) the reader\'s own diary is kept and reused too, and stays off the page', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const O = await diary(t, author(assoc, 'O', [now - 500]))
  const own = hex(O.key)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, O] })
  const storage = memoryNodeStorage()
  const firstEvents = []
  const first = await peeker(t, assoc, seeder, storage, { own, events: firstEvents }).read({ limit: 30 })
  t.alike(first.items.map((i) => i.author), [hex(A.key)], 'the own diary is not shown')
  t.ok(gets(firstEvents, own) > 0, 'the own diary was fetched as cover')
  await tick()
  t.alike(await keptKeys(storage), sorted([hex(A.key), own]), 'the own diary is kept')

  const events = []
  const second = await peeker(t, assoc, seeder, storage, { own, events }).read({ limit: 30 })
  t.is(gets(events, own), 0, 'the own diary is reused')
  t.is(gets(events), 0, 'no block request at all')
  t.alike(second, first, 'the same page, still without the own diary')
})

test('(b) a diary that grew is fetched again, an unchanged one is not', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 3000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const storage = memoryNodeStorage()
  await peeker(t, assoc, seeder, storage).read({ limit: 30 })
  await tick()
  await A.append(postRecord({ text: 'A novo', at: iso(now - 500) }))
  const events = []
  const page = await peeker(t, assoc, seeder, storage, { events }).read({ limit: 30 })
  t.ok(gets(events, hex(A.key)) > 0, 'A refetched')
  t.is(gets(events, hex(B.key)), 0, 'B reused')
  t.is(page.items[0].text, 'A novo')
  t.is(page.incomplete, false)
  await tick()
  const stored = await storage.readJson(KEPT_KEY)
  t.is(stored.diaries.find((d) => d.key === hex(A.key)).length, A.length, 'the grown length is kept')
})

test('(c) a diary with a revoked issuer after the save is absent and dropped from the copy; a blocked one clears the copy', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const mod = moderator(assoc.kp)
  const iss = issuer(assoc)
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const C = await diary(t, author(assoc, 'C', [now - 3000]))
  const D = await diary(t, [
    (key) => memberCertRecord(createIssuedCert({ member: key }, iss.keyPair, iss.cert)),
    () => profileRecord({ name: 'D', bio: '' }),
    () => postRecord({ text: 'D 1', at: iso(now - 4000) })
  ])
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B, C, D] })
  const storage = memoryNodeStorage()
  const first = await peeker(t, assoc, seeder, storage).read({ limit: 30 })
  t.is(first.items.length, 4)
  await tick()
  t.is((await keptKeys(storage)).length, 4)
  await writeBlocklist(storage, createSnapshot({ seq: 1, blocked: [], revokedIssuers: [iss.hex] }, mod.keyPair, mod.cert))
  const events = []
  const page = await peeker(t, assoc, seeder, storage, { events }).read({ limit: 30 })
  t.alike(sorted(page.items.map((i) => i.author)), sorted([hex(A.key), hex(B.key), hex(C.key)]))
  t.is(gets(events), 0, 'nothing refetched')
  await tick()
  t.alike(await keptKeys(storage), sorted([hex(A.key), hex(B.key), hex(C.key)]), 'D is dropped from the copy')

  await writeBlocklist(storage, createSnapshot({ seq: 2, blocked: [hex(B.key)], revokedIssuers: [iss.hex] }, mod.keyPair, mod.cert))
  await writeMemberBlocks(storage, [{ key: hex(C.key), on: true, t: 1 }])
  const events2 = []
  const page2 = await peeker(t, assoc, seeder, storage, { events: events2 }).read({ limit: 30 })
  t.alike(page2.items.map((i) => i.author), [hex(A.key)])
  t.ok(gets(events2, hex(A.key)) > 0, 'A is fetched again')
  await tick()
  t.is(await storage.readJson(KEPT_KEY), null, 'the whole copy is cleared')
})

test('(d) forgetKept leaves null, and a read in flight across it writes nothing', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const storage = memoryNodeStorage()
  const p = peeker(t, assoc, seeder, storage)
  await p.read({ limit: 30 })
  await tick()
  t.ok(await storage.readJson(KEPT_KEY))
  await p.forgetKept()
  t.is(await storage.readJson(KEPT_KEY), null, 'cleared')

  // A forget issued while the read is dialling the seeder.
  const spy = spyStorage(memoryNodeStorage())
  let q = null
  q = peeker(t, assoc, seeder, spy, {
    createSocket: (u) => {
      q.forgetKept()
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    }
  })
  const page = await q.read({ limit: 30 })
  t.is(page.items.length, 1)
  await tick()
  t.is(await spy.readJson(KEPT_KEY), null)
  t.alike(spy.ops.filter((o) => o.op === 'write').map((o) => o.value), [null], 'only the forget wrote')
})

test('(e) with unlocked false nothing is read or written', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const inner = memoryNodeStorage()
  await peeker(t, assoc, seeder, inner).read({ limit: 30 })
  await tick()
  const before = await inner.readJson(KEPT_KEY)
  t.ok(before)
  const spy = spyStorage(inner)
  const events = []
  const p = createPeeker({
    ownKey: async () => OWN,
    storage: spy,
    association: assoc.hex,
    seederUrl: seeder.url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    },
    limits: { trace: (ev) => events.push(ev) }
  })
  t.teardown(() => p.close(), { force: true })
  await p.read({ limit: 30 })
  const lockedEvents = []
  const locked = peeker(t, assoc, seeder, spy, { unlocked: () => false, events: lockedEvents })
  await locked.read({ limit: 30 })
  const throwingEvents = []
  const throwing = peeker(t, assoc, seeder, spy, { unlocked: () => { throw new Error('x') }, events: throwingEvents })
  await throwing.read({ limit: 30 })
  await tick()
  t.alike(spy.ops, [], 'no peekKept access')
  t.ok(gets(events, hex(A.key)) > 0, 'the read with no unlocked option fetched A')
  t.ok(gets(lockedEvents, hex(A.key)) > 0, 'the locked read fetched A')
  t.ok(gets(throwingEvents, hex(A.key)) > 0, 'the read whose unlocked throws fetched A')
  t.alike(await inner.readJson(KEPT_KEY), before, 'the entry is untouched')
})

test('(f) another owner or association, a corrupt or expired value, or a read that throws is ignored and cleared; a rejected write does not fail the read', async (t) => {
  t.timeout(120000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const base = memoryNodeStorage()
  await peeker(t, assoc, seeder, base).read({ limit: 30 })
  await tick()
  const good = await base.readJson(KEPT_KEY)
  t.ok(good)

  const cases = [
    ['another owner', good, { own: '01'.repeat(32) }],
    ['another association', { ...good, association: '33'.repeat(32) }, {}],
    ['a corrupt value', { ...good, diaries: [{ key: 'x' }] }, {}],
    ['an expired value', { ...good, savedAt: Date.now() - KEPT_LIMITS.ttlMs - 1000 }, {}]
  ]
  for (const [name, value, opts] of cases) {
    const inner = memoryNodeStorage()
    await inner.writeJson(KEPT_KEY, value)
    const spy = spyStorage(inner)
    const events = []
    const page = await peeker(t, assoc, seeder, spy, { events, ...opts }).read({ limit: 30 })
    t.is(page.items.length, 1, name + ': the read answers')
    t.ok(gets(events, hex(A.key)) > 0, name + ': not reused')
    await tick()
    const writes = spy.ops.filter((o) => o.op === 'write')
    t.is(writes[0].value, null, name + ': cleared first')
    t.is(writes.length, 2, name + ': then saved again')
    t.is(writes[1].value.owner, opts.own || OWN, name + ': for this owner')
  }

  const throwing = spyStorage(memoryNodeStorage(), { failRead: true })
  const events = []
  const page = await peeker(t, assoc, seeder, throwing, { events }).read({ limit: 30 })
  t.is(page.items.length, 1, 'a readJson that throws does not fail the read')
  await tick()
  t.is(throwing.ops.filter((o) => o.op === 'write')[0].value, null, 'and is cleared')

  const inner = memoryNodeStorage()
  await inner.writeJson(KEPT_KEY, good)
  const rejecting = spyStorage(inner, { failWrite: true })
  const lines = []
  const p = peeker(t, assoc, seeder, rejecting, { own: '01'.repeat(32), log: (l) => lines.push(l) })
  const ok = await p.read({ limit: 30 })
  t.is(ok.items.length, 1, 'a rejected clear and a rejected save do not fail the read')
  await tick()
  t.ok(lines.includes('aviso: cópia da espiadinha indisponível'), 'logged')
  const again = await p.read({ limit: 30 })
  t.is(again.items.length, 1)
  await tick()
  t.is(rejecting.ops.filter((o) => o.op === 'write' && o.value !== null).length, 2, 'a failed save is tried again on the next first page')
})

test('(g) a reused diary that needs a later window still accepts it against the kept treeHash', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const likes = Array.from({ length: 10 }, () => () => likeRecord({ to: { author: '77'.repeat(32), seq: 1 }, on: true }))
  // seq 2 a like, posts at 3 and 4, likes 5..14, the newest post at 15: the
  // first window (0..2, 8..15) sees one post, rounds 2 and 3 need 3..7.
  const X = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'X', bio: '' }),
    likes[0],
    () => postRecord({ text: 'X velho', at: iso(now - 9000) }),
    () => postRecord({ text: 'X meio', at: iso(now - 8000) }),
    ...likes,
    () => postRecord({ text: 'X novo', at: iso(now - 1000) })
  ])
  t.is(X.length, 16)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [X] })
  const storage = memoryNodeStorage()
  const first = await peeker(t, assoc, seeder, storage).read({ limit: 1 })
  t.alike(first.items.map((i) => i.text), ['X novo'])
  await tick()
  const stored = await storage.readJson(KEPT_KEY)
  t.alike(stored.diaries[0].seqs, [0, 1, 2, 8, 9, 10, 11, 12, 13, 14, 15], 'only the first window is kept')

  const events = []
  const p = peeker(t, assoc, seeder, storage, { events })
  const a = await p.read({ limit: 1 })
  t.alike(a.items.map((i) => i.text), ['X novo'])
  t.is(gets(events), 0, 'the first page is reused')
  const b = await p.read({ limit: 2, after: a.next })
  t.alike(b.items.map((i) => i.text), ['X meio', 'X velho'], 'the later window is accepted')
  t.is(b.incomplete, false)
  const accepted = events.filter((ev) => ev.type === 'accept').map((ev) => ev.seq).sort((x, y) => x - y)
  t.alike(accepted, [3, 4, 5, 6, 7])
})

test('(h) sweepKept clears an expired entry while locked and keeps a fresh one', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const storage = memoryNodeStorage()
  await peeker(t, assoc, seeder, storage).read({ limit: 30 })
  await tick()
  const fresh = await storage.readJson(KEPT_KEY)
  const locked = peeker(t, assoc, seeder, storage, { unlocked: () => false })
  await locked.sweepKept()
  t.alike(await storage.readJson(KEPT_KEY), fresh, 'a fresh entry stays')
  await storage.writeJson(KEPT_KEY, { ...fresh, savedAt: Date.now() - KEPT_LIMITS.ttlMs - 1000 })
  await locked.sweepKept()
  t.is(await storage.readJson(KEPT_KEY), null, 'an expired entry is cleared')
  await storage.writeJson(KEPT_KEY, 'x')
  await locked.sweepKept()
  t.is(await storage.readJson(KEPT_KEY), null, 'an unreadable one too')
  const throwing = spyStorage(memoryNodeStorage(), { failRead: true })
  await peeker(t, assoc, seeder, throwing, { unlocked: () => false }).sweepKept()
  t.alike(throwing.ops.map((o) => o.op), ['read', 'write'], 'a read that throws is cleared')
  const rejecting = spyStorage(memoryNodeStorage(), { failRead: true, failWrite: true })
  await peeker(t, assoc, seeder, rejecting, { unlocked: () => false }).sweepKept()
  t.pass('a rejected clear never throws')
})

test('(i) a diary whose window broke early is not kept', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const long = 'x'.repeat(1000)
  const A = await diary(t, author(assoc, 'A', Array.from({ length: 10 }, (_, i) => now - 1000 * (i + 1)), { text: long }))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const storage = memoryNodeStorage()
  const events = []
  // Block 0 and a few posts fit; the budget then cuts the window.
  const page = await peeker(t, assoc, seeder, storage, { events, limits: { pageMaxBytes: 5000, windowInflight: 1 } }).read({ limit: 30 })
  t.is(page.incomplete, true)
  t.ok(events.some((ev) => ev.type === 'accept' && ev.key === hex(A.key)), 'A has a verified window in part')
  t.ok(events.filter((ev) => ev.type === 'accept').length < 11, 'the window did not finish')
  await tick()
  const kept = await keptKeys(storage)
  t.ok(kept === null || !kept.includes(hex(A.key)), 'A not kept')
})

test('(j) a kept diary blocked without its forget (a crash after the block was stored) clears the whole copy on the next read', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const mod = moderator(assoc.kp)
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const inner = memoryNodeStorage()
  await peeker(t, assoc, seeder, inner).read({ limit: 30 })
  await tick()
  const good = await inner.readJson(KEPT_KEY)
  t.alike(await keptKeys(inner), sorted([hex(A.key), hex(B.key)]))
  // The block is stored, but forgetKept never ran.
  await writeMemberBlocks(inner, [{ key: hex(B.key), on: true, t: 1 }])
  const spy = spyStorage(inner)
  const events = []
  const page = await peeker(t, assoc, seeder, spy, { events }).read({ limit: 30 })
  t.alike(page.items.map((i) => i.author), [hex(A.key)], 'the blocked diary is not shown')
  t.ok(gets(events, hex(A.key)) > 0, 'A is fetched, not reused')
  t.is(gets(events, hex(B.key)), 0, 'B is not a candidate')
  await tick()
  t.alike(spy.ops.filter((o) => o.op === 'write').map((o) => o.value), [null], 'cleared, and nothing saved by that read')
  t.is(await inner.readJson(KEPT_KEY), null)

  // An association block, and a read that never reaches the seeder.
  const other = memoryNodeStorage()
  await other.writeJson(KEPT_KEY, good)
  await writeBlocklist(other, createSnapshot({ seq: 1, blocked: [hex(A.key)], revokedIssuers: [] }, mod.keyPair, mod.cert))
  const failing = peeker(t, assoc, seeder, other, { createSocket: () => { throw new Error('offline') } })
  await t.exception(failing.read({ limit: 30 }), /sem conexão com o semeador/)
  t.is(await other.readJson(KEPT_KEY), null, 'cleared even when the read fails')
})

test('(k) when the own diary must be fetched, its candidate list reuses no kept diary', async (t) => {
  t.timeout(120000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const O = await diary(t, author(assoc, 'O', [now - 500]))
  const own = hex(O.key)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B, O] })
  const storage = memoryNodeStorage()
  const slow = () => (() => { let n = 0; return () => (n += 1500) })()
  await peeker(t, assoc, seeder, storage, { own }).read({ limit: 30 })
  await tick()
  t.alike(await keptKeys(storage), sorted([hex(A.key), hex(B.key), own]))

  // Only the own diary changed: fetching it alone would single it out.
  await O.append(postRecord({ text: 'O novo', at: iso(now - 100) }))
  const events = []
  const lines = []
  const page = await peeker(t, assoc, seeder, storage, { own, events, log: (l) => lines.push(l), limits: { now: slow() } }).read({ limit: 30 })
  t.ok(gets(events, own) > 0, 'the own diary is fetched')
  t.ok(gets(events, hex(A.key)) > 0, 'A is fetched with it')
  t.ok(gets(events, hex(B.key)) > 0, 'B is fetched with it')
  t.ok(lines.some((l) => /^espiadinha: /.test(l)), 'the slow-read line is written')
  t.absent(lines.some((l) => l.includes('reusados')), 'nothing reused')
  t.alike(sorted(page.items.map((i) => i.author)), sorted([hex(A.key), hex(B.key)]), 'the own diary stays off the page')
  await tick()

  // Control: the own diary unchanged, another diary grew; the rest is reused.
  await A.append(postRecord({ text: 'A novo', at: iso(now - 50) }))
  const events2 = []
  const lines2 = []
  await peeker(t, assoc, seeder, storage, { own, events: events2, log: (l) => lines2.push(l), limits: { now: slow() } }).read({ limit: 30 })
  t.ok(gets(events2, hex(A.key)) > 0, 'A refetched')
  t.is(gets(events2, hex(B.key)), 0, 'B reused')
  t.is(gets(events2, own), 0, 'the own diary reused')
  t.ok(lines2.some((l) => /, reusados 2, total /.test(l)), 'two diaries reused')
})

test('(l) a kept post the association hid at the same hinted length is not shown, clears the copy and its diary is fetched', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const mod = moderator(assoc.kp)
  const now = Date.now()
  // A's posts at seqs 2 and 3.
  const A = await diary(t, author(assoc, 'A', [now - 3000, now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const inner = memoryNodeStorage()
  const first = await peeker(t, assoc, seeder, inner).read({ limit: 30 })
  t.ok(first.items.some((i) => i.author === hex(A.key) && i.seq === 3))
  await tick()
  t.alike(await keptKeys(inner), sorted([hex(A.key), hex(B.key)]))
  await writeHiddenList(inner, createHiddenList({ seq: 1, hiddenPosts: [{ author: hex(A.key), seq: 3 }] }, mod.keyPair, mod.cert))
  const spy = spyStorage(inner)
  const events = []
  const page = await peeker(t, assoc, seeder, spy, { events }).read({ limit: 30 })
  t.absent(page.items.some((i) => i.author === hex(A.key) && i.seq === 3), 'the hidden post is not shown')
  t.ok(page.items.some((i) => i.author === hex(A.key) && i.seq === 2), 'the rest of A is')
  t.ok(gets(events, hex(A.key)) > 0, 'A is fetched, not reused')
  await tick()
  t.alike(spy.ops.filter((o) => o.op === 'write').map((o) => o.value), [null], 'cleared, and nothing saved by that read')
  t.is(await inner.readJson(KEPT_KEY), null)

  // The next read keeps B but never A while the post stays hidden.
  const again = await peeker(t, assoc, seeder, inner).read({ limit: 30 })
  t.absent(again.items.some((i) => i.author === hex(A.key) && i.seq === 3))
  await tick()
  t.alike(await keptKeys(inner), [hex(B.key)], 'A is left out of the copy')
})

test('(m) a forget that lands while a read loads its moderation leaves that read unable to save', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  let p = null
  let armed = true
  const spy = spyStorage(memoryNodeStorage(), {
    onRead: (key) => {
      // A block stored by the session: its forget runs during the read.
      if (armed && key === 'memberBlocks') {
        armed = false
        p.forgetKept()
      }
    }
  })
  p = peeker(t, assoc, seeder, spy)
  const page = await p.read({ limit: 30 })
  t.is(page.items.length, 1)
  await tick()
  t.absent(armed, 'the forget ran during the moderation read')
  t.alike(spy.ops.filter((o) => o.op === 'write').map((o) => o.value), [null], 'only the forget wrote')
  await p.read({ limit: 30 })
  await tick()
  t.ok(await spy.readJson(KEPT_KEY), 'the next read saves')
})

test('(n) an aborted read that loaded the copy still leaves it loaded, so the next read clears a blocked diary', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const inner = memoryNodeStorage()
  await peeker(t, assoc, seeder, inner).read({ limit: 30 })
  await tick()
  t.alike(await keptKeys(inner), sorted([hex(A.key), hex(B.key)]))
  await writeMemberBlocks(inner, [{ key: hex(B.key), on: true, t: 1 }])
  let p = null
  let armed = true
  const spy = spyStorage(inner, {
    onRead: (key) => {
      // detach, close or setKeyPair abort the read while it loads the copy.
      if (armed && key === KEPT_KEY) {
        armed = false
        p.abort()
      }
    }
  })
  p = peeker(t, assoc, seeder, spy)
  await t.exception(p.read({ limit: 30 }), /sem conexão com o semeador/)
  t.absent(armed, 'aborted during the load')
  const page = await p.read({ limit: 30 })
  t.alike(page.items.map((i) => i.author), [hex(A.key)])
  await tick()
  t.alike(spy.ops.filter((o) => o.op === 'write').map((o) => o.value), [null], 'cleared by the next read')
  t.is(await inner.readJson(KEPT_KEY), null)
})

test('(o) a kept edit of a post the association hid clears the copy even when the post itself is not kept', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const mod = moderator(assoc.kp)
  const now = Date.now()
  const likes = Array.from({ length: 10 }, () => () => likeRecord({ to: { author: '77'.repeat(32), seq: 1 }, on: true }))
  // A post at 3, likes 4..13, its edit at 14, the newest post at 15: the
  // first window (0..2, 8..15) fills a one-item page and keeps the edit but
  // not the post.
  const X = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'X', bio: '' }),
    () => likeRecord({ to: { author: '77'.repeat(32), seq: 1 }, on: true }),
    () => postRecord({ text: 'X velho', at: iso(now - 9000) }),
    ...likes,
    () => postEditRecord({ seq: 3, text: 'X editado', at: iso(now - 2000) }),
    () => postRecord({ text: 'X novo', at: iso(now - 1000) })
  ])
  t.is(X.length, 16)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [X] })
  const inner = memoryNodeStorage()
  await peeker(t, assoc, seeder, inner).read({ limit: 1 })
  await tick()
  const stored = await inner.readJson(KEPT_KEY)
  t.alike(stored.diaries[0].seqs, [0, 1, 2, 8, 9, 10, 11, 12, 13, 14, 15], 'the edit is kept, the post is not')
  t.ok(stored.diaries[0].records.some((e) => e.seq === 14 && e.record.type === 'post-edit'))
  await writeHiddenList(inner, createHiddenList({ seq: 1, hiddenPosts: [{ author: hex(X.key), seq: 3 }] }, mod.keyPair, mod.cert))
  const spy = spyStorage(inner)
  await peeker(t, assoc, seeder, spy).read({ limit: 1 })
  await tick()
  t.alike(spy.ops.filter((o) => o.op === 'write').map((o) => o.value), [null], 'cleared')
  t.is(await inner.readJson(KEPT_KEY), null)
})

test('(p) an incomplete first page that selects nothing keeps the entry; a complete empty one replaces it', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const Z = await diary(t, author(assoc, 'Z', [now - 2000]))
  const good = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const storage = memoryNodeStorage()
  await peeker(t, assoc, good, storage).read({ limit: 30 })
  await tick()
  const before = await storage.readJson(KEPT_KEY)
  t.alike(await keptKeys(storage), [hex(A.key)])

  // A seeder that names a diary and never serves it: like a lost seeder or
  // a candidate page that never came, the read ends incomplete with nothing.
  const lost = await fakeSeeder(t, { signer: assoc.kp, cores: [Z], serve: false })
  const page = await peeker(t, assoc, lost, storage, { limits: { fetchTimeoutMs: 300 } }).read({ limit: 30 })
  t.is(page.incomplete, true)
  t.is(page.items.length, 0)
  await tick()
  t.alike(await storage.readJson(KEPT_KEY), before, 'the entry is kept')

  const empty = await fakeSeeder(t, { signer: assoc.kp, cores: [] })
  const none = await peeker(t, assoc, empty, storage).read({ limit: 30 })
  t.is(none.incomplete, false)
  await tick()
  t.alike(await keptKeys(storage), [], 'a complete read with nothing replaces the set')
})

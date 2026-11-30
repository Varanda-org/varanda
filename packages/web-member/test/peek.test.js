// The Espiadinha of the browser node (lib/peek.js through lib/session.js,
// lib/node.js and an in-memory client), loopback only. The first test runs
// against the real seeder (@varanda/core lib/seeder, Hypercore 11) behind a
// WebSocket server as g1-seeder-ws.test.js does, with three Hypercore 10
// authors admitted through lib/seeder-link; the others use a seeder
// stand-in (blocklist.test.js's pattern: role 'seeder' certified by the
// association, replicating and advertising Hypercore 10 cores) so they can
// advertise forks, short lengths, hostile certificates and a hello whose
// count exceeds its entries.
const test = require('brittle')
const { PEEK_LIMIT_MAX, PEEK_LIMIT_DEFAULT } = require('@varanda/rpc')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const c = require('compact-encoding')
const Hypercore = require('hypercore')
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const crypto = require('hypercore-crypto')
const { WebSocketServer, WebSocket, createWebSocketStream } = require('ws')
const { testnet, tmpDir, localSwarmOptions, until } = require('./helpers/net')
const { connectClient, errorOf } = require('./helpers/session')
const { Seeder } = require('@varanda/core/lib/seeder')
const { createCert, createSeederCert, createModeratorCert, createIssuerCert, createIssuedCert, createUsernameRecord, generateAssociationKeyPair } = require('@varanda/core/lib/cert')
const { memberCertRecord, profileRecord, profileRecords, postRecord, postThumbsRecord, postAltRecord, likeRecord, repostRecord, deleteRecord } = require('@varanda/core/lib/records')
const { attachAdmission } = require('@varanda/core/lib/admission')
const { createSnapshot } = require('@varanda/core/lib/blocklist')
const { createRevokedSeeders } = require('@varanda/core/lib/seeder-revocations')
const { PEEK_MAX_ROUNDS } = require('@varanda/core/lib/peek')
const { createBrowserNode } = require('../lib/node')
const { createMember } = require('../lib/member')
const { connectSeeder } = require('../lib/seeder-link')
const { memoryNodeStorage } = require('../lib/node-storage')
const { memoryStorage } = require('../lib/storage')
const { wsStream } = require('../lib/ws-stream')
const { writeBlocklist, writeFollows, writeRevokedSeeders, replicaExists } = require('../lib/node-store')
const { PEEK_CORE_PAGE_SIZE, createPeeker } = require('../lib/peek')

const NO_SEEDER = 'sem conexão com o semeador'
const BUSY = 'espiadinha já em andamento'
const HOUR = 3600000
const DAY = 24 * HOUR

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function association () {
  const kp = generateAssociationKeyPair()
  return { kp, hex: hex(kp.publicKey) }
}

function moderator (assocKp) {
  const keyPair = crypto.keyPair()
  return { keyPair, cert: createModeratorCert({ moderator: hex(keyPair.publicKey) }, assocKp) }
}

function snapshot (mod, { seq = 1, blocked = [], revokedIssuers = [] }) {
  return createSnapshot({ seq, blocked, revokedIssuers }, mod.keyPair, mod.cert)
}

function issuer (assoc) {
  const keyPair = crypto.keyPair()
  return { keyPair, hex: hex(keyPair.publicKey), cert: createIssuerCert({ issuer: hex(keyPair.publicKey) }, assoc.kp) }
}

function iso (ms) {
  return new Date(ms).toISOString()
}

// A Hypercore 10 diary with the given records (block 0 first); each maker
// receives the diary key.
async function diary (t, records, keyPair = null) {
  const core = new Hypercore(memoryStorage(), { valueEncoding: 'json', ...(keyPair ? { keyPair } : {}) })
  await core.ready()
  t.teardown(() => core.close(), { force: true })
  for (const make of records) await core.append(make(hex(core.key)))
  return core
}

// cert (v1 by the association), profile, then `posts` top-level posts with
// the given `at` values (ms).
function author (assoc, name, ats) {
  return [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name, bio: '' }),
    ...ats.map((ms, i) => () => postRecord({ text: name + ' ' + (i + 1), at: iso(ms) }))
  ]
}

// A seeder stand-in over a WebSocket: role 'seeder' certified by `signer`,
// replicating `cores` and advertising them with their length at connection
// time (or `lengthOf(core)`); admits whatever is announced. `ghosts` are
// extra have entries ({ key, length }) it advertises but never serves.
// `coresOf(connectionIndex)` picks the cores of a given connection (a
// seeder that changes its story between links). `delayOf(core,
// connectionIndex)` (ms) delays replicating that core on that connection
// while its have entry goes out at once (a slow diary). `uploads` records
// every block served ({ connection, key, seq }) and `announced` the
// connections that sent an announce (the sync link; a peek link never does).
// certOpts: extra createSeederCert fields ({ date, expires } signs a v2).
async function fakeSeeder (t, { signer, cores = [], lengthOf = (core) => core.length, ghosts = [], coresOf = () => cores, delayOf = () => 0, certOpts = {} }) {
  const keyPair = crypto.keyPair()
  const cert = createSeederCert({ seeder: hex(keyPair.publicKey), ...certOpts }, signer)
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => wss.once('listening', resolve))
  const seeder = {
    url: 'ws://127.0.0.1:' + wss.address().port + '/seeder',
    publicKey: hex(keyPair.publicKey),
    connections: 0,
    uploads: [],
    announced: new Set(),
    closed: false,
    async close () {
      if (seeder.closed) return
      seeder.closed = true
      for (const s of wss.clients) s.terminate()
      await new Promise((resolve) => wss.close(() => resolve()))
    }
  }
  t.teardown(() => seeder.close(), { force: true })
  const streams = new Map()
  const watched = new Set()
  const watch = (core) => {
    if (watched.has(core)) return
    watched.add(core)
    core.on('upload', (seq, byteLength, from) => {
      seeder.uploads.push({ connection: streams.get(from && from.stream), key: hex(core.key), seq })
    })
  }
  wss.on('connection', (ws) => {
    const noise = new NoiseSecretStream(false, wsStream(ws), { keyPair })
    noise.on('error', () => {})
    noise.once('connect', () => {
      const index = seeder.connections
      const served = coresOf(index)
      seeder.connections++
      streams.set(noise, index)
      for (const core of served) watch(core)
      Hypercore.createProtocolStream(noise)
      for (const core of served) {
        const delay = delayOf(core, index)
        if (delay > 0) {
          const timer = setTimeout(() => { if (!noise.destroyed) core.replicate(noise) }, delay)
          t.teardown(() => clearTimeout(timer))
        } else {
          core.replicate(noise)
        }
      }
      attachAdmission(noise, {
        role: 'seeder',
        cert,
        have: [...served.map((core) => ({ key: hex(core.key), length: lengthOf(core) })), ...ghosts],
        onmessage: (msg, peer) => {
          if (msg.type !== 'announce') return
          seeder.announced.add(index)
          peer.send({ type: 'admitted', key: msg.key, length: peer.remoteHave.get(msg.key) || 0 })
        }
      })
    })
  })
  return seeder
}

// A seeder stand-in speaking the admission channel by hand: its hello
// advertises `cores` but claims `extra` more entries that never come, so the
// member's inventory completes only by its 5 s timeout (incomplete).
async function overclaimingSeeder (t, { signer, cores = [], extra = 1 }) {
  const keyPair = crypto.keyPair()
  const cert = createSeederCert({ seeder: hex(keyPair.publicKey) }, signer)
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => wss.once('listening', resolve))
  t.teardown(() => {
    for (const s of wss.clients) s.terminate()
    return new Promise((resolve) => wss.close(() => resolve()))
  }, { force: true })
  wss.on('connection', (ws) => {
    const noise = new NoiseSecretStream(false, wsStream(ws), { keyPair })
    noise.on('error', () => {})
    noise.once('connect', () => {
      const mux = Hypercore.createProtocolStream(noise).userData
      for (const core of cores) core.replicate(noise)
      let message = null
      const send = (msg) => message.send(b4a.from(JSON.stringify(msg), 'utf8'))
      const have = cores.map((core) => ({ key: hex(core.key), length: core.length }))
      const channel = mux.createChannel({
        protocol: 'varanda/admission/1',
        onopen: () => send({ type: 'hello', v: 1, role: 'seeder', count: have.length + extra, have, cert })
      })
      message = channel.addMessage({ encoding: c.buffer, onmessage: () => {} })
      channel.open()
    })
  })
  return { url: 'ws://127.0.0.1:' + wss.address().port + '/seeder' }
}

// The web node with its client in memory, identity created (and certified
// when `certify`), the write gate off. `sockets` records every client
// WebSocket the node dials (sync and peek links alike).
async function webNode (t, assoc, url, { storage = memoryNodeStorage(), keyPair = crypto.keyPair(), certify = false, peek = {} } = {}) {
  const sockets = []
  const internal = []
  const node = createBrowserNode({
    storage,
    association: assoc.hex,
    seederUrl: url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      sockets.push(ws)
      return ws
    },
    onInternalError: (err) => internal.push(err),
    syncOptions: { retryMinMs: 100, retryMaxMs: 200, peek },
    writeGate: false
  })
  t.teardown(() => node.close(), { force: true })
  await node.setKeyPair(keyPair)
  const web = await connectClient(node, { timeoutMs: 60000 })
  const { publicKey } = await web.request('identity.create')
  if (certify) await web.request('cert.add', { cert: createCert({ member: publicKey }, assoc.kp) })
  return { node, web, storage, key: publicKey, sockets, internal }
}

// Every page from the first one, with `limit`: [{ items, next, ... }].
async function allPages (web, limit) {
  const pages = []
  let after
  while (true) {
    const page = await web.request('peek.read', after === undefined ? { limit } : { limit, after })
    pages.push(page)
    if (page.next === null) return pages
    after = page.next
  }
}

function warningsOf (web) {
  return web.events.filter((e) => e.name === 'warning').map((e) => e.data.line)
}

function perAuthor (items) {
  const counts = {}
  for (const i of items) counts[i.author] = (counts[i.author] || 0) + 1
  return counts
}

test('(1) against the real seeder: the newest post of every unfollowed diary, round by round, paged', async (t) => {
  t.timeout(240000)
  const { bootstrap } = await testnet(t)
  const assoc = association()

  // The seeder: in-process, its WebSocket entry handing streams to acceptStream.
  const seederDir = tmpDir(t, 'varanda-peek-seed-')
  Seeder.ensureConfig(seederDir, assoc.hex)
  const { publicKey: seederKey } = Seeder.createKey(seederDir)
  const certFile = path.join(tmpDir(t, 'varanda-peek-sc-'), 'seeder-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(createSeederCert({ seeder: seederKey }, assoc.kp)))
  Seeder.addCert(seederDir, certFile, assoc.hex)
  const seeder = new Seeder({ dataDir: seederDir, ...localSwarmOptions(bootstrap), log: () => {} })
  t.teardown(() => seeder.close(), { force: true })
  await seeder.start()
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => wss.once('listening', resolve))
  t.teardown(() => {
    for (const s of wss.clients) s.terminate()
    return new Promise((resolve) => wss.close(() => resolve()))
  }, { force: true })
  wss.on('connection', (ws) => {
    const raw = createWebSocketStream(ws)
    raw.on('error', () => {})
    seeder.acceptStream(raw)
  })
  const url = 'ws://127.0.0.1:' + wss.address().port + '/seeder'

  // Three Hypercore 10 authors, certified by the association and admitted
  // through the member link, each with a profile at block 1.
  const now = Date.now()
  async function seed (name, records) {
    const m = await createMember({ storage: memoryStorage(), association: assoc.hex })
    t.teardown(() => m.close(), { force: true })
    await m.setCert(createCert({ member: m.key }, assoc.kp))
    await m.core.append(profileRecord({ name, bio: '' }))
    for (const make of records) await m.core.append(make(m.key))
    const link = connectSeeder({ member: m, socket: new WebSocket(url), association: assoc.hex, seederPublicKey: seederKey, timeoutMs: 60000 })
    t.teardown(() => link.close(), { force: true })
    const admitted = await link.admitted
    t.is(admitted.key, m.key, name + ' admitted')
    await link.waitServed(m.core.length)
    link.close()
    return m
  }
  const A = await seed('Ana', [1, 2, 3, 4, 5, 6].map((i) => () => postRecord({ text: 'ana ' + i, at: iso(now - 10 * HOUR + i * 1000) })))
  const B = await seed('Bia', [
    () => postRecord({ text: 'bia 1', at: iso(now - 5 * HOUR) }),
    () => postRecord({ text: 'bia 2', at: iso(now - 4 * HOUR) })
  ])
  const C = await seed('Caio', [
    () => postRecord({ text: 'caio 1', at: iso(now - 3 * HOUR) }),
    () => postRecord({ text: 'caio futuro', at: iso(now + 48 * HOUR) }),
    (key) => postRecord({ text: 'caio responde', at: iso(now - 1 * HOUR), replyTo: { author: key, seq: 2 } })
  ])
  t.is(A.core.length, 8)
  t.is(B.core.length, 4)
  t.is(C.core.length, 5)

  // The member follows A: the Espiadinha shows B and C only.
  const { web, internal } = await webNode(t, assoc, url, { certify: true })
  await web.request('follow.add', { key: A.key })
  const page = await web.request('peek.read', {})
  t.alike(internal, [], 'no internal error')
  t.is(page.diaries, 2, 'two candidates')
  t.is(page.skipped, 0)
  t.is(page.incomplete, false)
  t.is(page.next, null)
  // A reply is a publication: Caio's reply is his newest.
  const expected = [
    { author: C.key, name: 'Caio', seq: 4, text: 'caio responde', round: 0 },
    { author: B.key, name: 'Bia', seq: 3, text: 'bia 2', round: 0 },
    { author: C.key, name: 'Caio', seq: 2, text: 'caio 1', round: 1 },
    { author: B.key, name: 'Bia', seq: 2, text: 'bia 1', round: 1 }
  ]
  t.alike(page.items.map(({ author, name, seq, text, round }) => ({ author, name, seq, text, round })), expected)
  for (const item of page.items) {
    t.alike(item.replyTo, item.seq === 4 ? { author: C.key, seq: 2 } : null)
    t.is(item.kind, 'post')
    t.is(item.username, null)
    t.is(item.media, null)
  }
  t.absent(page.items.some((i) => i.author === A.key), 'the followed diary is absent')
  t.absent(page.items.some((i) => i.text === 'caio futuro'), 'the future post is absent')

  // limit 1: disjoint pages that concatenate to the full order and end with next null.
  const pages = await allPages(web, 1)
  t.is(pages.length, 5)
  t.alike(pages.map((p) => p.items.length), [1, 1, 1, 1, 0])
  t.alike(pages.flatMap((p) => p.items), page.items, 'the pages concatenate to the full order')
  t.is(pages[4].next, null)
  for (const p of pages.slice(0, 4)) t.alike(p.next, { round: p.items[0].round, at: p.items[0].at, author: p.items[0].author, seq: p.items[0].seq })
  t.alike(internal, [])
})

test('(2)(16) one slot per diary per round, the tail window extends past likes, at most 3 per diary', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  // 50 posts then 8 likes: the first tail window holds likes only (never shown).
  const big = await diary(t, [
    ...author(assoc, 'Grande', Array.from({ length: 50 }, (_, i) => now - 20 * HOUR + i * 1000)),
    ...Array.from({ length: 8 }, (_, i) => (key) => likeRecord({ to: { author: key, seq: 2 + i }, on: true, at: iso(now - HOUR + i * 1000) }))
  ])
  t.is(big.length, 60)
  const s1 = await diary(t, author(assoc, 'Um', [now - 2 * HOUR]))
  const s2 = await diary(t, author(assoc, 'Dois', [now - 3 * HOUR]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [big, s1, s2] })
  const { web, internal } = await webNode(t, assoc, seeder.url)

  // PEEK_LIMIT_MAX: the page has room for every round of every diary.
  const page = await web.request('peek.read', { limit: PEEK_LIMIT_MAX })
  t.alike(internal, [])
  t.is(page.diaries, 3)
  t.is(page.skipped, 0)
  t.is(page.incomplete, false)
  t.is(page.next, null)
  t.is(page.items.length, 5, 'three in round 0, the big diary alone in rounds 1 and 2')
  const bigItems = page.items.filter((i) => i.author === hex(big.key))
  t.alike(bigItems.map((i) => i.seq), [51, 50, 49], 'the newest posts, behind the likes')
  t.alike(bigItems.map((i) => i.round), [0, 1, 2])
  const secondBig = page.items.indexOf(bigItems[1])
  for (const key of [hex(s1.key), hex(s2.key)]) {
    t.ok(page.items.findIndex((i) => i.author === key) < secondBig, 'every other diary had one before the big one had two')
  }
  // The big diary's newest post is the oldest `at` of the three.
  t.alike(page.items.slice(0, 3).map((i) => i.author), [hex(s1.key), hex(s2.key), hex(big.key)], 'round 0 by at desc')

  // (16) across all pages no diary shows more than PEEK_MAX_ROUNDS posts.
  const pages = await allPages(web, 2)
  const all = pages.flatMap((p) => p.items)
  t.is(all.length, 5)
  for (const n of Object.values(perAuthor(all))) t.ok(n <= PEEK_MAX_ROUNDS)
  t.alike(all, page.items, 'paging reproduces the full order')
})

test('(3) the stored blocklist hides a blocked diary and skips a revoked issuer, without any sync', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const mod = moderator(assoc.kp)
  const iss = issuer(assoc)
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const C = await diary(t, [
    (key) => memberCertRecord(createIssuedCert({ member: key }, iss.keyPair, iss.cert)),
    () => profileRecord({ name: 'C', bio: '' }),
    () => postRecord({ text: 'c 1', at: iso(now - 3000) })
  ])
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B, C] })
  const { web, storage, internal } = await webNode(t, assoc, seeder.url)

  const first = await web.request('peek.read', { limit: 1 })
  t.alike(first.items.map((i) => i.author), [hex(A.key)])
  t.is(first.diaries, 3)
  // A snapshot blocking B arrives (stored by whoever stores it): the
  // continuation page of the EXISTING snapshot hides B.
  await writeBlocklist(storage, snapshot(mod, { blocked: [hex(B.key)] }))
  const connections = seeder.connections
  const second = await web.request('peek.read', { limit: 1, after: first.next })
  t.alike(second.items.map((i) => i.author), [hex(C.key)], 'B is hidden on the continuation page')
  t.is(second.skipped, 1, 'B stays a candidate of this snapshot, now skipped')
  t.is(seeder.connections, connections, 'no fetch was needed')
  const third = await web.request('peek.read', { limit: 1, after: second.next })
  t.alike(third, { items: [], next: null, diaries: 3, skipped: 1, incomplete: false })
  // A fresh first page: B is not even a candidate.
  const fresh = await web.request('peek.read', {})
  t.alike(fresh.items.map((i) => i.author), [hex(A.key), hex(C.key)])
  t.is(fresh.diaries, 2)
  t.is(fresh.skipped, 0)

  // A snapshot revoking C's issuer: C is skipped.
  await writeBlocklist(storage, snapshot(mod, { seq: 2, blocked: [hex(B.key)], revokedIssuers: [iss.hex] }))
  const revoked = await web.request('peek.read', {})
  t.alike(revoked.items.map((i) => i.author), [hex(A.key)])
  t.is(revoked.diaries, 2)
  t.is(revoked.skipped, 1, 'C counts as skipped')
  t.is(revoked.incomplete, false)
  t.alike(internal, [])
  t.is(web.events.filter((e) => e.name === 'sync.started').length, 0, 'no sync ran')
})

test('(4) no seeder, or an endpoint that is not a verified seeder', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const other = association()
  const now = Date.now()

  // Stopped seeder.
  const stopped = await fakeSeeder(t, { signer: assoc.kp })
  await stopped.close()
  const gone = await webNode(t, assoc, stopped.url)
  const err = await errorOf(gone.web.request('peek.read', {}))
  t.is(err && err.code, 'USAGE')
  t.is(err && err.message, NO_SEEDER)

  // An endpoint whose hello is not a verified seeder: same message, and the
  // diary it offers is never replicated (no peer ever opens its channel).
  const D = await diary(t, author(assoc, 'D', [now]))
  let peerAdds = 0
  D.on('peer-add', () => { peerAdds++ })
  const impostor = await fakeSeeder(t, { signer: other.kp, cores: [D] })
  const { web, internal } = await webNode(t, assoc, impostor.url)
  const err2 = await errorOf(web.request('peek.read', {}))
  t.is(err2 && err2.code, 'USAGE')
  t.is(err2 && err2.message, NO_SEEDER)
  t.is(impostor.connections, 1, 'the endpoint was dialled')
  t.is(peerAdds, 0, 'no core was replicated')
  t.is(D.peers.length, 0)
  t.ok(warningsOf(web).some((l) => l.startsWith('aviso: o endereço configurado não respondeu como um semeador verificado')), 'warned')
  t.alike(internal, [])
})

test('revoked seeders: the stored association-signed list refuses the seeder at the next hello; no list or a foreign one changes nothing', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const other = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const { web, storage, internal } = await webNode(t, assoc, seeder.url)
  const refused = (l) => l.startsWith('aviso: o endereço configurado não respondeu como um semeador verificado')

  const plain = await web.request('peek.read', {})
  t.alike(plain.items.map((i) => i.author), [hex(A.key)], 'no list stored: the v1 seeder is accepted')

  await writeRevokedSeeders(storage, createRevokedSeeders({ seq: 1, revokedSeeders: [seeder.publicKey] }, other.kp))
  const foreign = await web.request('peek.read', {})
  t.alike(foreign.items.map((i) => i.author), [hex(A.key)], 'a list signed by another key is ignored')
  t.absent(warningsOf(web).some(refused), 'no refusal yet')

  await writeRevokedSeeders(storage, createRevokedSeeders({ seq: 2, revokedSeeders: [seeder.publicKey] }, assoc.kp))
  const connections = seeder.connections
  const err = await errorOf(web.request('peek.read', {}))
  t.is(err && err.code, 'USAGE')
  t.is(err && err.message, NO_SEEDER, 'the revoked seeder is refused')
  t.is(seeder.connections, connections + 1, 'it was dialled once')
  t.ok(warningsOf(web).some(refused), 'warned')
  t.alike(internal, [])
})

test('an expired v2 seeder certificate is refused at the hello; an unexpired one is accepted', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))

  const expired = await fakeSeeder(t, { signer: assoc.kp, cores: [A], certOpts: { date: iso(now - 10 * DAY), expires: iso(now - DAY) } })
  const late = await webNode(t, assoc, expired.url)
  const err = await errorOf(late.web.request('peek.read', {}))
  t.is(err && err.code, 'USAGE')
  t.is(err && err.message, NO_SEEDER, 'expired: refused')
  t.is(expired.connections, 1)
  t.alike(late.internal, [])

  const valid = await fakeSeeder(t, { signer: assoc.kp, cores: [A], certOpts: { date: iso(now - DAY), expires: iso(now + 30 * DAY) } })
  const fresh = await webNode(t, assoc, valid.url)
  const page = await fresh.web.request('peek.read', {})
  t.alike(page.items.map((i) => i.author), [hex(A.key)], 'unexpired v2: accepted')
  t.alike(fresh.internal, [])
})

test('(5) a running continuous sync is not preempted and nothing is stored', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const C = await diary(t, author(assoc, 'C', [now - 3000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B, C] })
  const storage = memoryNodeStorage()
  const { web, internal } = await webNode(t, assoc, seeder.url, { storage, certify: true })
  // The member follows A (kv follows, as a synced device would hold it).
  await writeFollows(storage, [hex(A.key)])

  const { runId } = await web.request('sync.start', { once: false })
  await until(() => web.events.some((e) => e.name === 'sync.event' && e.data.runId === runId && e.data.line.startsWith('downloaded ' + hex(A.key))), { name: 'A downloaded', timeoutMs: 30000 })
  const before = web.events.length
  const page = await web.request('peek.read', {})
  t.alike(page.items.map((i) => i.author), [hex(B.key), hex(C.key)])
  t.is(page.diaries, 2)
  const stoppedDuring = web.events.slice(before).filter((e) => e.name === 'sync.stopped')
  t.alike(stoppedDuring, [], 'the continuous run was not stopped (no preemption)')
  t.alike(await web.request('sync.status', {}), { state: 'running', runId, once: false })
  t.is(await replicaExists(storage, hex(B.key)), false, 'B was not stored')
  t.is(await replicaExists(storage, hex(C.key)), false, 'C was not stored')
  t.is(await replicaExists(storage, hex(A.key)), true, 'the followed diary is')
  await web.request('sync.stop', {})
  t.alike(internal, [])
})

test('(6) a fresh first page sees a new post first; a cursor past the end answers an empty last page', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const C = await diary(t, author(assoc, 'C', [now - 3000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [B, C] })
  const { web, internal } = await webNode(t, assoc, seeder.url)

  const first = await web.request('peek.read', {})
  t.alike(first.items.map((i) => [i.author, i.seq]), [[hex(B.key), 2], [hex(C.key), 2]])
  await C.append(postRecord({ text: 'c novo', at: iso(now - 1000) }))
  const second = await web.request('peek.read', {})
  t.alike(second.items.map((i) => [i.author, i.seq, i.round]), [[hex(C.key), 3, 0], [hex(B.key), 2, 0], [hex(C.key), 2, 1]], 'the new post first, the old one in round 1')

  const pages = await allPages(web, 1)
  t.alike(pages[pages.length - 1], { items: [], next: null, diaries: 2, skipped: 0, incomplete: false })
  const beyond = await web.request('peek.read', { after: { round: 2, at: '1970-01-01T00:00:00.000Z', author: 'f'.repeat(64), seq: 1 } })
  t.alike(beyond, { items: [], next: null, diaries: 2, skipped: 0, incomplete: false })
  t.alike(internal, [])
})

test('(7) a hello whose count exceeds its entries makes the page incomplete', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const D = await diary(t, author(assoc, 'D', [Date.now() - 1000]))
  const seeder = await overclaimingSeeder(t, { signer: assoc.kp, cores: [D], extra: 1 })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const page = await web.request('peek.read', {})
  t.is(page.incomplete, true)
  t.alike(page.items.map((i) => i.author), [hex(D.key)], 'what was advertised still shows')
  t.ok(warningsOf(web).some((l) => l.startsWith('aviso: inventário incompleto')), 'warned')
  t.alike(internal, [])
})

test('(8) close() during a read resolves and the socket is closed', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const D = await diary(t, author(assoc, 'D', [Date.now() - 1000]))
  // The inventory only completes by its timeout: the read is in flight.
  const seeder = await overclaimingSeeder(t, { signer: assoc.kp, cores: [D], extra: 1 })
  const { node, web, sockets } = await webNode(t, assoc, seeder.url)
  const reading = errorOf(web.request('peek.read', {}))
  await until(() => sockets.length === 1 && sockets[0].readyState === WebSocket.OPEN, { name: 'peek link open' })
  const started = Date.now()
  await node.close()
  t.ok(Date.now() - started < 4000, 'close did not wait for the inventory timeout')
  t.ok(await reading, 'the read ended with an error')
  await until(() => sockets[0].readyState === WebSocket.CLOSED, { name: 'socket closed' })
  t.is(sockets[0].readyState, WebSocket.CLOSED)
})

test('(9)(10) a forked diary is skipped; a block 0 failing the gate never gets a second request', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const other = association()
  const now = Date.now()
  const forked = await diary(t, author(assoc, 'F', [now - 1000, now - 900]))
  await forked.truncate(2)
  await forked.append(postRecord({ text: 'reescrito', at: iso(now - 800) }))
  t.is(forked.fork, 1)
  t.is(forked.length, 3)
  const foreign = await diary(t, author(other, 'X', [now - 1000]))
  const uploads = []
  foreign.on('upload', (index) => uploads.push(index))
  const good = await diary(t, author(assoc, 'G', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [forked, foreign, good] })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const page = await web.request('peek.read', {})
  t.alike(page.items.map((i) => i.author), [hex(good.key)])
  t.is(page.diaries, 3)
  t.is(page.skipped, 2, 'the fork and the foreign certificate')
  t.is(page.incomplete, false)
  t.alike(uploads, [0], 'only block 0 of the foreign diary was ever served')
  t.alike(internal, [])
})

test('(11) a seeder advertising a shorter length than the signed diary still yields the newest post', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const D = await diary(t, author(assoc, 'D', [now - 3000, now - 2000, now - 1000]))
  t.is(D.length, 5)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [D], lengthOf: () => 2 })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const page = await web.request('peek.read', {})
  t.alike(page.items.map((i) => [i.seq, i.round]), [[4, 0], [3, 1], [2, 2]], 'the window comes from the verified length')
  t.is(page.incomplete, false)
  t.alike(internal, [])
})

test('(12) an issuer revoked after the first page nulls the username on a continuation page served without a fetch', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const mod = moderator(assoc.kp)
  const iss = issuer(assoc)
  const now = Date.now()
  const U = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'U', bio: '' }),
    (key) => createUsernameRecord({ member: key, username: 'ulisses' }, iss.keyPair, iss.cert),
    () => postRecord({ text: 'u 1', at: iso(now - 6000) }),
    () => postRecord({ text: 'u 2', at: iso(now - 4000) })
  ])
  const V = await diary(t, author(assoc, 'V', [now - 5000, now - 3000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [U, V] })
  const { web, storage, sockets, internal } = await webNode(t, assoc, seeder.url)

  // Order: round 0 = V (u 2 is older than v 2) then U; round 1 = V then U.
  const p1 = await web.request('peek.read', { limit: 1 })
  t.alike(p1.items.map((i) => i.author), [hex(V.key)])
  const p2 = await web.request('peek.read', { limit: 1, after: p1.next })
  t.alike(p2.items.map((i) => [i.author, i.username]), [[hex(U.key), 'ulisses']])
  const dialled = sockets.length
  await writeBlocklist(storage, snapshot(mod, { revokedIssuers: [iss.hex] }))
  const p3 = await web.request('peek.read', { limit: 1, after: p2.next })
  t.alike(p3.items.map((i) => i.author), [hex(V.key)])
  const p4 = await web.request('peek.read', { limit: 1, after: p3.next })
  t.alike(p4.items.map((i) => [i.author, i.username, i.seq]), [[hex(U.key), null, 3]], 'v1-certified diary still shown, username null')
  t.is(sockets.length, dialled, 'the continuation pages needed no link')
  t.alike(internal, [])
})

test('(13) a concurrent peek.read is refused; close() during the first awaits it', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const D = await diary(t, author(assoc, 'D', [Date.now() - 1000]))
  const seeder = await overclaimingSeeder(t, { signer: assoc.kp, cores: [D], extra: 1 })
  const { node, web, sockets } = await webNode(t, assoc, seeder.url)
  let settled = false
  const first = errorOf(web.request('peek.read', {}))
  first.then(() => { settled = true })
  await until(() => sockets.length === 1 && sockets[0].readyState === WebSocket.OPEN, { name: 'peek link open' })
  const second = await errorOf(web.request('peek.read', {}))
  t.is(second && second.code, 'USAGE')
  t.is(second && second.message, BUSY)
  t.is(settled, false, 'the first is still running')
  await node.close()
  await first
  t.is(settled, true)
  t.is(sockets.length, 1, 'the refused call opened nothing')
})

test('(14) a diary burying its post under profile records is capped and marks the page incomplete', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const spam = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'S', bio: '' }),
    () => profileRecord({ name: 'S2', bio: '' }),
    () => postRecord({ text: 'enterrado', at: iso(now - 1000) }),
    ...Array.from({ length: 70 }, (_, i) => () => profileRecord({ name: 'S' + i, bio: '' }))
  ])
  t.is(spam.length, 74)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [spam] })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const page = await web.request('peek.read', {})
  t.alike(page, { items: [], next: null, diaries: 1, skipped: 1, incomplete: true })
  t.alike(internal, [])
})

test('(15) memoryStorage page size: the default is unchanged, the peeker asks for 64 KiB', (t) => {
  t.is(memoryStorage()('data').pageSize, 1048576)
  t.is(memoryStorage({ pageSize: 65536 })('data').pageSize, 65536)
  t.is(PEEK_CORE_PAGE_SIZE, 65536)
  const factory = memoryStorage({ pageSize: 65536 })
  const first = factory('tree')
  first.close()
  t.is(factory('tree').pageSize, 65536, 'carried over on reopen')
})

test('a page over 50 seeded diaries completes well within the page deadline', async (t) => {
  t.timeout(120000)
  const assoc = association()
  const now = Date.now()
  const cores = []
  for (let i = 0; i < 50; i++) cores.push(await diary(t, author(assoc, 'D' + i, [now - (i + 1) * 1000])))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const started = Date.now()
  const page = await web.request('peek.read', {})
  const elapsed = Date.now() - started
  t.comment('50 diários em ' + elapsed + ' ms')
  t.ok(elapsed < 25000, 'under the page deadline')
  t.is(page.items.length, PEEK_LIMIT_DEFAULT, 'the default limit')
  t.is(page.diaries, 50)
  t.is(page.skipped, 0)
  t.is(page.incomplete, false)
  t.ok(page.next !== null)
  t.alike(page.items.map((i) => i.author), cores.slice(0, PEEK_LIMIT_DEFAULT).map((core) => hex(core.key)), 'by at desc')
  const rest = await web.request('peek.read', { after: page.next })
  t.is(rest.items.length, 50 - PEEK_LIMIT_DEFAULT)
  t.is(rest.next, null)
  t.alike(internal, [])
})

test('regression: the page byte budget holds under parallel fetches and marks the page incomplete', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const cores = []
  let uploaded = 0
  let largest = 0
  for (let i = 0; i < 40; i++) {
    const core = await diary(t, author(assoc, 'B' + i, [now - (i + 1) * 1000]))
    core.on('upload', (index, byteLength) => { uploaded += byteLength })
    largest = Math.max(largest, core.byteLength)
    cores.push(core)
  }
  const pageMaxBytes = 10000
  const parallel = 4
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores })
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { pageMaxBytes, parallel } })
  const page = await web.request('peek.read', {})
  t.is(page.incomplete, true, 'the budget stopped the fetching')
  t.is(page.diaries, 40)
  t.ok(page.items.length >= 1 && page.items.length < 40, 'some diaries were fetched, not all')
  t.comment('bytes served ' + uploaded + ', largest diary ' + largest)
  t.ok(uploaded <= pageMaxBytes + parallel * largest, 'overshoot of at most one window per worker')
  t.ok(uploaded > pageMaxBytes / 2, 'the budget was actually used')
  t.alike(internal, [])
})

test('regression: a diary with nothing to show is not counted as skipped', async (t) => {
  t.timeout(60000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 2000, now - 1000]))
  const P = await diary(t, author(assoc, 'P', []))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, P] })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const page = await web.request('peek.read', {})
  t.is(page.diaries, 2, 'both are candidates')
  t.alike(page.items.map((i) => i.author), [hex(A.key), hex(A.key)], 'only A has posts to show')
  t.is(page.skipped, 0, 'a diary holding only its profile is not a problem')
  t.is(page.incomplete, false)
  t.alike(internal, [])
})

test('regression: a page cut by the budget with diaries still pending keeps a cursor', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const cores = []
  for (let i = 0; i < 12; i++) cores.push(await diary(t, author(assoc, 'C' + i, [now - (i + 1) * 1000])))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores })
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { pageMaxBytes: 1500, parallel: 2 } })
  const first = await web.request('peek.read', { limit: 1 })
  t.is(first.incomplete, true, 'the budget cut the fetching')
  t.is(first.items.length, 1)
  t.ok(first.next !== null, 'a cut page is not the end of the Espiadinha')
  const rest = []
  let after = first.next
  while (after !== null) {
    const page = await web.request('peek.read', { limit: 1, after })
    rest.push(page)
    after = page.next
  }
  const items = [first, ...rest].flatMap((p) => p.items)
  t.ok(items.length > 1, 'paging continued past the cut page')
  t.is(new Set(items.map((i) => i.author)).size, items.length, 'no author repeats (one post each)')
  for (const p of [first, ...rest].slice(0, -1)) t.is(p.items.length, 1)
  t.alike(internal, [])
})

test('regression: a diary whose block 0 never arrives is terminal, paging continues over the others', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 6000, now - 4000, now - 2000]))
  const B = await diary(t, author(assoc, 'B', [now - 5000, now - 3000, now - 1000]))
  const ghost = { key: hex(crypto.keyPair().publicKey), length: 3 }
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B], ghosts: [ghost] })
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { fetchTimeoutMs: 1000 } })
  const started = Date.now()
  const pages = await allPages(web, 1)
  t.ok(Date.now() - started < 15000, 'no page waited for the page deadline')
  const items = pages.flatMap((p) => p.items)
  t.is(items.length, 6, 'every available post is reachable through continuation pages')
  t.alike(items.map((i) => [i.author, i.seq]), [[hex(B.key), 4], [hex(A.key), 4], [hex(B.key), 3], [hex(A.key), 3], [hex(B.key), 2], [hex(A.key), 2]])
  t.alike(pages.map((p) => p.items.length), [1, 1, 1, 1, 1, 1, 0])
  for (const p of pages) {
    t.is(p.incomplete, true)
    t.is(p.diaries, 3)
    t.is(p.skipped, 1, 'the unavailable diary is skipped')
  }
  t.alike(internal, [])
})

test('regression: a detach while the own-key lookup is queued opens no link and frees the slot', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const D = await diary(t, author(assoc, 'D', [Date.now() - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [D] })
  const keyPair = crypto.keyPair()
  // The identity is created by a first node; a second node over the same
  // storage has no cached own key, so its lookup reads the (slowed) storage.
  const base = memoryNodeStorage()
  base.close = async () => {}
  const first = await webNode(t, assoc, seeder.url, { storage: base, keyPair })
  await first.node.close()
  const storage = new Proxy(base, {
    get (target, prop) {
      if (prop === 'readJson') {
        return async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 300))
          return target.readJson(...args)
        }
      }
      const v = target[prop]
      return typeof v === 'function' ? v.bind(target) : v
    }
  })
  const sockets = []
  const node = createBrowserNode({
    storage,
    association: assoc.hex,
    seederUrl: seeder.url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      sockets.push(ws)
      return ws
    },
    syncOptions: { retryMinMs: 100, retryMaxMs: 200 },
    writeGate: false
  })
  t.teardown(() => node.close(), { force: true })
  await node.setKeyPair(keyPair)
  const web = await connectClient(node, { timeoutMs: 60000 })
  const pending = errorOf(web.request('peek.read', {}))
  // The handler has queued its lookup (it is awaiting the slow storage).
  await new Promise((resolve) => setImmediate(resolve))
  web.port.close()
  t.ok(await pending, 'the detached client\'s request ended with an error')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  t.is(sockets.length, 0, 'no link was opened for the disconnected client')
  const again = await connectClient(node, { timeoutMs: 60000 })
  const page = await again.request('peek.read', {})
  t.alike(page.items.map((i) => i.author), [hex(D.key)], 'a new client peeks at once')
  t.is(sockets.length, 1)
})

// Two fork-0 histories signed by the SAME key: H1 (certified by the
// association) and H2 (certified by another one), both 13 blocks: posts at
// seqs 2..4, 7 likes, one post at the tail (seq 12). The first window
// (0, 1, 2, 5..12) yields exactly one post (seq 12; seq 2 sits below the
// floor), so with limit 1 the first two pages need no more and the second
// window (seqs 4, 3) is requested only by the page that reaches round 1:
// a later read, over a fresh link.
async function twoHistories (t, assoc, other, now) {
  const keyPair = crypto.keyPair()
  const history = (signer, label) => [
    (key) => memberCertRecord(createCert({ member: key }, signer.kp)),
    () => profileRecord({ name: label, bio: '' }),
    ...[2, 3, 4].map((seq) => () => postRecord({ text: label + ' ' + seq, at: iso(now - 10 * HOUR + seq * 1000) })),
    ...Array.from({ length: 7 }, (_, i) => (key) => likeRecord({ to: { author: key, seq: 2 }, on: i % 2 === 0, at: iso(now - HOUR + i * 1000) })),
    () => postRecord({ text: label + ' 12', at: iso(now - 9 * HOUR) })
  ]
  const H1 = await diary(t, history(assoc, 'h1'), keyPair)
  const H2 = await diary(t, history(other, 'h2'), keyPair)
  t.is(hex(H1.key), hex(H2.key), 'the same author key')
  t.is(H1.length, 13)
  t.is(H2.length, 13)
  t.is(H1.fork, 0)
  t.is(H2.fork, 0)
  const G = await diary(t, author(assoc, 'G', [now - 2 * HOUR]))
  return { H1, H2, G }
}

test('regression: a later window served from another signed history of the same key is discarded', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const other = association()
  const now = Date.now()
  const { H1, H2, G } = await twoHistories(t, assoc, other, now)
  // The mechanism: equal states hash equal, the two histories do not.
  t.ok(b4a.equals(await H1.treeHash(), await H1.treeHash(H1.length)), 'the same state hashes the same')
  t.absent(b4a.equals(await H1.treeHash(), await H2.treeHash()), 'the histories differ in their roots')

  // H1 on the first link, H2 on every later one.
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [G, H1], coresOf: (i) => (i === 0 ? [G, H1] : [G, H2]) })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const pages = await allPages(web, 1)
  t.is(seeder.connections, 2, 'the second window ran over a fresh link')
  const items = pages.flatMap((p) => p.items)
  t.absent(items.some((i) => i.text.startsWith('h2')), 'no post of the other history is ever returned')
  t.alike(items.map((i) => [i.author, i.seq, i.text, i.round]), [
    [hex(G.key), 2, 'G 1', 0],
    [hex(H1.key), 12, 'h1 12', 0]
  ], 'only what the verified first window held')
  t.alike(pages.map((p) => p.incomplete), [false, false, true], 'the page whose window was discarded is incomplete')
  t.alike(internal, [])
})

test('regression: an honest seeder still extends the window on a later link (equal length and roots accepted)', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const other = association()
  const now = Date.now()
  const { H1, G } = await twoHistories(t, assoc, other, now)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [G, H1] })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const pages = await allPages(web, 1)
  t.is(seeder.connections, 2, 'the second window ran over a fresh link')
  const items = pages.flatMap((p) => p.items)
  t.alike(items.map((i) => [i.author, i.seq, i.text, i.round]), [
    [hex(G.key), 2, 'G 1', 0],
    [hex(H1.key), 12, 'h1 12', 0],
    [hex(H1.key), 4, 'h1 4', 1],
    [hex(H1.key), 3, 'h1 3', 2]
  ], 'the older posts arrived through the second window, accepted')
  t.alike(pages.map((p) => p.items.length), [1, 1, 1, 1, 0])
  for (const p of pages) t.is(p.incomplete, false, 'every page is complete')
  t.alike(internal, [])
})

// cert, profile, a post, then one raw block over MAX_BLOCK_BYTES (appended
// by the author outside the record builders, which refuse it).
function oversizedAuthor (assoc, name, at) {
  return [
    ...author(assoc, name, [at]),
    () => ({ type: 'post', text: 'x'.repeat(20000), at: iso(at + 1), replyTo: null })
  ]
}

test('regression: an oversized block ends its diary after that block and the budget bounds the bytes received', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()

  // Mixed: the oversized diaries are skipped after their oversized block,
  // the healthy ones are shown.
  const uploads = new Map() // key -> [index]
  const cores = []
  for (let i = 0; i < 6; i++) {
    const core = await diary(t, oversizedAuthor(assoc, 'O' + i, now - (i + 1) * 1000))
    core.on('upload', (index) => uploads.get(hex(core.key)).push(index))
    uploads.set(hex(core.key), [])
    cores.push(core)
  }
  const healthy = []
  for (let i = 0; i < 4; i++) healthy.push(await diary(t, author(assoc, 'H' + i, [now - (i + 10) * 1000])))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [...cores, ...healthy] })
  // One block in flight, so what the seeder served shows where the diary
  // stopped. With 3 in flight blocks 2 and 1 may already be on their way
  // and are dropped unused: the window pipeline test checks that.
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { windowInflight: 1 } })
  const page = await web.request('peek.read', {})
  t.alike(page.items.map((i) => i.author), healthy.map((c) => hex(c.key)), 'only the healthy diaries')
  t.is(page.diaries, 10)
  t.is(page.skipped, 6)
  t.is(page.incomplete, true)
  for (const [, served] of uploads) {
    t.ok(served.includes(0) && served.includes(3), 'block 0 and the oversized tail block were requested')
    t.absent(served.includes(1) || served.includes(2), 'nothing after the oversized block')
  }
  t.alike(internal, [])

  // Bounded: with a small budget the bytes received stay within
  // pageMaxBytes + parallel * (one block).
  let received = 0
  let largestBlock = 0
  const many = []
  for (let i = 0; i < 30; i++) {
    const core = await diary(t, oversizedAuthor(assoc, 'B' + i, now - (i + 1) * 1000))
    core.on('upload', (index, byteLength) => {
      received += byteLength
      largestBlock = Math.max(largestBlock, byteLength)
    })
    many.push(core)
  }
  const pageMaxBytes = 30000
  const parallel = 4
  const seeder2 = await fakeSeeder(t, { signer: assoc.kp, cores: many })
  const node2 = await webNode(t, assoc, seeder2.url, { peek: { pageMaxBytes, parallel } })
  const cut = await node2.web.request('peek.read', {})
  t.is(cut.incomplete, true)
  t.comment('bytes served ' + received + ', largest block ' + largestBlock)
  t.ok(largestBlock > 16384, 'the oversized block was served')
  t.ok(received <= pageMaxBytes + parallel * largestBlock, 'at most one block in flight per worker past the budget')
  t.ok(received < 30 * 2 * largestBlock, 'far from every diary')
  t.alike(node2.internal, [])
})

test('regression: a detach while a read awaits the storage frees the slot for a new client at once', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const D = await diary(t, author(assoc, 'D', [Date.now() - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [D] })
  const base = memoryNodeStorage()
  // Every key-value read takes 300 ms: the read sits in readFollows.
  const storage = new Proxy(base, {
    get (target, prop) {
      if (prop === 'readJson') {
        return async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 300))
          return target.readJson(...args)
        }
      }
      const v = target[prop]
      return typeof v === 'function' ? v.bind(target) : v
    }
  })
  const { node, web, sockets } = await webNode(t, assoc, seeder.url, { storage })
  const pending = errorOf(web.request('peek.read', {}))
  await new Promise((resolve) => setImmediate(resolve))
  web.port.close()
  const again = await connectClient(node, { timeoutMs: 60000 })
  const started = Date.now()
  const page = await again.request('peek.read', {})
  t.alike(page.items.map((i) => i.author), [hex(D.key)], 'the new client\'s read ran at once')
  t.ok(Date.now() - started < 5000)
  t.ok(await pending, 'the detached client\'s read ended with an error')
  t.is(sockets.length, 1, 'only the new client opened a link')
})

test('regression: an idle snapshot expires and only an after-less read rebuilds it', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const peeker = createPeeker({
    ownKey: async () => '00'.repeat(32),
    storage: memoryNodeStorage(),
    association: assoc.hex,
    seederUrl: seeder.url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    },
    limits: { snapshotTtlMs: 300 }
  })
  t.teardown(() => peeker.close(), { force: true })
  const first = await peeker.read({ limit: 1 })
  t.alike(first.items.map((i) => i.author), [hex(A.key)])
  t.ok(first.next !== null)
  t.is(peeker.hasSnapshot(), true, 'retained right after the read')
  t.is(seeder.connections, 1)
  const second = await peeker.read({ limit: 1, after: first.next })
  t.alike(second.items.map((i) => i.author), [hex(B.key)], 'a continuation within the TTL keeps the snapshot order')
  t.is(second.incomplete, false)
  t.is(seeder.connections, 1, 'cached continuation opens no link')
  await new Promise((resolve) => setTimeout(resolve, 700))
  t.is(peeker.hasSnapshot(), false, 'released by the timer with no further read')
  const err = await errorOf(peeker.read({ limit: 1, after: first.next }))
  t.is(err && err.code, 'USAGE')
  t.is(err && err.message, 'A lista expirou; atualize para continuar.')
  t.is(seeder.connections, 1, 'expired continuation opens no link')
  t.is(peeker.hasSnapshot(), false, 'expired continuation does not rebuild')
  const fresh = await peeker.read({ limit: 1 })
  t.alike(fresh.items.map((i) => i.author), [hex(A.key)], 'an after-less read restarts at the newest item')
  t.is(fresh.incomplete, false)
  t.is(seeder.connections, 2, 'fresh read rebuilds over a new link')
  t.is(peeker.hasSnapshot(), true)
  peeker.close()
  t.is(peeker.hasSnapshot(), false, 'close drops it')
})

test('regression: a failed refresh keeps the snapshot a continuation still pages', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const peeker = createPeeker({
    ownKey: async () => '00'.repeat(32),
    storage: memoryNodeStorage(),
    association: assoc.hex,
    seederUrl: seeder.url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    }
  })
  t.teardown(() => peeker.close(), { force: true })
  const first = await peeker.read({ limit: 1 })
  t.alike(first.items.map((i) => i.author), [hex(A.key)])
  t.ok(first.next !== null, 'the first page keeps a cursor')
  t.is(seeder.connections, 1)
  // Stopped seeder: the after-less refresh fails at connect.
  await seeder.close()
  const err = await errorOf(peeker.read({ limit: 1 }))
  t.is(err && err.message, NO_SEEDER)
  t.is(peeker.hasSnapshot(), true, 'a failed refresh leaves the snapshot')
  const second = await peeker.read({ limit: 1, after: first.next })
  t.alike(second.items.map((i) => i.author), [hex(B.key)], 'the continuation still returns the following item')
  t.is(second.incomplete, false)
  t.is(seeder.connections, 1, 'the continuation needed no link')
})

test('regression: missing or expired snapshots reach the RPC caller as USAGE without opening a link', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A, B] })
  const { web, sockets, internal } = await webNode(t, assoc, seeder.url, { peek: { snapshotTtlMs: 300 } })
  const first = await web.request('peek.read', { limit: 1 })
  t.ok(first.next !== null)
  const other = await webNode(t, assoc, seeder.url)
  const missing = await errorOf(other.web.request('peek.read', { limit: 1, after: first.next }))
  t.is(missing && missing.code, 'USAGE')
  t.is(missing && missing.message, 'A lista expirou; atualize para continuar.')
  t.is(other.sockets.length, 0, 'a new session cannot resume another snapshot')
  t.alike(other.internal, [])
  await new Promise((resolve) => setTimeout(resolve, 700))
  const err = await errorOf(web.request('peek.read', { limit: 1, after: first.next }))
  t.is(err && err.code, 'USAGE')
  t.is(err && err.message, 'A lista expirou; atualize para continuar.')
  t.is(seeder.connections, 1)
  t.is(sockets.length, 1, 'refused before opening any WebSocket')
  t.alike(internal, [])
})

test('regression: node.close() during a read awaiting the storage waits for it; no internal error, no access after close', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const D = await diary(t, author(assoc, 'D', [Date.now() - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [D] })
  const base = memoryNodeStorage()
  // Every key-value read takes 300 ms (the read sits in readFollows), and
  // every storage call made after close() resolved is counted.
  let closedAt = null
  let afterClose = 0
  const storage = new Proxy(base, {
    get (target, prop) {
      const v = target[prop]
      if (typeof v !== 'function') return v
      return (...args) => {
        if (closedAt !== null) afterClose++
        if (prop === 'readJson') {
          return new Promise((resolve) => setTimeout(resolve, 300)).then(() => target.readJson(...args))
        }
        return v.apply(target, args)
      }
    }
  })
  const { node, web, internal } = await webNode(t, assoc, seeder.url, { storage })
  let settled = false
  const pending = errorOf(web.request('peek.read', {}))
  pending.then(() => { settled = true })
  await new Promise((resolve) => setImmediate(resolve))
  await node.close()
  closedAt = Date.now()
  t.is(settled, true, 'close resolved only after the read settled')
  t.ok(await pending, 'the read ended with an error')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.is(afterClose, 0, 'no storage access after close resolved')
  t.alike(internal, [], 'no internal error reported')
})

test('regression: a get cut by the page deadline is no verdict: the delayed diary shows on a continuation page of the same snapshot', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 1000]))
  const B = await diary(t, author(assoc, 'B', [now - 2000]))
  // On the first link B is served only after 2.5 s: longer than the page
  // deadline (1.5 s), shorter than the fetch timeout (10 s).
  const seeder = await fakeSeeder(t, {
    signer: assoc.kp,
    cores: [A, B],
    delayOf: (core, index) => (core === B && index === 0 ? 2500 : 0)
  })
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { pageTimeoutMs: 1500, fetchTimeoutMs: 10000 } })
  const started = Date.now()
  const first = await web.request('peek.read', { limit: 1 })
  t.ok(Date.now() - started < 3000, 'the first page ended at its deadline')
  t.alike(first.items.map((i) => i.author), [hex(A.key)])
  t.is(first.incomplete, true)
  t.ok(first.next !== null, 'the cut page keeps a cursor')
  t.is(first.diaries, 2)
  const second = await web.request('peek.read', { limit: 1, after: first.next })
  t.alike(second.items.map((i) => i.author), [hex(B.key)], 'the delayed diary was retried on the same snapshot')
  t.is(second.incomplete, false)
  t.is(second.skipped, 0, 'B was never marked unavailable')
  t.is(seeder.connections, 2, 'the continuation fetched over a fresh link')
  t.alike(internal, [])
})

test('the own diary never shows in the own Espiadinha, but another member sees it', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const keyPair = crypto.keyPair()
  const other = await diary(t, author(assoc, 'Outro', [now - 4 * HOUR]))
  const mine = await diary(t, [
    ...author(assoc, 'Eu', [now - 3 * HOUR]),
    (key) => postRecord({ text: 'Eu responde', at: iso(now - 2 * HOUR), replyTo: { author: key, seq: 2 } }),
    () => repostRecord({ to: { author: hex(other.key), seq: 2 }, on: true, at: iso(now - HOUR) })
  ], keyPair)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [mine, other] })
  const { web, internal, key } = await webNode(t, assoc, seeder.url, { keyPair })
  t.is(key, hex(mine.key), 'the member is the author of `mine`')
  const page = await web.request('peek.read', {})
  t.alike(internal, [])
  t.is(page.diaries, 1)
  t.absent(page.items.some((i) => i.author === key))
  t.alike(page.items.map((i) => [i.author, i.text]), [[hex(other.key), 'Outro 1']])

  const viewer = await webNode(t, assoc, seeder.url)
  const page2 = await viewer.web.request('peek.read', {})
  t.is(page2.diaries, 2)
  t.alike(page2.items.filter((i) => i.author === hex(mine.key)).map((i) => [i.kind, i.text, i.round]), [['repost', null, 0], ['post', 'Eu responde', 1], ['post', 'Eu 1', 2]])
  t.ok(page2.items.some((i) => i.author === hex(other.key) && i.text === 'Outro 1' && i.round === 0))
  t.alike(viewer.internal, [])
})

test('only the own diary advertised: an empty Espiadinha', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const keyPair = crypto.keyPair()
  const mine = await diary(t, author(assoc, 'Eu', [Date.now() - HOUR]), keyPair)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [mine] })
  const { web, internal } = await webNode(t, assoc, seeder.url, { keyPair })
  const page = await web.request('peek.read', {})
  t.alike(page, { items: [], next: null, diaries: 0, skipped: 0, incomplete: false })
  t.alike(internal, [])
})

// The anonymous peek link must request the own diary like any other
// candidate: a link that skipped it would leave exactly follows + own key
// unopened, the inventory the member announces on the identified sync link.
test('regression: the own diary is still requested over the peek link as cover', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const keyPair = crypto.keyPair()
  const mine = await diary(t, author(assoc, 'Eu', [now - HOUR]), keyPair)
  const other = await diary(t, author(assoc, 'Outro', [now - 2 * HOUR]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [mine, other] })
  const { web, internal, key } = await webNode(t, assoc, seeder.url, { keyPair })
  const page = await web.request('peek.read', {})
  t.alike(internal, [])
  t.is(page.diaries, 1)
  t.alike(page.items.map((i) => i.author), [hex(other.key)])
  // Blocks a sync link (one that announced) served never count.
  const peekBlocks = (k) => seeder.uploads.filter((u) => u.key === k && u.connection !== undefined && !seeder.announced.has(u.connection))
  t.ok(peekBlocks(hex(other.key)).some((u) => u.seq === 0), 'another diary is requested over the peek link')
  t.ok(peekBlocks(key).some((u) => u.seq === 0), 'the own diary block 0 is requested over the peek link')
  t.ok(peekBlocks(key).length > 1, 'and its tail window too, like any candidate')
})

// ---- privacy: never the sync link (docs/rpc.md 5.22) ----

// Resolves once the run's seeder link verified (its `peer seeder` line).
function seederVerified (web, runId) {
  return until(() => web.events.some((e) => e.name === 'sync.event' && e.data.runId === runId && e.data.line.startsWith('peer seeder')), { name: 'seeder verified', timeoutMs: 30000 })
}

test('with a live continuous run, peek.read still opens its own short socket and never touches the sync link', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const B = await diary(t, author(assoc, 'B', [now - 1000]))
  const C = await diary(t, author(assoc, 'C', [now - 2000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [B, C] })
  const { web, sockets, internal } = await webNode(t, assoc, seeder.url, { certify: true })
  const { runId } = await web.request('sync.start', { once: false })
  await seederVerified(web, runId)
  t.is(sockets.length, 1, 'the sync link only')
  const syncSocket = sockets[0]
  const before = web.events.length
  const reading = web.request('peek.read', {})
  await until(() => sockets.length === 2, { name: 'the page dialled its own socket' })
  t.not(sockets[1], syncSocket, 'a socket of its own, beside the sync one')
  const page = await reading
  t.alike(page.items.map((i) => i.author), [hex(B.key), hex(C.key)], 'the page is served')
  t.alike({ next: page.next, diaries: page.diaries, skipped: page.skipped, incomplete: page.incomplete }, { next: null, diaries: 2, skipped: 0, incomplete: false })
  await until(() => sockets[1].readyState === WebSocket.CLOSED, { name: 'the page socket closed after the page' })
  t.is(sockets.length, 2, 'one extra socket for the page, no more')
  t.is(syncSocket.readyState, WebSocket.OPEN, 'the sync socket is still open')
  t.alike(web.events.slice(before).filter((e) => e.name === 'sync.stopped'), [], 'no sync.stopped')
  t.alike(await web.request('sync.status', {}), { state: 'running', runId, once: false })
  await web.request('sync.stop', {})
  t.alike(internal, [])
})

test('avatar: a retained compat pair reaches every page while an unseen pair preserves the block 2 name', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const avatar = { core: 'dd'.repeat(32), mime: 'image/jpeg', start: 1, blocks: 1, bytes: 10, sha256: 'ee'.repeat(32), width: 512, height: 512 }
  const pair = profileRecords({ name: 'New name', avatar })
  const retained = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    ...pair.map((record) => () => record),
    ...Array.from({ length: 3 }, () => () => postRecord({ text: 'oi' }))
  ])
  const outside = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => postRecord({ text: 'old' }),
    () => profileRecord({ name: 'Block 2', bio: '' }),
    ...pair.map((record) => () => record),
    ...Array.from({ length: 15 }, () => () => postRecord({ text: 'oi' }))
  ])
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [retained, outside] })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const items = []
  let after
  do {
    const page = await web.request('peek.read', after ? { limit: 2, after } : { limit: 2 })
    t.is(page.incomplete, false)
    items.push(...page.items)
    after = page.next
  } while (after)
  t.is(items.length, 6)
  for (const item of items) {
    const visible = item.author === hex(retained.key)
    t.is(item.name, visible ? 'New name' : 'Block 2')
    t.alike(item.avatar, visible ? avatar : null)
  }
  t.alike(internal, [])
})

test('regression: a head tombstone that times out never lets the profile it deletes show, nor reads as fetched', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const A = await diary(t, [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'Antigo', bio: '' }),
    () => deleteRecord({ seq: 1 }),
    () => postRecord({ text: 'a 1' }),
    () => postRecord({ text: 'a 2' })
  ])
  // The seeder no longer holds the tombstone: its get times out.
  await A.clear(2)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  for (const inflight of [1, 3]) {
    const tr = tracer()
    const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { fetchTimeoutMs: 1000, windowInflight: inflight, trace: tr.trace } })
    const page = await web.request('peek.read', { limit: 5 })
    t.ok(page.items.length >= 1, 'the posts still show')
    for (const item of page.items) t.is(item.name, null, 'the deleted profile never names the diary')
    t.is(page.incomplete, true, 'the unread head block leaves the page incomplete')
    t.absent(tr.events.some((e) => e.type === 'accept' && e.seq === 1), 'the block below the unread tombstone is never used')
    // Serially it is not even asked for; with 3 in flight it may be, and
    // is then dropped.
    if (inflight === 1) t.absent(seeder.uploads.some((u) => u.seq === 1), 'the block below the unread tombstone is never fetched')
    t.alike(internal, [])
  }
})

// ---- the window pipeline (several blocks of one diary in flight) ----

// A trace hook for limits.trace: the events in order, and per diary the
// most gets started and not yet settled at once.
function tracer () {
  const events = []
  const open = new Map()
  const max = new Map()
  return {
    events,
    max,
    trace (ev) {
      events.push(ev)
      if (ev.type === 'get') {
        const n = (open.get(ev.key) || 0) + 1
        open.set(ev.key, n)
        max.set(ev.key, Math.max(max.get(ev.key) || 0, n))
      } else if (ev.type === 'settle') {
        open.set(ev.key, open.get(ev.key) - 1)
      }
    }
  }
}

test('window pipeline: up to 3 gets of one diary in flight, never more (1 with windowInflight 1)', async (t) => {
  t.timeout(60000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', Array.from({ length: 12 }, (_, i) => now - (12 - i) * 1000)))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  for (const [inflight, expected] of [[3, 3], [1, 1]]) {
    const tr = tracer()
    const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { windowInflight: inflight, trace: tr.trace } })
    const page = await web.request('peek.read', {})
    t.is(page.items.length, 3, 'the three newest posts')
    t.is(page.incomplete, false)
    t.is(tr.max.get(hex(A.key)), expected, 'at most ' + expected + ' in flight, and that many reached')
    const gets = tr.events.filter((e) => e.type === 'get').map((e) => e.seq)
    t.is(gets[0], 0, 'block 0 first')
    const settled0 = tr.events.findIndex((e) => e.type === 'settle' && e.seq === 0)
    t.is(tr.events.findIndex((e) => e.type === 'get' && e.seq !== 0) > settled0, true, 'no other block before block 0 arrived')
    t.alike(internal, [])
  }
})

// cert, profile, t1 (2), t2 (3), a tombstone of 3 (4), t3 (5).
function tombstoneAuthor (assoc, at) {
  return [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'T', bio: '' }),
    () => postRecord({ text: 't1', at: iso(at - 3000) }),
    () => postRecord({ text: 't2', at: iso(at - 2000) }),
    () => deleteRecord({ seq: 3 }),
    () => postRecord({ text: 't3', at: iso(at - 1000) })
  ]
}

test('window pipeline: pages identical with windowInflight 1 and 3 (tombstone above its target, tail hole, oversized block)', async (t) => {
  t.timeout(120000)
  const assoc = association()
  const now = Date.now()
  const T = await diary(t, tombstoneAuthor(assoc, now))
  // A tail hole: the seeder no longer holds the newest block.
  const H = await diary(t, author(assoc, 'H', [now - 9000, now - 8000, now - 7000, now - 6000]))
  await H.clear(H.length - 1)
  const O = await diary(t, oversizedAuthor(assoc, 'O', now - 5000))
  const G = await diary(t, author(assoc, 'G', [now - 4000, now - 500]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [T, H, O, G] })
  const runs = {}
  for (const inflight of [1, 3]) {
    const tr = tracer()
    const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { windowInflight: inflight, fetchTimeoutMs: 1000, trace: tr.trace } })
    const pages = await allPages(web, 2)
    runs[inflight] = { pages, tr }
    t.alike(internal, [])
  }
  const view = (pages) => pages.map((p) => ({
    items: p.items.map((i) => [i.author, i.seq, i.text, i.round]),
    next: p.next,
    diaries: p.diaries,
    skipped: p.skipped,
    incomplete: p.incomplete
  }))
  t.alike(view(runs[3].pages), view(runs[1].pages), 'the same pages')
  const texts = runs[3].pages.flatMap((p) => p.items.map((i) => i.text))
  t.absent(texts.includes('t2'), 'the deleted post never shows')
  t.ok(texts.includes('t3') && texts.includes('t1'), 'the live posts of T show')
  t.absent(texts.some((x) => x.startsWith('H ')), 'nothing below the hole')

  const tKey = hex(T.key)
  const accepted = (tr, key) => tr.events.filter((e) => e.type === 'accept' && e.key === key).map((e) => e.seq)
  const asked = (tr, key) => tr.events.filter((e) => e.type === 'get' && e.key === key).map((e) => e.seq)
  t.absent(asked(runs[1].tr, tKey).includes(3), 'serially the deleted block is never asked for')
  t.ok(asked(runs[3].tr, tKey).includes(3), 'with 3 in flight it was already asked for')
  t.absent(accepted(runs[3].tr, tKey).includes(3), 'and its result is ignored')

  // The blocks below the hole that arrived are charged, then dropped.
  const hKey = hex(H.key)
  const tr3 = runs[3].tr
  const charged = tr3.events.filter((e) => e.type === 'charge' && e.key === hKey && e.seq > 0).map((e) => e.seq)
  t.ok(charged.length >= 1, 'a block in flight below the hole arrived and was charged')
  t.alike(accepted(tr3, hKey).filter((s) => s > 0), [], 'none of them is used')
  for (const ev of tr3.events.filter((e) => e.type === 'settle' && e.bytes !== null && e.seq > 0 && e.key === hKey)) {
    t.ok(charged.includes(ev.seq), 'every arrival charged (seq ' + ev.seq + ')')
  }
})

test('window pipeline: after the budget cut no get starts', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const cores = []
  for (let i = 0; i < 30; i++) cores.push(await diary(t, author(assoc, 'B' + i, [now - (i + 3) * 1000, now - (i + 2) * 1000, now - (i + 1) * 1000])))
  const pageMaxBytes = 8000
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores })
  const tr = tracer()
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { pageMaxBytes, parallel: 4, trace: tr.trace } })
  const page = await web.request('peek.read', {})
  t.is(page.incomplete, true, 'the budget cut the page')
  const cutAt = tr.events.findIndex((e) => e.type === 'charge' && e.budget >= pageMaxBytes)
  t.ok(cutAt >= 0, 'the budget was reached')
  t.absent(tr.events.slice(cutAt + 1).some((e) => e.type === 'get'), 'no get after the cut')
  t.is(Math.max(...tr.max.values()), 1, 'this close to the budget no second get of a window goes out')
  t.alike(internal, [])
})

test('slow-read line: one local line with the phase times when a page is slow, none when fast', async (t) => {
  t.timeout(60000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', [now - 2000, now - 1000]))
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  let fake = 0
  const slow = await webNode(t, assoc, seeder.url, { peek: { now: () => (fake += 400) } })
  await slow.web.request('peek.read', {})
  const lines = warningsOf(slow.web).filter((l) => l.startsWith('espiadinha:'))
  t.is(lines.length, 1, 'one line for the page')
  t.ok(/^espiadinha: conexão \d+ ms, inventário \d+ ms, blocos \d+ ms, total \d+ ms$/.test(lines[0]), lines[0])
  t.absent(/[0-9a-f]{64}/.test(lines[0]), 'no key in the line')
  t.absent(lines[0].includes('\u2014'), 'no em dash')
  t.alike(slow.internal, [])

  const fast = await webNode(t, assoc, seeder.url, { peek: { now: () => 0 } })
  await fast.web.request('peek.read', {})
  t.alike(warningsOf(fast.web).filter((l) => l.startsWith('espiadinha:')), [], 'no line for a fast page')
})

test('regression: a tombstone consumed while its cleared target is in flight costs no fetch timeout', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, tombstoneAuthor(assoc, now))
  // The seeder cleared the deleted block 3: its get would only time out.
  await A.clear(3)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const fetchTimeoutMs = 8000
  const tr = tracer()
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { fetchTimeoutMs, windowInflight: 3, trace: tr.trace } })
  const started = Date.now()
  const page = await web.request('peek.read', {})
  const elapsed = Date.now() - started
  t.ok(tr.events.some((e) => e.type === 'get' && e.seq === 3), 'block 3 was in flight when its tombstone was consumed')
  t.ok(elapsed < fetchTimeoutMs / 2, 'the page did not wait for the cleared block (' + elapsed + ' ms)')
  t.alike(page.items.map((i) => i.text).sort(), ['t1', 't3'], 'the live posts show, the deleted one does not')
  t.is(page.incomplete, false)
  t.is(page.skipped, 0)
  t.alike(internal, [])
})

test('regression: alternating tombstones and cleared targets never exceed windowInflight gets and cost no fetch timeout', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  // 2 p2, 3 p3, then x4, delete 4, x6, delete 6, x8, delete 8, x10, delete 10.
  const records = [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name: 'Z', bio: '' }),
    () => postRecord({ text: 'p2', at: iso(now - 20000) }),
    () => postRecord({ text: 'p3', at: iso(now - 19000) })
  ]
  for (const seq of [4, 6, 8, 10]) {
    records.push(() => postRecord({ text: 'x' + seq, at: iso(now - 10000 + seq * 100) }))
    records.push(() => deleteRecord({ seq }))
  }
  const A = await diary(t, records)
  t.is(A.length, 12)
  for (const seq of [4, 6, 8, 10]) await A.clear(seq)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const fetchTimeoutMs = 8000
  const tr = tracer()
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { fetchTimeoutMs, windowInflight: 3, trace: tr.trace } })
  const started = Date.now()
  const page = await web.request('peek.read', {})
  const elapsed = Date.now() - started
  const key = hex(A.key)
  t.ok(tr.max.get(key) <= 3, 'never more than windowInflight gets outstanding (max ' + tr.max.get(key) + ')')
  const asked = tr.events.filter((e) => e.type === 'get' && e.key === key).map((e) => e.seq)
  const cancelled = [4, 6, 8, 10].filter((seq) => asked.includes(seq))
  t.ok(cancelled.length >= 2, 'cleared targets were in flight when their tombstones were read (' + cancelled + ')')
  for (const seq of cancelled) {
    t.ok(tr.events.some((e) => e.type === 'settle' && e.key === key && e.seq === seq && e.bytes === null), 'the get of ' + seq + ' was cancelled and settled')
  }
  t.ok(elapsed < fetchTimeoutMs / 2, 'no fetch-timeout stall (' + elapsed + ' ms)')
  t.alike(page.items.map((i) => i.text).sort(), ['p2', 'p3'], 'only the live posts')
  t.is(page.incomplete, false)
  t.alike(internal, [])
})

test('regression: an abort cancels every window get in flight at once, none waits for its fetch timeout', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const A = await diary(t, author(assoc, 'A', Array.from({ length: 10 }, (_, i) => now - (10 - i) * 1000)))
  t.is(A.length, 12)
  // The seeder serves block 0 and the head, never the tail.
  for (let seq = 3; seq < A.length; seq++) await A.clear(seq)
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [A] })
  const fetchTimeoutMs = 8000
  const tr = tracer()
  const peeker = createPeeker({
    ownKey: async () => '00'.repeat(32),
    storage: memoryNodeStorage(),
    association: assoc.hex,
    seederUrl: seeder.url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    },
    limits: { fetchTimeoutMs, windowInflight: 3, trace: tr.trace }
  })
  t.teardown(() => peeker.close(), { force: true })
  const key = hex(A.key)
  const outstanding = () => {
    const open = new Set()
    for (const e of tr.events) {
      if (e.key !== key || e.seq === 0) continue
      if (e.type === 'get') open.add(e.seq)
      else if (e.type === 'settle') open.delete(e.seq)
    }
    return open
  }
  const reading = peeker.read({ limit: 5 }).then(() => null, (err) => err)
  await until(() => outstanding().size === 3, { timeoutMs: 15000, name: '3 window gets in flight' })
  const abortedAt = Date.now()
  peeker.abort()
  await until(() => outstanding().size === 0, { timeoutMs: fetchTimeoutMs * 2, name: 'every get settled' })
  const settledIn = Date.now() - abortedAt
  t.ok(settledIn < fetchTimeoutMs / 4, 'every pending get settled promptly (' + settledIn + ' ms)')
  const closed = tr.events.filter((e) => e.type === 'closed' && e.key === key)
  t.ok(closed.some((e) => e.cancelled >= 1), 'the window closed its gets\' sessions before its core')
  const err = await reading
  t.is(err && err.message, 'sem conexão com o semeador', 'the aborted read ended')
})

// ---- bytes in flight (#459) ----

// cert, profile, a post, two oversized posts, then a tombstone of each: the
// window reads the tombstones first, so a get of an oversized block already
// in flight is cancelled and its block, if it arrived, never charged.
function buriedOversizedAuthor (assoc, name, at, size) {
  return [
    (key) => memberCertRecord(createCert({ member: key }, assoc.kp)),
    () => profileRecord({ name, bio: '' }),
    () => postRecord({ text: name, at: iso(at) }),
    () => ({ type: 'post', text: 'x'.repeat(size), at: iso(at + 1), replyTo: null }),
    () => ({ type: 'post', text: 'y'.repeat(size), at: iso(at + 2), replyTo: null }),
    () => deleteRecord({ seq: 3 }),
    () => deleteRecord({ seq: 4 })
  ]
}

async function buriedSeeder (t, assoc, count, size) {
  const now = Date.now()
  const served = { bytes: 0 }
  const cores = []
  for (let i = 0; i < count; i++) {
    const core = await diary(t, buriedOversizedAuthor(assoc, 'Z' + i, now - (i + 1) * 1000, size))
    core.on('upload', (index, byteLength) => { served.bytes += byteLength })
    cores.push(core)
  }
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores })
  return { seeder, served }
}

test('regression: bytes the seeder sends past the wire bound cut the page like the budget', async (t) => {
  t.timeout(120000)
  const assoc = association()
  const size = 100000
  const { seeder, served } = await buriedSeeder(t, assoc, 30, size)
  // A budget roomy enough for pipelined gets, whose cancelled blocks are
  // never charged; only the wire bound sees them.
  const wireMaxBytes = 500000
  const parallel = 2
  const { web, internal } = await webNode(t, assoc, seeder.url, { peek: { pageMaxBytes: 8 * 1048576, parallel, wireMaxBytes } })
  const page = await web.request('peek.read', {})
  t.comment('bytes served ' + served.bytes)
  t.is(page.incomplete, true, 'the wire bound cut the page')
  t.ok(served.bytes <= 2 * wireMaxBytes + 3 * parallel * size, 'about the wire bound plus what was already in flight')
  t.alike(internal, [])
})

test('peek.read with thumbs: true returns the verified previews aligned with media; without it, none; an old post has none', async (t) => {
  t.timeout(90000)
  const assoc = association()
  const now = Date.now()
  const full = (start) => ({ core: 'ab'.repeat(32), mime: 'image/jpeg', start, blocks: 1, bytes: 900, sha256: 'cd'.repeat(32), width: 640, height: 480 })
  const small = (start) => ({ ...full(start), bytes: 300, width: 64, height: 48 })
  const withThumbs = await diary(t, [
    ...author(assoc, 'Ana', []),
    () => postRecord({ text: 'com previas', media: [full(1), full(2)], at: iso(now - 2 * HOUR) }),
    () => postThumbsRecord({ seq: 2, thumbs: [null, small(3)], at: iso(now - 2 * HOUR) }),
    () => postAltRecord({ seq: 2, alt: [null, 'Uma árvore'], gap: 1 })
  ])
  const old = await diary(t, [
    ...author(assoc, 'Bia', []),
    () => postRecord({ text: 'antigo', media: [full(4)], at: iso(now - 3 * HOUR) })
  ])
  const seeder = await fakeSeeder(t, { signer: assoc.kp, cores: [withThumbs, old] })
  const { web, internal } = await webNode(t, assoc, seeder.url)
  const plain = await web.request('peek.read', {})
  t.ok(plain.items.length >= 2 && plain.items.every((i) => !('thumbs' in i)), 'without the opt-in no item has thumbs')
  const page = await web.request('peek.read', { thumbs: true, alt: true })
  t.alike(page.items.map((i) => [i.author, i.seq]), plain.items.map((i) => [i.author, i.seq]), 'same rows and order')
  const ana = page.items.find((i) => i.author === hex(withThumbs.key))
  const bia = page.items.find((i) => i.author === hex(old.key))
  t.alike(ana.alt, [null, 'Uma árvore'], 'the descriptions beside the item')
  t.ok(plain.items.every((i) => !('alt' in i)), 'descriptions require opt-in')
  t.absent('alt' in bia, 'no companion, no descriptions')
  t.alike(ana.thumbs, [null, small(3)], 'the verified companion, aligned with media')
  t.absent('thumbs' in bia, 'an old post has none')
  t.alike(internal, [])
})

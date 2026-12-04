// Media cores at the seeder (packages/core/lib/seeder.js header): a core K
// is kept only while an admitted diary D wants it (its latest MAX_MEDIA_CORES
// media-core records, plus at most MAX_MEDIA_KEPT older declared cores a
// live record of D still shows) AND K's block 0 is a media header naming D.
// Every stored core is listed in admitted.json (`media`), purged like a
// diary, and media keys never travel on the admission channel.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const Corestore = require('corestore')
const { discoveryKey, keyPair: signingKeyPair } = require('hypercore-crypto')
const { testnet, until, localSwarmOptions } = require('./helpers/net')
const { tmpDir } = require('./helpers/tmp')
const { Seeder } = require('../lib/seeder')
const { createCert, createSeederCert, createModeratorCert, generateAssociationKeyPair } = require('../lib/cert')
const { createSnapshot, createHiddenList } = require('../lib/blocklist')
const { attachBlocklist } = require('../lib/blocklist-net')
const { createSwarm, joinAndFlush, topicFor, attachAdmission } = require('../lib/net')
const { memberCertRecord, postRecord, postThumbsRecord, profileRecord, deleteRecord, mediaCoreRecord, MEDIA_BLOCK_BYTES, MAX_MEDIA_CORES } = require('../lib/records')
const { mediaHeader, MAX_MEDIA_BOUND } = require('../lib/media')
const { openMediaReplica } = require('../lib/store')
const { coreCharge, STORAGE_BLOCK_OVERHEAD } = require('../lib/storage-budget')

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function makeAssociation () {
  const kp = generateAssociationKeyPair()
  return { kp, hex: hex(kp.publicKey) }
}

function validCert (assoc, key) {
  return createCert({ member: key }, assoc.kp)
}

function readFile (dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'admitted.json'), 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return { v: 1, admitted: {} }
    throw err
  }
}

function readMedia (dataDir) {
  return readFile(dataDir).media || {}
}

function prepareSeederDir (t, assoc) {
  const dataDir = tmpDir(t, 'varanda-seed-')
  Seeder.ensureConfig(dataDir, assoc.hex)
  const { publicKey } = Seeder.createKey(dataDir)
  const certFile = path.join(tmpDir(t, 'varanda-sc-'), 'seeder-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(createSeederCert({ seeder: publicKey }, assoc.kp)))
  Seeder.addCert(dataDir, certFile, assoc.hex)
  return { dataDir, publicKey }
}

function newSeeder (t, bootstrap, dataDir, opts = {}) {
  const events = []
  const { onlog, ...rest } = opts
  const seeder = new Seeder({
    dataDir,
    ...localSwarmOptions(bootstrap),
    log: (e) => {
      events.push(e)
      if (process.env.VARANDA_TEST_LOG) console.error('# seeder', JSON.stringify(e))
      if (onlog) onlog(e)
    },
    ...rest
  })
  t.teardown(() => seeder.close(), { force: true })
  return { seeder, events }
}

async function startSeeder (t, bootstrap, dataDir, opts) {
  const s = newSeeder(t, bootstrap, dataDir, opts)
  s.ready = await s.seeder.start()
  return s
}

// Raw media blocks of `blocks` x MEDIA_BLOCK_BYTES, the last one shorter.
function mediaBlocks (blocks, seed) {
  const out = []
  for (let i = 0; i < blocks; i++) {
    const len = i === blocks - 1 ? 1000 : MEDIA_BLOCK_BYTES
    out.push(b4a.alloc(len, (seed + i) % 251))
  }
  return out
}

// A member on the swarm: its diary (certificate + one post + whatever
// `declare` appends, given the diary key and the media cores) and `cores`
// media cores (raw Hypercores whose block 0 is a header naming `headerFor`,
// default the own diary) plus `blocks` raw blocks each. Its store replicates
// every core to every connection, as a real member's does.
async function member (t, bootstrap, assoc, { cores = 1, blocks = 2, headerFor = null, header = null, declare = null, blocklist = null, joinPeer = null } = {}) {
  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  t.teardown(() => store.close(), { force: true })
  const diary = store.get({ name: 'diary', valueEncoding: 'json' })
  await diary.ready()
  const key = hex(diary.key)
  const media = []
  for (let i = 0; i < cores; i++) {
    const core = store.get({ name: 'media-' + i })
    await core.ready()
    const h = header ? header(key) : mediaHeader({ diary: headerFor || key })
    await core.append(b4a.from(JSON.stringify(h)))
    for (const block of mediaBlocks(blocks, i * 7)) await core.append(block)
    media.push(core)
  }
  await diary.append(memberCertRecord(validCert(assoc, key)))
  await diary.append(postRecord({ text: 'oi' }))
  const records = declare ? declare(key, media.map((c) => hex(c.key))) : media.map((c) => mediaCoreRecord({ key: hex(c.key) }))
  for (const r of records) await diary.append(r)

  const swarm = createSwarm(localSwarmOptions(bootstrap))
  t.teardown(() => swarm.destroy(), { force: true })
  const messages = []
  const peers = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    if (blocklist) {
      attachBlocklist(socket, {
        current: () => blocklist.snapshot,
        offer: async () => ({ adopted: false, reason: 'same', added: new Set(), removed: new Set(), revokedAdded: new Set(), revokedRemoved: new Set() })
      })
    }
    peers.push(attachAdmission(socket, { role: 'member', have: [{ key, length: diary.length }], onmessage: (msg) => messages.push(msg) }))
  })
  if (joinPeer) swarm.joinPeer(b4a.from(joinPeer, 'hex'))
  else await joinAndFlush(swarm, [topicFor(assoc.hex)])
  const seederPeer = () => until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador' })
  const message = (pred, name, timeoutMs = 20000) => until(() => messages.find(pred), { name, timeoutMs })
  return { store, diary, key, media, mediaKeys: media.map((c) => hex(c.key)), swarm, peers, messages, seederPeer, message }
}

async function admit (m, assoc) {
  const peer = await m.seederPeer()
  peer.send({ type: 'announce', key: m.key, cert: validCert(assoc, m.key) })
  await m.message((x) => x.type === 'have' && x.key === m.key && x.length === m.diary.length, 'have ' + m.diary.length)
  return peer
}

function mediaAdmitted (events, key) {
  return until(() => events.find((e) => e.event === 'media-admitted' && e.key === key), { name: 'media-admitted ' + key.slice(0, 8), timeoutMs: 30000 })
}

function mediaRejected (events, key, reason) {
  return until(() => events.find((e) => e.event === 'media-rejected' && e.key === key && (reason === undefined || e.reason === reason)), { name: 'media-rejected ' + key.slice(0, 8) + ' ' + reason, timeoutMs: 30000 })
}

async function stored (seeder, key) {
  return seeder.store.storage.hasCore(discoveryKey(b4a.from(key, 'hex')))
}

// Settles once the seeder scanned the diary to its current length and no
// media admission is in flight: whatever is bound by then is final.
function scanned (seeder, m) {
  return until(() => {
    const entry = seeder._served.get(m.key)
    return entry && entry.scanned >= m.diary.length && seeder._inflight.size === 0 && seeder._mediaReserved.size === 0
  }, { name: 'diário varrido' })
}

// A node that only HOLDS cores (no diary): `fill(store)` creates them, then
// it dials the seeder (joinPeer) and replicates its store to it.
async function holder (t, bootstrap, publicKey, fill) {
  const store = new Corestore(tmpDir(t, 'varanda-holder-'))
  await store.ready()
  t.teardown(() => store.close(), { force: true })
  await fill(store)
  const swarm = createSwarm(localSwarmOptions(bootstrap))
  t.teardown(() => swarm.destroy(), { force: true })
  const peers = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    peers.push(attachAdmission(socket, { role: 'member', have: [] }))
  })
  swarm.joinPeer(b4a.from(publicKey, 'hex'))
  await until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador (holder)' })
  return { store, swarm }
}

async function collect (iterable) {
  const out = []
  for await (const block of iterable) out.push(block)
  return out
}

test('a declared media core with a header naming the diary is admitted, listed, downloaded and readable', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const listedAt = {}
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    onlog: (e) => {
      if (e.event === 'media-admitted') listedAt.admitted = e.key in readMedia(dataDir)
    }
  })

  const m = await member(t, bootstrap, assoc, { blocks: 3 })
  const K = m.mediaKeys[0]
  await admit(m, assoc)
  const ev = await mediaAdmitted(events, K)
  t.is(ev.diary, m.key)
  t.is(listedAt.admitted, true, 'admitted.json lists K before it is served')
  t.alike(readMedia(dataDir), { [K]: { diary: m.key, seq: 2 } })
  t.alike(seeder.mediaKeys(), [K])
  await until(() => seeder._mediaServed.get(K).core.contiguousLength === 4, { name: 'mídia baixada' })
  await until(() => seeder._mediaServed.get(K).headerOk, { name: 'cabeçalho local conferido' })
  t.is(seeder.stats().mediaCores, 1)
  t.is(seeder.stats().mediaBytes, m.media[0].byteLength)
  t.ok(!events.some((e) => e.event === 'have' && e.key === K), 'no have for a media key')
  t.ok(!m.messages.some((x) => x.key === K), 'nothing about K reached the member over the admission channel')

  // mediaRead: equal blocks, exact byte total; refusals. Each block is read
  // once (#129): the byte total comes from the last block, not a first pass.
  const servedCore = seeder._mediaServed.get(K).core
  const reads = []
  const get = servedCore.get
  servedCore.get = function (i, opts) {
    reads.push(i)
    return get.call(this, i, opts)
  }
  const read = await seeder.mediaRead(m.key, K, 1, 3)
  t.ok(read !== null)
  const blocks = await collect(read.blocks)
  servedCore.get = get
  t.alike(reads.sort(), [1, 2, 3], 'each block read once')
  t.is(blocks.length, 3)
  for (let i = 0; i < 3; i++) t.ok(b4a.equals(blocks[i], await m.media[0].get(i + 1)), 'block ' + (i + 1))
  t.is(read.bytes, 2 * MEDIA_BLOCK_BYTES + 1000)
  t.is(await seeder.mediaRead(m.key, K, 0, 1), null, 'block 0 is never served as media')
  t.is(await seeder.mediaRead(m.key, K, 1, 4), null, 'range past the length')
  t.is(await seeder.mediaRead(m.key, K, 3, 1) !== null, true)
  t.is(await seeder.mediaRead(K, m.key, 1, 1), null, 'swapped keys')
  t.is(await seeder.mediaRead('ab'.repeat(32), K, 1, 1), null, 'another diary')
  t.is(await seeder.mediaRead(m.key, K, '1', 1), null)

  // A fork of K drops K only; a stream in progress rejects promptly.
  const partial = await seeder.mediaRead(m.key, K, 1, 3)
  const first = await partial.blocks.next()
  t.ok(b4a.equals(first.value, await m.media[0].get(1)))
  await m.media[0].truncate(1)
  await m.media[0].append(b4a.alloc(10, 1))
  await mediaRejected(events, K, 'fork')
  await until(async () => seeder._drops.size === 0 && !(K in readMedia(dataDir)) && !(await stored(seeder, K)), { name: 'K purgada' })
  const before = Date.now()
  await t.exception(() => partial.blocks.next(), 'next() rejects once the core is gone')
  t.ok(Date.now() - before < 5000, 'promptly')
  t.alike(seeder.admittedKeys(), [m.key], 'D kept')
  t.alike(seeder.mediaKeys(), [])
  t.is(await seeder.mediaRead(m.key, K, 1, 1), null)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('refusals: wrong diary in the header, K === D, K a diary, invalid header: never stored', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  // An admitted diary B (its key is about to be declared by A as media).
  const B = await member(t, bootstrap, assoc, { cores: 0 })
  await admit(B, assoc)

  // core 0: header naming another diary; core 1: not a header at all;
  // core 2: a valid header (control, declared below).
  const headers = [mediaHeader({ diary: 'cd'.repeat(32) }), { type: 'post', text: 'x', at: new Date().toISOString(), replyTo: null }, null]
  const A = await member(t, bootstrap, assoc, {
    cores: 3,
    header: (diary) => {
      const h = headers.shift()
      return h === null ? mediaHeader({ diary }) : h
    },
    declare: (diary, keys) => [
      mediaCoreRecord({ key: keys[0] }),
      mediaCoreRecord({ key: keys[1] }),
      mediaCoreRecord({ key: diary }),
      mediaCoreRecord({ key: B.key }),
      mediaCoreRecord({ key: keys[2] })
    ]
  })
  await admit(A, assoc)
  await mediaRejected(events, A.mediaKeys[0], 'wrong-diary')
  await mediaRejected(events, A.mediaKeys[1], 'header-invalid')
  await mediaAdmitted(events, A.mediaKeys[2])
  await scanned(seeder, A)
  t.alike(seeder.mediaKeys(), [A.mediaKeys[2]])
  t.alike(Object.keys(readMedia(dataDir)), [A.mediaKeys[2]])
  t.is(await stored(seeder, A.mediaKeys[0]), false)
  t.is(await stored(seeder, A.mediaKeys[1]), false)
  t.alike(seeder.admittedKeys().sort(), [B.key, A.key].sort(), 'B stays a diary, A is still a diary')
  t.is(seeder._served.get(B.key).dropped, false)
  // A refused header is not fetched again on every growth.
  const fetches = events.filter((e) => e.event === 'media-rejected' && e.key === A.mediaKeys[0]).length
  await A.diary.append(postRecord({ text: 'mais' }))
  await A.message((x) => x.type === 'have' && x.key === A.key && x.length === A.diary.length, 'have após post')
  await scanned(seeder, A)
  t.is(events.filter((e) => e.event === 'media-rejected' && e.key === A.mediaKeys[0]).length, fetches, 'no retry of a refused header')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a blocked diary takes its media core down; Seeder.drop of the diary purges it; seed list shows it', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const m = await member(t, bootstrap, assoc)
  const K = m.mediaKeys[0]
  await admit(m, assoc)
  await mediaAdmitted(events, K)
  await until(() => seeder._mediaServed.get(K).core.contiguousLength === 3, { name: 'mídia baixada' })

  const modKp = signingKeyPair()
  const mod = { kp: modKp, cert: createModeratorCert({ moderator: hex(modKp.publicKey), date: '2026-06-01T00:00:00.000Z' }, assoc.kp) }
  const snapshot = createSnapshot({ seq: 1, blocked: [m.key], revokedIssuers: [] }, mod.kp, mod.cert)
  await member(t, bootstrap, assoc, { cores: 0, joinPeer: publicKey, blocklist: { snapshot } })
  await mediaRejected(events, K, 'blocked')
  await until(async () => seeder.stats().dropping === 0 && seeder._drops.size === 0 &&
    !(K in readMedia(dataDir)) && !(m.key in readFile(dataDir).admitted) &&
    !(await stored(seeder, K)) && !(await stored(seeder, m.key)), { name: 'ambos purgados' })
  t.alike(seeder.mediaKeys(), [])
  t.is(seeder.stats().mediaCores, 0)
  t.is(await seeder.mediaRead(m.key, K, 1, 1), null)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)

  // A second seeder dir: Seeder.list and Seeder.drop while stopped.
  const second = prepareSeederDir(t, assoc)
  const s2 = await startSeeder(t, bootstrap, second.dataDir, { associationKey: assoc.hex })
  const m2 = await member(t, bootstrap, assoc)
  const K2 = m2.mediaKeys[0]
  const peer2 = await until(() => m2.peers.find((p) => p.remoteRole === 'seeder' && p.peerKey === second.publicKey), { name: 'segundo semeador' })
  peer2.send({ type: 'announce', key: m2.key, cert: validCert(assoc, m2.key) })
  await mediaAdmitted(s2.events, K2)
  await until(() => s2.seeder._mediaServed.get(K2).core.contiguousLength === 3, { name: 'mídia baixada no segundo' })
  await s2.seeder.close()

  const list = await Seeder.list(second.dataDir, assoc.hex)
  t.is(list.admitted.length, 1)
  t.is(list.admitted[0].key, m2.key)
  t.alike(list.admitted[0].media, [{ key: K2, length: 3, byteLength: m2.media[0].byteLength }])
  t.alike(await Seeder.drop(second.dataDir, assoc.hex, m2.key), { key: m2.key })
  t.alike(readFile(second.dataDir), { v: 1, admitted: {}, media: {} })
  const check = new Corestore(path.join(second.dataDir, 'store'))
  await check.ready()
  t.is(await check.storage.hasCore(discoveryKey(b4a.from(K2, 'hex'))), false, 'media core purged by the drop')
  t.is(await check.storage.hasCore(discoveryKey(b4a.from(m2.key, 'hex'))), false)
  await check.close()
})

test('media quota: over the limit at the gate it is never stored; growth past it drops the core', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, maxMediaBlocks: 3 })

  const big = await member(t, bootstrap, assoc, { blocks: 3 }) // length 4 > 3
  await admit(big, assoc)
  await mediaRejected(events, big.mediaKeys[0], 'quota')
  await scanned(seeder, big)
  t.is(await stored(seeder, big.mediaKeys[0]), false)
  t.alike(seeder.mediaKeys(), [])

  const small = await member(t, bootstrap, assoc, { blocks: 1 }) // length 2
  const K = small.mediaKeys[0]
  await admit(small, assoc)
  await mediaAdmitted(events, K)
  await until(() => seeder._mediaServed.get(K).core.contiguousLength === 2, { name: 'mídia baixada' })
  await small.media[0].append(b4a.alloc(5, 2))
  await small.media[0].append(b4a.alloc(5, 3))
  await mediaRejected(events, K, 'quota')
  await until(async () => seeder._drops.size === 0 && !(K in readMedia(dataDir)) && !(await stored(seeder, K)), { name: 'K purgada' })
  t.alike(seeder.admittedKeys().sort(), [big.key, small.key].sort(), 'both diaries kept')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

// Bytes uploaded for a publish that then failed: blocks no record names.
// Nothing collects them, so the bound is the one every block has: the
// diary's storage share pays for them and the core quota caps them (#129).
test('unreferenced media blocks are charged to the diary and capped by the core quota, never collected (#129)', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, maxMediaBlocks: 6 })
  const at = '2026-03-01T12:00:00.000Z'
  const photo = (core, start) => ({ core, mime: 'image/jpeg', start, blocks: 1, bytes: 1000, sha256: 'ab'.repeat(32), width: 100, height: 100 })
  // Header + 3 blocks: the post shows block 1; blocks 2 and 3 are orphans.
  const m = await member(t, bootstrap, assoc, {
    blocks: 3,
    declare: (key, [K]) => [mediaCoreRecord({ key: K, at }), postRecord({ text: 'foto', media: [photo(K, 1)], at })]
  })
  const K = m.mediaKeys[0]
  await admit(m, assoc)
  await mediaAdmitted(events, K)
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 4, { name: 'mídia baixada' })
  await until(() => seeder._mediaServed.get(K)?.headerOk === true, { name: 'cabeçalho local conferido' })
  await scanned(seeder, m)

  const state = seeder._served.get(m.key).media.get(K)
  t.alike([...state.live.keys()], [1], 'only the posted block is live')
  t.is(state.dead, 0, 'the orphans are not deleted blocks: nothing clears them')
  t.ok(await seeder.mediaRead(m.key, K, 2, 2), 'an orphan range is still served to whoever names it')

  // The diary's share pays for every block of K, orphans included.
  const own = () => seeder._storage.memberUse(m.key, { own: true })
  const before = own()
  const charged = coreCharge(m.media[0])
  t.ok(before >= charged, 'the share holds K\'s whole signed size')
  await m.media[0].append(b4a.alloc(5, 4)) // another failed upload: length 5
  await until(() => own() === before + 5 + STORAGE_BLOCK_OVERHEAD, { name: 'órfão cobrado da cota do diário' })
  t.is(seeder.stats().mediaBytes, m.media[0].byteLength, 'counted in the media bytes')

  // Orphans cannot grow K past its quota: the whole core goes, the diary stays.
  await m.media[0].append([b4a.alloc(5, 5), b4a.alloc(5, 6)]) // length 7 > 6
  await mediaRejected(events, K, 'quota')
  await until(async () => seeder._drops.size === 0 && !(K in readMedia(dataDir)) && !(await stored(seeder, K)), { name: 'K purgada' })
  await until(() => own() === before - charged, { name: 'K fora da cota do diário' })
  t.alike(seeder.admittedKeys(), [m.key], 'D kept')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a fifth declaration drops the oldest bound core', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const m = await member(t, bootstrap, assoc, {
    cores: 5,
    blocks: 1,
    declare: (diary, keys) => keys.slice(0, 4).map((key) => mediaCoreRecord({ key }))
  })
  await admit(m, assoc)
  for (const K of m.mediaKeys.slice(0, 4)) await mediaAdmitted(events, K)
  t.alike(seeder.mediaKeys().sort(), m.mediaKeys.slice(0, 4).sort())

  await m.diary.append(mediaCoreRecord({ key: m.mediaKeys[4] }))
  await mediaAdmitted(events, m.mediaKeys[4])
  await mediaRejected(events, m.mediaKeys[0], 'unbound')
  await until(async () => seeder._drops.size === 0 && !(m.mediaKeys[0] in readMedia(dataDir)) && !(await stored(seeder, m.mediaKeys[0])), { name: 'mais antiga purgada' })
  t.alike(seeder.mediaKeys().sort(), m.mediaKeys.slice(1).sort())
  t.alike(Object.keys(readMedia(dataDir)).sort(), m.mediaKeys.slice(1).sort())
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

// A photo (or link image) of one block, and a profile avatar, in `core`.
function photoIn (core, start = 1) {
  return { core, mime: 'image/jpeg', start, blocks: 1, bytes: 1000, sha256: 'ab'.repeat(32), width: 100, height: 100 }
}

function avatarIn (core) {
  return { core, mime: 'image/jpeg', start: 1, blocks: 1, bytes: 1000, sha256: 'cd'.repeat(32), width: 512, height: 512 }
}

function unbound (events, key) {
  return events.filter((e) => e.event === 'media-rejected' && e.key === key && e.reason === 'unbound').length
}

function purged (seeder, dataDir, key) {
  return until(async () => seeder._drops.size === 0 && !seeder._media.has(key) && !(key in readMedia(dataDir)) && !(await stored(seeder, key)), { name: 'purgada ' + key.slice(0, 8) })
}

// Cores 0-3 declared, then `shows` (records showing core 0), then core 4
// declared once the first four are bound: core 0 leaves the latest set.
async function keptSetup (t, shows) {
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const m = await member(t, bootstrap, assoc, {
    cores: 5,
    blocks: 1,
    declare: (diary, keys) => [...keys.slice(0, 4).map((key) => mediaCoreRecord({ key })), ...shows(keys[0])]
  })
  await admit(m, assoc)
  for (const K of m.mediaKeys.slice(0, 4)) await mediaAdmitted(events, K)
  await scanned(seeder, m)
  await m.diary.append(mediaCoreRecord({ key: m.mediaKeys[4] }))
  await mediaAdmitted(events, m.mediaKeys[4])
  await scanned(seeder, m)
  return { bootstrap, assoc, dataDir, seeder, events, m, K0: m.mediaKeys[0] }
}

async function readsK0 (t, seeder, m, K0, label) {
  await until(() => seeder._mediaServed.get(K0)?.core.contiguousLength === 2, { name: 'mídia K0 baixada' })
  await until(() => seeder._mediaServed.get(K0)?.headerOk === true, { name: 'cabeçalho K0 conferido' })
  const read = await seeder.mediaRead(m.key, K0, 1, 1)
  t.ok(read !== null, label)
  if (read !== null) t.is((await collect(read.blocks)).length, 1)
}

test('a core out of the latest set stays bound while a live post shows it, and goes once the post is deleted', async (t) => {
  t.timeout(120000)
  const { dataDir, seeder, events, m, K0 } = await keptSetup(t, (K) => [postRecord({ text: 'foto', media: [photoIn(K)] })])
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept, [{ key: K0, seq: 2 }], 'kept: shown by a live post')
  t.alike(seeder.mediaKeys().sort(), [...m.mediaKeys].sort(), 'all five stay bound')
  t.alike(Object.keys(readMedia(dataDir)).sort(), [...m.mediaKeys].sort(), 'all five listed')
  t.alike(readMedia(dataDir)[K0], { diary: m.key, seq: 2 })
  await readsK0(t, seeder, m, K0, 'the item in the kept core is served')
  t.is(unbound(events, K0), 0, 'no unbound for K0')

  // The writer deletes the post (seq 6), listing its range: nothing shows K0.
  await m.diary.append(deleteRecord({ seq: 6, media: [{ core: K0, start: 1, blocks: 1 }] }))
  await mediaRejected(events, K0, 'unbound')
  await purged(seeder, dataDir, K0)
  t.alike(seeder.mediaKeys().sort(), m.mediaKeys.slice(1).sort())
  t.alike(Object.keys(readMedia(dataDir)).sort(), m.mediaKeys.slice(1).sort())
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a core out of the latest set stays bound while the profile avatar shows it', async (t) => {
  t.timeout(120000)
  const { dataDir, seeder, events, m, K0 } = await keptSetup(t, (K) => [profileRecord({ name: 'Ana', avatar: avatarIn(K) })])
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept, [{ key: K0, seq: 2 }], 'kept: the avatar shows it')
  t.is(entry.avatarCore, K0)
  t.alike(seeder.mediaKeys().sort(), [...m.mediaKeys].sort(), 'all five stay bound')
  t.alike(Object.keys(readMedia(dataDir)).sort(), [...m.mediaKeys].sort())
  await readsK0(t, seeder, m, K0, 'the avatar is served')
  t.is(unbound(events, K0), 0, 'no unbound for the avatar core')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

// Cores 0-7 declared, then `shows(keys)`; once all eight are bound core 8 is
// declared: four latest plus four kept, the next older one goes.
async function capSetup (t, shows) {
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const m = await member(t, bootstrap, assoc, {
    cores: 9,
    blocks: 1,
    declare: (diary, keys) => [...keys.slice(0, 8).map((key) => mediaCoreRecord({ key })), ...shows(keys)]
  })
  await admit(m, assoc)
  await until(() => seeder.mediaKeys().length === 8, { name: 'oito núcleos', timeoutMs: 60000 })
  await scanned(seeder, m)
  t.alike(seeder.mediaKeys().sort(), m.mediaKeys.slice(0, 8).sort(), 'eight bound before the ninth declaration')
  await m.diary.append(mediaCoreRecord({ key: m.mediaKeys[8] }))
  await mediaAdmitted(events, m.mediaKeys[8])
  await scanned(seeder, m)
  return { assoc, dataDir, seeder, events, m }
}

test('at most four older cores are kept: the oldest shown one goes once a ninth core is declared', async (t) => {
  t.timeout(150000)
  const { dataDir, seeder, events, m } = await capSetup(t, (keys) => keys.slice(0, 5).map((K) => postRecord({ text: 'foto', media: [photoIn(K)] })))
  const K = m.mediaKeys
  await mediaRejected(events, K[0], 'unbound')
  await purged(seeder, dataDir, K[0])
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept.map((c) => c.key), [K[4], K[3], K[2], K[1]], 'the newest four shown cores are kept')
  t.alike(seeder.mediaKeys().sort(), K.slice(1).sort(), 'exactly eight bound')
  t.alike(Object.keys(readMedia(dataDir)).sort(), K.slice(1).sort())
  for (const k of K.slice(1)) t.is(unbound(events, k), 0)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('the avatar core is kept first, ahead of newer cores only posts show', async (t) => {
  t.timeout(150000)
  const { dataDir, seeder, events, m } = await capSetup(t, (keys) => [
    profileRecord({ name: 'Ana', avatar: avatarIn(keys[0]) }),
    ...keys.slice(1, 6).map((K) => postRecord({ text: 'foto', media: [photoIn(K)] }))
  ])
  const K = m.mediaKeys
  await mediaRejected(events, K[1], 'unbound')
  await purged(seeder, dataDir, K[1])
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept.map((c) => c.key), [K[0], K[4], K[3], K[2]], 'avatar first, then the newest shown cores')
  const bound = [K[0], K[2], K[3], K[4], K[5], K[6], K[7], K[8]]
  t.alike(seeder.mediaKeys().sort(), bound.sort(), 'the four latest, the avatar core and the three newest post cores')
  t.alike(Object.keys(readMedia(dataDir)).sort(), bound.sort())
  t.is(unbound(events, K[0]), 0, 'the avatar core never goes')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a deleted newest profile hands the avatar rank back to the surviving version', async (t) => {
  t.timeout(150000)
  // Seqs from 10: profile v1 (avatar in core 0), profile v2 (avatar in core
  // 1), posts showing cores 1-5, then a delete of v2 (seq 11). Five older
  // cores stay shown once the ninth is declared, so only the rank decides.
  const { dataDir, seeder, events, m } = await capSetup(t, (keys) => [
    profileRecord({ name: 'Ana', avatar: avatarIn(keys[0]) }),
    profileRecord({ name: 'Ana', avatar: avatarIn(keys[1]) }),
    ...keys.slice(1, 6).map((K) => postRecord({ text: 'foto', media: [photoIn(K)] })),
    deleteRecord({ seq: 11, media: [{ core: keys[1], start: 1, blocks: 1 }] })
  ])
  const K = m.mediaKeys
  const entry = seeder._served.get(m.key)
  t.is(entry.avatarCore, K[0], 'the surviving profile names the avatar core')
  t.alike(entry.avatars, [{ seq: 10, core: K[0] }], 'the deleted version is forgotten')
  await mediaRejected(events, K[1], 'unbound')
  await purged(seeder, dataDir, K[1])
  t.alike(entry.kept.map((c) => c.key), [K[0], K[4], K[3], K[2]], 'the surviving avatar first')
  t.ok(seeder._media.has(K[0]), 'the surviving avatar core stays bound')
  t.is(unbound(events, K[0]), 0, 'the surviving avatar core never goes')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a hidden post adopted at runtime re-decides the kept cores with no diary growth', async (t) => {
  t.timeout(150000)
  // Posts showing cores 0-4 from seq 10: once the ninth core is declared
  // core 0 is the fifth shown older core and goes; the post at seq 14 is the
  // only one showing core 4.
  const { assoc, dataDir, seeder, events, m } = await capSetup(t, (keys) => keys.slice(0, 5).map((K) => postRecord({ text: 'foto', media: [photoIn(K)] })))
  const K = m.mediaKeys
  await mediaRejected(events, K[0], 'unbound')
  await purged(seeder, dataDir, K[0])
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept.map((c) => c.key), [K[4], K[3], K[2], K[1]], 'core 0 left out before the hide')
  const length = m.diary.length
  const admitted = events.filter((e) => e.event === 'media-admitted' && e.key === K[0]).length

  const modKp = signingKeyPair()
  const mod = { kp: modKp, cert: createModeratorCert({ moderator: hex(modKp.publicKey), date: '2026-06-01T00:00:00.000Z' }, assoc.kp) }
  const result = await seeder._offerHiddenList(createHiddenList({ seq: 1, hiddenPosts: [{ author: m.key, seq: 14 }] }, mod.kp, mod.cert), null)
  t.ok(result.adopted, 'the list is adopted at runtime')
  await until(() => unbound(events, K[4]) === 1, { name: 'núcleo 4 solto', timeoutMs: 20000 })
  await purged(seeder, dataDir, K[4])
  await until(() => events.filter((e) => e.event === 'media-admitted' && e.key === K[0]).length > admitted, { name: 'núcleo 0 de volta', timeoutMs: 30000 })
  t.alike(entry.kept.map((c) => c.key), [K[3], K[2], K[1], K[0]], 'core 0 takes the freed kept slot')
  t.ok(seeder._media.has(K[0]), 'core 0 bound again')
  t.is(m.diary.length, length, 'no append to the diary')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('restart: a kept core is served at start and stays after the background scan, with no re-admission', async (t) => {
  t.timeout(150000)
  const { bootstrap, assoc, dataDir, seeder, m, K0 } = await keptSetup(t, (K) => [postRecord({ text: 'foto', media: [photoIn(K)] })])
  for (const K of m.mediaKeys) await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 2, { name: 'mídia baixada' })
  const length = m.diary.length
  await seeder.close()
  await m.swarm.destroy()
  await m.store.close()

  let servedAtStart = null
  const second = newSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const startPasses = second.seeder._startPasses.bind(second.seeder)
  second.seeder._startPasses = () => {
    servedAtStart = second.seeder._mediaServed.has(K0) && second.seeder._served.get(m.key).scanned === 1
    startPasses()
  }
  second.ready = await second.seeder.start()
  t.is(servedAtStart, true, 'the kept core is served before any block of D was scanned')
  const entry = second.seeder._served.get(m.key)
  await until(() => entry.scanned === length && entry.kept !== null, { name: 'varredura de fundo' })
  t.alike(entry.kept, [{ key: K0, seq: 2 }])
  t.alike(second.seeder.mediaKeys().sort(), [...m.mediaKeys].sort(), 'all five still bound')
  await readsK0(t, second.seeder, m, K0, 'the kept core is readable after the scan')
  t.is(second.events.filter((e) => e.event === 'media-admitted' || e.event === 'media-rejected').length, 0, 'no drop, no re-admission')
  t.is(second.events.filter((e) => e.event === 'fatal').length, 0)
})

test('an undecided diary holds its bound older cores; a decided one with nothing kept drops them', async (t) => {
  t.timeout(120000)
  const { dataDir, seeder, events, m, K0 } = await keptSetup(t, (K) => [postRecord({ text: 'foto', media: [photoIn(K)] })])
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept, [{ key: K0, seq: 2 }])

  entry.kept = null
  t.ok(seeder._mediaStillWanted(m.key, entry, K0), 'undecided: a bound older core is still wanted')
  seeder._reconcileMedia(m.key, entry)
  t.ok(seeder._media.has(K0) && !seeder._mediaDropping.has(K0), 'undecided: held')
  t.is(unbound(events, K0), 0)

  entry.kept = []
  t.absent(seeder._mediaStillWanted(m.key, entry, K0), 'decided with nothing kept: not wanted')
  seeder._reconcileMedia(m.key, entry)
  await mediaRejected(events, K0, 'unbound')
  await purged(seeder, dataDir, K0)
  t.alike(seeder.mediaKeys().sort(), m.mediaKeys.slice(1).sort())
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a core pushed out of the latest set while a hole hides the post showing it is held, and kept once the post is read', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const m = await member(t, bootstrap, assoc, {
    cores: 5,
    blocks: 1,
    declare: (diary, keys) => keys.slice(0, 4).map((key) => mediaCoreRecord({ key }))
  })
  const K0 = m.mediaKeys[0]
  await admit(m, assoc)
  for (const K of m.mediaKeys.slice(0, 4)) await mediaAdmitted(events, K)
  await scanned(seeder, m)

  // An unknown hole (no tombstone names it) between the fifth declaration
  // and the post that shows K0.
  const entry = seeder._served.get(m.key)
  const core = entry.core
  const gap = core.length + 1
  const has = core.has.bind(core)
  const get = core.get.bind(core)
  let hidden = true
  core.has = async (i) => (hidden && i === gap) ? false : has(i)
  core.get = async (i, opts) => (hidden && i === gap) ? null : get(i, opts)
  await m.diary.append([
    mediaCoreRecord({ key: m.mediaKeys[4] }),
    postRecord({ text: 'lacuna' }),
    postRecord({ text: 'foto', media: [photoIn(K0)] })
  ])
  await until(() => core.length === gap + 2, { name: 'comprimento assinado' })
  await mediaAdmitted(events, m.mediaKeys[4])
  await until(() => entry.scanned === gap && !entry.scanQueued && seeder._inflight.size === 0 && seeder._mediaReserved.size === 0, { name: 'varredura parada na lacuna' })
  t.ok(entry.latest.every((b) => b.key !== K0), 'K0 is out of the latest set')
  t.is(entry.kept, null, 'undecided behind the hole')
  t.is(unbound(events, K0), 0, 'no unbound while the hole hides the post')
  t.ok(seeder._media.has(K0), 'K0 held')

  hidden = false
  seeder._onGrow(m.key, entry, core.length)
  await scanned(seeder, m)
  t.alike(entry.kept, [{ key: K0, seq: 2 }], 'kept once the post is read')
  t.alike(seeder.mediaKeys().sort(), [...m.mediaKeys].sort(), 'all five bound')
  t.alike(Object.keys(readMedia(dataDir)).sort(), [...m.mediaKeys].sort())
  t.is(unbound(events, K0), 0)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('an irregular diary that keeps declaring cores refused by their header keeps a bounded refused memo', async (t) => {
  t.timeout(180000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const count = MAX_MEDIA_BOUND + 2
  // A post showing a core it never declared makes the diary irregular for
  // good; every core's block 0 names another diary.
  const m = await member(t, bootstrap, assoc, {
    cores: count,
    blocks: 1,
    headerFor: 'cd'.repeat(32),
    declare: () => [postRecord({ text: 'foto', media: [photoIn('ef'.repeat(32))] })]
  })
  await admit(m, assoc)
  await scanned(seeder, m)
  const entry = seeder._served.get(m.key)
  t.ok(entry.mediaIrregular, 'irregular')
  for (const K of m.mediaKeys) {
    await m.diary.append(mediaCoreRecord({ key: K }))
    await mediaRejected(events, K, 'wrong-diary')
    await scanned(seeder, m)
  }
  t.is(entry.kept, null, 'still undecided')
  t.ok(entry.refused.size <= MAX_MEDIA_BOUND, 'the memo stays bounded: ' + entry.refused.size)
  const latest = entry.latest.map((b) => b.key)
  t.alike(latest.sort(), m.mediaKeys.slice(-MAX_MEDIA_CORES).sort())
  t.ok(latest.every((k) => entry.refused.has(k)), 'the latest refused cores are remembered')

  const tried = []
  const admitMedia = seeder._admitMedia
  seeder._admitMedia = function (diary, e, key, ...rest) {
    tried.push(key)
    return admitMedia.call(this, diary, e, key, ...rest)
  }
  seeder._retryMedia(null)
  await scanned(seeder, m)
  t.alike(tried, [], 'no new fetch for a remembered core')
  t.is(seeder.mediaKeys().length, 0)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a kept core no peer holds is fetched once: its timeout is remembered and not retried in the same serve', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const ghost = 'ee'.repeat(32)
  const m = await member(t, bootstrap, assoc, {
    cores: 4,
    blocks: 1,
    declare: (diary, keys) => [
      mediaCoreRecord({ key: ghost }),
      postRecord({ text: 'foto', media: [photoIn(ghost)] }),
      ...keys.map((key) => mediaCoreRecord({ key }))
    ]
  })
  await admit(m, assoc)
  for (const K of m.mediaKeys) await mediaAdmitted(events, K)
  await mediaRejected(events, ghost, 'timeout')
  await scanned(seeder, m)
  const entry = seeder._served.get(m.key)
  t.alike(entry.kept, [{ key: ghost, seq: 2 }], 'the ghost core is kept')
  t.is(entry.refused.get(ghost), 2, 'its timeout is remembered')

  const tried = []
  const reserved = seeder._admitMediaReserved
  seeder._admitMediaReserved = function (diary, e, key, ...rest) {
    tried.push(key)
    return reserved.call(this, diary, e, key, ...rest)
  }
  seeder._retryMedia(null)
  await m.diary.append(postRecord({ text: 'mais' }))
  await scanned(seeder, m)
  seeder._retryMedia(null)
  t.absent(tried.includes(ghost), 'no new fetch for the remembered core')
  t.is(events.filter((e) => e.event === 'media-rejected' && e.key === ghost && e.reason === 'timeout').length, 1, 'one timeout')
  t.alike(seeder.mediaKeys().sort(), [...m.mediaKeys].sort(), 'the latest cores stay')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a kept core past the member\'s storage share is refused with storage-full; the diary and its latest cores stay', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const m = await member(t, bootstrap, assoc, { cores: 5, blocks: 3 })
  const cm = coreCharge(m.media[0])
  // The diary plus four cores, with room for the post below but not a fifth core.
  const storageMemberCap = coreCharge(m.diary) + 4 * cm + Math.floor(cm / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageMemberCap })
  const [K0, ...latest] = m.mediaKeys
  await admit(m, assoc)
  await scanned(seeder, m)
  // A pass that stopped early may have bound K0 for a while and refused a
  // latest core meanwhile: once K0 is gone, a new peer tries again.
  await until(async () => seeder._drops.size === 0 && !seeder._media.has(K0), { name: 'K0 fora' })
  seeder._retryMedia(null)
  await until(() => latest.every((K) => seeder._media.has(K)) && seeder._inflight.size === 0 && seeder._mediaReserved.size === 0, { name: 'quatro mais recentes', timeoutMs: 30000 })
  const from = events.length

  await m.diary.append(postRecord({ text: 'foto', media: [photoIn(K0)] }))
  await until(() => events.slice(from).find((e) => e.event === 'media-rejected' && e.key === K0 && e.reason === 'storage-full'), { name: 'K0 storage-full', timeoutMs: 30000 })
  await scanned(seeder, m)
  t.alike(seeder._served.get(m.key).kept, [{ key: K0, seq: 2 }], 'K0 is wanted')
  t.is(await stored(seeder, K0), false, 'never stored')
  t.alike(seeder.mediaKeys().sort(), [...latest].sort(), 'the four latest cores stay')
  t.alike(seeder.admittedKeys(), [m.key], 'the diary stays')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('restart: a healthy binding is served before the scan starts, without a rescan; a binding whose diary is gone is purged', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const m = await member(t, bootstrap, assoc, { blocks: 2 })
  const K = m.mediaKeys[0]
  await admit(m, assoc)
  await mediaAdmitted(first.events, K)
  await until(() => first.seeder._mediaServed.get(K).core.contiguousLength === 3, { name: 'mídia baixada' })
  await first.seeder.close()
  await m.swarm.destroy()
  await m.store.close()

  let servedAtStart = null
  const second = newSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const startPasses = second.seeder._startPasses.bind(second.seeder)
  second.seeder._startPasses = () => {
    servedAtStart = second.seeder._mediaServed.has(K) && second.seeder._served.get(m.key).scanned === 1
    startPasses()
  }
  second.ready = await second.seeder.start()
  t.is(servedAtStart, true, 'K served when the scan starts, before any block of D was scanned')
  t.alike(second.ready.admitted, [m.key])
  t.alike(second.seeder.mediaKeys(), [K])
  // The background scan confirms the binding (no drop, no re-admission).
  await until(() => second.seeder._served.get(m.key).scanned === 3, { name: 'varredura de fundo' })
  // Reads wait for the scan: a tombstone not yet scanned may delete a range.
  const read = await second.seeder.mediaRead(m.key, K, 1, 2)
  t.is(read.bytes, MEDIA_BLOCK_BYTES + 1000)
  t.is((await collect(read.blocks)).length, 2)
  t.alike(second.seeder.mediaKeys(), [K])
  t.is(second.events.filter((e) => e.event === 'media-admitted' || e.event === 'media-rejected').length, 0)
  await second.seeder.close()

  // D removed from the file, K still listed and stored: purged at start.
  const file = readFile(dataDir)
  fs.writeFileSync(path.join(dataDir, 'admitted.json'), JSON.stringify({ v: 1, admitted: {}, media: file.media }))
  let fileAtReady = null
  const third = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    onlog: (e) => { if (e.event === 'ready') fileAtReady = readFile(dataDir) }
  })
  const readyAt = third.events.findIndex((e) => e.event === 'ready')
  const rejectedAt = third.events.findIndex((e) => e.event === 'media-rejected' && e.key === K && e.reason === 'unbound')
  t.ok(rejectedAt >= 0 && rejectedAt < readyAt, 'purged before ready')
  t.alike(fileAtReady.media, {})
  t.is(await stored(third.seeder, K), false)
  t.alike(third.seeder.mediaKeys(), [])
})

test('failure injection: persist throws -> K not stored; open throws -> the stored core is purged; later retried', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()

  const { dataDir } = prepareSeederDir(t, assoc)
  const purged = []
  let mode = 'persist'
  let K = null
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    admitHook: async (key, step) => {
      if (key !== K || step !== mode) return
      if (mode === 'open') {
        // The open step creates the core in the main store and then fails.
        const core = await openMediaReplica(seeder.store, key)
        t.ok(await seeder.store.storage.hasCore(discoveryKey(core.key)), 'core stored before the failure')
      }
      throw new Error('falha simulada em ' + step)
    },
    purgeHook: async (core) => {
      purged.push(hex(core.key))
      await core.purge()
    }
  })

  const m = await member(t, bootstrap, assoc, { blocks: 1 })
  K = m.mediaKeys[0]
  await admit(m, assoc)
  await mediaRejected(events, K, 'admission-failed')
  await scanned(seeder, m)
  t.is(await stored(seeder, K), false, 'persist failure: nothing stored')
  t.absent(K in readMedia(dataDir))
  t.alike(purged, [])

  // Open failure: retried on the diary's next growth.
  mode = 'open'
  await m.diary.append(postRecord({ text: 'de novo' }))
  await until(() => purged.includes(K), { name: 'rollback purge' })
  await until(() => events.filter((e) => e.event === 'media-rejected' && e.key === K && e.reason === 'admission-failed').length === 2, { name: 'segunda falha' })
  await until(async () => !(K in readMedia(dataDir)) && !(await stored(seeder, K)), { name: 'rolled back' })
  t.alike(purged, [K], 'purged exactly once')
  t.alike(seeder.mediaKeys(), [])

  // Hooks pass: the next growth binds K.
  mode = 'none'
  await m.diary.append(postRecord({ text: 'agora' }))
  await mediaAdmitted(events, K)
  t.alike(seeder.mediaKeys(), [K])
  t.alike(seeder.admittedKeys(), [m.key])
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('equivocation: a block 0 served to the main store that differs from the quarantine one drops K, never readable', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  // Two Hypercores from the same key pair (same manifest, same key K) with
  // different block 0: the core's key is the manifest hash, so K is read
  // from the first core and only then declared by the diary.
  const kp = signingKeyPair()
  let K = null
  let honest = null
  let seeder = null
  let swapped = false
  const s = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    // Between the quarantine fetch and the main-store open the honest holder
    // leaves and the equivocator (same key pair, another block 0) arrives, so
    // the main-store replica only ever sees the second history.
    admitHook: async (key, step) => {
      if (key !== K || step !== 'open' || swapped) return
      swapped = true
      await honest.swarm.destroy()
      await until(() => seeder._peers.size === 1, { name: 'holder honesto saiu' })
      await holder(t, bootstrap, publicKey, async (store) => {
        const core = store.get({ keyPair: kp })
        await core.ready()
        await core.append(b4a.from(JSON.stringify(mediaHeader({ diary: 'ab'.repeat(32) }))))
        await core.append(b4a.alloc(10, 9))
      })
    }
  })
  seeder = s.seeder
  const m = await member(t, bootstrap, assoc, { cores: 0, declare: () => [] })
  honest = await holder(t, bootstrap, publicKey, async (store) => {
    const core = store.get({ keyPair: kp })
    await core.ready()
    K = hex(core.key)
    await core.append(b4a.from(JSON.stringify(mediaHeader({ diary: m.key }))))
    await core.append(b4a.alloc(10, 1))
  })
  await m.diary.append(mediaCoreRecord({ key: K }))
  await admit(m, assoc)
  await mediaAdmitted(s.events, K)
  t.ok(swapped, 'the holders were swapped during the open step')
  await mediaRejected(s.events, K, 'fork')
  await until(async () => seeder._drops.size === 0 && !(K in readMedia(dataDir)) && !(await stored(seeder, K)), { name: 'K purgada' })
  t.is(await seeder.mediaRead(m.key, K, 1, 1), null)
  t.alike(seeder.mediaKeys(), [])
  t.alike(seeder.admittedKeys(), [m.key], 'D kept')
  t.is(s.events.filter((e) => e.event === 'fatal').length, 0)
})

test('a holder that connects during the quarantine fetch supplies block 0: no timeout, K admitted', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  // The holder's core (built offline first, so its key is known) is declared
  // by a diary that does not hold it: the fetch starts with the diary's
  // socket only, and the holder connects while it is in flight.
  const kp = signingKeyPair()
  const offline = new Corestore(tmpDir(t, 'varanda-offline-'))
  await offline.ready()
  const probe = offline.get({ keyPair: kp })
  await probe.ready()
  const K = hex(probe.key)
  await offline.close()
  const m = await member(t, bootstrap, assoc, { cores: 0, declare: () => [mediaCoreRecord({ key: K })] })
  await admit(m, assoc)
  await until(() => seeder._mediaFetches.has(K), { name: 'busca em quarentena em andamento' })
  const h = await holder(t, bootstrap, publicKey, async (store) => {
    const core = store.get({ keyPair: kp })
    await core.ready()
    t.is(hex(core.key), K, 'same key pair, same core key')
    await core.append(b4a.from(JSON.stringify(mediaHeader({ diary: m.key }))))
    for (const block of mediaBlocks(2, 3)) await core.append(block)
  })
  const started = Date.now()
  await mediaAdmitted(events, K)
  t.ok(Date.now() - started < Seeder.GATE_TIMEOUT_MS, 'admitted through the late holder, before the gate deadline')
  t.absent(events.some((e) => e.event === 'media-rejected' && e.key === K), 'no timeout, no rejection')
  await until(() => seeder._mediaServed.get(K).core.contiguousLength === 3, { name: 'mídia baixada' })
  await until(() => seeder._mediaServed.get(K).headerOk, { name: 'cabeçalho local conferido' })
  const read = await seeder.mediaRead(m.key, K, 1, 2)
  t.is(read.bytes, MEDIA_BLOCK_BYTES + 1000)
  t.is((await collect(read.blocks)).length, 2)
  await h.swarm.destroy()
})

test('a live post-thumbs range is served and counted like the post photos', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const at = '2026-03-01T12:00:00.000Z'
  const photo = (core, start) => ({ core, mime: 'image/jpeg', start, blocks: 1, bytes: 1000, sha256: 'ab'.repeat(32), width: 100, height: 100 })
  const thumb = (core, start) => ({ ...photo(core, start), width: 32, height: 32 })
  const m = await member(t, bootstrap, assoc, {
    blocks: 3,
    declare: (key, [K]) => [
      mediaCoreRecord({ key: K, at }),
      postRecord({ text: 'foto', media: [photo(K, 1)], at }),
      postThumbsRecord({ seq: 3, thumbs: [thumb(K, 2)], at })
    ]
  })
  const K = m.mediaKeys[0]
  await admit(m, assoc)
  await mediaAdmitted(events, K)
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 4, { name: 'mídia baixada' })
  await until(() => seeder._mediaServed.get(K)?.headerOk === true, { name: 'cabeçalho local conferido' })
  await until(() => {
    const entry = seeder._served.get(m.key)
    return entry && entry.scanned >= m.diary.length
  }, { name: 'diário lido' })
  t.ok(await seeder.mediaRead(m.key, K, 1, 1), 'the photo is served')
  t.ok(await seeder.mediaRead(m.key, K, 2, 1), 'its live thumbnail is served')
  const state = seeder._served.get(m.key).media.get(K)
  t.is(state.live.get(1), 1)
  t.is(state.live.get(2), 1, 'the thumbnail is counted live, as readers count it')
  t.is(state.dead, 0)
})

'use strict'

// Deletion at the seeder (packages/core/lib/seeder.js, _applyDelete): a
// tombstone found by the uncapped scan takes its target out of the
// engagement, topic and name indexes, out of postBlock and, for the media
// ranges it lists, out of mediaRead. Raw replication is unchanged.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const Corestore = require('corestore')
const { testnet, until, localSwarmOptions } = require('./helpers/net')
const { tmpDir } = require('./helpers/tmp')
const { Seeder } = require('../lib/seeder')
const { keyPair: signingKeyPair } = require('hypercore-crypto')
const { createCert, createSeederCert, createModeratorCert, generateAssociationKeyPair } = require('../lib/cert')
const { createHiddenList } = require('../lib/blocklist')
const { writeHiddenList } = require('../lib/store')
const { createSwarm, joinAndFlush, topicFor, attachAdmission } = require('../lib/net')
const { memberCertRecord, postRecord, postThumbsRecord, profileRecord, likeRecord, deleteRecord, deleteRecords, mediaCoreRecord, groupJoinRecord, MEDIA_BLOCK_BYTES, MAX_MEDIA_CORES } = require('../lib/records')
const { mediaHeader, MAX_MEDIA_BOUND } = require('../lib/media')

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
  const seeder = new Seeder({
    dataDir,
    ...localSwarmOptions(bootstrap),
    log: (e) => {
      events.push(e)
      if (process.env.VARANDA_TEST_LOG) console.error('# seeder', JSON.stringify(e))
    },
    ...opts
  })
  t.teardown(() => seeder.close(), { force: true })
  return { seeder, events }
}

async function startSeeder (t, bootstrap, dataDir, opts) {
  const s = newSeeder(t, bootstrap, dataDir, opts)
  await s.seeder.start()
  return s
}

const BASE_MS = Date.parse('2026-03-01T12:00:00.000Z')
function at (i) {
  return new Date(BASE_MS + i * 1000).toISOString()
}

function ref (key, seq) {
  return key + ':' + seq
}

// A member on the swarm: its diary (certificate + `records(key, mediaKey,
// mediaKeys)`) and, with `media`, `cores` media cores of that many raw
// blocks after their header (mediaKey is the first).
async function member (t, bootstrap, assoc, { records = () => [], media = 0, cores = 1 } = {}) {
  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  t.teardown(() => store.close(), { force: true })
  const diary = store.get({ name: 'diary', valueEncoding: 'json' })
  await diary.ready()
  const key = hex(diary.key)
  const mediaKeys = []
  for (let c = 0; c < (media > 0 ? cores : 0); c++) {
    const core = store.get({ name: 'media-' + c })
    await core.ready()
    await core.append(b4a.from(JSON.stringify(mediaHeader({ diary: key }))))
    for (let i = 0; i < media; i++) await core.append(b4a.alloc(MEDIA_BLOCK_BYTES, i + 1))
    mediaKeys.push(hex(core.key))
  }
  const mediaKey = mediaKeys.length > 0 ? mediaKeys[0] : null
  await diary.append(memberCertRecord(validCert(assoc, key)))
  for (const r of records(key, mediaKey, mediaKeys)) await diary.append(r)

  const swarm = createSwarm(localSwarmOptions(bootstrap))
  t.teardown(() => swarm.destroy(), { force: true })
  const messages = []
  const peers = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    peers.push(attachAdmission(socket, { role: 'member', have: [{ key, length: diary.length }], onmessage: (msg) => messages.push(msg) }))
  })
  await joinAndFlush(swarm, [topicFor(assoc.hex)])
  const seederPeer = () => until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador' })
  const message = (pred, name, timeoutMs = 20000) => until(() => messages.find(pred), { name, timeoutMs })
  return { store, diary, key, mediaKey, mediaKeys, swarm, peers, messages, seederPeer, message }
}

async function admit (m, assoc) {
  const peer = await m.seederPeer()
  peer.send({ type: 'announce', key: m.key, cert: validCert(assoc, m.key) })
  await m.message((x) => x.type === 'have' && x.key === m.key && x.length === m.diary.length, 'have ' + m.diary.length)
}

async function append (m, records) {
  for (const r of records) await m.diary.append(r)
  await m.message((x) => x.type === 'have' && x.key === m.key && x.length === m.diary.length, 'have ' + m.diary.length)
}

// Every cursor of m's diary (scan, engagement, search) reached its length.
function settled (seeder, m, { paused = false } = {}) {
  return until(() => {
    const entry = seeder._served.get(m.key)
    const length = m.diary.length
    return entry && entry.scanned >= length && entry.topicIndexed >= length &&
      (paused ? entry.indexPaused : entry.indexed >= length)
  }, { name: 'diário processado até ' + m.diary.length })
}

// mediaRead serves nothing before the seeder's local re-gate of the media
// core's block 0 (_gateMedia), which runs asynchronously after the download.
function mediaGated (seeder, K) {
  return until(() => seeder._mediaServed.get(K)?.headerOk === true, { name: 'mídia conferida' })
}

function descriptor (core, start, blocks) {
  return { core, mime: 'image/jpeg', start, blocks, bytes: blocks * MEDIA_BLOCK_BYTES, sha256: 'ab'.repeat(32), width: 100, height: 100 }
}

test('a tombstone removes the post from counts, timeline, topic search, thread page and postBlock', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'apagavel mundo', at: at(0) }), postRecord({ text: 'fica mundo', at: at(1) })]
  })
  await admit(A, assoc)
  const B = await member(t, bootstrap, assoc, {
    records: () => [likeRecord({ to: { author: A.key, seq: 1 }, on: true, at: at(2) })]
  })
  await admit(B, assoc)
  await settled(seeder, A)
  await settled(seeder, B)
  t.alike(seeder.indexCounts([ref(A.key, 1)]).counts, { [ref(A.key, 1)]: { replies: 0, quotes: 0, likes: 1, reposts: 0 } })
  t.alike(seeder.indexMember(A.key).posts, [2, 1])
  t.alike(seeder.indexTopic('mundo').items, [ref(A.key, 2), ref(A.key, 1)])
  t.ok(await seeder.postBlock(A.key, 1), 'served before the tombstone')

  await append(A, [deleteRecord({ seq: 1, at: at(3) })])
  await settled(seeder, A)
  const counts = seeder.indexCounts([ref(A.key, 1), ref(A.key, 2)])
  t.alike(counts.counts, { [ref(A.key, 2)]: { replies: 0, likes: 0, reposts: 0, quotes: 0 } }, 'the deleted post and its like are not counted')
  t.is(counts.complete, true)
  t.alike(seeder.indexMember(A.key).posts, [2], 'gone from the timeline')
  t.is(seeder.indexMember(A.key).postsTotal, 1)
  t.alike(seeder.indexTopic('mundo').items, [ref(A.key, 2)], 'gone from topic search')
  t.alike(seeder.indexTopic('apagavel').items, [])
  t.is(seeder.indexPost(A.key, 1), null, 'no thread page')
  t.is(await seeder.postBlock(A.key, 1), null, 'postBlock refuses the deleted seq')
  t.ok(await seeder.postBlock(A.key, 2), 'the other post is still served')
  const entryA = seeder._served.get(A.key)
  await until(async () => !(await entryA.core.has(1)), { name: 'bloco apagado' })
  t.absent(await entryA.core.has(1), 'the deleted block is cleared')
  t.ok(await entryA.core.has(3), 'the tombstone is kept')
  t.is(entryA.present, 4, 'the present length skips the deleted hole')

  // An engagement arriving after the tombstone is not indexed either.
  await append(B, [likeRecord({ to: { author: A.key, seq: 1 }, on: false, at: at(4) }), likeRecord({ to: { author: A.key, seq: 1 }, on: true, at: at(5) })])
  await settled(seeder, B)
  t.alike(seeder.indexCounts([ref(A.key, 1)]).counts, {})
})

test('a tombstone arriving while the engagement cursor is paused at the cap is still applied', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, indexPerAuthorMax: 1 })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'primeiro', at: at(0) }), postRecord({ text: 'segundo', at: at(1) })]
  })
  await admit(A, assoc)
  await settled(seeder, A, { paused: true })
  const entry = seeder._served.get(A.key)
  t.is(entry.indexed, 2, 'paused at the second post')
  t.alike(seeder.indexMember(A.key).posts, [1])
  t.is(seeder.indexCounts([]).complete, false)

  await append(A, [deleteRecord({ seq: 1, at: at(2) })])
  await settled(seeder, A)
  t.absent(entry.indexPaused, 'the removal freed room and the cursor resumed')
  t.alike(seeder.indexMember(A.key).posts, [2], 'only the surviving post is listed')
  t.is(seeder.indexPost(A.key, 1), null)
  t.alike(seeder.indexTopic('primeiro').items, [])
  t.is(seeder.indexCounts([]).complete, true)
})

test('deleting the newest profile version restores the previous name in account search', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [profileRecord({ name: 'Joaquina', at: at(0) }), profileRecord({ name: 'Beatriz', at: at(1) })]
  })
  await admit(A, assoc)
  await settled(seeder, A)
  t.is(seeder.indexSearch('beatriz').members[0].profileSeq, 2)
  t.alike(seeder.indexSearch('joaquina').members, [])

  await append(A, [deleteRecord({ seq: 2, at: at(2) })])
  await settled(seeder, A)
  t.alike(seeder.indexSearch('beatriz').members, [], 'the deleted name no longer matches')
  t.alike(seeder.indexSearch('joaquina').members, [{ author: A.key, profileSeq: 1, usernameSeq: null }], 'the previous version answers again')
  t.is(seeder.indexMember(A.key).profileSeq, 1, 'the hint points at the surviving version')
})

test('a failed read of the surviving profile is retried before the scan moves past the tombstone', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [profileRecord({ name: 'Joaquina', at: at(0) }), profileRecord({ name: 'Beatriz', at: at(1) })]
  })
  await admit(A, assoc)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)

  // The next read of the surviving profile (seq 1) fails once.
  const core = entry.core
  const get = core.get.bind(core)
  let failed = null
  const failedOnce = new Promise((resolve) => { failed = resolve })
  let armed = true
  core.get = async (i, opts) => {
    if (armed && i === 1) {
      armed = false
      setImmediate(failed)
      throw new Error('transient')
    }
    return get(i, opts)
  }

  await append(A, [deleteRecord({ seq: 2, at: at(2) })])
  await failedOnce
  await new Promise((resolve) => setImmediate(resolve))
  const search = seeder.indexSearch('joaquina')
  if (search.members.length === 0) t.is(search.complete, false, 'not complete while the surviving name is missing')
  t.ok(entry.scanned < A.diary.length, 'the scan has not moved past the tombstone')
  t.is(seeder.indexCounts([]).complete, false, 'answers are not complete')

  await until(() => seeder.indexSearch('joaquina').members.length === 1, { name: 'nome restante', timeoutMs: 20000 })
  t.alike(seeder.indexSearch('joaquina').members, [{ author: A.key, profileSeq: 1, usernameSeq: null }], 'the surviving name answers after the retry')
  t.alike(seeder.indexSearch('beatriz').members, [], 'the deleted name no longer matches')
  await until(() => seeder.indexSearch('joaquina').complete, { name: 'busca completa' })
  t.is(seeder.indexCounts([]).complete, true)
})

test('a surviving profile read that always fails stops retrying after a bounded number of passes', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [profileRecord({ name: 'Joaquina', at: at(0) }), profileRecord({ name: 'Beatriz', at: at(1) })]
  })
  await admit(A, assoc)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)

  const core = entry.core
  const get = core.get.bind(core)
  let failures = 0
  core.get = async (i, opts) => {
    if (i === 1) {
      failures++
      throw new Error('persistent')
    }
    return get(i, opts)
  }

  await append(A, [deleteRecord({ seq: 2, at: at(2) })])
  await until(() => failures > 0, { name: 'primeira falha' })
  // Each scheduled retry is fired at once instead of after SCAN_RETRY_MS.
  let fired = 0
  for (; fired < 30; fired++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    if (entry.scanRetry === null) break
    clearTimeout(entry.scanRetry)
    entry.scanRetry = null
    seeder._scanDiary(A.key, entry)
  }
  t.ok(fired < 30, 'the retries stop (' + fired + ' fired, ' + failures + ' failed reads)')
  t.is(failures, fired + 1, 'one failed read per pass')
  t.ok(entry.scanned < A.diary.length, 'the scan has not moved past the tombstone')
  t.is(seeder.indexCounts([]).complete, false, 'answers stay incomplete')
  t.is(seeder.indexSearch('joaquina').complete, false, 'search stays incomplete')
})

test('a foreign diary tombstone changes nothing in another diary', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'alheio', at: at(0) }), postRecord({ text: 'outro', at: at(1) })]
  })
  await admit(A, assoc)
  const B = await member(t, bootstrap, assoc, {
    records: () => [likeRecord({ to: { author: A.key, seq: 1 }, on: true, at: at(2) }), postRecord({ text: 'meu', at: at(3) })]
  })
  await admit(B, assoc)
  await settled(seeder, A)
  await settled(seeder, B)
  // B's tombstone names seq 2: B's own post, never A's block 2.
  await append(B, [deleteRecord({ seq: 2, at: at(4) })])
  await settled(seeder, B)
  t.alike(seeder.indexMember(A.key).posts, [2, 1])
  t.alike(seeder.indexCounts([ref(A.key, 1)]).counts, { [ref(A.key, 1)]: { replies: 0, quotes: 0, likes: 1, reposts: 0 } })
  t.alike(seeder.indexTopic('outro').items, [ref(A.key, 2)])
  t.ok(await seeder.postBlock(A.key, 2))
  t.alike(seeder.indexMember(B.key).posts, [], 'B removed only its own post')
  t.is(await seeder.postBlock(B.key, 2), null)
})

test('a restart rebuilds the same state from the stored blocks', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'reinicio some', at: at(0) }), postRecord({ text: 'reinicio fica', at: at(1) }), deleteRecord({ seq: 1, at: at(2) })]
  })
  await admit(A, assoc)
  const B = await member(t, bootstrap, assoc, {
    records: () => [likeRecord({ to: { author: A.key, seq: 1 }, on: true, at: at(3) }), likeRecord({ to: { author: A.key, seq: 2 }, on: true, at: at(4) })]
  })
  await admit(B, assoc)
  await settled(first.seeder, A)
  await settled(first.seeder, B)
  const snapshot = (seeder) => ({
    counts: seeder.indexCounts([ref(A.key, 1), ref(A.key, 2)]).counts,
    member: seeder.indexMember(A.key).posts,
    topic: seeder.indexTopic('reinicio').items
  })
  const before = snapshot(first.seeder)
  t.alike(before, {
    counts: { [ref(A.key, 2)]: { replies: 0, quotes: 0, likes: 1, reposts: 0 } },
    member: [2],
    topic: [ref(A.key, 2)]
  })
  await first.seeder.close()

  const second = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  await until(() => {
    const flags = second.seeder.indexCounts([])
    const topic = second.seeder.indexTopic('reinicio')
    return flags.complete && topic.complete
  }, { name: 'índices completos após reinício' })
  t.alike(snapshot(second.seeder), before, 'same answers after the restart')
  t.is(await second.seeder.postBlock(A.key, 1), null)
  t.ok(second.seeder._served.get(A.key).deleted.has(1))
})

test('mediaRead refuses a range listed by a tombstone unless a surviving post shows it', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 4,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 2)], at: at(1) }),
      postRecord({ text: 'outra foto', media: [descriptor(K, 3, 1)], at: at(2) }),
      postRecord({ text: 'link', preview: { url: 'https://example.org/post', host: 'example.org', title: 'Título', desc: '', image: descriptor(K, 4, 1) }, at: at(3) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 5, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  // The media core can finish downloading before the diary scan reaches the
  // posts that show it, and mediaRead fails closed until the scan catches up.
  await settled(seeder, A)
  t.ok(await seeder.mediaRead(A.key, K, 1, 2), 'served before the tombstone')

  await append(A, [
    deleteRecord({ seq: 2, at: at(4), media: [{ core: K, start: 1, blocks: 2 }] }),
    // Hand-made: block 4 is still shown by post 4, so it stays served. The
    // rule is per block: block 3, which nothing shows any more, is refused.
    deleteRecord({ seq: 3, at: at(5), media: [{ core: K, start: 3, blocks: 2 }] })
  ])
  await settled(seeder, A)
  t.is(await seeder.mediaRead(A.key, K, 1, 2), null, 'the deleted range is refused')
  t.is(await seeder.mediaRead(A.key, K, 2, 1), null, 'any block inside it is refused')
  t.ok(await seeder.mediaRead(A.key, K, 4, 1), 'a block a surviving post shows stays served')
  t.is(await seeder.mediaRead(A.key, K, 3, 1), null, 'a listed block no survivor shows is refused')
  t.is(await seeder.mediaRead(A.key, K, 3, 2), null)
  const mcore = seeder._mediaServed.get(K).core
  await until(async () => !(await mcore.has(1)) && !(await mcore.has(2)) && !(await mcore.has(3)), { name: 'mídia apagada' })
  t.ok(await mcore.has(4), 'a block a survivor shows keeps its bytes')
  t.ok(await mcore.has(0), 'the header is never cleared')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'a cleared block is not served')
})

test('a post of ten photos deleted by three split tombstones has every range refused, also after a restart', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // First run with the kill switch: the bytes stay stored, so a refusal
  // comes from the deletion bookkeeping and not from a missing block.
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })

  const A = await member(t, bootstrap, assoc, {
    media: 11,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'dez fotos', media: Array.from({ length: 10 }, (_, i) => descriptor(K, i + 1, 1)), at: at(1) }),
      postRecord({ text: 'fica', media: [descriptor(K, 11, 1)], at: at(2) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => first.events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => first.seeder._mediaServed.get(K)?.core.contiguousLength === 12, { name: 'mídia baixada' })
  await mediaGated(first.seeder, K)
  await settled(first.seeder, A)
  for (let b = 1; b <= 10; b++) t.ok(await first.seeder.mediaRead(A.key, K, b, 1), 'range ' + b + ' served before the delete')

  const tombs = deleteRecords({ seq: 2, at: at(3), media: Array.from({ length: 10 }, (_, i) => ({ core: K, start: i + 1, blocks: 1 })) })
  t.alike(tombs.map((r) => r.media.length), [4, 4, 2], 'three tombstones of 4 + 4 + 2 ranges')
  await append(A, tombs)
  await settled(first.seeder, A)

  const check = async (seeder, when) => {
    const entry = seeder._served.get(A.key)
    t.absent(entry.mediaIrregular, 'not irregular for media ' + when)
    t.ok(entry.deleted.has(2), 'the post is deleted ' + when)
    for (let b = 1; b <= 10; b++) t.is(await seeder.mediaRead(A.key, K, b, 1), null, 'range ' + b + ' refused ' + when)
    t.is(await seeder.mediaRead(A.key, K, 1, 10), null, 'the whole span refused ' + when)
    t.ok(await seeder.mediaRead(A.key, K, 11, 1), 'the surviving photo is served ' + when)
  }
  const mcore = first.seeder._mediaServed.get(K).core
  for (let b = 1; b <= 10; b++) t.ok(await mcore.has(b), 'block ' + b + ' kept under the kill switch')
  await check(first.seeder, 'after the tombstones')
  await first.seeder.close()

  const second = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const media = second.seeder._mediaServed.get(K)
  for (let b = 1; b <= 10; b++) t.absent(await media.core.has(b), 'block ' + b + ' cleared when start() resolves')
  t.ok(await media.core.has(11), 'the surviving photo keeps its bytes')
  await settled(second.seeder, A)
  await check(second.seeder, 'after the restart')
})

test('deleting the block the engagement cursor paused on resumes the cursor past it', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, indexMaxTargets: 1 })

  const elsewhere = 'cd'.repeat(32)
  const A = await member(t, bootstrap, assoc, {
    records: (key) => [
      postRecord({ text: 'raiz', at: at(0) }),
      postRecord({ text: 'resposta', replyTo: { author: key, seq: 1 }, at: at(1) }),
      // A second target does not fit: the cursor pauses here.
      postRecord({ text: 'recusada', replyTo: { author: elsewhere, seq: 1 }, at: at(2) }),
      postRecord({ text: 'depois', at: at(3) })
    ]
  })
  await admit(A, assoc)
  await settled(seeder, A, { paused: true })
  const entry = seeder._served.get(A.key)
  t.is(entry.indexed, 3, 'paused at the refused reply')

  // The refused block was never indexed: removing it frees nothing.
  await append(A, [deleteRecord({ seq: 3, at: at(4) })])
  await settled(seeder, A)
  t.absent(entry.indexPaused, 'the cursor skipped the deleted block')
  t.alike(seeder.indexMember(A.key).posts, [4, 2, 1], 'the later post is indexed')
  t.is(seeder.indexCounts([]).complete, true)
})

test('deleting the block the search cursor paused on resumes the cursor past it', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, topicPerAuthorMax: 1 })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'busca um', at: at(0) }), postRecord({ text: 'busca dois', at: at(1) })]
  })
  await admit(A, assoc)
  await until(() => seeder._served.get(A.key)?.topicPaused, { name: 'busca pausada' })
  const entry = seeder._served.get(A.key)
  t.is(entry.topicIndexed, 2, 'paused at the second post')

  // The refused block was never indexed: removing it frees nothing.
  await append(A, [deleteRecord({ seq: 2, at: at(2) })])
  await settled(seeder, A)
  t.absent(entry.topicPaused, 'the cursor skipped the deleted block')
  t.alike(seeder.indexTopic('busca').items, [ref(A.key, 1)])
  t.is(seeder.indexTopic('busca').complete, true)
})

test('answers are not complete while a scanned tombstone is still being applied', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'lenta', at: at(0) })]
  })
  await admit(A, assoc)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)

  // Holds the application of the tombstone (its target read) open.
  let release = null
  const gate = new Promise((resolve) => { release = resolve })
  let started = false
  const apply = seeder._applyDelete.bind(seeder)
  seeder._applyDelete = async (...args) => {
    started = true
    await gate
    return apply(...args)
  }
  await append(A, [deleteRecord({ seq: 1, at: at(1) })])
  await until(() => started && entry.indexed >= 2 && entry.topicIndexed >= 2, { name: 'cursores no fim' })
  const counts = seeder.indexCounts([ref(A.key, 1)])
  const topic = seeder.indexTopic('lenta')
  t.alike(topic.items, [ref(A.key, 1)], 'not applied yet')
  t.is(counts.complete, false, 'index answers are not complete')
  t.is(topic.complete, false, 'topic answers are not complete')

  release()
  await until(() => seeder.indexTopic('lenta').complete, { name: 'busca completa' })
  t.alike(seeder.indexTopic('lenta').items, [])
  t.is(seeder.indexCounts([]).complete, true)
})

test('mediaRead stops serving a range deleted while its reads are in flight', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 4,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 2)], at: at(1) }),
      postRecord({ text: 'outra', media: [descriptor(K, 3, 2)], at: at(2) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 5, { name: 'mídia baixada' })
  await mediaGated(seeder, K)

  // The next read of a media block (not the header) waits until released.
  const core = seeder._mediaServed.get(K).core
  const get = core.get.bind(core)
  let hold = null
  core.get = async (i, opts) => {
    if (hold !== null && i >= 1) {
      const h = hold
      hold = null
      h.started()
      await h.gate
    }
    return get(i, opts)
  }
  const holdNext = () => {
    let release = null
    let started = null
    const gate = new Promise((resolve) => { release = resolve })
    const begun = new Promise((resolve) => { started = resolve })
    hold = { gate, started }
    return { release, begun }
  }

  // The tombstone lands while the sizing read of the first block is pending.
  const first = holdNext()
  const pending = seeder.mediaRead(A.key, K, 1, 2)
  await first.begun
  await append(A, [deleteRecord({ seq: 2, at: at(3), media: [{ core: K, start: 1, blocks: 2 }] })])
  await settled(seeder, A)
  first.release()
  t.is(await pending, null, 'no answer for a range deleted mid-read')

  // An answer already handed out stops before a block deleted meanwhile.
  const read = await seeder.mediaRead(A.key, K, 3, 2)
  t.ok(read, 'served before the second tombstone')
  const it = read.blocks[Symbol.asyncIterator]()
  const second = holdNext()
  const next = it.next()
  await second.begun
  await append(A, [deleteRecord({ seq: 3, at: at(4), media: [{ core: K, start: 3, blocks: 2 }] })])
  await settled(seeder, A)
  second.release()
  t.alike(await next, { done: true, value: undefined }, 'the stream ends without the deleted bytes')
})

test('a tombstone deleted by a later tombstone no longer hides its target from postBlock', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // Hide only (the kill switch): with byte deletion the revived post's bytes
  // are already gone (the next test).
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })

  const A = await member(t, bootstrap, assoc, {
    media: 1,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'denunciada', media: [descriptor(K, 1, 1)], at: at(1) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 2, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)

  await append(A, [deleteRecord({ seq: 2, at: at(2), media: [{ core: K, start: 1, blocks: 1 }] })])
  await settled(seeder, A)
  t.is(await seeder.postBlock(A.key, 2), null, 'one tombstone hides the post')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'and its media')

  // Readers fold from the highest seq down: the second tombstone deletes the
  // first, which then has no effect, so the post shows again.
  await append(A, [deleteRecord({ seq: 3, at: at(3) })])
  await settled(seeder, A)
  const answer = await seeder.postBlock(A.key, 2)
  t.ok(answer, 'moderation sees the post readers show')
  t.is(answer && JSON.parse(b4a.toString(answer.block)).text, 'denunciada')
  t.is(await seeder.postBlock(A.key, 3), null, 'the deleted tombstone is not served')
  // The media counters undo one level only, so a tombstone of a tombstone
  // makes the diary irregular and all of its media is refused (fail closed).
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'a tombstone of a tombstone closes the media of the diary')

  // A third tombstone deletes the second, so the first takes effect again.
  await append(A, [deleteRecord({ seq: 4, at: at(4) })])
  await settled(seeder, A)
  t.is(await seeder.postBlock(A.key, 2), null, 'hidden again, as readers fold it')
  t.ok(await seeder.postBlock(A.key, 3), 'the first tombstone is shown again')
  const core = seeder._served.get(A.key).core
  t.ok(await core.has(2), 'the kill switch keeps the bytes of the deleted post')
  t.ok(await seeder._mediaServed.get(K).core.has(1), 'and of its media')
})

test('a post a later tombstone gives back stays absent once cleared and is never fetched again', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, { records: () => [postRecord({ text: 'volta', at: at(0) })] })
  await admit(A, assoc)
  await settled(seeder, A)
  const core = seeder._served.get(A.key).core
  await append(A, [deleteRecord({ seq: 1, at: at(1) })])
  await settled(seeder, A)
  await until(async () => !(await core.has(1)), { name: 'post apagado' })

  // Self-only residual: the fold shows the post again, its bytes are gone.
  await append(A, [deleteRecord({ seq: 2, at: at(2) }), postRecord({ text: 'depois', at: at(3) })])
  await settled(seeder, A)
  await until(() => core.has(4), { name: 'bloco seguinte' })
  t.ok(await core.has(2), 'the deleted tombstone is kept')
  t.absent(await core.has(1), 'the revived post is not downloaded again')
  t.is(await seeder.postBlock(A.key, 1), null, 'nothing to serve for it')
  t.ok(await seeder.postBlock(A.key, 4), 'later blocks are served')
})

test('the clear does not wait for an index pass paused at the cap', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, indexPerAuthorMax: 1 })

  const A = await member(t, bootstrap, assoc, {
    records: () => [postRecord({ text: 'um', at: at(0) }), postRecord({ text: 'dois', at: at(1) }), postRecord({ text: 'tres', at: at(2) })]
  })
  await admit(A, assoc)
  await settled(seeder, A, { paused: true })
  const entry = seeder._served.get(A.key)
  // Hold the index paused even after the tombstone frees room.
  entry.indexPaused = true
  const indexDiary = seeder._indexDiary.bind(seeder)
  seeder._indexDiary = () => {}
  await append(A, [deleteRecord({ seq: 3, at: at(3) })])
  await until(() => entry.scanned >= A.diary.length, { name: 'varredura' })
  await until(async () => !(await entry.core.has(3)), { name: 'bloco apagado' })
  t.ok(entry.indexed <= 2, 'the index cursor is still behind (' + entry.indexed + ')')
  t.absent(await entry.core.has(3), 'the deleted block is cleared anyway')
  seeder._indexDiary = indexDiary
})

test('a restart clears what the stored tombstones delete before anything is fetched and keeps the holes', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // First run with the kill switch: the bytes stay stored.
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })
  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 1)], at: at(1) }),
      postRecord({ text: 'fica', media: [descriptor(K, 2, 1)], at: at(2) }),
      deleteRecord({ seq: 2, at: at(3), media: [{ core: K, start: 1, blocks: 1 }] })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => first.events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => first.seeder._mediaServed.get(K)?.core.contiguousLength === 3, { name: 'mídia baixada' })
  await mediaGated(first.seeder, K)
  await settled(first.seeder, A)
  t.ok(await first.seeder._served.get(A.key).core.has(2), 'kept under the kill switch')
  await first.seeder.close()

  const second = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const entry = second.seeder._served.get(A.key)
  const media = second.seeder._mediaServed.get(K)
  t.absent(await entry.core.has(2), 'the deleted post is cleared when start() resolves')
  t.absent(await media.core.has(1), 'and its media range')
  t.ok(await media.core.has(2), 'a live range keeps its bytes')
  t.is(entry.present, 5, 'the present length skips the hole')

  // The member (a stale peer still holding block 2 and media block 1) keeps
  // writing: later blocks flow, the holes are never fetched back.
  await append(A, [postRecord({ text: 'nova', at: at(4) })])
  await settled(second.seeder, A)
  await until(() => entry.core.has(5), { name: 'bloco novo' })
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.absent(await entry.core.has(2), 'the deleted post is not fetched again')
  t.absent(await media.core.has(1), 'nor its media')
  t.is(await second.seeder.mediaRead(A.key, K, 1, 1), null)
  t.ok(await second.seeder.mediaRead(A.key, K, 2, 1), 'the live photo is served')
  t.ok(await second.seeder.postBlock(A.key, 5))
})

test('mediaRead of one block stays fast with thousands of tombstones and media posts', async (t) => {
  t.timeout(300000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const N = 3000
  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => [mediaCoreRecord({ key: K, at: at(0) })]
  })
  const K = A.mediaKey
  const batch = []
  // Seqs 2..N+1: plain posts the tombstones target.
  for (let i = 0; i < N; i++) batch.push(postRecord({ text: 'alvo', at: at(1) }))
  // Seqs N+2..2N+1 show block 2; the one post at 2N+2 shows block 1.
  for (let i = 0; i < N; i++) batch.push(postRecord({ text: 'foto', media: [descriptor(K, 2, 1)], at: at(2) }))
  const liveSeq = 2 * N + 2
  batch.push(postRecord({ text: 'viva', media: [descriptor(K, 1, 1)], at: at(3) }))
  // Seqs 2N+3..3N+2: every tombstone lists block 1.
  for (let i = 0; i < N; i++) batch.push(deleteRecord({ seq: 2 + i, at: at(4), media: [{ core: K, start: 1, blocks: 1 }] }))
  await A.diary.append(batch)
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 3, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await until(() => seeder._served.get(A.key)?.scanned >= A.diary.length, { name: 'varredura completa', timeoutMs: 120000 })

  const timed = async (start, blocks) => {
    const began = process.hrtime.bigint()
    const read = await seeder.mediaRead(A.key, K, start, blocks)
    let n = 0
    if (read) for await (const raw of read.blocks) n += raw.byteLength
    return { read, n, ms: Number(process.hrtime.bigint() - began) / 1e6 }
  }
  const live = await timed(1, 1)
  t.ok(live.read, 'a block a surviving post shows stays served')
  t.is(live.n, MEDIA_BLOCK_BYTES)
  t.ok(live.ms < 100, 'one block served in ' + live.ms.toFixed(1) + ' ms')
  t.ok((await timed(2, 1)).read, 'a block no tombstone lists is served')

  await append(A, [deleteRecord({ seq: liveSeq, at: at(5) })])
  await until(() => seeder._served.get(A.key)?.scanned >= A.diary.length, { name: 'varredura completa' })
  const gone = await timed(1, 1)
  t.is(gone.read, null, 'the listed block is refused once nothing shows it')
  t.ok(gone.ms < 100, 'refused in ' + gone.ms.toFixed(1) + ' ms')
  t.is(await seeder.mediaRead(A.key, K, 1, 2), null, 'a range holding it is refused')
  t.ok(await seeder.mediaRead(A.key, K, 2, 1), 'the other block is still served')
})

test('media deletion state is kept for a bounded number of cores per diary, and a re-declared core is recounted', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const cap = MAX_MEDIA_BOUND + MAX_MEDIA_CORES
  const fakes = 5 * cap
  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => {
      const out = [
        mediaCoreRecord({ key: K, at: at(0) }),
        postRecord({ text: 'apagada', media: [descriptor(K, 1, 1)], at: at(0) }),
        deleteRecord({ seq: 2, at: at(0), media: [{ core: K, start: 1, blocks: 1 }] })
      ]
      // Many more declared cores than the cap: K's only declaration so far
      // is the oldest, so the scan evicts it.
      for (let i = 0; i < fakes; i++) out.push(mediaCoreRecord({ key: (i + 1).toString(16).padStart(64, '0'), at: at(1) }))
      // Declared again last (as web-member mediaPrepare does), K is in the
      // latest set and gets bound; the recount tracks it again.
      out.push(mediaCoreRecord({ key: K, at: at(2) }))
      out.push(postRecord({ text: 'foto', media: [descriptor(K, 2, 1)], at: at(3) }))
      return out
    }
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(async () => (await seeder._mediaServed.get(K)?.core.has(2)) === true, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)
  await until(() => !entry.mediaRecounting, { name: 'recontagem' })
  // A pass that stopped early may have pinned K before a later one evicted
  // it, so the recount is not certain: at most one ran.
  t.ok(entry.mediaRecounts <= 1, 'at most one recount ran')
  t.is(entry.media.size, cap, 'tracked cores stay at the cap')
  t.ok(entry.media.has(K), 'the re-declared bound core is tracked again after the recount')
  t.ok([...entry.media].every(([k, s]) => k === K || (s.live.size === 0 && s.del.size === 0)), 'a core no post or tombstone names holds no per-block entries')
  t.ok(await seeder.mediaRead(A.key, K, 2, 1), 'the new item in the re-declared core is served')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'a deleted range in it is still refused')
  t.is(await seeder.mediaRead(A.key, K, 1, 2), null)

  // Past the per-serve recount limit an untracked bound core stays refused.
  entry.mediaRecounts = cap
  entry.media.delete(K)
  await append(A, [postRecord({ text: 'mais', at: at(4) })])
  await settled(seeder, A)
  t.absent(entry.media.has(K), 'no recount past the limit')
  t.is(await seeder.mediaRead(A.key, K, 2, 1), null, 'a bound but untracked core is refused')
})

test('a core shown by a live post stays wanted after eviction from tracking, and a recount tracks it again', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const cap = MAX_MEDIA_BOUND + MAX_MEDIA_CORES
  const fakes = 5 * cap
  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => {
      const out = [
        mediaCoreRecord({ key: K, at: at(0) }),
        postRecord({ text: 'apagada', media: [descriptor(K, 1, 1)], at: at(0) }),
        deleteRecord({ seq: 2, at: at(0), media: [{ core: K, start: 1, blocks: 1 }] }),
        postRecord({ text: 'foto', media: [descriptor(K, 2, 1)], at: at(1) })
      ]
      // K is never declared again: only the live post keeps it wanted.
      for (let i = 0; i < fakes; i++) out.push(mediaCoreRecord({ key: (i + 1).toString(16).padStart(64, '0'), at: at(2) }))
      return out
    }
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(async () => (await seeder._mediaServed.get(K)?.core.has(2)) === true, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)
  await until(() => !entry.mediaRecounting, { name: 'recontagem' })
  t.absent(entry.latest.some((b) => b.key === K), 'K is out of the latest set')
  t.alike(entry.kept, [{ key: K, seq: 1 }], 'K is kept: a live post shows it')
  t.is(entry.coreRefs.get(K), 1, 'one live descriptor shows K')
  t.ok(entry.mediaRecounts <= 1, 'at most one recount ran')

  // Evicted from tracking: the end of the next pass recounts, exactly once.
  const before = entry.mediaRecounts
  entry.media.delete(K)
  await append(A, [postRecord({ text: 'mais', at: at(3) })])
  await settled(seeder, A)
  await until(() => !entry.mediaRecounting && entry.media.has(K), { name: 'recontagem forçada' })
  t.is(entry.mediaRecounts, before + 1, 'one recount ran')
  t.ok(entry.media.size <= cap, 'tracked cores stay within the cap')
  t.ok(entry.media.has(K), 'the kept core is tracked again')
  t.ok(seeder._media.has(K), 'still bound')
  t.ok(await seeder.mediaRead(A.key, K, 2, 1), 'the live item in the kept core is served')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'a range a tombstone deleted in it is refused')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a core shown only by a hidden post is not kept, while one a live post shows is', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const A = await member(t, bootstrap, assoc, {
    media: 1,
    cores: 6,
    records: (key, K, keys) => [
      mediaCoreRecord({ key: keys[0], at: at(0) }),
      postRecord({ text: 'oculto', media: [descriptor(keys[0], 1, 1)], at: at(1) }),
      mediaCoreRecord({ key: keys[1], at: at(2) }),
      postRecord({ text: 'fica', media: [descriptor(keys[1], 1, 1)], at: at(3) }),
      ...keys.slice(2).map((k, i) => mediaCoreRecord({ key: k, at: at(4 + i) }))
    ]
  })
  const [H, L] = A.mediaKeys
  const modKp = signingKeyPair()
  const mod = { kp: modKp, cert: createModeratorCert({ moderator: hex(modKp.publicKey), date: '2026-06-01T00:00:00.000Z' }, assoc.kp) }
  writeHiddenList(dataDir, createHiddenList({ seq: 1, hiddenPosts: [{ author: A.key, seq: 2 }] }, mod.kp, mod.cert))
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  await admit(A, assoc)
  await until(() => A.mediaKeys.slice(1).every((k) => seeder._media.has(k)), { name: 'cinco núcleos', timeoutMs: 60000 })
  await settled(seeder, A)
  await until(() => seeder._inflight.size === 0 && seeder._mediaReserved.size === 0 && seeder._drops.size === 0 && !seeder._media.has(H), { name: 'núcleo oculto fora' })
  const entry = seeder._served.get(A.key)
  t.ok(entry.hiddenSeqs.has(2), 'the post is hidden')
  t.alike(entry.kept, [{ key: L, seq: 3 }], 'only the core a live post shows is kept')
  t.absent(entry.coreRefs.has(H), 'the hidden post counts nothing live')
  t.alike(seeder.mediaKeys().sort(), A.mediaKeys.slice(1).sort())
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('a media core used before its declaration closes the media of the diary', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => [
      // Hand-made order: the post and the tombstone name K before K is
      // declared, so the counters never saw them while readers do.
      postRecord({ text: 'cedo', media: [descriptor(K, 1, 1)], at: at(0) }),
      deleteRecord({ seq: 1, at: at(1), media: [{ core: K, start: 1, blocks: 1 }] }),
      mediaCoreRecord({ key: K, at: at(2) }),
      postRecord({ text: 'depois', media: [descriptor(K, 2, 1)], at: at(3) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(async () => (await seeder._mediaServed.get(K)?.core.has(2)) === true, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  t.ok(seeder._served.get(A.key).mediaIrregular, 'the diary is irregular for media')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'the range readers treat as deleted is refused')
  t.is(await seeder.mediaRead(A.key, K, 2, 1), null, 'and every other range of the core')
})

test('nested tombstones close the media of the diary', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 1)], at: at(1) }),
      deleteRecord({ seq: 2, at: at(2), media: [{ core: K, start: 1, blocks: 1 }] }),
      deleteRecord({ seq: 3, at: at(3) }),
      // Readers fold T3 -> T2 -> T1: T1 takes effect again and the post is
      // deleted, while one-level counters would serve its media.
      deleteRecord({ seq: 4, at: at(4) }),
      postRecord({ text: 'viva', media: [descriptor(K, 2, 1)], at: at(5) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(async () => (await seeder._mediaServed.get(K)?.core.has(2)) === true, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  t.is(await seeder.postBlock(A.key, 2), null, 'postBlock follows the readers fold')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'the media of the deleted post is refused')
  t.is(await seeder.mediaRead(A.key, K, 2, 1), null, 'every range of the irregular diary is refused')
  const mcore = seeder._mediaServed.get(K).core
  await until(async () => !(await mcore.has(1)), { name: 'mídia do tombstone efetivo apagada' })
  t.absent(await mcore.has(1), 'the range of the effective tombstone is cleared')
  t.ok(await mcore.has(2), 'a range no effective tombstone lists keeps its bytes')
  t.absent(await seeder._served.get(A.key).core.has(2), 'the post the fold deletes is cleared')
  t.ok(await seeder._served.get(A.key).core.has(4), 'a deleted tombstone is never cleared')
})

test('an irregular diary does not read its tombstones back on a pass that changes nothing', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 3,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 1)], at: at(1) }),
      deleteRecord({ seq: 2, at: at(2), media: [{ core: K, start: 1, blocks: 1 }] }),
      deleteRecord({ seq: 3, at: at(3) }),
      deleteRecord({ seq: 4, at: at(4) }),
      postRecord({ text: 'viva', media: [descriptor(K, 2, 1)], at: at(5) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(async () => (await seeder._mediaServed.get(K)?.core.has(3)) === true, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)
  t.ok(entry.mediaIrregular, 'the diary is irregular for media')
  const mcore = seeder._mediaServed.get(K).core
  await until(async () => !(await mcore.has(1)), { name: 'mídia do tombstone efetivo apagada' })
  await until(() => entry.clearing === null, { name: 'limpeza parada' })

  const tombs = new Set([3, 4, 5])
  let tombReads = 0
  const get = entry.core.get.bind(entry.core)
  entry.core.get = (i, opts) => {
    if (tombs.has(i)) tombReads++
    return get(i, opts)
  }
  t.teardown(() => { delete entry.core.get })
  await append(A, [postRecord({ text: 'mais uma', at: at(6) })])
  await settled(seeder, A)
  await until(() => entry.clearing === null, { name: 'limpeza parada' })
  t.is(tombReads, 0, 'no tombstone is read again')
  t.is(await seeder.mediaRead(A.key, K, 2, 1), null, 'the irregular media is still refused')
  t.ok(await mcore.has(2), 'a range no effective tombstone lists keeps its bytes')

  await append(A, [deleteRecord({ seq: 6, at: at(7), media: [{ core: K, start: 2, blocks: 1 }] })])
  await settled(seeder, A)
  await until(async () => !(await mcore.has(2)), { name: 'mídia do novo tombstone apagada' })
  t.absent(await mcore.has(2), 'a new tombstone still clears its range')
  t.ok(await mcore.has(3), 'an unlisted range keeps its bytes')
  t.is(tombReads, 0, 'still without reading the tombstones back')
})

test('an honest diary with two media cores serves live ranges and refuses deleted ones', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 2,
    cores: 2,
    records: (key, K, [, L]) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      mediaCoreRecord({ key: L, at: at(1) }),
      postRecord({ text: 'k', media: [descriptor(K, 1, 2)], at: at(2) }),
      postRecord({ text: 'l1', media: [descriptor(L, 1, 1)], at: at(3) }),
      postRecord({ text: 'l2', media: [descriptor(L, 2, 1)], at: at(4) }),
      deleteRecord({ seq: 4, at: at(5), media: [{ core: L, start: 1, blocks: 1 }] })
    ]
  })
  const [K, L] = A.mediaKeys
  await admit(A, assoc)
  for (const k of [K, L]) {
    await until(() => events.find((e) => e.event === 'media-admitted' && e.key === k), { name: 'mídia admitida', timeoutMs: 30000 })
    await until(async () => { const c = seeder._mediaServed.get(k)?.core; return !!c && await c.has(2) && (k !== K || await c.has(1)) }, { name: 'mídia baixada' })
    await mediaGated(seeder, k)
  }
  await settled(seeder, A)
  t.is(seeder._served.get(A.key).media.size, 2)
  t.absent(seeder._served.get(A.key).mediaIrregular, 'an honest diary is not irregular')
  t.ok(await seeder.mediaRead(A.key, K, 1, 2), 'the first core is served')
  t.ok(await seeder.mediaRead(A.key, L, 2, 1), 'a live range of the second core is served')
  t.is(await seeder.mediaRead(A.key, L, 1, 1), null, 'its deleted range is refused')
})

test('mediaRead and postBlock answer nothing until the scan has caught up', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 2,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'some', media: [descriptor(K, 1, 1)], at: at(1) }),
      postRecord({ text: 'fica', media: [descriptor(K, 2, 1)], at: at(2) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 3, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  t.ok(await seeder.postBlock(A.key, 2))
  t.ok(await seeder.mediaRead(A.key, K, 1, 1))

  // The scan's read of the tombstone block waits until released.
  const entry = seeder._served.get(A.key)
  const tomb = A.diary.length
  const core = entry.core
  const get = core.get.bind(core)
  let release = null
  const gate = new Promise((resolve) => { release = resolve })
  let held = false
  core.get = async (i, opts) => {
    if (i === tomb) {
      held = true
      await gate
    }
    return get(i, opts)
  }
  await append(A, [deleteRecord({ seq: 2, at: at(3), media: [{ core: K, start: 1, blocks: 1 }] })])
  await until(() => held && core.contiguousLength > tomb, { name: 'varredura presa no tombstone' })
  t.ok(entry.scanned < core.contiguousLength, 'the scan is behind')
  t.is(await seeder.postBlock(A.key, 2), null, 'the deleted post is not served before its tombstone is scanned')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'nor its media')
  t.is(await seeder.postBlock(A.key, 3), null, 'nothing is served while behind')
  t.is(await seeder.mediaRead(A.key, K, 2, 1), null)

  release()
  await settled(seeder, A)
  t.is(await seeder.postBlock(A.key, 2), null, 'the deleted post stays refused')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null)
  t.ok(await seeder.postBlock(A.key, 3), 'the live post is served again')
  t.ok(await seeder.mediaRead(A.key, K, 2, 1), 'and its media')
})

test('mediaRead and postBlock answer nothing while a block below the signed length is missing', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const A = await member(t, bootstrap, assoc, {
    media: 1,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 1)], at: at(1) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 2, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  t.ok(await seeder.postBlock(A.key, 2))
  t.ok(await seeder.mediaRead(A.key, K, 1, 1))

  // Block 3 stays "missing" (an unknown hole: no tombstone names it),
  // while the tombstone above it at 4 is stored.
  const entry = seeder._served.get(A.key)
  const core = entry.core
  const gap = core.length
  const has = core.has.bind(core)
  const get = core.get.bind(core)
  let hidden = true
  core.has = async (i) => (hidden && i === gap) ? false : has(i)
  core.get = async (i, opts) => (hidden && i === gap) ? null : get(i, opts)
  await A.diary.append([
    postRecord({ text: 'lacuna', at: at(2) }),
    deleteRecord({ seq: 2, at: at(3), media: [{ core: K, start: 1, blocks: 1 }] })
  ])
  await until(() => core.length === gap + 2, { name: 'comprimento assinado' })
  let stored = false
  await until(() => {
    core.has(gap + 1).then((x) => { stored = x }, () => {})
    return stored
  }, { name: 'tombstone guardado' })
  await until(() => entry.scanned === gap && !entry.scanQueued, { name: 'varredura parada na lacuna' })
  t.is(await seeder.postBlock(A.key, 2), null, 'a post deleted above the gap is not served')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'nor its media')
  t.is(await seeder.postBlock(A.key, gap + 1), null, 'a block above the scan cursor is not served')
  await until(async () => !(await core.has(2)), { name: 'post apagado acima da lacuna' })
  t.absent(await core.has(2), 'the tombstone above the unknown hole is applied: its target is cleared')
  t.ok(entry.deleted.has(2), 'and it left the indexes')

  hidden = false
  seeder._onGrow(A.key, entry, core.length)
  await settled(seeder, A)
  t.is(await seeder.postBlock(A.key, 2), null, 'still refused once the tombstone is scanned')
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null)
  t.ok(await seeder.postBlock(A.key, gap), 'the block of the filled gap is served')
  await until(async () => !(await seeder._mediaServed.get(K).core.has(1)), { name: 'mídia apagada' })
  t.pass('the media range is cleared once the scan caught up')
})

test('a fresh seeder gets past a deleted block every peer already cleared', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, onPush: () => {} })

  const A = await member(t, bootstrap, assoc, {
    records: () => [
      postRecord({ text: 'um', at: at(1) }),
      postRecord({ text: 'dois', at: at(2) }),
      postRecord({ text: 'tres', at: at(3) }),
      deleteRecord({ seq: 2, at: at(4) }),
      postRecord({ text: 'cinco', at: at(5) })
    ]
  })
  // Cleared before the seeder ever sees the diary: no peer serves block 2.
  await A.diary.clear(2, 3)
  t.absent(await A.diary.has(2))
  await admit(A, assoc)
  const entry = seeder._served.get(A.key)
  t.is(entry.present, 6, 'the present length passes the targeted hole')
  await settled(seeder, A)
  await until(() => entry.pushNext >= 6, { name: 'cursor de push' })
  t.ok(entry.gone.has(2), 'the tombstone above the hole was learned')
  t.ok(entry.deleted.has(2), 'and its target left the indexes')
  t.ok(await seeder.postBlock(A.key, 5), 'the post after the hole is served')
  t.is(await seeder.postBlock(A.key, 2), null, 'the deleted post is not')
})

test('a restart prepares a bounded number of diaries at once, each cleared before its download', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // First run with the kill switch: every deleted block stays stored.
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })
  const members = []
  for (let n = 0; n < 5; n++) {
    const m = await member(t, bootstrap, assoc, {
      records: () => [
        postRecord({ text: 'apaga', at: at(1) }),
        postRecord({ text: 'fica', at: at(2) }),
        deleteRecord({ seq: 2, at: at(3) })
      ]
    })
    await admit(m, assoc)
    await settled(first.seeder, m)
    t.ok(await first.seeder._served.get(m.key).core.has(2))
    members.push(m)
  }
  await first.seeder.close()

  const second = newSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const s = second.seeder
  let active = 0
  let peak = 0
  const prepare = s._prepareDiary.bind(s)
  s._prepareDiary = async (...args) => {
    active++
    peak = Math.max(peak, active)
    try {
      return await prepare(...args)
    } finally {
      active--
    }
  }
  const atDownload = []
  const downloader = s._downloader.bind(s)
  s._downloader = (core, deleted, ...rest) => {
    atDownload.push(core.has(2))
    return downloader(core, deleted, ...rest)
  }
  await s.start()
  t.ok(peak >= 1 && peak <= 2, 'at most 2 diaries prepared at once (peak ' + peak + ')')
  t.is(atDownload.length, members.length, 'every stored diary was prepared')
  t.alike(await Promise.all(atDownload), members.map(() => false), 'each deleted block was cleared before its download began')
  for (const m of members) t.is(s._served.get(m.key).present, 4, 'the present length skips the hole')
})

// docs/protocol.md §12: a delete of a page-* record has no effect, and the
// seeder's own bookkeeping follows it (a leaked page key must not make the
// name index lose the end pointer, nor postBlock refuse the close). The real
// _applyDelete, _runIndex, _rebuildIndex and postBlock over an in-memory
// diary whose blocks arrive by hand.
const { createNameIndex } = require('../lib/name-index')
const { createEngagementIndex } = require('../lib/engagement-index')

const PAGE_AT = '2026-01-01T00:00:00.000Z'
const PAGE_KEY = 'a'.repeat(64)
const PAGE_DELEGATION = { association: 'b'.repeat(64), issuer: 'c'.repeat(64), issuerDate: PAGE_AT, issuerSignature: 'e'.repeat(128) }
const PAGE_BLOCKS = [
  { type: 'member-cert', cert: { member: PAGE_KEY } },
  { type: 'post', text: 'vazada', at: PAGE_AT, replyTo: null },
  { type: 'page-close', page: PAGE_KEY, gen: 2, at: PAGE_AT, nonce: 'c'.repeat(43), actor: 'd'.repeat(64), ...PAGE_DELEGATION, signature: 'a'.repeat(128), countersignature: 'b'.repeat(128) },
  { type: 'delete', seq: 2, at: PAGE_AT },
  { type: 'delete', seq: 1, at: PAGE_AT }
]

function pageFixture (held) {
  const seeder = Object.create(Seeder.prototype)
  Object.assign(seeder, {
    _index: createEngagementIndex(),
    _topics: { removePost () {}, removeDiary () { return false } },
    _postNotices: { removePost () {} },
    // The signatures are checked elsewhere (name-index.test.js): here only
    // the bookkeeping is.
    _names: createNameIndex({ maxAuthors: 16, verifyPage: () => true }),
    _indexQueue: Promise.resolve(),
    _indexStartup: null,
    _indexDropped: new Set(),
    _indexRebuildQueued: false,
    _served: new Map(),
    _admitted: new Map([[PAGE_KEY, true]]),
    _closing: false,
    _moderationGen: 0,
    _blocklist: null,
    _isBlocked: () => false,
    _topicDiary () {}
  })
  const entry = {
    gated: true,
    dropped: false,
    indexed: 1,
    indexPaused: false,
    indexQueued: false,
    indexRetry: null,
    indexReadFailures: 0,
    topicIndexed: 1,
    topicPaused: false,
    present: PAGE_BLOCKS.length,
    scanned: PAGE_BLOCKS.length,
    gone: new Set(),
    deleted: new Set(),
    hiddenSeqs: new Set(),
    tombstones: new Map(),
    effective: null,
    pageSeqs: new Set(),
    groupSeqs: new Set(),
    core: {
      fork: 0,
      length: PAGE_BLOCKS.length,
      has: async (i) => held.has(i),
      get: async (i) => held.has(i) ? b4a.from(JSON.stringify(PAGE_BLOCKS[i])) : null
    }
  }
  seeder._served.set(PAGE_KEY, entry)
  return { seeder, entry }
}

async function settleIndexQueue (seeder) {
  let queue
  do {
    queue = seeder._indexQueue
    await queue
    await new Promise((resolve) => setImmediate(resolve))
  } while (queue !== seeder._indexQueue)
}

async function learnTombstones (seeder, entry) {
  for (const seq of [3, 4]) {
    const r = PAGE_BLOCKS[seq]
    entry.tombstones.set(seq, r.seq)
    entry.effective = null
    entry.gone.add(r.seq)
    await seeder._applyDelete(PAGE_KEY, entry, seq, r, { media: false })
  }
}

test('a leaked-key tombstone of the page-close learned before the close arrives keeps the end pointer, after a rebuild too, and postBlock serves the close', async (t) => {
  // The tombstones are known (stored above a hole, or arrived above the
  // scan cursor) before the close itself is held.
  const held = new Set([0, 1, 3, 4])
  const { seeder, entry } = pageFixture(held)
  await learnTombstones(seeder, entry)
  held.add(2)
  held.delete(1)
  seeder._indexDiary(PAGE_KEY, entry)
  await settleIndexQueue(seeder)
  t.is(seeder._names.endSeq(PAGE_KEY), 2, 'the name index keeps the verified end pointer (/index/page-end)')

  // The scan (or a download below its cursor) reads the close once.
  await seeder._pageArrived(PAGE_KEY, entry, 2)
  t.absent(entry.deleted.has(2), 'the close leaves the deleted bookkeeping')
  t.ok(entry.deleted.has(1), 'the deleted post stays deleted')
  t.absent(seeder._effectiveDeleted(entry).has(2), 'nor is it in the readers\' fold')
  t.ok(seeder._effectiveDeleted(entry).has(1))

  seeder._rebuildIndex()
  await settleIndexQueue(seeder)
  t.is(entry.indexed, PAGE_BLOCKS.length, 'the rebuild rescanned the diary')
  t.is(seeder._names.endSeq(PAGE_KEY), 2, 'the end pointer survives an index rebuild')

  const served = await seeder.postBlock(PAGE_KEY, 2)
  t.ok(served, 'postBlock serves the page-close')
  t.is(JSON.parse(b4a.toString(served.block)).type, 'page-close')
  t.is(await seeder.postBlock(PAGE_KEY, 1), null, 'the deleted post is still refused')
})

test('a leaked-key tombstone of a held page-close never enters the deleted bookkeeping', async (t) => {
  const { seeder, entry } = pageFixture(new Set([0, 2, 3, 4]))
  await learnTombstones(seeder, entry)
  t.absent(entry.deleted.has(2), 'the held close is not deleted')
  t.ok(entry.pageSeqs.has(2))
  t.alike([...seeder._effectiveDeleted(entry)], [1], 'only the post is in the readers\' fold')
  seeder._rebuildIndex()
  await settleIndexQueue(seeder)
  t.is(seeder._names.endSeq(PAGE_KEY), 2)
  t.ok(await seeder.postBlock(PAGE_KEY, 2), 'postBlock serves the close')
})

// docs/protocol.md "Deletion": a delete of a group-join, group-confirm or
// group-cut has no effect. A group-join that was a hole when the scan
// passed it is folded into the diary's group bindings when it arrives.
const GROUP_AT = '2026-01-01T00:00:00.000Z'
const GROUP_DIARY = 'a1'.repeat(32)
const GROUP_KEY = 'b2'.repeat(32)
const GROUP_WRITER = 'c3'.repeat(32)
const GROUP_BLOCKS = [
  { type: 'member-cert', cert: { member: GROUP_DIARY } },
  { type: 'group-join', group: GROUP_KEY, writer: GROUP_WRITER, on: true, at: GROUP_AT },
  { type: 'post', text: 'oi', at: GROUP_AT, replyTo: null },
  { type: 'delete', seq: 1, at: GROUP_AT },
  { type: 'delete', seq: 2, at: GROUP_AT }
]

function groupFixture (held, blocks = GROUP_BLOCKS) {
  const reconciled = []
  const seeder = Object.create(Seeder.prototype)
  Object.assign(seeder, {
    _index: createEngagementIndex(),
    _topics: { removePost () {} },
    _postNotices: { removePost () {} },
    _names: { forget: () => false, note () {}, hints: () => ({ profileSeq: null }) },
    _served: new Map(),
    _closing: false,
    _reconcileGroups: (diary, entry) => reconciled.push([diary, [...entry.groupLive.keys()]])
  })
  const entry = {
    gated: true,
    dropped: false,
    indexed: blocks.length,
    indexPaused: false,
    topicIndexed: blocks.length,
    topicPaused: false,
    present: blocks.length,
    scanned: blocks.length,
    gone: new Set(),
    deleted: new Set(),
    tombstones: new Map(),
    effective: null,
    pageSeqs: new Set(),
    groupSeqs: new Set(),
    groupDecls: new Map(),
    groupBound: new Map(),
    groupWalks: new Map(),
    groupEvents: new Map(),
    groupLive: new Map(),
    groupRefused: new Map(),
    recent: [],
    core: {
      fork: 0,
      length: blocks.length,
      has: async (i) => held.has(i),
      get: async (i) => held.has(i) ? b4a.from(JSON.stringify(blocks[i])) : null
    }
  }
  seeder._served.set(GROUP_DIARY, entry)
  return { seeder, entry, reconciled }
}

async function learnGroupTombstones (seeder, entry) {
  for (const seq of [3, 4]) {
    const r = GROUP_BLOCKS[seq]
    entry.tombstones.set(seq, r.seq)
    entry.effective = null
    entry.gone.add(r.seq)
    await seeder._applyDelete(GROUP_DIARY, entry, seq, r, { media: false })
  }
}

test('a deleted group-join that arrives after the scan is folded into the diary bindings', async (t) => {
  const held = new Set([0, 2, 3, 4])
  const { seeder, entry, reconciled } = groupFixture(held)
  await learnGroupTombstones(seeder, entry)
  t.absent(entry.groupLive.has(GROUP_WRITER), 'the join was a hole at scan time')

  held.add(1)
  await seeder._pageArrived(GROUP_DIARY, entry, 1)
  t.absent(entry.deleted.has(1), 'the join leaves the deleted bookkeeping')
  t.ok(entry.deleted.has(2), 'the deleted post stays deleted')
  t.alike([...seeder._effectiveDeleted(entry)], [2], 'only the post is in the readers\' fold')
  t.alike(entry.groupLive.get(GROUP_WRITER), { group: GROUP_KEY, seq: 1, left: false }, 'the writer is live in the diary bindings')
  t.alike(reconciled, [[GROUP_DIARY, [GROUP_WRITER]]], 'the group cores are reconciled once with the new binding')

  await seeder._pageArrived(GROUP_DIARY, entry, 1)
  t.is(reconciled.length, 1, 'a second arrival changes nothing')
})

// Eight writers fill the diary's slots (seq 1 to 8), a cut 0 releases the
// first (seq 9), a ninth writer joins (seq 10) and the cut is deleted
// (seq 11). The cut was a hole when the scan passed it: the walk, which the
// scan steps in seq order, must take it at its seq when it arrives.
const CUT_WRITERS = Array.from({ length: 9 }, (_, i) => (0xd0 + i).toString(16).repeat(32))
const CUT_BLOCKS = [
  { type: 'member-cert', cert: { member: GROUP_DIARY } },
  ...CUT_WRITERS.slice(0, 8).map((writer) => ({ type: 'group-join', group: GROUP_KEY, writer, on: true, at: GROUP_AT })),
  { type: 'group-cut', group: GROUP_KEY, writer: CUT_WRITERS[0], cut: 0, at: GROUP_AT },
  { type: 'group-join', group: GROUP_KEY, writer: CUT_WRITERS[8], on: true, at: GROUP_AT },
  { type: 'delete', seq: 9, at: GROUP_AT }
]

test('a deleted group-cut that arrives after the scan steps the slot walk at its seq', async (t) => {
  const held = new Set(CUT_BLOCKS.keys())
  const { seeder, entry } = groupFixture(held, CUT_BLOCKS)
  // The scan's group records, in seq order, through the same fold.
  for (const seq of [1, 2, 3, 4, 5, 6, 7, 8, 10]) await seeder._pageArrived(GROUP_DIARY, entry, seq)
  t.ok(entry.groupLive.has(CUT_WRITERS[0]), 'before the cut the first writer counts')
  t.absent(entry.groupLive.has(CUT_WRITERS[8]), 'and the ninth finds no slot')

  await seeder._pageArrived(GROUP_DIARY, entry, 9)
  t.alike(entry.groupLive.get(CUT_WRITERS[0]), { group: GROUP_KEY, seq: 1, left: true }, 'the deleted cut released the first writer')
  t.alike(entry.groupLive.get(CUT_WRITERS[8]), { group: GROUP_KEY, seq: 10, left: false }, 'the ninth takes the slot it freed')
})

test('a deleted cut that arrives after the scan tries again the join it lowers the cut of (#350)', async (t) => {
  const held = new Set(CUT_BLOCKS.keys())
  const { seeder, entry } = groupFixture(held, CUT_BLOCKS)
  for (const seq of [1, 2, 3, 4, 5, 6, 7, 8, 10]) await seeder._pageArrived(GROUP_DIARY, entry, seq)
  // Refused at their joins (a boxless writer of a private group, a core
  // past its quota): only a lower cut on the writer lifts that.
  entry.groupRefused.set(CUT_WRITERS[0], 1)
  entry.groupRefused.set(CUT_WRITERS[1], 2)

  await seeder._pageArrived(GROUP_DIARY, entry, 9)
  t.absent(entry.groupRefused.has(CUT_WRITERS[0]), 'the writer the late cut released is tried again')
  t.is(entry.groupRefused.get(CUT_WRITERS[1]), 2, 'a writer it does not cut stays refused')
})

// A writer's first on join (seq 1) is deleted (seq 4), a cut freezes it
// (seq 2) and a repeated on join (seq 3) makes the scan count it, with no
// cut: the join was a hole when the scan passed it, so the cut found the
// writer uncounted and was ignored.
const LATE_JOIN_BLOCKS = [
  { type: 'member-cert', cert: { member: GROUP_DIARY } },
  { type: 'group-join', group: GROUP_KEY, writer: GROUP_WRITER, on: true, at: GROUP_AT },
  { type: 'group-cut', group: GROUP_KEY, writer: GROUP_WRITER, cut: 3, at: GROUP_AT },
  { type: 'group-join', group: GROUP_KEY, writer: GROUP_WRITER, on: true, at: GROUP_AT },
  { type: 'delete', seq: 1, at: GROUP_AT }
]

test('a deleted join that arrives after the scan tries again the join whose cut it brings back (#350)', async (t) => {
  const held = new Set(LATE_JOIN_BLOCKS.keys())
  const { seeder, entry } = groupFixture(held, LATE_JOIN_BLOCKS)
  for (const seq of [2, 3]) await seeder._pageArrived(GROUP_DIARY, entry, seq)
  t.is(entry.groupWalks.get(GROUP_KEY).cut.has(GROUP_WRITER), false, 'the scan ignored the cut')
  // Refused at the repeated join (past its quota with no cut).
  entry.groupRefused.set(GROUP_WRITER, 3)

  await seeder._pageArrived(GROUP_DIARY, entry, 1)
  t.is(entry.groupWalks.get(GROUP_KEY).cut.get(GROUP_WRITER), 3, 'the late join brings the cut back')
  t.absent(entry.groupRefused.has(GROUP_WRITER), 'and the writer is tried again')
})

// A member joined a writer (seq 1), left (seq 2, the join off) and deleted
// the join (seq 3). The scan passed the join as a hole: when it arrives the
// walk counts the writer, which readers then check by that on join.
const LEFT_BLOCKS = [
  { type: 'member-cert', cert: { member: GROUP_DIARY } },
  { type: 'group-join', group: GROUP_KEY, writer: GROUP_WRITER, on: true, at: GROUP_AT },
  { type: 'group-join', group: GROUP_KEY, writer: GROUP_WRITER, on: false, at: GROUP_AT },
  { type: 'delete', seq: 1, at: GROUP_AT }
]

test('a deleted on join that arrives after the scan lists its left writer by that join (#350)', async (t) => {
  const held = new Set(LEFT_BLOCKS.keys())
  const { seeder, entry, reconciled } = groupFixture(held, LEFT_BLOCKS)
  await seeder._pageArrived(GROUP_DIARY, entry, 2)
  t.absent(entry.groupLive.has(GROUP_WRITER), 'an off join alone counts no writer')

  await seeder._pageArrived(GROUP_DIARY, entry, 1)
  t.alike(entry.groupLive.get(GROUP_WRITER), { group: GROUP_KEY, seq: 1, left: true }, 'listed left by the late on join, never the off one')
  t.alike(reconciled.at(-1), [GROUP_DIARY, [GROUP_WRITER]], 'the group cores are reconciled with it')
})

test('a held group-join a tombstone targets never enters the deleted bookkeeping', async (t) => {
  const { seeder, entry } = groupFixture(new Set([0, 1, 2, 3, 4]))
  await learnGroupTombstones(seeder, entry)
  t.absent(entry.deleted.has(1), 'the held join is not deleted')
  t.ok(entry.groupSeqs.has(1))
  t.alike([...seeder._effectiveDeleted(entry)], [2], 'only the post is in the readers\' fold')
})

// Copies every block of `core` (in `from`) into the bare store `to`.
async function backupCore (from, to, core) {
  const a = from.replicate(true)
  const b = to.replicate(false)
  a.pipe(b).pipe(a)
  try {
    const copy = to.get({ key: core.key })
    await copy.ready()
    for (let i = 0; i < core.length; i++) await copy.get(i, { timeout: 10000 })
  } finally {
    a.destroy()
    b.destroy()
  }
}

test('a deleted group-join the seeder learns before holding it is fetched once a peer has it, and folded', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const group = 'd4'.repeat(32)
  const first = 'e5'.repeat(32)
  const second = 'f6'.repeat(32)
  const A = await member(t, bootstrap, assoc, {
    records: () => [
      groupJoinRecord({ group, writer: first, on: true, at: at(1) }),
      groupJoinRecord({ group, writer: second, on: true, at: at(2) }),
      deleteRecord({ seq: 2, at: at(3) }),
      postRecord({ text: 'depois', at: at(4) })
    ]
  })
  const backup = new Corestore(tmpDir(t, 'varanda-backup-'))
  await backup.ready()
  t.teardown(() => backup.close(), { force: true })
  await backupCore(A.store, backup, A.diary)
  // Nobody serves the deleted join when the seeder first meets the diary.
  await A.diary.clear(2, 3)
  await admit(A, assoc)
  await settled(seeder, A)
  const entry = seeder._served.get(A.key)
  t.ok(entry.gone.has(2), 'the tombstone was learned first')
  t.absent(await entry.core.has(2), 'the deleted join is not held yet')
  t.absent(entry.groupDecls.has(second), 'nor folded')
  t.ok(entry.grouped, 'the diary holds a group record')

  // The member gets the block back: a peer now has it.
  const a = A.store.replicate(true)
  const b = backup.replicate(false)
  a.pipe(b).pipe(a)
  t.teardown(() => { a.destroy(); b.destroy() })
  await A.diary.get(2, { timeout: 10000 })
  await until(() => entry.core.has(2), { name: 'join apagado buscado', timeoutMs: 20000 })
  await until(() => entry.groupSeqs.has(2), { name: 'join apagado lido' })
  t.alike(entry.groupDecls.get(second), { group, on: true, seq: 2, at: at(2) }, 'the join is folded into the diary bindings')
  t.absent(entry.deleted.has(2), 'it leaves the deleted bookkeeping')
  t.absent(seeder._effectiveDeleted(entry).has(2), 'and the readers\' fold')
  t.ok(await entry.core.has(2), 'the block is kept')
})

test('seeder recount keeps a preview thumbnail live until the last reference is deleted', async (t) => {
  const key = 'aa'.repeat(32)
  const K = 'bb'.repeat(32)
  const image = descriptor(K, 1, 1)
  const preview = { url: 'https://example.org/post', host: 'example.org', title: 'Título', desc: '', image }
  const blocks = [null, mediaCoreRecord({ key: K }), postRecord({ text: 'link', preview }), postRecord({ text: 'same image', preview })]
  const entry = { dropped: false, scanned: blocks.length, latest: [{ key: K }], mediaRecounts: 0, gone: new Set(), tombstones: new Map(), mediaIrregular: false, core: { get: async i => blocks[i] === null ? null : b4a.from(JSON.stringify(blocks[i])) } }
  const seeder = Object.create(Seeder.prototype)
  seeder._served = new Map([[key, entry]])
  seeder._closing = false
  await seeder._recountMedia(key, entry)
  t.is(entry.media.get(K).live.get(1), 2)
  t.alike(entry.mediaRefs.get(2), [{ core: K, start: 1, blocks: 1 }])
  blocks.push(deleteRecord({ seq: 2, media: [{ core: K, start: 1, blocks: 1 }] }))
  entry.scanned = blocks.length
  await seeder._recountMedia(key, entry)
  t.is(entry.media.get(K).live.get(1), 1)
  t.is(entry.media.get(K).dead, 0, 'another preview still shows the thumbnail')
  blocks.push(deleteRecord({ seq: 3, media: [{ core: K, start: 1, blocks: 1 }] }))
  entry.scanned = blocks.length
  await seeder._recountMedia(key, entry)
  t.absent(entry.media.get(K).live.has(1))
  t.is(entry.media.get(K).dead, 1)
})

// A 1-block thumbnail (at most MAX_THUMB_BYTES) of a still photo.
function thumb (core, start) {
  return { core, mime: 'image/jpeg', start, blocks: 1, bytes: 1000, sha256: 'cd'.repeat(32), width: 64, height: 64 }
}

test('a thumbnail range is refused once its post is deleted, even by a writer from before thumbnails', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })

  // Post 2 (photos 1, 2; thumbnails 3, 4) and post 4 (photo 5, thumbnail 6).
  const A = await member(t, bootstrap, assoc, {
    media: 6,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'duas', media: [descriptor(K, 1, 1), descriptor(K, 2, 1)], at: at(1) }),
      postThumbsRecord({ seq: 2, thumbs: [thumb(K, 3), thumb(K, 4)], at: at(1) }),
      postRecord({ text: 'uma', media: [descriptor(K, 5, 1)], at: at(2) }),
      postThumbsRecord({ seq: 4, thumbs: [thumb(K, 6)], at: at(2) })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => seeder._mediaServed.get(K)?.core.contiguousLength === 7, { name: 'mídia baixada' })
  await mediaGated(seeder, K)
  await settled(seeder, A)
  for (let b = 1; b <= 6; b++) t.ok(await seeder.mediaRead(A.key, K, b, 1), 'range ' + b + ' served while live')
  const entry = seeder._served.get(A.key)
  t.is(entry.media.get(K).live.get(3), 1, 'a live thumbnail is counted')

  // Written by an old build: the tombstone lists only the full-size ranges.
  await append(A, [deleteRecord({ seq: 2, at: at(3), media: [{ core: K, start: 1, blocks: 1 }, { core: K, start: 2, blocks: 1 }] })])
  await settled(seeder, A)
  t.absent(entry.mediaIrregular)
  t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'the photo is refused')
  t.is(await seeder.mediaRead(A.key, K, 3, 1), null, 'its thumbnail is refused with no later append')
  t.is(await seeder.mediaRead(A.key, K, 4, 1), null)
  t.is(await seeder.mediaRead(A.key, K, 3, 2), null)
  t.ok(await seeder.mediaRead(A.key, K, 5, 1), 'the other post keeps its photo')
  t.ok(await seeder.mediaRead(A.key, K, 6, 1), 'and its live thumbnail')
  t.absent(entry.media.get(K).live.has(3), 'the dead thumbnail is not counted live')
  t.is(entry.media.get(K).live.get(6), 1)

  // The orphaned record itself is tombstoned later: still refused, and the
  // counters do not change.
  await append(A, [deleteRecord({ seq: 3, at: at(4), media: [{ core: K, start: 3, blocks: 2 }] })])
  await settled(seeder, A)
  t.is(await seeder.mediaRead(A.key, K, 3, 1), null, 'still refused after the record is tombstoned')
  t.ok(await seeder.mediaRead(A.key, K, 6, 1))
})

test('a thumbnail scanned after its post was deleted never counts live, and a restart agrees', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })

  const A = await member(t, bootstrap, assoc, {
    media: 3,
    records: (key, K) => [
      mediaCoreRecord({ key: K, at: at(0) }),
      postRecord({ text: 'foto', media: [descriptor(K, 1, 1)], at: at(1) }),
      postThumbsRecord({ seq: 2, thumbs: [thumb(K, 2)], at: at(1) }),
      postRecord({ text: 'fica', media: [descriptor(K, 3, 1)], at: at(2) }),
      // A new writer lists the thumbnail range too.
      ...deleteRecords({ seq: 2, at: at(3), media: [{ core: K, start: 1, blocks: 1 }, { core: K, start: 2, blocks: 1 }] })
    ]
  })
  const K = A.mediaKey
  await admit(A, assoc)
  await until(() => first.events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'mídia admitida', timeoutMs: 30000 })
  await until(() => first.seeder._mediaServed.get(K)?.core.contiguousLength === 4, { name: 'mídia baixada' })
  await mediaGated(first.seeder, K)
  await settled(first.seeder, A)
  const check = async (seeder, when) => {
    t.is(await seeder.mediaRead(A.key, K, 1, 1), null, 'photo refused ' + when)
    t.is(await seeder.mediaRead(A.key, K, 2, 1), null, 'thumbnail refused ' + when)
    t.ok(await seeder.mediaRead(A.key, K, 3, 1), 'the live photo is served ' + when)
    const state = seeder._served.get(A.key).media.get(K)
    t.absent(state.live.has(2), 'no live count for the dead thumbnail ' + when)
    t.is(state.live.get(3), 1)
  }
  await check(first.seeder, 'on the first scan')
  await first.seeder.close()
  const second = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  await settled(second.seeder, A)
  await check(second.seeder, 'after the restart')
})

test('seeder recount counts a post-thumbs only while its post is live, and takes back what a deleted tombstone added', async (t) => {
  const key = 'aa'.repeat(32)
  const K = 'bb'.repeat(32)
  const blocks = [null, mediaCoreRecord({ key: K }), postRecord({ text: 'foto', media: [descriptor(K, 1, 1)] }), postThumbsRecord({ seq: 2, thumbs: [thumb(K, 2)] })]
  const entry = { dropped: false, scanned: blocks.length, latest: [{ key: K }], mediaRecounts: 0, gone: new Set(), tombstones: new Map(), mediaIrregular: false, core: { get: async i => blocks[i] === null ? null : b4a.from(JSON.stringify(blocks[i])) } }
  const seeder = Object.create(Seeder.prototype)
  seeder._served = new Map([[key, entry]])
  seeder._closing = false
  await seeder._recountMedia(key, entry)
  t.is(entry.media.get(K).live.get(2), 1, 'the thumbnail counts while the post is live')
  t.alike(entry.mediaRefs.get(3), [{ core: K, start: 2, blocks: 1 }])
  // An old writer's tombstone: only the full-size range.
  blocks.push(deleteRecord({ seq: 2, media: [{ core: K, start: 1, blocks: 1 }] }))
  entry.scanned = blocks.length
  await seeder._recountMedia(key, entry)
  const state = entry.media.get(K)
  t.absent(state.live.has(2), 'no longer live')
  t.is(state.del.get(2), 1, 'and deleted')
  t.is(state.dead, 2, 'photo and thumbnail are both dead')
  t.absent(entry.mediaRefs.has(3))
  // A tombstone of that tombstone gives the post back and so its thumbnail.
  blocks.push(deleteRecord({ seq: 4 }))
  entry.scanned = blocks.length
  await seeder._recountMedia(key, entry)
  t.absent(entry.media.get(K).del.has(2), 'the thumbnail range is given back with the tombstone')
})

test('seeder recount ignores a tombstone of a group-join like the live scan, so its listed ranges are not deleted', async (t) => {
  const key = 'aa'.repeat(32)
  const K = 'bb'.repeat(32)
  const range = { core: K, start: 1, blocks: 1 }
  const blocks = [null, mediaCoreRecord({ key: K }), groupJoinRecord({ group: 'cc'.repeat(32), writer: 'dd'.repeat(32), on: true }), deleteRecord({ seq: 2, media: [range] })]
  const entry = { dropped: false, scanned: blocks.length, latest: [{ key: K }], mediaRecounts: 0, gone: new Set(), tombstones: new Map(), mediaIrregular: false, core: { get: async i => blocks[i] === null ? null : b4a.from(JSON.stringify(blocks[i])) } }
  const seeder = Object.create(Seeder.prototype)
  seeder._served = new Map([[key, entry]])
  seeder._closing = false
  await seeder._recountMedia(key, entry)
  t.absent(entry.media.get(K).del.has(1), 'the delete of a group-join lists nothing as deleted')
  t.absent(entry.mediaTombs.has(3), 'and counts as no media tombstone')
  // A post target, for contrast, still counts the listed range.
  blocks.push(postRecord({ text: 'foto', media: [descriptor(K, 2, 1)] }), deleteRecord({ seq: 4, media: [{ core: K, start: 2, blocks: 1 }] }))
  entry.scanned = blocks.length
  await seeder._recountMedia(key, entry)
  t.is(entry.media.get(K).del.get(2), 1, 'the delete of a post counts its ranges')
  t.absent(entry.media.get(K).del.has(1))
})

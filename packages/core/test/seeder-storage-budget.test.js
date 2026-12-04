// The seeder-wide storage budget (lib/storage-budget.js, docs/protocol.md
// section 5): admissions that would not fit budget - reserve are refused
// with storage-full, growth past the budget drops whole owners (largest
// first, ties to the newer admission) down to budget - reserve, and start()
// runs the same pass before the swarm, so a restart picks the same victims.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const Corestore = require('corestore')
const { discoveryKey } = require('hypercore-crypto')
const { testnet, until, localSwarmOptions } = require('./helpers/net')
const { tmpDir } = require('./helpers/tmp')
const { Seeder } = require('../lib/seeder')
const { createCert, createSeederCert, generateAssociationKeyPair } = require('../lib/cert')
const { createSwarm, joinAndFlush, topicFor, attachAdmission } = require('../lib/net')
const { memberCertRecord, postRecord, profileRecord, mediaCoreRecord, MEDIA_BLOCK_BYTES } = require('../lib/records')
const { mediaHeader } = require('../lib/media')
const { coreCharge } = require('../lib/storage-budget')
const groups = require('./helpers/seeder-groups')
const { groupPost } = require('../lib/group')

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

// A dropped root its creator bound keeps only that creator in goneRoots,
// with no issuer, as for any drop of a bound root: not a moderation
// outcome, so the entry refuses nothing while the creator is not blocked.
function creatorOnly (t, seeder, file, root, creator) {
  const gone = file.goneRoots || {}
  t.alike(Object.keys(gone), [root], 'only the bound root is remembered')
  t.is((gone[root] || {}).creator, creator)
  t.absent('issuer' in (gone[root] || {}), 'not a moderation outcome: no issuer')
  t.absent(file.revokedCreators)
  t.is(seeder._goneRootReason(root), null, 'it refuses nothing while the creator is not blocked')
}

function readAdmitted (dataDir) {
  return readFile(dataDir).admitted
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
    log: (e) => events.push(e),
    ...opts
  })
  t.teardown(() => seeder.close(), { force: true })
  return { seeder, events }
}

async function startSeeder (t, bootstrap, dataDir, opts) {
  const s = newSeeder(t, bootstrap, dataDir, opts)
  s.ready = await s.seeder.start()
  return s
}

// A member on the swarm: its diary (certificate, one post of `text`, one
// media-core record per media core, or the records `declare(keys)` returns)
// and `cores` raw media cores, each a header naming the diary plus `blocks`
// blocks.
async function member (t, bootstrap, assoc, { cores = 0, blocks = 1, text = 'oi', declare = null } = {}) {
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
    await core.append(b4a.from(JSON.stringify(mediaHeader({ diary: key }))))
    for (let b = 0; b < blocks; b++) await core.append(b4a.alloc(b === blocks - 1 ? 1000 : MEDIA_BLOCK_BYTES, (i * 7 + b) % 251))
    media.push(core)
  }
  await diary.append(memberCertRecord(validCert(assoc, key)))
  await diary.append(postRecord({ text }))
  const records = declare ? declare(media.map((c) => hex(c.key))) : media.map((c) => mediaCoreRecord({ key: hex(c.key) }))
  for (const r of records) await diary.append(r)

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
  return { store, diary, key, media, mediaKeys: media.map((c) => hex(c.key)), swarm, messages, seederPeer, message }
}

async function announce (m, assoc) {
  const peer = await m.seederPeer()
  peer.send({ type: 'announce', key: m.key, cert: validCert(assoc, m.key) })
  return peer
}

async function admit (m, assoc) {
  const peer = await announce(m, assoc)
  await m.message((x) => x.type === 'have' && x.key === m.key && x.length === m.diary.length, 'have ' + m.diary.length)
  return peer
}

async function stored (seeder, key) {
  return seeder.store.storage.hasCore(discoveryKey(b4a.from(key, 'hex')))
}

// A local diary of `posts` posts of `size` characters each.
async function localDiary (store, name, assoc, posts, size) {
  const core = store.get({ name, valueEncoding: 'json' })
  await core.ready()
  const key = hex(core.key)
  await core.append(memberCertRecord(validCert(assoc, key)))
  for (let i = 0; i < posts; i++) await core.append(postRecord({ text: String(i % 10).repeat(size) }))
  return core
}

// Copies a local core into the (stopped) seeder's main store.
async function preload (dataDir, srcStore, core) {
  const store = new Corestore(path.join(dataDir, 'store'))
  await store.ready()
  const replica = store.get({ key: core.key })
  await replica.ready()
  const s1 = srcStore.replicate(true)
  const s2 = store.replicate(false)
  s1.on('error', () => {})
  s2.on('error', () => {})
  s1.pipe(s2).pipe(s1)
  await replica.download({ start: 0, end: core.length }).done()
  s1.destroy()
  s2.destroy()
  await store.close()
}

function storageWarnings (events) {
  return events.filter((e) => e.event === 'warning' && (e.reason === 'storage-over-budget' || e.reason === 'storage-full'))
}

test('storage budget: an admission past budget - reserve is refused with storage-full; a served diary is still admitted', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc)
  const b = await member(t, bootstrap, assoc)
  const ca = coreCharge(a.diary)
  const cb = coreCharge(b.diary)
  // a fits, a + b does not.
  const storageBytes = ca + cb
  const storageReserve = cb - Math.floor(cb / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes, storageReserve })
  // A fresh admission is served before its replica holds the signed sizes:
  // its first charge must still be the reserved one.
  let firstServed = null
  const set = seeder._storage.set
  seeder._storage.set = (key, owner, charge) => {
    set(key, owner, charge)
    if (key === a.key && firstServed === null) firstServed = seeder._storage.stats().served
  }

  const pa = await admit(a, assoc)
  t.is(firstServed, ca, 'charged from the first set, before the replica holds the signed sizes')
  await announce(b, assoc)
  await b.message((m) => m.type === 'rejected' && m.key === b.key && m.reason === 'storage-full', 'storage-full')
  t.ok(events.some((e) => e.event === 'rejected' && e.key === b.key && e.reason === 'storage-full'), 'refusal logged')
  t.is(await stored(seeder, b.key), false, 'never opened in the main store')
  t.alike(seeder.admittedKeys(), [a.key])
  t.alike(Object.keys(readAdmitted(dataDir)), [a.key])
  t.alike(seeder.stats().storage, { used: ca, budget: storageBytes, reserve: storageReserve, dropped: 0 })
  t.ok(seeder.stats().storage.used <= storageBytes)

  // A re-announce of a served diary never meets the budget.
  pa.send({ type: 'announce', key: a.key, cert: validCert(assoc, a.key) })
  await until(() => a.messages.filter((m) => m.type === 'admitted' && m.key === a.key).length === 2, { name: 'admitted again' })
  t.absent(a.messages.some((m) => m.type === 'rejected'), 'never refused')
  t.is(storageWarnings(events).length, 0, 'no drop')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: with no room left no block 0 is fetched', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc)
  const b = await member(t, bootstrap, assoc)
  const ca = coreCharge(a.diary)
  const gated = []
  // budget - reserve is exactly a's charge.
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: 2 * ca, storageReserve: ca, gateHook: (key) => gated.push(key) })
  await admit(a, assoc)
  await announce(b, assoc)
  await b.message((m) => m.type === 'rejected' && m.key === b.key && m.reason === 'storage-full', 'storage-full')
  t.alike(gated, [a.key], 'the gate never ran for b')
  t.alike(seeder.admittedKeys(), [a.key])
})

test('storage budget: growth past the budget drops the largest owner with its media; a restart at the same budget drops nothing', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc, { cores: 1, blocks: 1 })
  const b = await member(t, bootstrap, assoc)
  const K = a.mediaKeys[0]
  const ca = coreCharge(a.diary) + coreCharge(a.media[0])
  const cb = coreCharge(b.diary)
  // Both fit; one more media block (MEDIA_BLOCK_BYTES) takes the total past
  // the budget, and dropping a alone brings it back under budget - reserve.
  const storageBytes = ca + cb + 16384
  const storageReserve = 8192
  const opts = { associationKey: assoc.hex, storageBytes, storageReserve }
  const first = await startSeeder(t, bootstrap, dataDir, opts)
  const { seeder, events } = first

  await admit(b, assoc)
  await admit(a, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'media-admitted', timeoutMs: 30000 })
  await until(() => seeder.stats().storage.used === ca + cb, { name: 'a, its media and b charged' })
  t.is(storageWarnings(events).length, 0, 'under the budget: no drop')

  await a.media[0].append(b4a.alloc(MEDIA_BLOCK_BYTES, 9))
  const grown = coreCharge(a.diary) + coreCharge(a.media[0])
  await a.message((m) => m.type === 'rejected' && m.key === a.key && m.reason === 'storage-full', 'rejected storage-full', 30000)
  await b.message((m) => m.type === 'rejected' && m.key === a.key && m.reason === 'storage-full', 'broadcast to every peer')
  const over = events.findIndex((e) => e.event === 'warning' && e.reason === 'storage-over-budget')
  t.ok(over >= 0, 'over-budget warning')
  t.is(events[over].budget, storageBytes)
  t.is(events[over].used, grown + cb, 'used before the drop')
  const victim = events.findIndex((e) => e.event === 'warning' && e.reason === 'storage-full' && e.key === a.key)
  t.ok(victim > over, 'victim warning after the pass warning')
  t.is(events[victim].bytes, grown, 'the owner charge: its diary and its media core')
  t.alike(storageWarnings(events).map((e) => e.key || null), [null, a.key], 'one pass, one victim')
  t.ok(events.some((e) => e.event === 'media-rejected' && e.key === K && e.reason === 'storage-full'), 'its media core went with it')
  t.ok(events.some((e) => e.event === 'rejected' && e.key === a.key && e.reason === 'storage-full'))

  await until(async () => seeder._drops.size === 0 && !(a.key in readAdmitted(dataDir)) && !(await stored(seeder, a.key)) && !(await stored(seeder, K)), { name: 'a purgado' })
  const file = readFile(dataDir)
  t.alike(Object.keys(file.admitted), [b.key])
  t.alike(file.media || {}, {})
  t.absent(file.goneRoots, 'not a moderation outcome')
  t.absent(file.revokedCreators, 'not a moderation outcome')
  t.alike(seeder.admittedKeys(), [b.key])
  t.alike(seeder.stats().storage, { used: cb, budget: storageBytes, reserve: storageReserve, dropped: 1 })
  t.ok(seeder.stats().storage.used <= storageBytes - storageReserve, 'served <= budget - reserve')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)

  // The same budget after the runtime drop: nothing more goes.
  await seeder.close()
  const second = await startSeeder(t, bootstrap, dataDir, opts)
  t.is(storageWarnings(second.events).length, 0, 'no drop at start')
  t.alike(second.ready.admitted, [b.key])
  t.alike(second.seeder.stats().storage, { used: cb, budget: storageBytes, reserve: storageReserve, dropped: 0 })
})

test('storage budget: a restart with a smaller budget drops largest first, ties to the newer admission, before ready', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const src = new Corestore(tmpDir(t, 'varanda-local-'))
  await src.ready()
  t.teardown(() => src.close(), { force: true })
  const big = await localDiary(src, 'big', assoc, 3, 900)
  const x = await localDiary(src, 'x', assoc, 2, 10)
  const y = await localDiary(src, 'y', assoc, 2, 10)
  const bigKey = hex(big.key)
  // The newer of the two equal diaries gets the larger key, so the newer
  // admission and the key order pick different victims.
  const [older, newer] = [hex(x.key), hex(y.key)].sort()
  const cBig = coreCharge(big)
  const cSmall = coreCharge(x)
  t.is(coreCharge(y), cSmall, 'the two small diaries tie')
  for (const core of [big, x, y]) await preload(dataDir, src, core)
  fs.writeFileSync(path.join(dataDir, 'admitted.json'), JSON.stringify({
    v: 1,
    admitted: { [bigKey]: validCert(assoc, bigKey), [older]: validCert(assoc, older), [newer]: validCert(assoc, newer) }
  }))
  await src.close()

  const roomy = await startSeeder(t, bootstrap, dataDir, {})
  t.is(storageWarnings(roomy.events).length, 0, 'the default budget holds them all')
  t.alike(roomy.ready.admitted, [bigKey, older, newer])
  t.is(roomy.seeder.stats().storage.used, cBig + 2 * cSmall)
  await roomy.seeder.close()

  // Over the budget by one byte; after big goes, the two small ones are
  // still over budget - reserve, so one of them goes too.
  const storageBytes = cBig + 2 * cSmall - 1
  const storageReserve = storageBytes - (cSmall + Math.floor(cSmall / 2))
  const opts = { storageBytes, storageReserve }
  const tight = await startSeeder(t, bootstrap, dataDir, opts)
  const readyAt = tight.events.findIndex((e) => e.event === 'ready')
  const warnings = storageWarnings(tight.events)
  t.alike(warnings.map((e) => [e.reason, e.key || null]), [['storage-over-budget', null], ['storage-full', bigKey], ['storage-full', newer]], 'largest first, then the newer admission')
  t.is(warnings[0].used, cBig + 2 * cSmall)
  t.is(warnings[1].bytes, cBig)
  t.is(warnings[2].bytes, cSmall)
  for (const key of [bigKey, newer]) {
    const i = tight.events.findIndex((e) => e.event === 'rejected' && e.key === key && e.reason === 'storage-full')
    t.ok(i >= 0 && i < readyAt, 'dropped before ready: ' + key.slice(0, 8))
    t.is(await stored(tight.seeder, key), false, 'purged before ready')
    t.absent(tight.seeder.swarm.status(discoveryKey(b4a.from(key, 'hex'))), 'topic never joined')
  }
  t.alike(tight.ready.admitted, [older])
  t.alike(Object.keys(readAdmitted(dataDir)), [older])
  const ready = tight.events[readyAt]
  t.alike(ready.cores.diaries, { kept: 1, dropped: 2 })
  t.alike(tight.seeder.stats().storage, { used: cSmall, budget: storageBytes, reserve: storageReserve, dropped: 2 })
  t.is(tight.events.filter((e) => e.event === 'fatal').length, 0)
  await tight.seeder.close()

  const again = await startSeeder(t, bootstrap, dataDir, opts)
  t.is(storageWarnings(again.events).length, 0, 'a second restart drops nothing more')
  t.alike(again.ready.admitted, [older])
  t.alike(again.events.find((e) => e.event === 'ready').cores.diaries, { kept: 1, dropped: 0 })
})

test('storage budget: a purge failure mid-drop at start fails the start and keeps the victim listed; the next start purges it', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const src = new Corestore(tmpDir(t, 'varanda-local-'))
  await src.ready()
  t.teardown(() => src.close(), { force: true })
  const big = await localDiary(src, 'big', assoc, 3, 900)
  const small = await localDiary(src, 'small', assoc, 1, 10)
  const bigKey = hex(big.key)
  const smallKey = hex(small.key)
  const storageBytes = coreCharge(big) + coreCharge(small) - 1
  for (const core of [big, small]) await preload(dataDir, src, core)
  fs.writeFileSync(path.join(dataDir, 'admitted.json'), JSON.stringify({
    v: 1,
    admitted: { [smallKey]: validCert(assoc, smallKey), [bigKey]: validCert(assoc, bigKey) }
  }))
  await src.close()

  const failing = newSeeder(t, bootstrap, dataDir, {
    storageBytes,
    purgeHook: async () => { throw new Error('falha simulada') }
  })
  await t.exception(failing.seeder.start(), /falha ao limpar núcleos na partida/, 'start fails')
  t.ok(failing.events.some((e) => e.event === 'warning' && e.reason === 'storage-full' && e.key === bigKey), 'big picked')
  t.ok(failing.events.some((e) => e.event === 'fatal' && e.key === bigKey && e.reason === 'purge-failed'))
  t.absent(failing.events.some((e) => e.event === 'ready'), 'never ready')
  t.alike(Object.keys(readAdmitted(dataDir)).sort(), [bigKey, smallKey].sort(), 'the victim stays listed')

  const next = await startSeeder(t, bootstrap, dataDir, { storageBytes })
  const warnings = storageWarnings(next.events)
  t.alike(warnings.map((e) => e.key || null), [null, bigKey], 'the same victim')
  t.alike(next.ready.admitted, [smallKey])
  t.alike(Object.keys(readAdmitted(dataDir)), [smallKey])
  t.is(await stored(next.seeder, bigKey), false, 'purged')
  t.is(next.events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a media core that does not fit is refused with storage-full, never stored', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const m = await member(t, bootstrap, assoc, { cores: 1, blocks: 3 })
  const K = m.mediaKeys[0]
  const cd = coreCharge(m.diary)
  const cm = coreCharge(m.media[0])
  // The diary fits; the diary and its media core do not.
  const storageBytes = cd + cm
  const storageReserve = cm - Math.floor(cm / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes, storageReserve })

  await admit(m, assoc)
  await until(() => events.find((e) => e.event === 'media-rejected' && e.key === K && e.reason === 'storage-full'), { name: 'media storage-full', timeoutMs: 30000 })
  await until(() => seeder._inflight.size === 0 && seeder._mediaReserved.size === 0, { name: 'nada em admissão' })
  t.is(await stored(seeder, K), false, 'never stored')
  t.alike(seeder.mediaKeys(), [])
  t.alike(readFile(dataDir).media || {}, {})
  t.alike(seeder.admittedKeys(), [m.key], 'the diary stays')
  t.alike(seeder.stats().storage, { used: cd, budget: storageBytes, reserve: storageReserve, dropped: 0 })
  t.absent(events.some((e) => e.event === 'media-admitted'), 'never admitted')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a group writer that does not fit after its fetch is refused with storage-full, never stored, and keeps the group\'s answers incomplete', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { A, B, R, W } = await groups.creatorAndMember(t, bootstrap, assoc)
  const cA = coreCharge(A.diary)
  const cR = coreCharge(A.cores.root)
  const cB = coreCharge(B.diary)
  const cW = coreCharge(B.cores.w)
  // A, R and B fit and leave room (so the pre-fetch check passes for W);
  // W's signed sizes do not fit, so its reservation after the fetch fails.
  const storageBytes = cA + cR + cB + cW
  const storageReserve = cW - Math.floor(cW / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes, storageReserve })

  await groups.admit(A, assoc)
  await groups.admitted(events, R)
  await groups.downloaded(seeder, R, 2)
  await groups.admit(B, assoc)
  await groups.rejected(events, W, 'storage-full')
  await until(() => groups.scansDone(seeder) && seeder._groupReserved.size === 0 && seeder._inflight.size === 0, { name: 'varreduras' })
  t.is(await stored(seeder, W), false, 'never stored')
  t.ok(await stored(seeder, R), 'the root that fit is stored')
  t.alike(Object.keys(groups.readGroups(dataDir)), [R], 'W never listed in admitted.json groups')
  t.alike(seeder.admittedKeys().sort(), [A.key, B.key].sort(), 'both diaries stay')
  t.alike(seeder.stats().storage, { used: cA + cR + cB, budget: storageBytes, reserve: storageReserve, dropped: 0 })
  t.ok(seeder._storage.room(), 'room left: the refusal came from the post-fetch reservation')
  t.absent(events.some((e) => e.event === 'group-admitted' && e.key === W), 'never admitted')

  // The seeder's own capacity, like group-full: answers about R stay
  // incomplete while the refusal holds.
  t.is(seeder.indexGroup(R).complete, false, 'W is missing for the seeder\'s own capacity')
  t.is(seeder.indexGroups(B.key).complete, false, 'and B\'s group list says so')
  t.is(seeder.indexGroupSearch('cadeiras').complete, false, 'and so does search')
  t.is(storageWarnings(events).length, 0, 'no drop')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a group root is its own owner, so its growth never drops the member whose join admitted it', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { A, B, R, W } = await groups.creatorAndMember(t, bootstrap, assoc)
  const root = A.cores.root
  const grown = []
  for (let i = 0; i < 8; i++) grown.push(groups.encode(groupPost({ text: 'x'.repeat(1000) })))
  const cA = coreCharge(A.diary)
  const cR0 = coreCharge(root)
  const cB = coreCharge(B.diary)
  const cW = coreCharge(B.cores.w)
  const cR1 = coreCharge({ length: root.length + grown.length, byteLength: root.byteLength + grown.reduce((n, b) => n + b.byteLength, 0) })
  t.ok(cR1 > cA + cR0 && cR1 > cB + cW, 'once grown, the root alone outweighs A with its first charge, and B')
  // Everything fits at first; R's growth passes the budget by one byte.
  // Dropping R alone brings what is served under the limit, and R no
  // longer fits there, so it is not admitted again at once.
  const storageBytes = cA + cB + cW + cR1 - 1
  const storageReserve = Math.floor((cR1 - 1 - cR0) / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes, storageReserve })

  await groups.admit(A, assoc)
  await groups.admitted(events, R)
  await groups.downloaded(seeder, R, root.length)
  await groups.admit(B, assoc)
  await groups.admitted(events, W)
  await groups.downloaded(seeder, W, B.cores.w.length)
  t.is(storageWarnings(events).length, 0, 'no drop before the growth')

  await root.append(grown)
  await until(() => events.some((e) => e.event === 'warning' && e.reason === 'storage-full'), { name: 'storage-full' })
  await until(() => !seeder._groupServed.has(R) && !(R in groups.readGroups(dataDir)) && seeder._drops.size === 0, { name: 'R purgado' })
  const drops = events.filter((e) => e.event === 'warning' && e.reason === 'storage-full')
  t.alike(drops.map((e) => e.key), [R], 'only the root is dropped')
  t.is(drops[0].bytes, cR1, 'charged to itself alone')
  t.alike(seeder.admittedKeys().sort(), [A.key, B.key].sort(), 'A, whose join admitted the root, stays')
  t.ok(seeder._storage.stats().served <= seeder._storage.limit, 'what is served fits the limit again')
  t.is(seeder.stats().storage.dropped, 1)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

function shareWarnings (events) {
  return events.filter((e) => e.event === 'warning' && e.reason === 'storage-member-over')
}

const GIB = 1024 * 1024 * 1024

test('storage budget: a media core past its member\'s fair share is refused with storage-full while the budget has room', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const m = await member(t, bootstrap, assoc, { cores: 1, blocks: 3 })
  const K = m.mediaKeys[0]
  const cd = coreCharge(m.diary)
  const cm = coreCharge(m.media[0])
  const storageMemberCap = cd + cm - 1
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })

  await admit(m, assoc)
  await until(() => events.find((e) => e.event === 'media-rejected' && e.key === K && e.reason === 'storage-full'), { name: 'media storage-full', timeoutMs: 30000 })
  await until(() => seeder._inflight.size === 0 && seeder._mediaReserved.size === 0, { name: 'nada em admissão' })
  t.is(await stored(seeder, K), false, 'never stored')
  t.alike(seeder.mediaKeys(), [])
  t.alike(seeder.admittedKeys(), [m.key], 'the diary stays')
  t.is(seeder.stats().storage.used, cd)
  t.ok(seeder._storage.room(), 'the budget has room: the refusal is the member\'s share')
  t.absent(events.some((e) => e.event === 'media-admitted'), 'never admitted')
  t.is(storageWarnings(events).length + shareWarnings(events).length, 0, 'no drop')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a group root past its member\'s fair share is dropped, never the member', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { A, B, R, W } = await groups.creatorAndMember(t, bootstrap, assoc)
  const root = A.cores.root
  const grown = []
  for (let i = 0; i < 8; i++) grown.push(groups.encode(groupPost({ text: 'x'.repeat(1000) })))
  const cA = coreCharge(A.diary)
  const cR0 = coreCharge(root)
  const cB = coreCharge(B.diary)
  const cW = coreCharge(B.cores.w)
  const cR1 = coreCharge({ length: root.length + grown.length, byteLength: root.byteLength + grown.reduce((n, b) => n + b.byteLength, 0) })
  // Each member fits with the root as it starts; neither A, whose join
  // brought it in, nor B, whose join names it too, fits with the grown
  // root. The budget itself never runs short.
  const storageMemberCap = Math.min(cA, cB + cW) + cR1 - 1
  t.ok(cA + cR0 <= storageMemberCap && cB + cW <= storageMemberCap, 'everything fits at first')
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })

  await groups.admit(A, assoc)
  await groups.admitted(events, R)
  await groups.downloaded(seeder, R, root.length)
  await groups.admit(B, assoc)
  await groups.admitted(events, W)
  await groups.downloaded(seeder, W, B.cores.w.length)
  t.is(storageWarnings(events).length + shareWarnings(events).length, 0, 'no drop before the growth')

  await root.append(grown)
  await until(() => events.some((e) => e.event === 'warning' && e.reason === 'storage-full'), { name: 'storage-full' })
  await until(() => !seeder._groupServed.has(R) && !(R in groups.readGroups(dataDir)) && seeder._drops.size === 0, { name: 'R purgado' })
  await until(() => groups.scansDone(seeder) && seeder._groupReserved.size === 0 && seeder._inflight.size === 0, { name: 'varreduras' })
  const over = shareWarnings(events)
  t.ok(over.length >= 1, 'the share warning')
  t.is(over[0].key, A.key, 'A, whose join brought the root in')
  t.is(over[0].cap, storageMemberCap)
  t.ok(over[0].bytes > storageMemberCap)
  t.alike(storageWarnings(events).map((e) => e.key), [R], 'only the root is dropped')
  t.absent(events.some((e) => e.event === 'warning' && e.reason === 'storage-over-budget'), 'the budget itself never ran short')
  t.alike(seeder.admittedKeys().sort(), [A.key, B.key].sort(), 'both members stay')
  t.absent(seeder._groupServed.has(R), 'the grown root fits no member\'s share, so it is not admitted again')
  t.is(seeder.stats().storage.dropped, 1)
  const file = readFile(dataDir)
  creatorOnly(t, seeder, file, R, A.key)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a member whose own cores pass its fair share is dropped with its media', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc, { cores: 1, blocks: 1 })
  const b = await member(t, bootstrap, assoc)
  const K = a.mediaKeys[0]
  const ca = coreCharge(a.diary) + coreCharge(a.media[0])
  const cb = coreCharge(b.diary)
  // a fits its share; one more media block (MEDIA_BLOCK_BYTES) passes it.
  const storageMemberCap = ca + 16384
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })

  await admit(b, assoc)
  await admit(a, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'media-admitted', timeoutMs: 30000 })
  await until(() => seeder.stats().storage.used === ca + cb, { name: 'a, its media and b charged' })

  await a.media[0].append(b4a.alloc(MEDIA_BLOCK_BYTES, 9))
  const grown = coreCharge(a.diary) + coreCharge(a.media[0])
  await a.message((m) => m.type === 'rejected' && m.key === a.key && m.reason === 'storage-full', 'rejected storage-full', 30000)
  await until(async () => seeder._drops.size === 0 && !(a.key in readAdmitted(dataDir)) && !(await stored(seeder, K)), { name: 'a purgado' })
  t.alike(shareWarnings(events).map((e) => [e.key, e.bytes, e.cap]), [[a.key, grown, storageMemberCap]])
  t.alike(storageWarnings(events).map((e) => [e.key, e.bytes]), [[a.key, grown]], 'a alone, with its own bytes')
  t.ok(events.some((e) => e.event === 'media-rejected' && e.key === K && e.reason === 'storage-full'), 'its media core went with it')
  t.alike(seeder.admittedKeys(), [b.key])
  t.alike(seeder.stats().storage, { used: cb, budget: GIB, reserve: Math.floor(GIB / 10), dropped: 1 })
  const file = readFile(dataDir)
  t.absent(file.goneRoots, 'not a moderation outcome')
  t.absent(file.revokedCreators, 'not a moderation outcome')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: over the budget, a group root goes before a larger member', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { A, B, R, W } = await groups.creatorAndMember(t, bootstrap, assoc)
  const c = await member(t, bootstrap, assoc, { cores: 1, blocks: 2 })
  const root = A.cores.root
  const grown = []
  for (let i = 0; i < 8; i++) grown.push(groups.encode(groupPost({ text: 'x'.repeat(1000) })))
  const cA = coreCharge(A.diary)
  const cR0 = coreCharge(root)
  const cB = coreCharge(B.diary)
  const cW = coreCharge(B.cores.w)
  const cC = coreCharge(c.diary) + coreCharge(c.media[0])
  const cR1 = coreCharge({ length: root.length + grown.length, byteLength: root.byteLength + grown.reduce((n, b) => n + b.byteLength, 0) })
  t.ok(cC > cR1 && cC > cA && cC > cB + cW, 'c is the largest owner, the grown root included')
  // Everything fits at first; R's growth passes the budget by one byte,
  // and dropping either R or c alone brings it back under the limit.
  const storageBytes = cA + cB + cW + cC + cR1 - 1
  const storageReserve = Math.floor((cR1 - 1 - cR0) / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes, storageReserve })

  await groups.admit(A, assoc)
  await groups.admitted(events, R)
  await groups.downloaded(seeder, R, root.length)
  await groups.admit(B, assoc)
  await groups.admitted(events, W)
  await groups.downloaded(seeder, W, B.cores.w.length)
  await admit(c, assoc)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === c.mediaKeys[0]), { name: 'media-admitted', timeoutMs: 30000 })
  await until(() => seeder.stats().storage.used === cA + cR0 + cB + cW + cC, { name: 'everything charged' })
  t.is(storageWarnings(events).length, 0, 'no drop before the growth')

  await root.append(grown)
  await until(() => events.some((e) => e.event === 'warning' && e.reason === 'storage-full'), { name: 'storage-full' })
  await until(() => !seeder._groupServed.has(R) && seeder._drops.size === 0, { name: 'R purgado' })
  t.alike(storageWarnings(events).map((e) => e.key || null), [null, R], 'one pass: the root, not the larger member')
  t.alike(seeder.admittedKeys().sort(), [A.key, B.key, c.key].sort(), 'every member stays')
  t.ok(seeder._storage.stats().served <= seeder._storage.limit, 'what is served fits the limit again')
  t.is(seeder.stats().storage.dropped, 1)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: roots filling a member\'s fair share never keep its own media out; the roots are shed instead', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { A, R } = await groups.creatorAndMember(t, bootstrap, assoc)
  const root = A.cores.root
  const grown = []
  for (let i = 0; i < 8; i++) grown.push(groups.encode(groupPost({ text: 'x'.repeat(1000) })))
  // A media core A announces only once its root fills its share.
  const media = A.store.get({ name: 'media-0' })
  await media.ready()
  await media.append(b4a.from(JSON.stringify(mediaHeader({ diary: A.key }))))
  await media.append(b4a.alloc(1000, 3))
  const K = hex(media.key)
  const record = mediaCoreRecord({ key: K })
  const cA = coreCharge(A.diary)
  const cA1 = cA + b4a.byteLength(JSON.stringify(record)) + 128
  const cR0 = coreCharge(root)
  const cR1 = coreCharge({ length: root.length + grown.length, byteLength: root.byteLength + grown.reduce((n, b) => n + b.byteLength, 0) })
  const cM = coreCharge(media)
  // Once grown, the root fills A's share to the byte (with the record in
  // A's diary), so nothing is shed; the media core fits A's own cores, not
  // the whole share.
  const storageMemberCap = cA1 + cR1
  t.ok(cM <= cR1 && cM > cA1 - cA, 'the media core fits A\'s own cores, never the full share')
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })

  await groups.admit(A, assoc)
  await groups.admitted(events, R)
  await groups.downloaded(seeder, R, root.length)
  t.is(seeder._storage.memberUse(A.key), cA + cR0)
  await root.append(grown)
  await groups.downloaded(seeder, R, root.length)
  await until(() => seeder._storage.memberUse(A.key) === cA + cR1, { name: 'R cresceu' })
  t.is(storageWarnings(events).length + shareWarnings(events).length, 0, 'the grown root fits the share: nothing shed')

  await A.diary.append(record)
  t.is(coreCharge(A.diary), cA1)
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === K), { name: 'media-admitted', timeoutMs: 30000 })
  await until(() => !seeder._groupServed.has(R) && !(R in groups.readGroups(dataDir)) && seeder._drops.size === 0, { name: 'R purgado' })
  await until(() => groups.scansDone(seeder) && seeder._groupReserved.size === 0 && seeder._inflight.size === 0 && seeder._mediaReserved.size === 0, { name: 'varreduras' })
  t.absent(events.some((e) => e.event === 'media-rejected' && e.key === K), 'never refused')
  t.alike(shareWarnings(events).map((e) => e.key), [A.key], 'A passed its share')
  t.alike(storageWarnings(events).map((e) => e.key), [R], 'only the root is dropped')
  t.alike(seeder.admittedKeys(), [A.key], 'A stays')
  t.alike(seeder.mediaKeys(), [K], 'with its media core')
  t.is(seeder._storage.memberUse(A.key), cA1 + cM, 'A\'s share holds its own cores')
  t.is(seeder.stats().storage.dropped, 1)
  const file = readFile(dataDir)
  creatorOnly(t, seeder, file, R, A.key)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a group writer past its member\'s fair share backs off without holding the group\'s answers back', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { A, B, R, W } = await groups.creatorAndMember(t, bootstrap, assoc)
  const cA = coreCharge(A.diary)
  const cR = coreCharge(A.cores.root)
  const cB = coreCharge(B.diary)
  const cW = coreCharge(B.cores.w)
  // B's share takes its diary but not its writer: the check before the
  // fetch passes, and the reservation after it fails on the share alone.
  const storageMemberCap = cB + cW - 1
  t.ok(cA + cR <= storageMemberCap, 'A and its root fit')
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })

  await groups.admit(A, assoc)
  await groups.admitted(events, R)
  await groups.downloaded(seeder, R, 2)
  await groups.admit(B, assoc)
  await groups.rejected(events, W, 'storage-full')
  await until(() => groups.scansDone(seeder) && seeder._groupReserved.size === 0 && seeder._inflight.size === 0, { name: 'varreduras' })
  t.is(await stored(seeder, W), false, 'never stored')
  t.ok(seeder._storage.room(), 'the budget has room: the refusal is B\'s share')
  t.ok(seeder._groupBackingOff(B.key, W), 'the join backs off')
  // B's own limit, like the per-diary caps: answers about R stay final.
  t.is(seeder.indexGroup(R).complete, true, 'the share never holds the group back')
  t.is(seeder.indexGroups(B.key).complete, true, 'nor B\'s group list')
  t.is(seeder.indexGroupSearch('cadeiras').complete, true, 'nor search')

  // The same refusal before the fetch, with B's share already full.
  seeder._storage.memberRoom = () => false
  seeder._deleteGroupBackoff(B.key + ':' + W)
  seeder._reconcileDiaries([B.key])
  await until(() => seeder._groupBackingOff(B.key, W), { name: 'nova espera' })
  t.is(seeder._inflight.size, 0, 'refused before any fetch')
  t.is(seeder.indexGroup(R).complete, true, 'still final')
  t.is(seeder.indexGroupSearch('cadeiras').complete, true)
  t.is(storageWarnings(events).length + shareWarnings(events).length, 0, 'no drop')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

// Kept cores (the extras past a diary's latest MAX_MEDIA_CORES) yield
// first: the fair share floor counts only the latest cores. Each core below
// is a header, one MEDIA_BLOCK_BYTES block and a last block of 1000 bytes.

function photoIn (core) {
  return { core, mime: 'image/jpeg', start: 2, blocks: 1, bytes: 1000, sha256: 'ab'.repeat(32), width: 100, height: 100 }
}

function avatarIn (core) {
  return { core, mime: 'image/jpeg', start: 2, blocks: 1, bytes: 1000, sha256: 'cd'.repeat(32), width: 512, height: 512 }
}

function declareShowing (count, shows) {
  return (keys) => [...keys.slice(0, count).map((key) => mediaCoreRecord({ key })), ...shows(keys)]
}

function mediaEvent (events, key, reason, from = 0) {
  const pred = (e) => e.key === key && (reason === 'admitted' ? e.event === 'media-admitted' : e.event === 'media-rejected' && e.reason === reason)
  return until(() => events.slice(from).find(pred), { name: 'media ' + reason + ' ' + key.slice(0, 8), timeoutMs: 30000 })
}

function scanned (seeder, m) {
  return until(() => {
    const entry = seeder._served.get(m.key)
    return entry && entry.scanned >= m.diary.length && Array.isArray(entry.kept) && seeder._inflight.size === 0 && seeder._mediaReserved.size === 0
  }, { name: 'diário varrido' })
}

function purgedMedia (seeder, dataDir, key) {
  return until(async () => seeder._drops.size === 0 && !seeder._media.has(key) && !(key in (readFile(dataDir).media || {})) && !(await stored(seeder, key)), { name: 'purgada ' + key.slice(0, 8) })
}

async function admitAll (seeder, events, m, assoc, keys) {
  await admit(m, assoc)
  for (const K of keys) await mediaEvent(events, K, 'admitted')
  await scanned(seeder, m)
}

function mediaStorageFull (events, from = 0) {
  return events.slice(from).filter((e) => e.event === 'media-rejected' && e.reason === 'storage-full').map((e) => e.key)
}

test('storage budget: a latest core growing past the share sheds the kept core, never the member, and the kept core is not fetched again in this serve', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const m = await member(t, bootstrap, assoc, { cores: 5, blocks: 2, declare: declareShowing(5, (keys) => [postRecord({ text: 'foto', media: [photoIn(keys[0])] })]) })
  const [K0, ...latest] = m.mediaKeys
  const cd = coreCharge(m.diary)
  const cm = coreCharge(m.media[0])
  // The diary and its five cores fit; one more block on a latest core
  // passes the share, and K0 alone brings it back.
  const storageMemberCap = cd + 5 * cm + 16384
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })
  await admitAll(seeder, events, m, assoc, m.mediaKeys)
  t.alike(seeder._served.get(m.key).kept, [{ key: K0, seq: 2 }], 'K0 is kept')
  await until(() => seeder.stats().storage.used === cd + 5 * cm, { name: 'tudo cobrado' })

  await m.media[4].append(b4a.alloc(MEDIA_BLOCK_BYTES, 9))
  await mediaEvent(events, K0, 'storage-full')
  await purgedMedia(seeder, dataDir, K0)
  t.alike(seeder.admittedKeys(), [m.key], 'the member stays')
  t.alike(seeder.mediaKeys().sort(), [...latest].sort(), 'its four latest cores stay')
  t.alike(mediaStorageFull(events), [K0], 'only the kept core goes')
  t.is(storageWarnings(events).length, 0, 'no owner dropped')
  t.is(seeder.stats().storage.dropped, 0, 'a shed core is not a dropped owner')
  const served = seeder._served.get(m.key)
  if (!served) return
  t.is(served.refused.get(K0), 2, 'remembered as refused at its seq')

  // New peers and new records try the wanted cores again: K0 stays out.
  const from = events.length
  seeder._retryMedia(null)
  await m.diary.append(postRecord({ text: 'mais' }))
  await scanned(seeder, m)
  seeder._retryMedia(null)
  await until(() => seeder._inflight.size === 0 && seeder._mediaReserved.size === 0, { name: 'nada em admissão' })
  t.ok(seeder._mediaWanted(m.key, seeder._served.get(m.key)).has(K0), 'K0 is still wanted')
  t.absent(seeder._media.has(K0), 'not bound again')
  t.absent(events.slice(from).some((e) => e.key === K0), 'not fetched again')
  t.alike(seeder.admittedKeys(), [m.key])
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a new declaration past the share sheds the oldest kept core and is admitted', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // K0 and K1 are both shown, so K1 is kept once K5 pushes it out of the
  // latest set and nothing goes 'unbound'.
  const m = await member(t, bootstrap, assoc, {
    cores: 6,
    blocks: 2,
    declare: declareShowing(5, (keys) => [postRecord({ text: 'a', media: [photoIn(keys[0])] }), postRecord({ text: 'b', media: [photoIn(keys[1])] })])
  })
  const K = m.mediaKeys
  const cm = coreCharge(m.media[0])
  // The diary (with the declaration to come) and five cores fit, not six.
  const storageMemberCap = coreCharge(m.diary) + 5 * cm + Math.floor(cm / 2)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })
  await admitAll(seeder, events, m, assoc, K.slice(0, 5))
  t.alike(seeder._served.get(m.key).kept, [{ key: K[0], seq: 2 }])
  const from = events.length

  await m.diary.append(mediaCoreRecord({ key: K[5] }))
  const outcome = await until(() => events.slice(from).find((e) => e.key === K[5] && (e.event === 'media-admitted' || e.event === 'media-rejected')), { name: 'K5 decidido', timeoutMs: 30000 })
  t.alike([outcome.event, outcome.reason], ['media-admitted', undefined], 'K5 is admitted')
  if (outcome.event !== 'media-admitted') return
  await purgedMedia(seeder, dataDir, K[0])
  await scanned(seeder, m)
  t.alike(mediaStorageFull(events, from), [K[0]], 'the oldest kept core went, with storage-full')
  t.alike(seeder.mediaKeys().sort(), K.slice(1).sort(), 'K1 (kept now) and the four latest stay')
  t.is(events.slice(from).filter((e) => e.event === 'media-rejected' && e.reason === 'unbound').length, 0)
  t.alike(seeder.admittedKeys(), [m.key])
  t.is(storageWarnings(events).length + shareWarnings(events).length, 0, 'no drop')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: over the budget, a kept core goes before any member; a restart at the same sizes drops nothing more', async (t) => {
  t.timeout(180000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc, { cores: 5, blocks: 2, declare: declareShowing(5, (keys) => [postRecord({ text: 'foto', media: [photoIn(keys[0])] })]) })
  const b = await member(t, bootstrap, assoc, { cores: 1, blocks: 2 })
  const K0 = a.mediaKeys[0]
  const total = coreCharge(a.diary) + 5 * coreCharge(a.media[0]) + coreCharge(b.diary) + coreCharge(b.media[0])
  // Everything fits; one more block on b's core passes the budget, and K0
  // alone brings it under budget - reserve.
  const storageBytes = total + 16384
  const storageReserve = 8192
  const opts = { associationKey: assoc.hex, storageBytes, storageReserve }
  const first = await startSeeder(t, bootstrap, dataDir, opts)
  const { seeder, events } = first
  await admitAll(seeder, events, a, assoc, a.mediaKeys)
  await admitAll(seeder, events, b, assoc, b.mediaKeys)
  await until(() => seeder.stats().storage.used === total, { name: 'tudo cobrado' })
  t.is(storageWarnings(events).length, 0)

  await b.media[0].append(b4a.alloc(MEDIA_BLOCK_BYTES, 9))
  await mediaEvent(events, K0, 'storage-full')
  await purgedMedia(seeder, dataDir, K0)
  t.alike(storageWarnings(events).map((e) => e.key || null), [null], 'one over-budget warning, no owner')
  t.alike(mediaStorageFull(events), [K0], 'only the kept core goes')
  t.alike(seeder.admittedKeys().sort(), [a.key, b.key].sort(), 'both members stay')
  t.alike(seeder.mediaKeys().sort(), [...a.mediaKeys.slice(1), b.mediaKeys[0]].sort())
  t.is(seeder.stats().storage.dropped, 0)
  t.ok(seeder.stats().storage.used <= storageBytes - storageReserve)

  await seeder.close()
  const second = await startSeeder(t, bootstrap, dataDir, opts)
  t.is(storageWarnings(second.events).length, 0, 'no drop at start')
  t.alike(second.ready.admitted.sort(), [a.key, b.key].sort())
  t.alike(second.seeder.mediaKeys().sort(), [...a.mediaKeys.slice(1), b.mediaKeys[0]].sort())
  // K0 is wanted again in the new serve but no longer fits: refused, and
  // nothing is shed for it.
  await mediaEvent(second.events, K0, 'storage-full')
  t.alike(mediaStorageFull(second.events), [K0])
  t.alike(second.seeder.mediaKeys().sort(), [...a.mediaKeys.slice(1), b.mediaKeys[0]].sort())
  t.is(storageWarnings(second.events).length, 0)
  t.is(second.seeder.stats().storage.dropped, 0)
  t.is(second.events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a latest core takes the media slot of another diary\'s kept core', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc, { cores: 5, blocks: 1, declare: declareShowing(5, (keys) => [postRecord({ text: 'foto', media: [photoIn(keys[0])] })]) })
  const b = await member(t, bootstrap, assoc, { cores: 1, blocks: 1 })
  const K0 = a.mediaKeys[0]
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, maxMedia: 5 })
  await admitAll(seeder, events, a, assoc, a.mediaKeys)
  t.alike(seeder._served.get(a.key).kept, [{ key: K0, seq: 2 }])

  await admit(b, assoc)
  await mediaEvent(events, b.mediaKeys[0], 'admitted')
  await purgedMedia(seeder, dataDir, K0)
  t.alike(mediaStorageFull(events), [K0], 'a\'s kept core gave its slot')
  t.alike(seeder.mediaKeys().sort(), [...a.mediaKeys.slice(1), b.mediaKeys[0]].sort())
  t.alike(seeder.admittedKeys().sort(), [a.key, b.key].sort())
  t.absent(events.some((e) => e.event === 'media-rejected' && e.reason === 'media-full'), 'no media-full')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a core that is only kept once served over the cap goes itself, never another diary\'s kept core', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const a = await member(t, bootstrap, assoc, { cores: 5, blocks: 1, declare: declareShowing(5, (keys) => [postRecord({ text: 'foto', media: [photoIn(keys[0])] })]) })
  const b = await member(t, bootstrap, assoc, { cores: 1, blocks: 1 })
  const K0 = a.mediaKeys[0]
  const Kb = b.mediaKeys[0]
  // Stands for b re-declaring while Kb opens: Kb leaves b's latest set and
  // stays wanted as a kept core.
  let moved = false
  let seederRef = null
  const admitHook = async (key, step) => {
    if (step !== 'open' || key !== Kb || seederRef === null) return
    const entry = seederRef._served.get(b.key)
    const decl = entry.latest.find((x) => x.key === Kb)
    entry.latest = entry.latest.filter((x) => x.key !== Kb)
    entry.kept = [...entry.kept, decl]
    moved = true
  }
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, maxMedia: 5, admitHook })
  seederRef = seeder
  await admitAll(seeder, events, a, assoc, a.mediaKeys)
  t.alike(seeder._served.get(a.key).kept, [{ key: K0, seq: 2 }])
  const from = events.length

  await admit(b, assoc)
  await mediaEvent(events, Kb, 'media-full', from)
  await until(() => seeder._inflight.size === 0 && seeder._mediaReserved.size === 0 && seeder._drops.size === 0, { name: 'nada em admissão' })
  t.ok(moved, 'Kb left the latest set during the open')
  t.alike(mediaStorageFull(events, from), [], 'no kept core shed for it')
  t.ok(seeder._media.has(K0) && seeder._mediaServed.has(K0), 'a\'s kept core stays bound and served')
  t.absent(seeder._media.has(Kb), 'Kb is not bound')
  t.alike(seeder.mediaKeys().sort(), [...a.mediaKeys].sort())
  t.alike(seeder.admittedKeys().sort(), [a.key, b.key].sort())
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a latest core whose admission fails over a full media table sheds no kept core', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const b = await member(t, bootstrap, assoc, { cores: 5, blocks: 1, declare: declareShowing(5, (keys) => [postRecord({ text: 'foto', media: [photoIn(keys[0])] })]) })
  const a = await member(t, bootstrap, assoc, { cores: 1, blocks: 1 })
  const K0 = b.mediaKeys[0]
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, maxMedia: 6 })
  await admitAll(seeder, events, b, assoc, b.mediaKeys)
  await admitAll(seeder, events, a, assoc, a.mediaKeys)
  t.alike(seeder._served.get(b.key).kept, [{ key: K0, seq: 2 }])
  t.is(seeder.mediaKeys().length, 6, 'every slot is taken')
  const from = events.length

  // A latest core of a whose block 0 names b: the fetch succeeds and the
  // header gate refuses it, after the slot check let it go over the cap.
  const bad = a.store.get({ name: 'bad' })
  await bad.ready()
  await bad.append(b4a.from(JSON.stringify(mediaHeader({ diary: b.key }))))
  await bad.append(b4a.alloc(1000, 3))
  const badKey = hex(bad.key)
  await a.diary.append(mediaCoreRecord({ key: badKey }))
  await mediaEvent(events, badKey, 'wrong-diary', from)
  await until(() => seeder._inflight.size === 0 && seeder._mediaReserved.size === 0 && seeder._drops.size === 0, { name: 'nada em admissão' })
  t.absent(mediaStorageFull(events, from).includes(K0), 'b\'s kept core was not shed')
  t.ok(seeder._media.has(K0) && seeder._mediaServed.has(K0), 'b\'s kept core stays bound and served')
  t.alike(seeder.mediaKeys().sort(), [...b.mediaKeys, ...a.mediaKeys].sort())
  t.absent(seeder._media.has(badKey), 'the refused core is not bound')
  t.alike(seeder.admittedKeys().sort(), [a.key, b.key].sort())
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: a core that just left the latest set gives its media slot to the new latest core', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // Four cores declared, K0 shown by a post; K4 is declared later.
  const m = await member(t, bootstrap, assoc, { cores: 5, blocks: 1, declare: declareShowing(4, (keys) => [postRecord({ text: 'foto', media: [photoIn(keys[0])] })]) })
  const K = m.mediaKeys
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, maxMedia: 4 })
  await admitAll(seeder, events, m, assoc, K.slice(0, 4))
  t.alike(seeder.mediaKeys().sort(), K.slice(0, 4).sort(), 'every slot is taken')
  const from = events.length

  await m.diary.append(mediaCoreRecord({ key: K[4] }))
  const outcome = await until(() => events.slice(from).find((e) => e.key === K[4] && (e.event === 'media-admitted' || e.event === 'media-rejected')), { name: 'K4 decidido', timeoutMs: 30000 })
  t.alike([outcome.event, outcome.reason], ['media-admitted', undefined], 'K4 is admitted')
  if (outcome.event !== 'media-admitted') return
  await purgedMedia(seeder, dataDir, K[0])
  await scanned(seeder, m)
  t.alike(mediaStorageFull(events, from), [K[0]], 'the core that left the latest set went, with storage-full')
  t.ok(seeder._mediaServed.has(K[4]), 'the core just admitted is never shed')
  t.alike(seeder.mediaKeys().sort(), K.slice(1).sort())
  t.alike(seeder.admittedKeys(), [m.key], 'the member stays')
  t.absent(events.some((e) => e.event === 'media-rejected' && e.reason === 'media-full'), 'no media-full')
  t.is(storageWarnings(events).length + shareWarnings(events).length, 0, 'no drop')
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

test('storage budget: under share pressure the avatar core is the last extra to go', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  // K0 holds the avatar and has the lower seq, so the plain oldest order
  // would shed it first; K1 only a post shows.
  const m = await member(t, bootstrap, assoc, {
    cores: 6,
    blocks: 2,
    declare: declareShowing(6, (keys) => [profileRecord({ name: 'Ana', avatar: avatarIn(keys[0]) }), postRecord({ text: 'foto', media: [photoIn(keys[1])] })])
  })
  const [K0, K1] = m.mediaKeys
  const cd = coreCharge(m.diary)
  const cm = coreCharge(m.media[0])
  const storageMemberCap = cd + 6 * cm + 16384
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, storageBytes: GIB, storageMemberCap })
  await admitAll(seeder, events, m, assoc, m.mediaKeys)
  const entry = seeder._served.get(m.key)
  t.is(entry.avatarCore, K0)
  t.alike(entry.kept.map((c) => c.key).sort(), [K0, K1].sort())
  t.ok(seeder._media.get(K0).seq < seeder._media.get(K1).seq, 'the avatar core is the older one')

  await m.media[5].append(b4a.alloc(MEDIA_BLOCK_BYTES, 9))
  const shed = await until(() => events.find((e) => e.event === 'media-rejected' && e.reason === 'storage-full' && (e.key === K0 || e.key === K1)), { name: 'extra fora', timeoutMs: 30000 })
  t.is(shed.key, K1, 'the post-only core goes first')
  if (shed.key !== K1) return
  await purgedMedia(seeder, dataDir, K1)
  t.alike(mediaStorageFull(events), [K1], 'the post-only core went')
  t.ok(seeder._media.has(K0), 'the avatar core stays')
  t.alike(seeder.admittedKeys(), [m.key])
  t.is(storageWarnings(events).length, 0)
  t.is(events.filter((e) => e.event === 'fatal').length, 0)
})

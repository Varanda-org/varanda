'use strict'

// B2 enforcement on the core member node (lib/sync.js and lib/member.js) on
// an in-process loopback testnet: members that sync directly, a raw peer
// that speaks only 'varanda/blocklist/1' (plus the admission channel every
// connection needs) and a raw Corestore node that asks a member for a diary
// by key. One scenario, in order, because each phase builds on the stored
// state of the previous one (a restart over the same data dir included).
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const { tmpDir } = require('./helpers/tmp')
const { testnet, localSwarmOptions, until, newSession, connect, failure } = require('./helpers/net')
const { runSync } = require('../lib/sync')
const member = require('../lib/member')
const {
  openStore,
  openDiary,
  openReplica,
  readAll,
  appendRecord,
  writeConfig,
  writeFollows,
  readFollows,
  readBlocklist,
  writeBlocklist,
  readHiddenList,
  writeHiddenList,
  readRevokedSeeders,
  writeRevokedSeeders,
  purgeReplica,
  replicaStored,
  openGroupWriter,
  writeGroups
} = require('../lib/store')
const { memberCertRecord, profileRecord, postRecord } = require('../lib/records')
const { createCert, createIssuerCert, createIssuedCert, createModeratorCert, createSeederCert, generateAssociationKeyPair, SEEDER_CERT_SKEW_MS } = require('../lib/cert')
const { createSnapshot, createHiddenList } = require('../lib/blocklist')
const { attachBlocklist, PROTOCOL_REVOKED_SEEDERS } = require('../lib/blocklist-net')
const { createRevokedSeeders } = require('../lib/seeder-revocations')
const { createSwarm, topicFor, joinAndFlush, attachAdmission } = require('../lib/net')
const { attachGroups } = require('../lib/groups-net')
const { Seeder } = require('../lib/seeder')

const MOD_DATE = '2026-01-01T00:00:00.000Z'

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

// A member data dir: config.json, block 0 = a v1 member cert, a profile and
// `posts` posts (default 2: length 4); with `issuer` ({ keyPair, cert })
// block 0 is a v2 certificate from that issuer. The store is closed on return.
async function makeMember (t, kp, issuer = null, posts = 2) {
  const dir = tmpDir(t, 'varanda-blm-')
  const store = await openStore(dir)
  try {
    const diary = await openDiary(store)
    const key = hex(diary.key)
    writeConfig(dir, { v: 1, role: 'member', association: hex(kp.publicKey) })
    const cert = issuer ? createIssuedCert({ member: key }, issuer.keyPair, issuer.cert) : createCert({ member: key }, kp)
    await appendRecord(diary, memberCertRecord(cert))
    await appendRecord(diary, profileRecord({ name: 'Membro', bio: '' }))
    for (let i = 0; i < posts; i++) await appendRecord(diary, postRecord({ text: 'post ' + i }))
    return { dir, key }
  } finally {
    await store.close()
  }
}

async function stored (dir, key) {
  const store = await openStore(dir)
  try {
    return await replicaStored(store, key)
  } finally {
    await store.close()
  }
}

async function ownLength (dir) {
  const store = await openStore(dir)
  try {
    return (await readAll(await openDiary(store))).length
  } finally {
    await store.close()
  }
}

// A raw node on the association rendezvous: every connection gets
// store.replicate, then (unless `blocklist` is null) a blocklist channel that
// holds `blocklist()` and refuses every incoming snapshot, then (unless
// `revoked` is null) a channel 3 handle that holds `revoked()`, refuses every
// incoming list and records the seq of every have it receives in
// `handle.haves`, then an admission channel (without it the member destroys
// the socket). With `seederCert` the hello carries role 'seeder' and that
// certificate; `keyPair` is the node's Noise key pair. `closed()` counts the
// node's connections that have closed. `holdOpen` makes the node never end
// its side of a connection the other side ended. With `page` the node also
// answers 'varanda/groups/1' writer pages as a seeder.
async function rawNode (t, bootstrap, association, { blocklist = null, open = [], revoked = null, seederCert = null, keyPair = null, holdOpen = false, page = null } = {}) {
  const store = new Corestore(tmpDir(t, 'varanda-blraw-'))
  await store.ready()
  t.teardown(() => store.close(), { force: true })
  const cores = []
  for (const key of open) {
    const core = store.get({ key: b4a.from(key, 'hex') })
    await core.ready()
    cores.push(core)
  }
  const swarm = createSwarm({ ...localSwarmOptions(bootstrap), ...(keyPair ? { keyPair } : {}) })
  t.teardown(() => swarm.destroy(), { force: true })
  const handles = []
  const revokedHandles = []
  let closed = 0
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    socket.on('close', () => { closed++ })
    if (holdOpen) socket.end = () => socket
    store.replicate(socket)
    if (blocklist) {
      handles.push(attachBlocklist(socket, {
        current: blocklist,
        offer: async () => ({ adopted: false, reason: 'same' })
      }))
    }
    if (revoked) {
      const haves = []
      const handle = attachBlocklist(socket, {
        protocol: PROTOCOL_REVOKED_SEEDERS,
        current: revoked,
        offer: async () => ({ adopted: false, reason: 'same' }),
        onhave: (have) => haves.push(have.seq)
      })
      handle.haves = haves
      revokedHandles.push(handle)
    }
    if (page) attachGroups(socket, { role: 'seeder', page })
    const role = seederCert ? { role: 'seeder', cert: seederCert } : { role: 'member' }
    attachAdmission(socket, { ...role, have: [], onmessage: () => {}, onclose: () => {} })
  })
  await joinAndFlush(swarm, [topicFor(association)])
  return { store, swarm, cores, handles, revokedHandles, closed: () => closed }
}

// A long-running sync with an abort handle, its events, logs and purges.
function longRun (t, bootstrap, dir, extra = {}) {
  const controller = new AbortController()
  const events = []
  const logs = []
  const purged = []
  const done = runSync({
    ...localSwarmOptions(bootstrap),
    dataDir: dir,
    signal: controller.signal,
    log: (line) => logs.push(line),
    onEvent: (ev) => events.push(ev),
    purgeHook: async (key, store) => {
      await purgeReplica(store, key)
      purged.push(key)
    },
    ...extra
  })
  t.teardown(() => controller.abort(), { force: true })
  return { done, events, logs, purged, stop: () => { controller.abort(); return done } }
}

function onceRun (bootstrap, dir, extra = {}) {
  const events = []
  const logs = []
  const result = runSync({
    ...localSwarmOptions(bootstrap),
    dataDir: dir,
    once: true,
    timeoutMs: 30000,
    log: (line) => logs.push(line),
    onEvent: (ev) => events.push(ev),
    ...extra
  })
  return { result, events, logs }
}

const storedSeq = (dir) => {
  const d = readBlocklist(dir)
  return d === null ? null : d.snapshot.seq
}
const storedHiddenSeq = (dir) => {
  const d = readHiddenList(dir)
  return d === null ? null : d.snapshot.seq
}

test('a member stores, enforces and relays the blocklist snapshot', async (t) => {
  t.timeout(175000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)

  const alice = await makeMember(t, kp)
  const bob = await makeMember(t, kp)
  const eve = await makeMember(t, kp) // keeps an unfollowed replica of Alice
  writeFollows(bob.dir, [alice.key])
  writeFollows(eve.dir, [alice.key])

  const block1 = createSnapshot({ seq: 1, date: MOD_DATE, blocked: [alice.key] }, modKp, modCert)
  const unblock2 = createSnapshot({ seq: 2, date: MOD_DATE, blocked: [] }, modKp, modCert)
  // Signed for seq 6, claims seq 7: a forged snapshot that would unblock.
  const forged = { ...createSnapshot({ seq: 6, date: MOD_DATE, blocked: [] }, modKp, modCert), seq: 7 }

  // 1. Without any blocklist.json, Bob and Eve fetch Alice's diary.
  {
    // Alice is announced on the DHT before the followers look her up.
    const aliceRun = longRun(t, bootstrap, alice.dir)
    await until(() => aliceRun.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'Alice ready' })
    const runs = [onceRun(bootstrap, bob.dir), onceRun(bootstrap, eve.dir)]
    const [rb, re] = await Promise.all(runs.map((r) => r.result))
    const ra = await aliceRun.stop()
    t.ok(ra.ok && rb.ok && re.ok, 'first sync ok ' + JSON.stringify([ra.errors, rb.errors, re.errors]))
    t.is(rb.downloaded[alice.key], 4, 'Bob holds Alice')
    t.is(re.downloaded[alice.key], 4, 'Eve holds Alice')
    t.is(readBlocklist(bob.dir), null, 'no snapshot yet')
  }

  // 2. A raw peer hands Bob a snapshot blocking Alice: Bob adopts it, skips
  //    and purges Alice, keeps the follow, and no longer serves her diary.
  {
    const moderator = await rawNode(t, bootstrap, association, { blocklist: () => block1 })
    const bobRun = longRun(t, bootstrap, bob.dir)
    await until(() => storedSeq(bob.dir) === 1, { timeoutMs: 30000, name: 'Bob stores seq 1' })
    await until(() => bobRun.purged.includes(alice.key), { timeoutMs: 30000, name: 'Bob purges Alice' })
    t.ok(bobRun.events.some((ev) => ev.event === 'skipped' && ev.key === alice.key && ev.reason === 'blocked'), 'skipped event with reason blocked')

    // A third node asks Bob for Alice's diary by key: nothing is served.
    const carol = await rawNode(t, bootstrap, association, { open: [alice.key] })
    await until(() => carol.swarm.connections.size > 0, { timeoutMs: 30000, name: 'Carol connects' })
    let got = null
    try {
      got = await carol.cores[0].get(0, { timeout: 4000 })
    } catch {}
    t.is(got, null, 'Bob does not serve the blocked diary')
    await carol.swarm.destroy()
    await moderator.swarm.destroy()

    const rb = await bobRun.stop()
    t.ok(rb.skipped.some((s) => s.key === alice.key && s.reason === 'blocked'), 'result skipped blocked')
    t.absent(alice.key in rb.downloaded, 'not reported downloaded')
    t.alike(readFollows(bob.dir), [alice.key], 'follows.json intact')
    t.absent(await stored(bob.dir, alice.key), 'replica purged')
  }

  // 3. Restart over the same data dir: Bob enforces the STORED snapshot,
  //    refuses Alice's own advertisement, and relays the snapshot to Alice,
  //    whose own diary is never deleted.
  {
    const aliceRun = longRun(t, bootstrap, alice.dir)
    const bobOnce = onceRun(bootstrap, bob.dir)
    const rb = await bobOnce.result
    t.ok(rb.ok, 'Bob ok ' + JSON.stringify(rb.errors))
    t.alike(rb.skipped, [{ key: alice.key, reason: 'blocked' }], 'stored snapshot enforced after restart')
    t.absent(bobOnce.events.some((ev) => ev.key === alice.key && (ev.event === 'downloaded' || ev.event === 'have')), 'Alice advertisement ignored')
    t.ok(rb.peers >= 1, 'Alice was connected')
    await until(() => storedSeq(alice.dir) === 1, { timeoutMs: 30000, name: 'Alice receives the snapshot' })
    await until(() => aliceRun.logs.includes('aviso: sua identidade está bloqueada pela associação'), { timeoutMs: 10000, name: 'own warning' })
    await aliceRun.stop()
    t.is(aliceRun.logs.filter((l) => l === 'aviso: sua identidade está bloqueada pela associação').length, 1, 'warned once')
    t.absent(aliceRun.purged.includes(alice.key), 'own diary never purged')
    t.is(await ownLength(alice.dir), 4, 'own diary intact')
    t.absent(await stored(bob.dir, alice.key), 'still nothing stored for Alice')
    const own = await member.logRead({ dataDir: alice.dir })
    t.is(own.entries.length, 4, 'log.read of the own blocked diary works')
  }

  // 4. Eve: a stored replica of Alice, no longer followed, and a stored
  //    snapshot. Reads refuse Alice before any run; the next run purges her.
  {
    writeFollows(eve.dir, [])
    writeBlocklist(eve.dir, block1)
    t.ok(await stored(eve.dir, alice.key), 'Eve still holds the unfollowed replica')
    const session = newSession(t, { dataDir: eve.dir, association, bootstrap })
    const link = await connect(t, session)
    t.alike(await failure(link.call('log.read', { author: alice.key })), { code: 'NOT_FOUND', message: 'sem dados locais para este diário' }, 'log.read of the blocked author')
    t.alike(await failure(link.call('follow.add', { key: alice.key })), { code: 'USAGE', message: 'autor bloqueado' }, 'follow.add of the blocked author')
    t.ok(await stored(eve.dir, alice.key), 'reads opened nothing and purged nothing')
    await session.close()

    // The own feed of a member that still follows a blocked author.
    writeFollows(eve.dir, [alice.key])
    const feed = await member.feedRead({ dataDir: eve.dir })
    t.alike(feed.skipped, [{ key: alice.key, reason: 'blocked' }], 'feed skips the blocked author')
    t.absent(feed.items.some((i) => i.author === alice.key), 'no item of the blocked author')
    writeFollows(eve.dir, [])

    const purged = []
    const re = await runSync({
      ...localSwarmOptions(bootstrap),
      dataDir: eve.dir,
      once: true,
      timeoutMs: 2000,
      purgeHook: async (key, store) => {
        await purgeReplica(store, key)
        purged.push(key)
      }
    })
    t.alike(purged, [alice.key], 'the unfollowed replica of the blocked key is purged at startup')
    t.ok(re.errors.includes('sem pares') || re.ok, 'run ends normally')
    t.absent(await stored(eve.dir, alice.key), 'Eve no longer holds Alice')
  }

  // 5. A forged snapshot changes nothing.
  {
    const forger = await rawNode(t, bootstrap, association, { blocklist: () => forged })
    const bobRun = longRun(t, bootstrap, bob.dir)
    await until(() => forger.handles.some((h) => h.remoteHave !== null), { timeoutMs: 30000, name: 'forger hears Bob' })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await forger.swarm.destroy()
    await bobRun.stop()
    t.is(storedSeq(bob.dir), 1, 'Bob keeps seq 1')
    t.alike(readBlocklist(bob.dir).snapshot, block1, 'stored snapshot unchanged')
  }

  // 6. A higher snapshot unblocks Alice; a later sync fetches her again and
  //    Bob serves her diary again (control for phase 2).
  {
    const moderator = await rawNode(t, bootstrap, association, { blocklist: () => unblock2 })
    const bobRun = longRun(t, bootstrap, bob.dir)
    await until(() => storedSeq(bob.dir) === 2, { timeoutMs: 30000, name: 'Bob stores seq 2' })
    await moderator.swarm.destroy()
    await bobRun.stop()

    const bobLong = longRun(t, bootstrap, bob.dir)
    const aliceOnce = onceRun(bootstrap, alice.dir)
    await until(() => bobLong.events.some((ev) => ev.event === 'downloaded' && ev.key === alice.key && ev.length === 4), { timeoutMs: 40000, name: 'Bob fetches Alice again' })
    await aliceOnce.result
    t.is(storedSeq(alice.dir), 2, 'Alice received the unblock too')

    const carol = await rawNode(t, bootstrap, association, { open: [alice.key] })
    const block0 = await carol.cores[0].get(0, { timeout: 20000 })
    t.ok(block0, 'Bob serves Alice again once unblocked')
    await carol.swarm.destroy()
    const rb = await bobLong.stop()
    t.alike(rb.skipped, [], 'nothing skipped')
    t.is(rb.downloaded[alice.key], 4)
  }

  t.absent(fs.existsSync(path.join(bob.dir, 'quarantine')), 'quarantine removed')
})

test('a torn blocklist.json warns once, is kept aside and the snapshot comes back from a peer', async (t) => {
  t.timeout(175000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const bob = await makeMember(t, kp)
  const block1 = createSnapshot({ seq: 1, date: MOD_DATE, blocked: ['c'.repeat(64)] }, modKp, modCert)

  const file = path.join(bob.dir, 'blocklist.json')
  writeBlocklist(bob.dir, block1)
  const whole = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, whole.slice(0, whole.length >> 1))
  fs.rmSync(file + '.prev')

  await rawNode(t, bootstrap, association, { blocklist: () => block1 })
  const bobRun = longRun(t, bootstrap, bob.dir)
  await until(() => storedSeq(bob.dir) === 1, { timeoutMs: 30000, name: 'Bob stores seq 1 again' })
  const warnings = bobRun.logs.filter((line) => line.includes('lista de bloqueio ilegível'))
  t.is(warnings.length, 1, 'one warning')
  const kept = fs.readdirSync(bob.dir).filter((n) => n.startsWith('blocklist.json.ilegivel-'))
  t.is(kept.length, 1, 'the torn copy is kept aside')
  t.ok(warnings[0].includes(kept[0]), 'the warning names it')
  t.alike(readBlocklist(bob.dir), { v: 1, snapshot: block1 }, 'the list is stored again')
  await bobRun.stop()
})

test('a torn blocklist.json is read from the copy kept by the last save, with no peer', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const bob = await makeMember(t, kp)
  const block1 = createSnapshot({ seq: 1, date: MOD_DATE, blocked: ['c'.repeat(64)] }, modKp, modCert)

  const file = path.join(bob.dir, 'blocklist.json')
  writeBlocklist(bob.dir, block1)
  const whole = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, whole.slice(0, whole.length >> 1))

  const bobRun = longRun(t, bootstrap, bob.dir)
  await until(() => bobRun.logs.some((line) => line.includes('lista de bloqueio ilegível')), { timeoutMs: 30000, name: 'the unreadable-list warning' })
  t.is(storedSeq(bob.dir), 1, 'Bob has seq 1 back with no peer')
  const warnings = bobRun.logs.filter((line) => line.includes('lista de bloqueio ilegível'))
  t.is(warnings.length, 1, 'one warning')
  t.ok(warnings[0].includes('usando a cópia anterior'), 'it says the copy was used')
  t.is(fs.readdirSync(bob.dir).filter((n) => n.startsWith('blocklist.json.ilegivel-')).length, 1, 'the torn copy is kept aside')
  t.alike(readBlocklist(bob.dir), { v: 1, snapshot: block1 }, 'the list is stored again')
  await bobRun.stop()
})

test('a newly revoked issuer drops the followed diaries it certified', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const issuerKp = crypto.keyPair()
  const issuerHex = hex(issuerKp.publicKey)
  const issuer = { keyPair: issuerKp, cert: createIssuerCert({ issuer: issuerHex }, kp) }

  const dana = await makeMember(t, kp, issuer) // v2, from the issuer to revoke
  const bob = await makeMember(t, kp)
  writeFollows(bob.dir, [dana.key])

  const danaRun = longRun(t, bootstrap, dana.dir)
  await until(() => danaRun.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'Dana ready' })
  const rb = await onceRun(bootstrap, bob.dir).result
  await danaRun.stop()
  t.ok(rb.ok, 'Bob ok ' + JSON.stringify(rb.errors))
  t.is(rb.downloaded[dana.key], 4, 'Bob holds the v2 diary')

  // An active follow, then a snapshot that revokes its issuer arrives.
  const revoke = createSnapshot({ seq: 1, date: MOD_DATE, revokedIssuers: [issuerHex] }, modKp, modCert)
  const moderator = await rawNode(t, bootstrap, association, { blocklist: () => revoke })
  const bobRun = longRun(t, bootstrap, bob.dir)
  await until(() => storedSeq(bob.dir) === 1, { timeoutMs: 30000, name: 'Bob stores the revocation' })
  await until(() => bobRun.purged.includes(dana.key), { timeoutMs: 30000, name: 'Bob purges Dana' })
  await moderator.swarm.destroy()
  const r2 = await bobRun.stop()
  t.ok(r2.skipped.some((s) => s.key === dana.key && s.reason === 'revoked-issuer'), 'skipped revoked-issuer')
  t.absent(await stored(bob.dir, dana.key), 'replica purged')
  t.alike(readFollows(bob.dir), [dana.key], 'follows.json intact')

  // The next run refuses the diary at its gate, and the feed skips it.
  const danaAgain = longRun(t, bootstrap, dana.dir)
  await until(() => danaAgain.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'Dana ready again' })
  const r3 = await onceRun(bootstrap, bob.dir).result
  await danaAgain.stop()
  t.ok(r3.skipped.some((s) => s.key === dana.key && s.reason === 'revoked-issuer'), 'the remote gate refuses a revoked issuer')
  t.absent(await stored(bob.dir, dana.key), 'nothing stored')
  t.ok(r3.errors.every((e) => !e.startsWith('bloco 0 divergente')), 'not reported as a divergent block 0')
})

// P1 of the B2 review: a revocation purges every STORED diary of the revoked
// issuer, not only the active follows (store.replicate serves any stored core
// on demand), at adoption and at startup.
test('a revoked issuer purges the unfollowed and failed replicas it certified', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const issuerKp = crypto.keyPair()
  const issuerHex = hex(issuerKp.publicKey)
  const issuer = { keyPair: issuerKp, cert: createIssuerCert({ issuer: issuerHex }, kp) }
  const otherKp = crypto.keyPair()
  const other = { keyPair: otherKp, cert: createIssuerCert({ issuer: hex(otherKp.publicKey) }, kp) }

  const dana = await makeMember(t, kp, issuer) // revoked issuer, will be unfollowed
  const fay = await makeMember(t, kp, issuer, 4) // revoked issuer, length 6: its follow fails on quota
  const gus = await makeMember(t, kp, other) // another issuer: stays
  // Bob and Hal are themselves certified by the issuer to revoke: the sweep
  // must still never touch their own diary.
  const bob = await makeMember(t, kp, issuer)
  const hal = await makeMember(t, kp, issuer)
  writeFollows(bob.dir, [dana.key, fay.key, gus.key])
  writeFollows(hal.dir, [dana.key])

  // 1. Bob and Hal replicate every diary.
  {
    const authors = [longRun(t, bootstrap, dana.dir), longRun(t, bootstrap, fay.dir), longRun(t, bootstrap, gus.dir)]
    for (const a of authors) await until(() => a.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'author ready' })
    const runs = [onceRun(bootstrap, bob.dir), onceRun(bootstrap, hal.dir)]
    const [rb, rh] = await Promise.all(runs.map((r) => r.result))
    for (const a of authors) await a.stop()
    t.ok(rb.ok && rh.ok, 'first sync ok ' + JSON.stringify([rb.errors, rh.errors]))
    t.alike(rb.downloaded, { [dana.key]: 4, [fay.key]: 6, [gus.key]: 4 }, 'Bob holds the three diaries')
    t.is(rh.downloaded[dana.key], 4, 'Hal holds Dana')
  }

  // 2. Bob unfollows Dana (her replica stays stored) and runs with a quota
  //    Fay is over (her active replica keeps its blocks, follow failed).
  //    Sync startup already purges the unfollowed replica; a snapshot
  //    revoking the issuer then purges Fay, and nothing else.
  {
    writeFollows(bob.dir, [fay.key, gus.key])
    t.ok(await stored(bob.dir, dana.key), 'the unfollowed replica is still stored')
    const revoke = createSnapshot({ seq: 1, date: MOD_DATE, revokedIssuers: [issuerHex] }, modKp, modCert)
    const controller = new AbortController()
    const events = []
    const logs = []
    const purged = []
    const done = runSync({
      ...localSwarmOptions(bootstrap),
      dataDir: bob.dir,
      signal: controller.signal,
      maxLogBlocks: 5,
      log: (line) => logs.push(line),
      onEvent: (ev) => events.push(ev),
      purgeHook: async (key, store) => {
        await purgeReplica(store, key)
        purged.push(key)
      }
    })
    t.teardown(() => controller.abort(), { force: true })
    await until(() => events.some((ev) => ev.event === 'skipped' && ev.key === fay.key && ev.reason === 'quota'), { timeoutMs: 30000, name: 'Fay fails on quota' })
    await until(() => purged.includes(dana.key), { timeoutMs: 30000, name: 'startup purge of the unfollowed replica' })
    t.alike(purged, [dana.key], 'before the revocation only the unfollowed replica is purged (a quota failure keeps the blocks)')

    const moderator = await rawNode(t, bootstrap, association, { blocklist: () => revoke })
    await until(() => storedSeq(bob.dir) === 1, { timeoutMs: 30000, name: 'Bob stores the revocation' })
    await until(() => purged.includes(dana.key) && purged.includes(fay.key), { timeoutMs: 30000, name: 'Bob purges Dana and Fay' })
    await moderator.swarm.destroy()

    // A raw third node asks Bob for each diary by key: Gus (control) is
    // served, the revoked ones are not.
    const carol = await rawNode(t, bootstrap, association, { open: [gus.key, dana.key, fay.key] })
    t.ok(await carol.cores[0].get(0, { timeout: 20000 }), 'Bob still serves the non-revoked diary')
    for (const core of carol.cores.slice(1)) {
      let got = null
      try {
        got = await core.get(0, { timeout: 3000 })
      } catch {}
      t.is(got, null, 'Bob no longer serves a revoked diary')
    }
    await carol.swarm.destroy()

    controller.abort()
    const r = await done
    t.ok(r.skipped.some((s) => s.key === fay.key && s.reason === 'quota'), 'Fay stays skipped')
    t.absent(r.skipped.some((s) => s.key === gus.key), 'Gus not skipped')
    t.is(r.downloaded[gus.key], 4, 'Gus still downloaded')
    t.alike(purged.slice().sort(), [dana.key, fay.key].sort(), 'only the revoked diaries are purged')
    t.ok(logs.includes('aviso: o emissor do seu certificado foi revogado pela associação'), 'own revocation warned')
    t.absent(await stored(bob.dir, dana.key), 'unfollowed replica purged')
    t.absent(await stored(bob.dir, fay.key), 'failed replica purged')
    t.ok(await stored(bob.dir, gus.key), 'non-revoked replica kept')
    t.is(await ownLength(bob.dir), 4, 'own diary intact')
    t.alike(readFollows(bob.dir), [fay.key, gus.key].sort(), 'follows.json intact (stored sorted by key)')
  }

  // 3. Hal: an unfollowed replica of Dana and the stored snapshot, no peer.
  //    The startup sweep purges it before anything is served.
  {
    writeFollows(hal.dir, [])
    writeBlocklist(hal.dir, createSnapshot({ seq: 1, date: MOD_DATE, revokedIssuers: [issuerHex] }, modKp, modCert))
    t.ok(await stored(hal.dir, dana.key), 'Hal still holds the unfollowed replica')
    const purged = []
    const rh = await runSync({
      ...localSwarmOptions(bootstrap),
      dataDir: hal.dir,
      once: true,
      timeoutMs: 2000,
      purgeHook: async (key, store) => {
        await purgeReplica(store, key)
        purged.push(key)
      }
    })
    t.alike(purged, [dana.key], 'the revoked replica is purged at startup')
    t.ok(rh.errors.includes('sem pares') || rh.ok, 'run ends normally')
    t.absent(await stored(hal.dir, dana.key), 'Hal no longer holds Dana')
    t.is(await ownLength(hal.dir), 4, 'own diary intact')
  }
})

test('moderation.status answers the applied snapshot number and dates, or nulls', async (t) => {
  const kp = generateAssociationKeyPair()
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const bob = await makeMember(t, kp)
  const session = newSession(t, { dataDir: bob.dir, association: hex(kp.publicKey), bootstrap: ['127.0.0.1:49737'] })
  await connect(t, session)
  const NONE = { seq: null, date: null, moderatorDate: null }
  t.alike(await session.handlers['moderation.status']({}), NONE, 'no list stored')

  const other = generateAssociationKeyPair()
  const otherCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, other)
  writeBlocklist(bob.dir, createSnapshot({ seq: 9, date: '2026-03-04T05:06:07.000Z', blocked: [] }, modKp, otherCert))
  t.alike(await session.handlers['moderation.status']({}), NONE, 'a list for another association is not applied')

  writeBlocklist(bob.dir, createSnapshot({ seq: 3, date: '2026-03-04T05:06:07.000Z', blocked: ['c'.repeat(64)] }, modKp, modCert))
  const status = await session.handlers['moderation.status']({})
  t.alike(status, { seq: 3, date: '2026-03-04T05:06:07.000Z', moderatorDate: MOD_DATE })
  t.absent('blocked' in status, 'no keys in the answer')
})

// #225: a post the association hid leaves log.read and feed.read of every
// reader but its author, while the rest of the diary stays readable.
test('a hidden post leaves log.read and feed.read of followers, not of its author', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const alice = await makeMember(t, kp)
  const bob = await makeMember(t, kp)
  writeFollows(bob.dir, [alice.key])
  const aliceRun = longRun(t, bootstrap, alice.dir)
  await until(() => aliceRun.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'Alice ready' })
  const rb = await onceRun(bootstrap, bob.dir).result
  t.ok(rb.ok, 'Bob ok ' + JSON.stringify(rb.errors))
  await aliceRun.stop()

  const texts = (entries) => entries.filter((e) => e.record && e.record.type === 'post').map((e) => e.record.text)
  t.alike(texts((await member.logRead({ dataDir: bob.dir }, { author: alice.key })).entries), ['post 0', 'post 1'])
  const hide = createHiddenList({ seq: 1, date: MOD_DATE, hiddenPosts: [{ author: alice.key, seq: 2 }] }, modKp, modCert)
  writeHiddenList(bob.dir, hide)
  writeHiddenList(alice.dir, hide)

  const read = await member.logRead({ dataDir: bob.dir }, { author: alice.key })
  t.alike(texts(read.entries), ['post 1'], 'log.read of a follower leaves the hidden post out')
  t.absent(read.entries.some((e) => e.seq === 2))
  const feed = await member.feedRead({ dataDir: bob.dir })
  t.alike(feed.items.filter((i) => i.author === alice.key).map((i) => i.text), ['post 1'], 'feed.read of a follower')
  t.alike(feed.skipped, [])

  t.alike(texts((await member.logRead({ dataDir: alice.dir })).entries), ['post 0', 'post 1'], 'the author still reads her own post')
  const own = await member.feedRead({ dataDir: alice.dir })
  t.alike(own.items.map((i) => i.text), ['post 0', 'post 1'], 'and sees it in her own feed')
})

// #225: a seeder clears a hidden post with no tombstone in the diary, so a
// follower that fetches the diary from it holds a hole only the signed list
// explains. The follower still reaches the end of the diary (the once run
// ends ok) and reads every post after the hole.
test('a follower fetching from a seeder that never held the hidden post syncs and reads past the hole', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const alice = await makeMember(t, kp, null, 3) // 2 post 0, 3 post 1, 4 post 2
  const bob = await makeMember(t, kp)
  writeFollows(bob.dir, [alice.key])

  const seederDir = tmpDir(t, 'varanda-blm-seed-')
  Seeder.ensureConfig(seederDir, association)
  const { publicKey } = Seeder.createKey(seederDir)
  const certFile = path.join(tmpDir(t, 'varanda-blm-sc-'), 'seeder-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(createSeederCert({ seeder: publicKey }, kp)))
  Seeder.addCert(seederDir, certFile, association)
  writeHiddenList(seederDir, createHiddenList({ seq: 1, date: MOD_DATE, hiddenPosts: [{ author: alice.key, seq: 3 }] }, modKp, modCert))
  const seeder = new Seeder({ dataDir: seederDir, ...localSwarmOptions(bootstrap), log: () => {} })
  t.teardown(() => seeder.close(), { force: true })
  await seeder.start()

  const aliceRun = longRun(t, bootstrap, alice.dir)
  const entry = () => seeder._served.get(alice.key)
  await until(async () => entry() && entry().hiddenSeqs.has(3) && await entry().core.has(4), { timeoutMs: 60000, name: 'the seeder holds the diary but the hidden post' })
  t.absent(await entry().core.has(3), 'the seeder never fetched the hidden post')
  await aliceRun.stop()

  const rb = await onceRun(bootstrap, bob.dir).result
  t.ok(rb.ok, 'the once run ends ok past the hole ' + JSON.stringify(rb.errors))
  t.is(storedHiddenSeq(bob.dir), 1, 'the list came from the seeder')
  const store = await openStore(bob.dir)
  try {
    const core = await openReplica(store, alice.key)
    t.absent(await core.has(3), 'the follower holds a hole at the hidden post')
    t.ok(await core.has(4), 'and the post after it')
  } finally {
    await store.close()
  }

  const texts = (entries) => entries.filter((e) => e.record && e.record.type === 'post').map((e) => e.record.text)
  const read = await member.logRead({ dataDir: bob.dir }, { author: alice.key })
  t.alike(texts(read.entries), ['post 0', 'post 2'], 'log.read reads past the hole')
  t.absent(read.entries.some((e) => e.seq === 3))
  const feed = await member.feedRead({ dataDir: bob.dir })
  t.alike(feed.items.filter((i) => i.author === alice.key).map((i) => i.text).sort(), ['post 0', 'post 2'], 'feed.read too')
})

// #225: a follower that held a post before the list hid it clears it before
// anything is downloaded and never fetches it back from the author, who
// still serves it; a listed seq that holds another record stays. A later
// list without the post fetches it again.
test('a follower clears a hidden post it held and never fetches it back; an unhidden post comes back', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const modKp = crypto.keyPair()
  const modCert = createModeratorCert({ moderator: hex(modKp.publicKey), date: MOD_DATE }, kp)
  const alice = await makeMember(t, kp) // 1 profile, 2 post 0, 3 post 1
  const bob = await makeMember(t, kp)
  writeFollows(bob.dir, [alice.key])
  const held = async (seqs) => {
    const store = await openStore(bob.dir)
    try {
      const core = await openReplica(store, alice.key)
      const out = []
      for (const seq of seqs) out.push(await core.has(seq))
      return out
    } finally {
      await store.close()
    }
  }
  const aliceRun = longRun(t, bootstrap, alice.dir)
  await until(() => aliceRun.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'Alice ready' })
  let rb = await onceRun(bootstrap, bob.dir).result
  t.ok(rb.ok, 'Bob ok ' + JSON.stringify(rb.errors))
  t.alike(await held([1, 2, 3]), [true, true, true], 'Bob holds the profile and both posts')

  writeHiddenList(bob.dir, createHiddenList({ seq: 1, date: MOD_DATE, hiddenPosts: [{ author: alice.key, seq: 2 }, { author: alice.key, seq: 1 }] }, modKp, modCert))
  const bobRun = longRun(t, bootstrap, bob.dir)
  // Alice adopting the list Bob relays shows they were connected.
  await until(() => storedHiddenSeq(alice.dir) === 1, { timeoutMs: 60000, name: 'Alice adopts the list from Bob' })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  await bobRun.stop()
  t.alike(await held([1, 2, 3]), [true, false, true], 'the hidden post is cleared and not fetched back from Alice; the listed profile and the other post stay')

  writeHiddenList(bob.dir, createHiddenList({ seq: 2, date: MOD_DATE }, modKp, modCert))
  rb = await onceRun(bootstrap, bob.dir).result
  t.ok(rb.ok, 'the run after the unhide ends ok ' + JSON.stringify(rb.errors))
  t.alike(await held([2]), [true], 'a list without the post fetches it again')
  await aliceRun.stop()
})

// #68: seeder standing on an open connection. The raw nodes below stand in
// for seeders (an admission hello with role 'seeder' and a certificate) and
// deliver the association's revocation list on channel 3.
const DAY_MS = 24 * 60 * 60 * 1000
const peerEvents = (run, key) => run.events.filter((ev) => ev.event === 'peer' && ev.peerKey === key)
const drops = (run, key) => run.events.filter((ev) => ev.event === 'peer-dropped' && ev.peerKey === key)

test('an adopted revocation list drops a verified seeder, is stored and reloaded, and a newer one gives it back', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const seederKp = crypto.keyPair()
  const seederKey = hex(seederKp.publicKey)
  const date = new Date(Date.now() - DAY_MS).toISOString()
  const expires = new Date(Date.now() + 30 * DAY_MS).toISOString()
  const seederCert = createSeederCert({ seeder: seederKey, date, expires }, kp)
  const revoke1 = createRevokedSeeders({ seq: 1, revokedSeeders: [seederKey] }, kp)
  const giveBack2 = createRevokedSeeders({ seq: 2, revokedSeeders: [] }, kp)
  let list = null
  const seeder = await rawNode(t, bootstrap, association, { revoked: () => list, seederCert, keyPair: seederKp })

  // 1. The seeder is verified at hello, then delivers a list naming itself:
  //    it is withdrawn and dropped, and its connection still carries the
  //    have that answers the list.
  let run = longRun(t, bootstrap, m.dir)
  await until(() => peerEvents(run, seederKey).some((ev) => ev.verified === true), { timeoutMs: 30000, name: 'seeder verified at hello' })
  t.alike(drops(run, seederKey), [], 'nothing dropped yet')
  list = revoke1
  const origin = seeder.revokedHandles.filter((h) => h.announce())
  t.ok(origin.length >= 1, 'the list is announced on an open channel 3')
  await until(() => drops(run, seederKey).some((ev) => ev.reason === 'seeder-revoked'), { timeoutMs: 30000, name: 'revoked seeder dropped' })
  await until(() => origin.some((h) => h.haves.includes(1)), { timeoutMs: 10000, name: 'the origin receives the have of the adopted list' })
  t.ok(run.logs.some((l) => l.startsWith('aviso: par descartado (') && l.endsWith('): seeder-revoked')), 'the drop is logged')
  t.alike(readRevokedSeeders(m.dir), { v: 1, snapshot: revoke1 }, 'the adopted list is stored')
  // The drop closes the connection: the seeder's next hello is judged again.
  await until(() => peerEvents(run, seederKey).some((ev) => ev.verified === false), { timeoutMs: 60000, name: 'the revoked seeder reconnects unverified' })
  await run.stop()

  // 2. The next run reloads the stored list: the same seeder reconnects and
  //    is not verified at hello.
  run = longRun(t, bootstrap, m.dir)
  await until(() => peerEvents(run, seederKey).length > 0, { timeoutMs: 30000, name: 'seeder reconnects' })
  t.ok(peerEvents(run, seederKey).every((ev) => ev.verified === false), 'a seeder in the stored list is not verified')
  t.absent(run.logs.some((l) => l.includes('semeadores revogados')), 'the stored list loads without a warning')

  // 3. A higher seq gives the key back: the refused connection closes and
  //    the reconnect hello is verified.
  list = giveBack2
  for (const h of seeder.revokedHandles) h.announce()
  await until(() => peerEvents(run, seederKey).some((ev) => ev.verified === true), { timeoutMs: 60000, name: 'seeder verified after the reconnect' })
  t.alike(drops(run, seederKey).filter((ev) => ev.reason === 'seeder-revoked' || ev.reason === 'seeder-cert-expired'), [], 'never reported as dropped for its certificate')
  t.is(readRevokedSeeders(m.dir).snapshot.seq, 2, 'the newer list is stored')
  await run.stop()
})

test('a seeder certificate that expires while connected is dropped on the next re-check; v1 and forged ones never', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const start = Date.now()
  let now = start
  const date = new Date(start - DAY_MS).toISOString()
  const expires = new Date(start + DAY_MS).toISOString()

  const v1Kp = crypto.keyPair()
  const v2Kp = crypto.keyPair()
  const forgedKp = crypto.keyPair()
  const v1Key = hex(v1Kp.publicKey)
  const v2Key = hex(v2Kp.publicKey)
  const forgedKey = hex(forgedKp.publicKey)
  // Claims this association, signed by another key: 'bad-signature'.
  const forgedCert = { ...createSeederCert({ seeder: forgedKey, date, expires }, crypto.keyPair()), association }
  // The forged seeder's key is also in the stored list: it must keep its
  // signature verdict, never be reported as revoked.
  writeRevokedSeeders(m.dir, createRevokedSeeders({ seq: 1, revokedSeeders: [forgedKey] }, kp))
  await rawNode(t, bootstrap, association, { seederCert: createSeederCert({ seeder: v1Key, date }, kp), keyPair: v1Kp })
  await rawNode(t, bootstrap, association, { seederCert: createSeederCert({ seeder: v2Key, date, expires }, kp), keyPair: v2Kp })
  await rawNode(t, bootstrap, association, { seederCert: forgedCert, keyPair: forgedKp })

  const run = longRun(t, bootstrap, m.dir, { seederNow: () => now, seederRecheckMs: 100 })
  await until(() => peerEvents(run, v1Key).some((ev) => ev.verified) && peerEvents(run, v2Key).some((ev) => ev.verified), { timeoutMs: 30000, name: 'both genuine seeders verified' })
  await until(() => peerEvents(run, forgedKey).length > 0, { timeoutMs: 30000, name: 'forged seeder connects' })
  t.ok(peerEvents(run, forgedKey).every((ev) => ev.verified === false), 'the forged certificate is not verified')
  // Several re-checks before the clock moves drop nobody.
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.alike(run.events.filter((ev) => ev.event === 'peer-dropped'), [], 'no drop before expiry')

  now = Date.parse(expires) + SEEDER_CERT_SKEW_MS + 1
  await until(() => drops(run, v2Key).some((ev) => ev.reason === 'seeder-cert-expired'), { timeoutMs: 10000, name: 'expired seeder dropped' })
  // The drop closes the connection, and the reconnect hello reads the same
  // injected clock.
  await until(() => peerEvents(run, v2Key).some((ev) => ev.verified === false), { timeoutMs: 60000, name: 'the expired seeder reconnects unverified' })
  now += 3650 * DAY_MS
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.alike(drops(run, v1Key), [], 'a v1 seeder is never dropped by the clock')
  t.alike(drops(run, forgedKey), [], 'the forged seeder is never reported as revoked')
  t.ok(drops(run, v2Key).every((ev) => ev.reason === 'seeder-cert-expired'), 'the expired seeder is dropped for its expiry only')
  await run.stop()
})

test('a key a newer list gives back while its certificate still fails stays connected and unverified', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const seederKp = crypto.keyPair()
  const seederKey = hex(seederKp.publicKey)
  const start = Date.now()
  const date = new Date(start - DAY_MS).toISOString()
  const expires = new Date(start + DAY_MS).toISOString()
  const now = Date.parse(expires) + SEEDER_CERT_SKEW_MS + 1
  writeRevokedSeeders(m.dir, createRevokedSeeders({ seq: 1, revokedSeeders: [seederKey] }, kp))
  let list = null
  const seederCert = createSeederCert({ seeder: seederKey, date, expires }, kp)
  const seeder = await rawNode(t, bootstrap, association, { revoked: () => list, seederCert, keyPair: seederKp })

  const run = longRun(t, bootstrap, m.dir, { seederNow: () => now })
  await until(() => peerEvents(run, seederKey).length > 0, { timeoutMs: 30000, name: 'seeder connects' })
  t.ok(peerEvents(run, seederKey).every((ev) => ev.verified === false), 'the revoked seeder is not verified at hello')
  const hellos = peerEvents(run, seederKey).length
  const closedBefore = seeder.closed()

  list = createRevokedSeeders({ seq: 2, revokedSeeders: [] }, kp)
  for (const h of seeder.revokedHandles) h.announce()
  await until(() => readRevokedSeeders(m.dir).snapshot.seq === 2, { timeoutMs: 30000, name: 'the give-back list is adopted' })
  // Longer than SOCKET_END_MS: a connection the sweep closed is gone by then.
  await new Promise((resolve) => setTimeout(resolve, 3000))
  t.is(seeder.closed(), closedBefore, 'the expired seeder keeps its connection')
  t.is(peerEvents(run, seederKey).length, hellos, 'no new hello')
  t.ok(peerEvents(run, seederKey).every((ev) => ev.verified === false), 'still not verified')
  t.alike(drops(run, seederKey), [], 'never reported as dropped')
  await run.stop()
})

test('a dropped seeder that never ends its side is destroyed after a short wait', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const seederKp = crypto.keyPair()
  const seederKey = hex(seederKp.publicKey)
  const start = Date.now()
  let now = start
  const date = new Date(start - DAY_MS).toISOString()
  const expires = new Date(start + DAY_MS).toISOString()
  const seederCert = createSeederCert({ seeder: seederKey, date, expires }, kp)
  const seeder = await rawNode(t, bootstrap, association, { seederCert, keyPair: seederKp, holdOpen: true })

  const run = longRun(t, bootstrap, m.dir, { seederNow: () => now, seederRecheckMs: 100 })
  await until(() => peerEvents(run, seederKey).some((ev) => ev.verified === true), { timeoutMs: 30000, name: 'seeder verified at hello' })
  const closedBefore = seeder.closed()
  now = Date.parse(expires) + SEEDER_CERT_SKEW_MS + 1
  await until(() => drops(run, seederKey).length > 0, { timeoutMs: 10000, name: 'expired seeder dropped' })
  t.alike(drops(run, seederKey).map((ev) => ev.reason), ['seeder-cert-expired'], 'dropped for its expiry')
  await until(() => seeder.closed() > closedBefore, { timeoutMs: 10000, name: 'the half-open connection is destroyed' })
  t.ok(seeder.closed() > closedBefore, 'the connection closes although the seeder never ended its side')
  await run.stop()
})

test('a writer page a seeder answers after it lapsed is never admitted', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const group = hex(crypto.randomBytes(32))
  const s = await openStore(m.dir)
  try {
    const nonce = b4a.toString(crypto.randomBytes(16), 'hex')
    const writer = await openGroupWriter(s, nonce)
    writeGroups(m.dir, [{ group, writer: hex(writer.key), nonce }])
  } finally {
    await s.close()
  }
  const items = [{ key: hex(crypto.randomBytes(32)), diary: hex(crypto.randomBytes(32)), length: 1, seq: 1 }]
  const seederKp = crypto.keyPair()
  const seederKey = hex(seederKp.publicKey)
  const start = Date.now()
  let now = start
  const date = new Date(start - DAY_MS).toISOString()
  const expires = new Date(start + DAY_MS).toISOString()
  const seederCert = createSeederCert({ seeder: seederKey, date, expires }, kp)
  // The first page is held until the test releases it; the seeder never
  // ends its side, so the answer still reaches the member after the drop.
  let release = null
  let asked = 0
  const held = new Promise((resolve) => { release = resolve })
  const page = ({ group: g }) => {
    if (g !== group) return { items: [], next: null, incomplete: false }
    asked++
    return held
  }
  const seeder = await rawNode(t, bootstrap, association, { seederCert, keyPair: seederKp, holdOpen: true, page })

  let inspect = null
  const run = longRun(t, bootstrap, m.dir, { seederNow: () => now, seederRecheckMs: 100, inspectHook: (h) => { inspect = h } })
  await until(() => peerEvents(run, seederKey).some((ev) => ev.verified === true), { timeoutMs: 30000, name: 'seeder verified at hello' })
  await until(() => asked > 0, { timeoutMs: 30000, name: 'the member asks the seeder for a writer page' })
  const cores = inspect.groupCoreCount()
  const targets = inspect.groupTargetCount()
  const closedBefore = seeder.closed()

  now = Date.parse(expires) + SEEDER_CERT_SKEW_MS + 1
  await until(() => drops(run, seederKey).length > 0, { timeoutMs: 10000, name: 'expired seeder dropped' })
  release({ items, next: null, incomplete: false })
  // The answer lands well before the half-open connection is destroyed.
  await until(() => seeder.closed() > closedBefore, { timeoutMs: 10000, name: 'the half-open connection is destroyed' })
  t.is(inspect.groupCoreCount(), cores, 'no group core opened for the late page')
  t.is(inspect.groupTargetCount(), targets, 'no target noted from the late page')
  t.absent(run.events.some((ev) => ev.key === items[0].key), 'no event for the listed writer')
  await run.stop()
})

test('a log that throws on a lapse still closes the lapsed seeder and keeps the re-check going', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const start = Date.now()
  let now = start
  const date = new Date(start - DAY_MS).toISOString()
  const expiresA = new Date(start + DAY_MS).toISOString()
  const expiresB = new Date(start + 2 * DAY_MS).toISOString()
  const aKp = crypto.keyPair()
  const bKp = crypto.keyPair()
  const aKey = hex(aKp.publicKey)
  const bKey = hex(bKp.publicKey)
  const a = await rawNode(t, bootstrap, association, { seederCert: createSeederCert({ seeder: aKey, date, expires: expiresA }, kp), keyPair: aKp })
  const b = await rawNode(t, bootstrap, association, { seederCert: createSeederCert({ seeder: bKey, date, expires: expiresB }, kp), keyPair: bKp })

  let throws = 0
  const run = longRun(t, bootstrap, m.dir, {
    seederNow: () => now,
    seederRecheckMs: 100,
    log: (line) => {
      if (line.startsWith('aviso: par descartado (')) {
        throws++
        throw new Error('log failed')
      }
    }
  })
  await until(() => peerEvents(run, aKey).some((ev) => ev.verified) && peerEvents(run, bKey).some((ev) => ev.verified), { timeoutMs: 30000, name: 'both seeders verified' })
  const aClosed = a.closed()
  const bClosed = b.closed()

  now = Date.parse(expiresA) + SEEDER_CERT_SKEW_MS + 1
  await until(() => a.closed() > aClosed, { timeoutMs: 10000, name: 'the first lapsed seeder is closed' })
  t.ok(throws >= 1, 'the lapse line threw')
  t.is(b.closed(), bClosed, 'the seeder still in date keeps its connection')

  now = Date.parse(expiresB) + SEEDER_CERT_SKEW_MS + 1
  await until(() => b.closed() > bClosed, { timeoutMs: 10000, name: 'the later lapse is still caught' })
  t.ok(throws >= 2, 'the later lapse line threw too')
  await run.stop()
})

test('a log that throws on a lapse still closes every seeder lapsed in the same sweep', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const association = hex(kp.publicKey)
  const m = await makeMember(t, kp)
  const date = new Date(Date.now() - DAY_MS).toISOString()
  const expires = new Date(Date.now() + 30 * DAY_MS).toISOString()
  const aKp = crypto.keyPair()
  const bKp = crypto.keyPair()
  const aKey = hex(aKp.publicKey)
  const bKey = hex(bKp.publicKey)
  let list = null
  const a = await rawNode(t, bootstrap, association, { revoked: () => list, seederCert: createSeederCert({ seeder: aKey, date, expires }, kp), keyPair: aKp })
  const b = await rawNode(t, bootstrap, association, { seederCert: createSeederCert({ seeder: bKey, date, expires }, kp), keyPair: bKp })

  let throws = 0
  // No timer tick during the test: only the sweep right after the adoption
  // can close them.
  const run = longRun(t, bootstrap, m.dir, {
    seederRecheckMs: DAY_MS,
    log: (line) => {
      if (line.startsWith('aviso: par descartado (')) {
        throws++
        throw new Error('log failed')
      }
    }
  })
  await until(() => peerEvents(run, aKey).some((ev) => ev.verified) && peerEvents(run, bKey).some((ev) => ev.verified), { timeoutMs: 30000, name: 'both seeders verified' })
  const aClosed = a.closed()
  const bClosed = b.closed()

  list = createRevokedSeeders({ seq: 1, revokedSeeders: [aKey, bKey] }, kp)
  const origin = a.revokedHandles.filter((h) => h.announce())
  t.ok(origin.length >= 1, 'the list is announced on an open channel 3')
  await until(() => readRevokedSeeders(m.dir) && readRevokedSeeders(m.dir).snapshot.seq === 1, { timeoutMs: 30000, name: 'the list naming both is adopted' })
  await until(() => a.closed() > aClosed && b.closed() > bClosed, { timeoutMs: 10000, name: 'both lapsed seeders are closed by the one sweep' })
  t.ok(a.closed() > aClosed, 'the first revoked seeder is closed')
  t.ok(b.closed() > bClosed, 'the second revoked seeder is closed too')
  t.ok(throws >= 2, 'both lapse lines threw (' + throws + ')')
  await run.stop()
})

test('a --once run completes with the seeder re-check armed', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const alice = await makeMember(t, kp)
  const bob = await makeMember(t, kp)
  writeFollows(bob.dir, [alice.key])
  const aliceRun = longRun(t, bootstrap, alice.dir)
  await until(() => aliceRun.events.some((ev) => ev.event === 'ready'), { timeoutMs: 30000, name: 'Alice ready' })
  let ticks = 0
  const rb = await onceRun(bootstrap, bob.dir, { seederNow: () => { ticks++; return Date.now() }, seederRecheckMs: 1 }).result
  t.ok(rb.ok, 'Bob ok ' + JSON.stringify(rb.errors))
  t.is(rb.downloaded[alice.key], 4, 'Bob holds Alice')
  t.ok(ticks >= 1, 'the re-check ran during the run (' + ticks + ')')
  const after = ticks
  await new Promise((resolve) => setTimeout(resolve, 300))
  t.is(ticks, after, 'no re-check after the run ended')
  await aliceRun.stop()
})

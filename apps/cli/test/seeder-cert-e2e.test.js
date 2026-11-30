'use strict'

// Seeder certificates end to end (#68): real Seeders, a real member sync,
// the association's revokeSeeder, the mod publisher on channel 3 and an
// account pages link, all on a local DHT bound to 127.0.0.1. The clocks of
// the seeder with the renewed certificate and of the member move through
// their seams (certNow, seederNow); the re-check periods are short.

const fs = require('node:fs')
const path = require('node:path')
const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const { testnet, tmpDir, until, localSwarmOptions } = require('./helpers/net')
const { Seeder } = require('@varanda/core/lib/seeder')
const { runSync } = require('@varanda/core/lib/sync')
const { initAssociation, issueSeederCertificate, revokeSeeder } = require('@varanda/core/lib/assoc')
const { seederCertForKey, createCert, loadAssociationKeyPair, SEEDER_CERT_SKEW_MS } = require('@varanda/core/lib/cert')
const { createSwarm, attachAdmission, generateNoiseKeyPair } = require('@varanda/core/lib/net')
const { PROTOCOL_REVOKED_SEEDERS } = require('@varanda/core/lib/blocklist-net')
const { compareRevokedSeeders } = require('@varanda/core/lib/seeder-revocations')
const { openStore, openDiary, writeConfig, appendRecord, readRevokedSeeders } = require('@varanda/core/lib/store')
const { memberCertRecord, profileRecord } = require('@varanda/core/lib/records')
const modPublish = require('../lib/mod-publish')
const { startSeedWs } = require('../lib/seed-ws')
const { openPageKeys } = require('../lib/account/page-keys')
const { createPagesWriter } = require('../lib/account/pages-writer')
const { createAccountRevokedSeeders } = require('../lib/account/revoked-seeders')

const RECHECK_MS = 100
const PAGE_KEYS = 'ab'.repeat(32)

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function delay (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// A seeder data dir certified by the association dir (v2 with validDays).
function seederDir (t, assocDir, association, validDays) {
  const dataDir = tmpDir(t, 'varanda-seed-')
  Seeder.ensureConfig(dataDir, association)
  const { publicKey } = Seeder.createKey(dataDir)
  const cert = addCert(t, assocDir, dataDir, publicKey, association, validDays)
  return { dataDir, key: publicKey, cert }
}

function addCert (t, assocDir, dataDir, key, association, validDays) {
  const cert = issueSeederCertificate(assocDir, { seeder: key, validDays })
  const file = path.join(tmpDir(t, 'varanda-sc-'), 'seeder-cert.json')
  fs.writeFileSync(file, JSON.stringify(cert))
  Seeder.addCert(dataDir, file, association)
  return cert
}

async function startSeeder (t, bootstrap, dataDir, association, extra = {}) {
  const events = []
  const seeder = new Seeder({ dataDir, associationKey: association, ...localSwarmOptions(bootstrap), log: (e) => events.push(e), ...extra })
  t.teardown(() => seeder.close(), { force: true })
  await seeder.start()
  return { seeder, events }
}

async function makeMember (t, kp) {
  const dir = tmpDir(t, 'varanda-member-')
  const store = await openStore(dir)
  try {
    const diary = await openDiary(store)
    writeConfig(dir, { v: 1, role: 'member', association: hex(kp.publicKey) })
    await appendRecord(diary, memberCertRecord(createCert({ member: hex(diary.key) }, kp)))
    await appendRecord(diary, profileRecord({ name: 'Membro', bio: '' }))
  } finally {
    await store.close()
  }
  return dir
}

function longRun (t, bootstrap, dir, extra) {
  const controller = new AbortController()
  const events = []
  const done = runSync({
    ...localSwarmOptions(bootstrap),
    dataDir: dir,
    signal: controller.signal,
    log: () => {},
    onEvent: (ev) => events.push(ev),
    ...extra
  })
  t.teardown(() => { controller.abort(); return done.catch(() => {}) }, { force: true })
  return { events, stop: () => { controller.abort(); return done } }
}

// The hello certificate a fresh connection to `seederKey` receives.
async function helloCert (t, bootstrap, seederKey) {
  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  const swarm = createSwarm({ ...localSwarmOptions(bootstrap), keyPair: generateNoiseKeyPair() })
  const peers = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    peers.push(attachAdmission(socket, { role: 'member', have: [] }))
  })
  try {
    swarm.joinPeer(b4a.from(seederKey, 'hex'))
    const peer = await until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador' })
    return peer.remoteCert
  } finally {
    await swarm.destroy()
    await store.close()
  }
}

const peerEvents = (run, key) => run.events.filter((ev) => ev.event === 'peer' && ev.peerKey === key)
const drops = (run, key) => run.events.filter((ev) => ev.event === 'peer-dropped' && ev.peerKey === key)

async function publishTo (bootstrap, association, seeder, list) {
  return modPublish.publish({ snapshot: list, protocol: PROTOCOL_REVOKED_SEEDERS, compare: compareRevokedSeeders, association, seeder, ...localSwarmOptions(bootstrap), timeoutMs: 30000 })
}

test('seeder certificates: renewal, expiry, revocation, un-revocation, v1 and the account link', async (t) => {
  t.timeout(300000)
  const { bootstrap } = await testnet(t)
  const assocDir = path.join(tmpDir(t, 'varanda-assoc-'), 'assoc')
  const association = initAssociation(assocDir).publicKey
  const kp = loadAssociationKeyPair(path.join(assocDir, 'association.json'))
  t.is(hex(kp.publicKey), association)
  const start = Date.now()
  const clock = { now: start }

  // R: v2 for 1 day, renewed later. X: v2 for 1 day, never renewed. V: v1.
  const r = seederDir(t, assocDir, association, 1)
  const x = seederDir(t, assocDir, association, 1)
  const v = seederDir(t, assocDir, association, null)
  const R = await startSeeder(t, bootstrap, r.dataDir, association, { certRecheckMs: RECHECK_MS, certNow: () => clock.now })
  await startSeeder(t, bootstrap, x.dataDir, association)
  const V = await startSeeder(t, bootstrap, v.dataDir, association)
  const firstCert = R.seeder._cert
  t.is(firstCert.v, 2)
  t.is(x.cert.v, 2)
  // Past both one-day certificates (X was issued a moment after R).
  const lapsed = Math.max(Date.parse(firstCert.expires), Date.parse(x.cert.expires)) + SEEDER_CERT_SKEW_MS + 1

  const memberDir = await makeMember(t, kp)
  const run = longRun(t, bootstrap, memberDir, { seederNow: () => clock.now, seederRecheckMs: RECHECK_MS })
  const verified = (key) => peerEvents(run, key).some((ev) => ev.verified === true)
  await until(() => verified(r.key) && verified(x.key) && verified(v.key), { timeoutMs: 60000, name: 'three seeders verified' })

  // (a) Renewal without a restart: the next hello carries the new certificate.
  const renewed = addCert(t, assocDir, r.dataDir, r.key, association, 10)
  await until(() => R.events.some((e) => e.event === 'seeder-cert' && e.action === 'reloaded'), { name: 'certificate reloaded' })
  const hello = await helloCert(t, bootstrap, r.key)
  t.is(hello.signature, renewed.signature, 'a new connection receives the renewed certificate')
  t.ok(seederCertForKey(hello, r.key, association, { now: clock.now }).ok, 'and it verifies')
  t.is(R.seeder._cert.signature, renewed.signature, 'same process, never restarted')
  t.alike(drops(run, r.key), [], 'the open connection keeps its first certificate for now')

  // (b) (g) (e) The clock passes the first certificates' expires + skew.
  const rBefore = peerEvents(run, r.key).length
  const xBefore = peerEvents(run, x.key).length
  clock.now = lapsed
  await until(() => drops(run, x.key).some((ev) => ev.reason === 'seeder-cert-expired'), { timeoutMs: 15000, name: 'expired seeder dropped' })
  await until(() => drops(run, r.key).some((ev) => ev.reason === 'seeder-cert-expired'), { timeoutMs: 15000, name: 'first certificate connection dropped' })
  await until(() => peerEvents(run, r.key).slice(rBefore).some((ev) => ev.verified === true), { timeoutMs: 60000, name: 'renewed seeder verified on reconnect' })
  await until(() => peerEvents(run, x.key).length > xBefore, { timeoutMs: 60000, name: 'expired seeder reconnects' })
  t.ok(peerEvents(run, x.key).slice(xBefore).every((ev) => ev.verified === false), 'an expired seeder is not verified on reconnect')
  await delay(RECHECK_MS * 5)
  t.is(drops(run, r.key).length, 1, 'the first certificate connection dropped once')
  t.alike(drops(run, v.key), [], 'a v1 seeder is unaffected by the clock')

  // (c) Revocation of V, delivered to R, relayed to the member.
  const revoked = await revokeSeeder(assocDir, { seeder: v.key })
  t.is(revoked.list.seq, 1)
  const sent = await publishTo(bootstrap, association, r.key, revoked.list)
  t.ok(sent.delivered, 'the publisher delivers seq 1 to R')
  await until(() => drops(run, v.key).some((ev) => ev.reason === 'seeder-revoked'), { timeoutMs: 30000, name: 'revoked seeder dropped' })
  await until(() => readRevokedSeeders(memberDir) !== null, { name: 'list stored' })
  t.alike(readRevokedSeeders(memberDir).snapshot, revoked.list, 'the member stores revoked-seeders.json')
  t.ok(R.events.some((e) => e.event === 'revoked-seeders' && e.seq === 1), 'R adopted it')

  // (d) Un-revocation, seq 2, to the same running R.
  const vBefore = peerEvents(run, v.key).length
  const undone = await revokeSeeder(assocDir, { seeder: v.key, undo: true })
  t.is(undone.list.seq, 2)
  const sent2 = await publishTo(bootstrap, association, r.key, undone.list)
  t.ok(sent2.delivered, 'the publisher delivers seq 2 to R')
  await until(() => readRevokedSeeders(memberDir).snapshot.seq === 2, { timeoutMs: 30000, name: 'seq 2 stored' })
  await until(() => peerEvents(run, v.key).slice(vBefore).some((ev) => ev.verified === true), { timeoutMs: 60000, name: 'V verified again' })
  t.pass('the next connection verifies the un-revoked seeder')

  // (f) An account pages link to R ends once R relays a list naming R.
  const accountDir = tmpDir(t, 'varanda-account-')
  const state = createAccountRevokedSeeders({ dir: accountDir, association, recheckMs: RECHECK_MS })
  t.teardown(() => state.close())
  await state.ready()
  const ws = await startSeedWs({ port: 0, seeder: R.seeder })
  t.teardown(() => ws.close(), { force: true })
  const logs = []
  const keys = openPageKeys({ dir: accountDir, env: { VARANDA_PAGE_KEYS: PAGE_KEYS } })
  const writer = createPagesWriter({ dir: accountDir, keys, association, seederWs: 'http://127.0.0.1:' + ws.port, revokedSeeders: state, log: (e) => logs.push(e) })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  await until(() => writer.connected(), { timeoutMs: 30000, name: 'link up' })
  // Every later pages connection reaches R through acceptStream.
  const accept = R.seeder.acceptStream.bind(R.seeder)
  const attempts = { opened: 0, closed: 0 }
  R.seeder.acceptStream = (duplex, opts) => {
    attempts.opened++
    duplex.once('close', () => { attempts.closed++ })
    return accept(duplex, opts)
  }
  await until(() => state.revoked() && readRevokedSeeders(accountDir) !== null, { timeoutMs: 30000, name: 'account holds the current list' })
  const own = await revokeSeeder(assocDir, { seeder: r.key })
  t.is(own.list.seq, 3)
  const sent3 = await publishTo(bootstrap, association, r.key, own.list)
  t.ok(sent3.delivered, 'the publisher delivers seq 3 to R')
  await until(() => logs.some((e) => e.event === 'pages-link' && e.state === 'down'), { timeoutMs: 30000, name: 'link down' })
  t.is(logs.find((e) => e.event === 'pages-link' && e.state === 'down').reason, 'seeder-revoked')
  t.ok(state.revoked().has(r.key))
  // The backoff reconnect reaches R and closes without a second up.
  await until(() => attempts.opened >= 1 && attempts.closed >= attempts.opened, { timeoutMs: 15000, name: 'reconnect attempted and closed' })
  t.is(logs.filter((e) => e.event === 'pages-link' && e.state === 'up').length, 1, 'the reconnect is refused')
  t.is(writer.connected(), false)
  t.is(V.seeder.stats().status, 'ok', 'V kept running')

  // (e) Last, so R's short renewed certificate lapsing cannot disturb the
  // cases above: ten years on, the v1 seeder V is still not dropped.
  const vDrops = drops(run, v.key).length
  clock.now += 3650 * 24 * 60 * 60 * 1000
  await delay(RECHECK_MS * 10)
  t.is(drops(run, v.key).length, vDrops, 'still unaffected ten years later')
  t.absent(drops(run, v.key).some((ev) => ev.reason === 'seeder-cert-expired'))
  await run.stop()
})

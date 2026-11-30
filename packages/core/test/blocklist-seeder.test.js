// The seeder enforces the signed moderation snapshot (B2): it stores the
// newest one it accepts, drops and refuses blocked diaries (and diaries
// certified by a revoked issuer), and passes the snapshot on to every peer
// that speaks 'varanda/blocklist/1' while peers from before B2 stay connected.
// A block also purges the blobs the blocked diary's momentos name. The
// association's seeder revocation list (#68, 'varanda/blocklist/3') is taken
// from any peer, ends the connections of the seeder peers it names and is
// passed on, also by a seeder whose own key it names.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const Corestore = require('corestore')
const { keyPair: signingKeyPair, randomBytes } = require('hypercore-crypto')
const { testnet, until, localSwarmOptions } = require('./helpers/net')
const { tmpDir } = require('./helpers/tmp')
const { Seeder } = require('../lib/seeder')
const {
  createCert,
  createSeederCert,
  createIssuerCert,
  createIssuedCert,
  createModeratorCert,
  generateAssociationKeyPair
} = require('../lib/cert')
const { createSnapshot, createHiddenList } = require('../lib/blocklist')
const { attachBlocklist, PROTOCOL_HIDDEN, PROTOCOL_REVOKED_SEEDERS } = require('../lib/blocklist-net')
const { createRevokedSeeders } = require('../lib/seeder-revocations')
const { createSwarm, joinAndFlush, topicFor, attachAdmission, generateNoiseKeyPair } = require('../lib/net')
const { memberCertRecord, momentRecord, followRecord } = require('../lib/records')
const { writeBlocklist, readHiddenList, readRevokedSeeders, writeRevokedSeeders } = require('../lib/store')
const { createBlobPool } = require('../lib/blob-pool')
const { encodeChunk, newBlobId } = require('../lib/blob')

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function post (text) {
  return { type: 'post', text, at: new Date().toISOString(), replyTo: null }
}

function makeAssociation () {
  const kp = generateAssociationKeyPair()
  return { kp, hex: hex(kp.publicKey) }
}

function makeModerator (assoc, date) {
  const kp = signingKeyPair()
  return { kp, cert: createModeratorCert({ moderator: hex(kp.publicKey), date }, assoc.kp) }
}

function snapshot (mod, seq, { blocked = [], revokedIssuers = [] } = {}) {
  return createSnapshot({ seq, blocked, revokedIssuers }, mod.kp, mod.cert)
}

function makeIssuer (assoc) {
  const kp = signingKeyPair()
  return { kp, cert: createIssuerCert({ issuer: hex(kp.publicKey) }, assoc.kp), hex: hex(kp.publicKey) }
}

// v1 (association-signed) blocks, or v2 blocks when an issuer is given.
function blocksFor (assoc, issuer = null) {
  const certOf = (key) => issuer ? createIssuedCert({ member: key }, issuer.kp, issuer.cert) : createCert({ member: key }, assoc.kp)
  return (key) => [memberCertRecord(certOf(key)), post('um'), post('dois')]
}

function readAdmitted (dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'admitted.json'), 'utf8')).admitted
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw err
  }
}

function readStoredSnapshot (dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'blocklist.json'), 'utf8')).snapshot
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

async function startSeeder (t, bootstrap, dataDir, opts = {}) {
  const events = []
  const seeder = new Seeder({ dataDir, ...localSwarmOptions(bootstrap), log: (e) => events.push(e), ...opts })
  t.teardown(() => seeder.close(), { force: true })
  const ready = await seeder.start()
  return { seeder, events, ready }
}

// A raw node on the association topic. With `blocks` it authors a diary;
// with `blocklist` it also speaks 'varanda/blocklist/1', holding
// blocklist.snapshot (which it pushes to any peer holding an older one) and
// recording every snapshot offered to it. Without `blocklist` it is a node
// from before B2: admission only. With `hiddenList` it speaks
// 'varanda/blocklist/2' the same way, holding hiddenList.list (#225).
async function client (t, bootstrap, assoc, { blocks = null, blocklist = null, hiddenList = null, follow = null, joinPeer = null } = {}) {
  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  let core = null
  let key = null
  if (blocks) {
    core = store.get({ name: 'diary', valueEncoding: 'json' })
    await core.ready()
    key = hex(core.key)
    for (const b of blocks(key)) await core.append(b)
  } else if (follow) {
    core = store.get({ key: b4a.from(follow, 'hex') })
    await core.ready()
  }
  const swarm = createSwarm(localSwarmOptions(bootstrap))
  t.teardown(() => swarm.destroy(), { force: true })
  t.teardown(() => store.close(), { force: true })
  const messages = []
  const peers = []
  const handles = []
  const received = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    if (blocklist) {
      handles.push(attachBlocklist(socket, {
        current: () => blocklist.snapshot,
        offer: async (s) => {
          received.push(s)
          return { adopted: false, reason: 'same', added: new Set(), removed: new Set(), revokedAdded: new Set(), revokedRemoved: new Set() }
        }
      }))
    }
    if (hiddenList) {
      handles.push(attachBlocklist(socket, {
        protocol: PROTOCOL_HIDDEN,
        current: () => hiddenList.list,
        offer: async (l) => {
          received.push(l)
          return { adopted: false, reason: 'same', added: new Set(), removed: new Set(), revokedAdded: new Set(), revokedRemoved: new Set(), hiddenAdded: new Set(), hiddenRemoved: new Set() }
        }
      }))
    }
    const have = key ? [{ key, length: core.length }] : []
    peers.push(attachAdmission(socket, { role: 'member', have, onmessage: (msg) => messages.push(msg) }))
  })
  if (joinPeer) swarm.joinPeer(b4a.from(joinPeer, 'hex'))
  else await joinAndFlush(swarm, [topicFor(assoc.hex)])
  const seederPeer = () => until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador' })
  const message = (pred, name, timeoutMs = 20000) => until(() => messages.find(pred), { name, timeoutMs })
  return { store, swarm, core, key, messages, peers, handles, received, seederPeer, message }
}

async function admit (author, cert, length = 3) {
  const peer = await author.seederPeer()
  peer.send({ type: 'announce', key: author.key, cert })
  await author.message((m) => m.type === 'have' && m.key === author.key && m.length === length, 'have ' + length)
  return peer
}

// Records every offer verdict the seeder reaches (test-only spy on its
// blocklist state: attachBlocklist calls state.offer through the seeder).
function spyOffers (seeder) {
  const verdicts = []
  const offer = seeder._blocklist.offer
  seeder._blocklist.offer = (s) => offer(s).then((r) => {
    verdicts.push(r)
    return r
  })
  return verdicts
}

function nothingWithin (core, ms) {
  return core.get(0, { timeout: ms }).then(() => false, () => true)
}

test('a snapshot drops and refuses a blocked diary; a forged one does nothing; an unblock lets it back', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  let gates = 0
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    gateHook: async () => { gates++ }
  })
  const verdicts = spyOffers(seeder)
  t.alike({ blocked: seeder.stats().blocked, blocklistSeq: seeder.stats().blocklistSeq }, { blocked: 0, blocklistSeq: 0 })

  const author = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc) })
  const cert = createCert({ member: author.key }, assoc.kp)
  const authorPeer = await admit(author, cert)
  t.alike(seeder.admittedKeys(), [author.key])
  t.is(gates, 1)

  // Forged: a moderator certified by another association. The moderator
  // clients dial the seeder only (joinPeer), so whatever they receive came
  // through the seeder.
  const forger = makeModerator(makeAssociation(), '2026-01-01T00:00:00.000Z')
  const forged = await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(forger, 9, { blocked: [author.key] }) } })
  await until(() => verdicts.some((v) => v.reason === 'bad-moderator-signature'), { name: 'snapshot forjado recusado' })
  t.alike(seeder.admittedKeys(), [author.key], 'a forged snapshot drops nothing')
  t.is(seeder.stats().blocklistSeq, 0)
  t.absent(fs.existsSync(path.join(dataDir, 'blocklist.json')))

  // Valid: the diary is dropped (rejected 'blocked', purged, un-listed).
  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  const block = snapshot(mod, 1, { blocked: [author.key] })
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: block } })
  await author.message((m) => m.type === 'rejected' && m.key === author.key && m.reason === 'blocked', 'rejected blocked')
  await until(async () => seeder.stats().dropping === 0 && !(author.key in readAdmitted(dataDir)) && !(await seeder._stored(author.key)), { name: 'purgado' })
  t.ok(events.some((e) => e.event === 'rejected' && e.key === author.key && e.reason === 'blocked'))
  t.ok(events.some((e) => e.event === 'blocklist' && e.seq === 1))
  t.alike(seeder.admittedKeys(), [])
  t.alike(readStoredSnapshot(dataDir), block, 'blocklist.json holds the adopted snapshot')
  t.absent(JSON.stringify(readAdmitted(dataDir)).includes(block.signature), 'the snapshot is not in admitted.json')
  t.is(seeder.stats().blocked, 1)
  t.is(seeder.stats().blocklistSeq, 1)
  // C4 fan-out: the forger's connection is told the newer snapshot.
  await until(() => forged.received.some((s) => s.signature === block.signature), { name: 'repasse ao outro par' })

  // A further announce is refused before any fetch.
  const before = author.messages.filter((m) => m.type === 'rejected' && m.reason === 'blocked').length
  authorPeer.send({ type: 'announce', key: author.key, cert })
  await until(() => author.messages.filter((m) => m.type === 'rejected' && m.reason === 'blocked').length > before, { name: 'novo rejected blocked' })
  t.is(gates, 1, 'no quarantine fetch for a blocked key')
  t.alike(seeder.admittedKeys(), [])

  // Unblock: nothing is re-admitted by itself; the next announce passes.
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 2) } })
  await until(() => seeder.stats().blocklistSeq === 2, { name: 'seq 2' })
  t.is(seeder.stats().blocked, 0)
  t.alike(seeder.admittedKeys(), [], 'no re-admission on unblock')
  const admittedBefore = author.messages.filter((m) => m.type === 'admitted' && m.key === author.key).length
  authorPeer.send({ type: 'announce', key: author.key, cert })
  await until(() => author.messages.filter((m) => m.type === 'admitted' && m.key === author.key).length > admittedBefore, { name: 'admitted de novo' })
  await until(() => seeder.admittedKeys().includes(author.key), { name: 'admitido de novo' })
  t.is(gates, 2)
})

test('restart keeps the snapshot and purges blocked and revoked-issuer diaries in step 3 without serving them', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const issuer = makeIssuer(assoc)
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const blockedAuthor = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc) })
  const revokedAuthor = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc, issuer) })
  const keptAuthor = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc) })
  await admit(blockedAuthor, createCert({ member: blockedAuthor.key }, assoc.kp))
  await admit(revokedAuthor, createIssuedCert({ member: revokedAuthor.key }, issuer.kp, issuer.cert))
  await admit(keptAuthor, createCert({ member: keptAuthor.key }, assoc.kp))
  t.is(first.seeder.admittedKeys().length, 3)
  await first.seeder.close()
  for (const c of [blockedAuthor, revokedAuthor, keptAuthor]) await c.swarm.destroy()

  // Written while the seeder is stopped (as an earlier run would have).
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 5, { blocked: [blockedAuthor.key], revokedIssuers: [issuer.hex] })
  writeBlocklist(dataDir, snap)

  const second = await startSeeder(t, bootstrap, dataDir)
  const readyAt = second.events.findIndex((e) => e.event === 'ready')
  const reasonOf = (key) => {
    const i = second.events.findIndex((e) => e.event === 'rejected' && e.key === key)
    t.ok(i >= 0 && i < readyAt, 'dropped before ready: ' + key.slice(0, 8))
    return second.events[i] && second.events[i].reason
  }
  t.is(reasonOf(blockedAuthor.key), 'blocked')
  t.is(reasonOf(revokedAuthor.key), 'revoked-issuer')
  t.alike(second.ready.admitted, [keptAuthor.key])
  t.alike(Object.keys(readAdmitted(dataDir)), [keptAuthor.key])
  t.is(second.seeder.stats().blocklistSeq, 5, 'the stored snapshot is kept')
  t.is(second.seeder.stats().blocked, 1)
  t.absent(await second.seeder._stored(blockedAuthor.key))
  t.absent(await second.seeder._stored(revokedAuthor.key))

  // The restarted seeder also refuses a fresh announce from the stored
  // snapshot (blocklist.json is the { v, snapshot } wrapper: a load that
  // did not unwrap it would fail open here).
  const sent = []
  const fakePeer = { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) }
  await second.seeder.admit(blockedAuthor.key, createCert({ member: blockedAuthor.key }, assoc.kp), fakePeer)
  await second.seeder.admit(revokedAuthor.key, createIssuedCert({ member: revokedAuthor.key }, issuer.kp, issuer.cert), fakePeer)
  t.alike(sent, [
    { type: 'rejected', key: blockedAuthor.key, reason: 'blocked' },
    { type: 'rejected', key: revokedAuthor.key, reason: 'revoked-issuer' }
  ], 'refused after restart')
  t.absent(fakePeer.seederDropped)

  const reader = await client(t, bootstrap, assoc, { follow: blockedAuthor.key, joinPeer: publicKey })
  await reader.seederPeer()
  t.ok(await nothingWithin(reader.core, 3000), 'a blocked replica is never served')
})

test('a torn blocklist.json warns once, is kept aside and the snapshot comes back from a peer', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const file = path.join(dataDir, 'blocklist.json')
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 4, { blocked: ['c'.repeat(64)] })
  writeBlocklist(dataDir, snap)
  const whole = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, whole.slice(0, whole.length >> 1))
  fs.rmSync(file + '.prev')

  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const warnings = events.filter((e) => e.event === 'warning' && e.reason === 'blocklist-unreadable')
  t.is(warnings.length, 1, 'one warning')
  t.is(warnings[0].restored, false, 'no copy to restore')
  t.is(seeder.stats().blocklistSeq, 0, 'nothing enforced yet')
  const sent = []
  const fakePeer = { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) }
  const lostKey = 'c'.repeat(64)
  const lostCert = createCert({ member: lostKey }, assoc.kp)
  await seeder.admit(lostKey, lostCert, fakePeer)
  t.alike(sent, [{ type: 'rejected', key: lostKey, reason: 'blocklist-pending' }], 'a new admission is held while the list is lost')
  t.absent(fakePeer.seederDropped, 'the peer is not penalised for it')
  const kept = fs.readdirSync(dataDir).filter((n) => n.startsWith('blocklist.json.ilegivel-'))
  t.alike(kept, [warnings[0].aside], 'the torn copy is kept aside')
  t.absent(fs.existsSync(file), 'the torn file is out of the way')

  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snap } })
  await until(() => seeder.stats().blocklistSeq === 4, { name: 'seq 4 de volta' })
  await seeder.admit(lostKey, lostCert, fakePeer)
  t.alike(sent[1], { type: 'rejected', key: lostKey, reason: 'blocked' }, 'the hold ends with the verified list, which is enforced')
  t.alike(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, snapshot: snap }, 'stored again')
  t.is(events.filter((e) => e.reason === 'blocklist-unreadable').length, 1, 'no second warning')
})

test('a torn blocklist.json is replaced by the copy kept by the last save: the list is enforced from the start', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const file = path.join(dataDir, 'blocklist.json')
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 4, { blocked: ['c'.repeat(64)] })
  writeBlocklist(dataDir, snap)
  const whole = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, whole.slice(0, whole.length >> 1))

  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const warnings = events.filter((e) => e.event === 'warning' && e.reason === 'blocklist-unreadable')
  t.is(warnings.length, 1, 'one warning')
  t.is(warnings[0].restored, true, 'the copy was used')
  t.is(seeder.stats().blocklistSeq, 4, 'the list is enforced with no peer')
  const sent = []
  const fakePeer = { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) }
  const blockedKey = 'c'.repeat(64)
  await seeder.admit(blockedKey, createCert({ member: blockedKey }, assoc.kp), fakePeer)
  t.alike(sent, [{ type: 'rejected', key: blockedKey, reason: 'blocked' }], 'nothing is held: the restored list answers')
  t.alike(fs.readdirSync(dataDir).filter((n) => n.startsWith('blocklist.json.ilegivel-')), [warnings[0].aside], 'the torn file is kept aside')
  t.alike(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, snapshot: snap }, 'blocklist.json is back')
})

test('the hold survives a restart while the torn file is kept aside, and ends with a verified list for good', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const file = path.join(dataDir, 'blocklist.json')
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 4, { blocked: ['c'.repeat(64)] })
  writeBlocklist(dataDir, snap)
  const whole = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, whole.slice(0, whole.length >> 1))
  fs.rmSync(file + '.prev')
  const key = 'd'.repeat(64)
  const cert = createCert({ member: key }, assoc.kp)
  const heldAnswer = async (seeder) => {
    const sent = []
    await seeder.admit(key, cert, { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) })
    return sent
  }

  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  t.is(first.seeder.stats().blocklistHeld, true, 'held after the torn start')
  await first.seeder.close()

  // The torn file is out of the way now: a plain absent file, but kept aside.
  const second = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  t.is(second.events.filter((e) => e.reason === 'blocklist-unreadable').length, 0, 'no second warning')
  t.is(second.seeder.stats().blocklistHeld, true, 'still held after the restart')
  t.alike(await heldAnswer(second.seeder), [{ type: 'rejected', key, reason: 'blocklist-pending' }])

  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snap } })
  await until(() => second.seeder.stats().blocklistSeq === 4, { name: 'seq 4 de volta' })
  t.is(second.seeder.stats().blocklistHeld, false, 'released by the verified list')
  await second.seeder.close()

  const third = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  t.is(third.seeder.stats().blocklistSeq, 4, 'the list is read back')
  t.is(third.seeder.stats().blocklistHeld, false, 'a kept-aside file with a usable list holds nothing')
})

test('a missing blocklist.json is read from the copy: the list is enforced from the start', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const file = path.join(dataDir, 'blocklist.json')
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 4, { blocked: ['c'.repeat(64)] })
  writeBlocklist(dataDir, snap)
  fs.rmSync(file)

  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const warnings = events.filter((e) => e.event === 'warning' && e.reason === 'blocklist-missing')
  t.is(warnings.length, 1, 'one warning')
  t.is(warnings[0].restored, true, 'the copy was used')
  t.is(seeder.stats().blocklistSeq, 4, 'the list is enforced with no peer')
  const sent = []
  const fakePeer = { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) }
  const blockedKey = 'c'.repeat(64)
  await seeder.admit(blockedKey, createCert({ member: blockedKey }, assoc.kp), fakePeer)
  t.alike(sent, [{ type: 'rejected', key: blockedKey, reason: 'blocked' }], 'nothing is held: the restored list answers')
  t.alike(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, snapshot: snap }, 'blocklist.json is back')
})

test('a copy that does not verify holds new admissions like a lost list', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const file = path.join(dataDir, 'blocklist.json')
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 4, { blocked: ['c'.repeat(64)] })
  writeBlocklist(dataDir, { ...snap, seq: 5 })
  fs.writeFileSync(file, '{"v":1,"snapshot":{"seq":')

  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  t.is(seeder.stats().blocklistSeq, 0, 'the forged copy is not enforced')
  const sent = []
  const fakePeer = { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) }
  const key = 'd'.repeat(64)
  await seeder.admit(key, createCert({ member: key }, assoc.kp), fakePeer)
  t.alike(sent, [{ type: 'rejected', key, reason: 'blocklist-pending' }], 'held')
})

test('while the list is lost, a diary already served is still answered admitted', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const author = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc) })
  const cert = createCert({ member: author.key }, assoc.kp)
  await admit(author, cert)

  seeder._blocklistHeld = true // as after a start that lost the list
  const sent = []
  const fakePeer = { peerKey: null, socket: { destroy () {} }, send: (m) => sent.push(m) }
  await seeder.admit(author.key, cert, fakePeer)
  t.alike(sent, [{ type: 'admitted', key: author.key, length: 3 }], 'the re-announce of a served diary is not refused')
  t.absent(fakePeer.seederDropped)

  const other = 'e'.repeat(64)
  await seeder.admit(other, createCert({ member: other }, assoc.kp), fakePeer)
  t.alike(sent[1], { type: 'rejected', key: other, reason: 'blocklist-pending' }, 'a new diary is still held')
})

test('an admission-only peer stays connected; a newer peer receives the snapshot; a revocation drops a v2 diary', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const issuer = makeIssuer(assoc)
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  // A node from before B2 (no blocklist channel) authoring a v2 diary.
  const old = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc, issuer) })
  const v2cert = createIssuedCert({ member: old.key }, issuer.kp, issuer.cert)
  const oldPeer = await admit(old, v2cert)
  // A newer node holding nothing yet.
  const newer = await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: null } })
  await newer.seederPeer()

  // The moderator client dials the seeder only: the newer node can receive
  // the snapshot through the seeder alone (C4 fan-out).
  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 1, { revokedIssuers: [issuer.hex] })
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snap } })
  await until(() => seeder.stats().blocklistSeq === 1, { name: 'seq 1' })
  await until(() => newer.received.some((s) => s.signature === snap.signature), { name: 'snapshot repassado' })

  // The revocation drops the v2-certified diary and refuses its certificate.
  await old.message((m) => m.type === 'rejected' && m.key === old.key && m.reason === 'revoked-issuer', 'rejected revoked-issuer')
  await until(() => !(old.key in readAdmitted(dataDir)) && seeder.stats().dropping === 0, { name: 'purgado' })
  t.ok(events.some((e) => e.event === 'rejected' && e.key === old.key && e.reason === 'revoked-issuer'))
  oldPeer.send({ type: 'announce', key: old.key, cert: v2cert })
  await until(() => old.messages.filter((m) => m.type === 'rejected' && m.reason === 'revoked-issuer').length >= 2, { name: 'anúncio recusado' })

  t.absent(oldPeer.socket.destroyed, 'the admission-only peer stays connected')
  t.ok(seeder._peers.size >= 3)
  t.alike(seeder.admittedKeys(), [])
})

test('a revocation sweep that cannot read block 0 drops the diary (fail closed)', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const issuer = makeIssuer(assoc)
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const author = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc, issuer) })
  const v2cert = createIssuedCert({ member: author.key }, issuer.kp, issuer.cert)
  await admit(author, v2cert)
  const entry = seeder._served.get(author.key)
  t.ok(entry && entry.gated, 'the v2 diary is served and gated')

  // The next block-0 read fails once (a transient storage error).
  const get = entry.core.get.bind(entry.core)
  let failed = 0
  entry.core.get = (...args) => {
    if (failed++ === 0) return Promise.reject(new Error('leitura falhou'))
    return get(...args)
  }

  const mod = makeModerator(assoc)
  const snap = snapshot(mod, 1, { revokedIssuers: [issuer.hex] })
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snap } })
  await until(() => seeder.stats().blocklistSeq === 1, { name: 'seq 1' })

  await until(() => !(author.key in readAdmitted(dataDir)) && seeder.stats().dropping === 0, { name: 'purgado' })
  t.ok(failed >= 1, 'the sweep hit the failing read')
  t.ok(events.some((e) => e.event === 'rejected' && e.key === author.key), 'the diary is dropped, not kept gated')
  t.absent(seeder._served.has(author.key), 'no longer served')
})

test('C6: a snapshot adopted while an admission is in flight refuses it and un-lists the key', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  let release
  const held = new Promise((resolve) => { release = resolve })
  let reachedOpen = false
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    admitHook: async (key, step) => {
      if (step !== 'open') return
      reachedOpen = true
      await held
    }
  })

  const author = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc) })
  const peer = await author.seederPeer()
  peer.send({ type: 'announce', key: author.key, cert: createCert({ member: author.key }, assoc.kp) })
  await until(() => reachedOpen, { name: 'admissão em andamento' })
  t.ok(author.key in readAdmitted(dataDir), 'listed before the open step')

  const mod = makeModerator(assoc)
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 1, { blocked: [author.key] }) } })
  await until(() => seeder.stats().blocklistSeq === 1, { name: 'seq 1' })
  release()

  // Checked in the seeder's log: the announcer's connection may have been
  // replaced by a duplicate (hyperswarm de-duplication) while it was held.
  await until(() => events.some((e) => e.event === 'rejected' && e.key === author.key && e.reason === 'blocked'), { name: 'rejected blocked' })
  await until(() => !(author.key in readAdmitted(dataDir)), { name: 'fora do admitted.json' })
  t.absent(await seeder._stored(author.key), 'purged')
  t.alike(seeder.admittedKeys(), [])
  t.absent(events.some((e) => e.event === 'admitted'), 'never admitted')
})

test('a revocation adopted while a block-0 verdict is in flight drops the diary instead of gating it', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const issuer = makeIssuer(assoc)
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  let release
  const held = new Promise((resolve) => { release = resolve })
  let heldKey = null
  const verdicts = []
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, {
    associationKey: assoc.hex,
    // The first local verdict (computed with no revoked issuer) is held
    // after it is computed and before it is applied.
    regateHook: async (key, reason) => {
      verdicts.push(reason)
      if (heldKey !== null) return
      heldKey = key
      await held
    }
  })

  const author = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc, issuer) })
  const peer = await author.seederPeer()
  peer.send({ type: 'announce', key: author.key, cert: createIssuedCert({ member: author.key }, issuer.kp, issuer.cert) })
  await until(() => heldKey === author.key, { name: 'veredito em andamento' })
  t.alike(verdicts, [null], 'the held verdict is a pass computed before the revocation')

  const mod = makeModerator(assoc)
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 1, { revokedIssuers: [issuer.hex] }) } })
  await until(() => seeder.stats().blocklistSeq === 1, { name: 'seq 1' })
  release()

  await until(() => events.some((e) => e.event === 'rejected' && e.key === author.key && e.reason === 'revoked-issuer'), { name: 'rejected revoked-issuer' })
  await until(async () => seeder.stats().dropping === 0 && !(author.key in readAdmitted(dataDir)) && !(await seeder._stored(author.key)), { name: 'purgado' })
  t.alike(verdicts, [null, 'revoked-issuer'], 'the gate ran again with the adopted snapshot')
  t.alike(seeder.admittedKeys(), [])
  t.absent(events.some((e) => e.event === 'have' && e.key === author.key), 'no have was broadcast for it')
  t.absent(author.messages.some((m) => m.type === 'have' && m.key === author.key && m.length > 0), 'no have reached the author')
})

// One-chunk blobs put straight into the seeder's pool directory: the pool
// checks stamps on a put only, never at load, so no postage key is needed.
function seedBlobs (dataDir, count) {
  const pool = createBlobPool({ dir: dataDir, verifyStamp: () => true, sweepMs: 0 })
  const ids = []
  for (let i = 0; i < count; i++) {
    const id = newBlobId()
    pool.submit(encodeChunk({ id, index: 0, count: 1, kid: b4a.alloc(8, 1), sig: randomBytes(256), token: randomBytes(32), bytes: randomBytes(100) }))
    ids.push(hex(id))
  }
  pool.close()
  return ids
}

// A diary whose block 1 is a momento naming the blob `id`.
function momentBlocksFor (assoc, id, at) {
  const media = { id, key: hex(randomBytes(32)), nonce: hex(randomBytes(24)), chunks: 1, bytes: 116, sha256: hex(randomBytes(32)), mime: 'image/jpeg', w: 8, h: 8, ms: 0 }
  const moment = at === undefined ? momentRecord({ text: 'momento', media }) : momentRecord({ text: 'momento', media, at })
  return (key) => [memberCertRecord(createCert({ member: key }, assoc.kp)), moment, post('um')]
}

const noKey = async () => { throw new Error('sem chave') }
const DM = { postage: { get: noKey }, blobPostage: { get: noKey } }

test('a block purges the blobs its momentos name, at runtime and in step 3, and no other blob', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const [first, second, other] = seedBlobs(dataDir, 3)
  const blobDir = (id) => path.join(dataDir, 'blobs', id)
  const one = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, dm: DM })
  t.is(one.seeder._blob.size, 3)
  const a = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, first) })
  const b = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, second) })
  await admit(a, createCert({ member: a.key }, assoc.kp))
  await admit(b, createCert({ member: b.key }, assoc.kp))

  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 1, { blocked: [a.key] }) } })
  await until(async () => one.seeder.stats().dropping === 0 && !(a.key in readAdmitted(dataDir)) && !(await one.seeder._stored(a.key)), { name: 'purgado' })
  t.is(one.seeder._blob.info(first), null, 'the blocked momento blob is no longer served')
  t.absent(fs.existsSync(blobDir(first)), 'nor kept on disk')
  t.ok(one.seeder._blob.info(second), 'another diary keeps its blob')
  t.ok(one.seeder._blob.info(other), 'a blob no momento names stays')
  await one.seeder.close()
  for (const c of [a, b]) await c.swarm.destroy()

  // A block adopted while the seeder was stopped: step 3, before ready.
  writeBlocklist(dataDir, snapshot(mod, 2, { blocked: [a.key, b.key] }))
  const two = await startSeeder(t, bootstrap, dataDir, { dm: DM })
  t.alike(two.ready.admitted, [])
  t.is(two.seeder._blob.info(second), null)
  t.absent(fs.existsSync(blobDir(second)))
  t.ok(two.seeder._blob.info(other))
  t.is(two.seeder._blob.size, 1)
})

test('a blob another unblocked diary\'s momento also names survives the block, at runtime and in step 3', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const [shared, own] = seedBlobs(dataDir, 2)
  const blobDir = (id) => path.join(dataDir, 'blobs', id)
  const one = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, dm: DM })
  // a names b's blob (a copied id) and one of its own.
  const twoMoments = (key) => {
    const [cert, first] = momentBlocksFor(assoc, shared)(key)
    const second = momentBlocksFor(assoc, own)(key)[1]
    return [cert, first, second]
  }
  const a = await client(t, bootstrap, assoc, { blocks: twoMoments })
  const b = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, shared) })
  await admit(a, createCert({ member: a.key }, assoc.kp))
  await admit(b, createCert({ member: b.key }, assoc.kp))

  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 1, { blocked: [a.key] }) } })
  await until(async () => one.seeder.stats().dropping === 0 && !(a.key in readAdmitted(dataDir)) && !(await one.seeder._stored(a.key)), { name: 'purgado' })
  t.is(one.seeder._blob.info(own), null, 'the blocked diary\'s own momento blob goes')
  t.ok(one.seeder._blob.info(shared), 'the blob b\'s momento names stays')
  t.ok(fs.existsSync(blobDir(shared)))
  await one.seeder.close()
  for (const c of [a, b]) await c.swarm.destroy()

  // Step 3: once b is blocked too, nothing unblocked names it any more.
  writeBlocklist(dataDir, snapshot(mod, 2, { blocked: [a.key, b.key] }))
  const two = await startSeeder(t, bootstrap, dataDir, { dm: DM })
  t.alike(two.ready.admitted, [])
  t.is(two.seeder._blob.info(shared), null, 'purged with the last diary naming it')
  t.is(two.seeder._blob.size, 0)
})

test('a momento dated past the clock skew in another diary does not keep a blocked diary\'s blob', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const [shared] = seedBlobs(dataDir, 1)
  const one = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, dm: DM })
  // b names a's blob in a momento dated a day ahead: readers hide it.
  const ahead = new Date(Date.now() + 86400000).toISOString()
  const a = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, shared) })
  const b = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, shared, ahead) })
  await admit(a, createCert({ member: a.key }, assoc.kp))
  await admit(b, createCert({ member: b.key }, assoc.kp))

  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 1, { blocked: [a.key] }) } })
  await until(async () => one.seeder.stats().dropping === 0 && !(a.key in readAdmitted(dataDir)) && !(await one.seeder._stored(a.key)), { name: 'purgado' })
  await until(async () => one.seeder._blob.info(shared) === null, { name: 'blob purgado' })
  t.is(one.seeder._blob.info(shared), null, 'a hidden future momento shields nothing')
  await one.seeder.close()
  for (const c of [a, b]) await c.swarm.destroy()
})

test('a blocked diary dropped under another reason still loses its momento blobs', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const [id] = seedBlobs(dataDir, 1)
  const one = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, dm: DM })
  const a = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, id) })
  await admit(a, createCert({ member: a.key }, assoc.kp))
  await until(async () => one.seeder._served.has(a.key) && (await one.seeder._stored(a.key)), { name: 'servido' })

  // The gate can settle on revoked-issuer for a key the list also blocks.
  const isBlocked = one.seeder._isBlocked.bind(one.seeder)
  one.seeder._isBlocked = (key) => key === a.key || isBlocked(key)
  one.seeder._drop(a.key, 'revoked-issuer')
  await until(async () => one.seeder.stats().dropping === 0 && !(await one.seeder._stored(a.key)), { name: 'purgado' })
  t.is(one.seeder._blob.info(id), null)
  t.absent(fs.existsSync(path.join(dataDir, 'blobs', id)))
  await one.seeder.close()
  await a.swarm.destroy()
})

test('a momento blob that cannot be removed is fatal, keeps the blocked diary listed, and the next start purges both', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const [id] = seedBlobs(dataDir, 1)
  const d = path.join(dataDir, 'blobs', id)
  const one = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, dm: DM })
  const a = await client(t, bootstrap, assoc, { blocks: momentBlocksFor(assoc, id) })
  await admit(a, createCert({ member: a.key }, assoc.kp))
  fs.chmodSync(d, 0o500)
  t.teardown(() => { try { fs.chmodSync(d, 0o700) } catch {} })

  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  await client(t, bootstrap, assoc, { joinPeer: publicKey, blocklist: { snapshot: snapshot(mod, 1, { blocked: [a.key] }) } })
  await until(() => one.events.some((e) => e.event === 'fatal' && e.key === a.key && e.reason === 'purge-failed'), { name: 'fatal' })
  t.ok(one.seeder.fatal)
  await one.seeder.close()
  await a.swarm.destroy()
  t.ok(a.key in readAdmitted(dataDir), 'the diary stays listed')

  fs.chmodSync(d, 0o700)
  const two = await startSeeder(t, bootstrap, dataDir, { dm: DM })
  t.alike(two.ready.admitted, [])
  t.absent(a.key in readAdmitted(dataDir))
  t.absent(fs.existsSync(d), 'the blob is gone')
  t.absent(await two.seeder._stored(a.key), 'and the diary')
})

// #225: a hidden post leaves the seeder's indexes and its bytes, while the
// rest of the diary stays served.
test('a hidden post is cleared and dropped from the indexes at runtime and on restart; the diary stays served', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const first = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const author = await client(t, bootstrap, assoc, { blocks: (key) => [...blocksFor(assoc)(key), followRecord({ key: 'ee'.repeat(32), on: true })] })
  await admit(author, createCert({ member: author.key }, assoc.kp), 4)
  const entry = () => first.seeder._served.get(author.key)
  await until(async () => entry() && await entry().core.has(2) && await entry().core.has(3), { name: 'post 2 guardado' })

  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  const hide = createHiddenList({ seq: 1, hiddenPosts: [{ author: author.key, seq: 2 }, { author: author.key, seq: 9 }] }, mod.kp, mod.cert)
  await client(t, bootstrap, assoc, { joinPeer: publicKey, hiddenList: { list: hide } })
  await until(() => entry().hiddenSeqs.has(2), { name: 'post 2 oculto' })
  await until(async () => !(await entry().core.has(2)), { name: 'post 2 apagado' })
  t.alike(first.seeder.admittedKeys(), [author.key], 'the diary stays served')
  t.ok(await entry().core.has(1), 'the other post stays')
  t.ok(entry().hiddenSeqs.has(9) && entry().excluded.has(9), 'a listed seq not held yet is never fetched')
  t.ok(entry().deleted.has(2) && entry().excluded.has(2))
  t.alike(readHiddenList(dataDir).snapshot, hide)
  t.absent(fs.existsSync(path.join(dataDir, 'blocklist.json')), 'the hidden list never touches blocklist.json')
  t.ok(first.events.some((e) => e.event === 'hidden-posts' && e.seq === 1), 'adoption logged')
  // Fanned out on channel 2 to a peer holding no list.
  const fresh = await client(t, bootstrap, assoc, { joinPeer: publicKey, hiddenList: { list: null } })
  await until(() => fresh.received.some((l) => l.seq === 1), { name: 'lista repassada no canal 2' })
  t.alike(fresh.received.find((l) => l.seq === 1), hide)
  // A listed seq that holds another record (one that arrived after
  // _hidePosts found it missing) is never cleared: the follow at 3 stands in.
  entry().hiddenSeqs.add(3)
  await entry().download.update(new Set([...entry().excluded, 3]))
  t.ok(await entry().core.has(3), 'a listed seq holding no post keeps its bytes')
  await first.seeder.close()
  await author.swarm.destroy()

  const second = await startSeeder(t, bootstrap, dataDir)
  const served = second.seeder._served.get(author.key)
  t.ok(served, 'served after restart')
  t.ok(served.hiddenSeqs.has(2) && served.excluded.has(2), 'still hidden after restart')
  t.absent(await served.core.has(2))
})

test('with noClear a hidden post keeps its bytes, yet postBlock (the public page and every _liveRecord read) treats it as not held', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex, noClear: true })
  const author = await client(t, bootstrap, assoc, { blocks: blocksFor(assoc) })
  await admit(author, createCert({ member: author.key }, assoc.kp))
  const entry = () => seeder._served.get(author.key)
  await until(async () => entry() && entry().gated && entry().scanned >= 3 && await entry().core.has(2), { name: 'post 2 lido' })
  t.ok(await seeder.postBlock(author.key, 2), 'served before the hide')

  const mod = makeModerator(assoc, '2026-06-01T00:00:00.000Z')
  const hide = createHiddenList({ seq: 1, hiddenPosts: [{ author: author.key, seq: 2 }] }, mod.kp, mod.cert)
  await client(t, bootstrap, assoc, { joinPeer: publicKey, hiddenList: { list: hide } })
  await until(() => seeder._blocklist.hiddenPosts().has(author.key), { name: 'lista adotada' })
  t.is(await seeder.postBlock(author.key, 2), null, 'refused from the adoption on')
  t.is(await seeder._liveRecord(author.key, 2), null)
  await until(() => entry().hiddenSeqs.has(2), { name: 'post 2 oculto' })
  t.ok(await entry().core.has(2), 'noClear keeps the bytes')
  t.is(await seeder.postBlock(author.key, 2), null, 'still refused with the bytes here')
  t.ok(await seeder.postBlock(author.key, 1), 'the other post is still served')
})

// ---- seeder revocation list (#68, channel 3) ----

function revokedList (assoc, seq, keys) {
  return createRevokedSeeders({ seq, revokedSeeders: keys }, assoc.kp)
}

// A raw node that dials the seeder only (joinPeer), as `role` with `cert`,
// speaking 'varanda/blocklist/3' with blocklist-net and holding
// revoked.list, which it pushes to a peer holding an older one. Every list
// offered to it is recorded. As a member it plays the publisher.
async function revocationPeer (t, bootstrap, seederKey, { role = 'member', cert = null, keyPair = generateNoiseKeyPair(), revoked = { list: null } } = {}) {
  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  const swarm = createSwarm({ ...localSwarmOptions(bootstrap), keyPair })
  t.teardown(() => swarm.destroy(), { force: true })
  t.teardown(() => store.close(), { force: true })
  const sockets = []
  const handles = []
  const peers = []
  const received = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    sockets.push(socket)
    store.replicate(socket)
    handles.push(attachBlocklist(socket, {
      protocol: PROTOCOL_REVOKED_SEEDERS,
      current: () => revoked.list,
      offer: async (l) => {
        received.push(l)
        return { adopted: false, reason: 'same', added: new Set(), removed: new Set() }
      }
    }))
    peers.push(attachAdmission(socket, { role, cert, have: [] }))
  })
  swarm.joinPeer(b4a.from(seederKey, 'hex'))
  const hello = () => until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador' })
  return { key: hex(swarm.keyPair.publicKey), swarm, sockets, handles, peers, received, revoked, hello }
}

// A seeder peer with a valid certificate for its own Noise key.
async function certifiedSeederPeer (t, bootstrap, assoc, seederKey, revoked) {
  const keyPair = generateNoiseKeyPair()
  const cert = createSeederCert({ seeder: hex(keyPair.publicKey) }, assoc.kp)
  return revocationPeer(t, bootstrap, seederKey, { role: 'seeder', cert, keyPair, revoked })
}

function seederSidePeers (seeder, key) {
  return [...seeder._peers].filter((p) => p.peerKey === key)
}

function closedSoon (socket) {
  return until(() => socket.destroyed, { name: 'conexão encerrada' })
}

// The keys stats() had before #68: /health copies every one of them.
const STATS_KEYS = [
  'status', 'admitted', 'dropping', 'activeDay', 'activeWeek', 'blocks', 'bytes', 'connections', 'swarm', 'external',
  'maxConnections', 'maxExternal', 'peers', 'firewalled', 'blocked', 'blocklistSeq', 'blocklistHeld', 'mediaCores',
  'mediaBytes', 'groupCores', 'storage', 'indexRecords', 'indexSaturated', 'topicPosts', 'topicSaturated'
]

test('revoked seeders: a list from a member ends a named seeder peer, never a member, and the member gets its have', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })

  const other = await certifiedSeederPeer(t, bootstrap, assoc, publicKey, { list: null })
  await other.hello()
  await until(() => seederSidePeers(seeder, other.key).some((p) => p.slotSeederOk === true), { name: 'certificado do semeador conferido' })
  const otherSocket = other.sockets[0]

  // The publisher's own key and this seeder's key are on the list too: the
  // member keeps its connection, and this seeder keeps running.
  const memberKp = generateNoiseKeyPair()
  const list = revokedList(assoc, 1, [other.key, hex(memberKp.publicKey), publicKey])
  const member = await revocationPeer(t, bootstrap, publicKey, { keyPair: memberKp, revoked: { list } })
  await member.hello()

  await until(() => events.some((e) => e.event === 'peer-dropped' && e.peerKey === other.key && e.reason === 'seeder-revoked'), { name: 'semeador revogado derrubado' })
  await closedSoon(otherSocket)
  t.ok(events.some((e) => e.event === 'revoked-seeders' && e.seq === 1), 'adoption logged')
  t.is(events.filter((e) => e.event === 'error' && e.reason === 'seeder-revoked').length, 1, 'own key in the list logged once')
  await until(() => member.handles[0].remoteHave && member.handles[0].remoteHave.seq === 1, { name: 'have do semeador' })
  t.absent(member.sockets[0].destroyed, 'the member named on the list stays connected')
  t.is(events.filter((e) => e.event === 'peer-dropped' && e.peerKey === member.key).length, 0, 'the sweep never touched the member')
  for (const p of seederSidePeers(seeder, other.key)) t.not(p.slotSeederOk, true, 'no connection of the revoked seeder keeps the verdict')
  t.alike(readRevokedSeeders(dataDir).snapshot, list, 'stored')
  // The seeder peer heard of the list before its connection ended.
  t.ok(other.received.some((l) => l.seq === 1), 'passed on to the other seeder')
  t.is(seeder.stats().status, 'ok')
  t.alike(Object.keys(seeder.stats()), STATS_KEYS, 'stats keys unchanged')

  // A list that lifts the revocation is adopted the same way, and passed on.
  const lifted = revokedList(assoc, 2, [])
  const publisher = await revocationPeer(t, bootstrap, publicKey, { revoked: { list: lifted } })
  await until(() => seeder._revokedSeeders.current().seq === 2, { name: 'lista 2 adotada' })
  await until(() => member.received.some((l) => l.seq === 2), { name: 'lista 2 repassada' })
  await until(() => publisher.handles[0].remoteHave && publisher.handles[0].remoteHave.seq === 2, { name: 'have 2' })
  t.is(events.filter((e) => e.event === 'error' && e.reason === 'seeder-revoked').length, 1, 'a list without the own key logs nothing')
})

test('revoked seeders: a seeder refused at hello while revoked is disconnected when a newer list gives its key back, and its reconnect is verified', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const keyPair = generateNoiseKeyPair()
  const key = hex(keyPair.publicKey)
  writeRevokedSeeders(dataDir, revokedList(assoc, 1, [key]))
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const cert = createSeederCert({ seeder: key }, assoc.kp)
  const other = await revocationPeer(t, bootstrap, publicKey, { role: 'seeder', cert, keyPair, revoked: { list: null } })
  await other.hello()
  await until(() => seederSidePeers(seeder, key).some((p) => p.slotSeederOk === false), { name: 'recusado na saudação' })
  const socket = other.sockets[0]

  await revocationPeer(t, bootstrap, publicKey, { revoked: { list: revokedList(assoc, 2, []) } })
  await until(() => seeder._revokedSeeders.current().seq === 2, { name: 'lista 2 adotada' })
  await closedSoon(socket)
  t.is(events.filter((e) => e.event === 'peer-dropped' && e.peerKey === key).length, 0, 'closed without a drop reason')
  await until(() => seederSidePeers(seeder, key).some((p) => p.slotSeederOk === true), { name: 'reconexão conferida' })
})

test('revoked seeders: the seeder peer that delivers a list naming itself still receives the have before its connection ends', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  const other = await certifiedSeederPeer(t, bootstrap, assoc, publicKey, { list: null })
  await other.hello()
  await until(() => seederSidePeers(seeder, other.key).some((p) => p.slotSeederOk === true), { name: 'certificado do semeador conferido' })
  const socket = other.sockets[0]
  const handle = other.handles[0]
  await until(() => handle.remoteHave !== null, { name: 'have inicial' })
  let haveBeforeClose = null
  socket.once('close', () => { haveBeforeClose = handle.remoteHave })

  other.revoked.list = revokedList(assoc, 1, [other.key])
  handle.announce()
  await until(() => events.some((e) => e.event === 'peer-dropped' && e.peerKey === other.key && e.reason === 'seeder-revoked'), { name: 'semeador revogado derrubado' })
  await closedSoon(socket)
  t.ok(haveBeforeClose && haveBeforeClose.seq === 1, 'the have for its list arrived before the close')
})

test('revoked seeders: a stored list naming the seeder\'s own key does not stop the start; it serves and passes the list on', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const list = revokedList(assoc, 3, [publicKey])
  writeRevokedSeeders(dataDir, list)
  const { seeder, events } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  t.ok(events.some((e) => e.event === 'error' && e.reason === 'seeder-revoked'), 'logged')
  t.ok(events.some((e) => e.event === 'ready'), 'started')
  t.is(seeder.stats().status, 'ok')
  t.alike(Object.keys(seeder.stats()), STATS_KEYS, 'stats keys unchanged')
  t.is(seeder._revokedSeeders.current().seq, 3, 'the stored list is kept')

  const member = await revocationPeer(t, bootstrap, publicKey)
  const hello = await member.hello()
  t.ok(hello, 'a member still gets the hello')
  await until(() => member.received.some((l) => l.seq === 3), { name: 'lista repassada' })
  t.alike(member.received.find((l) => l.seq === 3), list)
  t.absent(events.some((e) => e.event === 'warning' && /^revoked-seeders/.test(e.reason)), 'no warning for a readable list')
})

test('revoked seeders: a stored list signed by another association is ignored and holds nothing back', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  writeRevokedSeeders(dataDir, revokedList(makeAssociation(), 5, ['ab'.repeat(32)]))
  const { seeder } = await startSeeder(t, bootstrap, dataDir, { associationKey: assoc.hex })
  t.is(seeder._revokedSeeders.current(), null)
  t.is(seeder.stats().blocklistHeld, false)
  t.is(seeder.stats().status, 'ok')
})

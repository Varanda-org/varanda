'use strict'

// apps/cli/lib/account/revoked-seeders.js: the account service's one seeder
// revocation list (#68) and the pages links that judge a seeder by it. The
// seeder here is an in-file WebSocket stand-in on 127.0.0.1 that sends a
// valid seeder hello and speaks channel 3 (blocklist-net), so nothing
// depends on the real Seeder's channels.

const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const test = require('brittle')
const b4a = require('b4a')
const Hypercore = require('hypercore')
const crypto = require('hypercore-crypto')
const { WebSocketServer, createWebSocketStream } = require('ws')
const { tmpDir, until } = require('./helpers/net')
const { createSeederCert, createIssuerCert, createIssuedCert, createUsernameRecord, generateAssociationKeyPair, SEEDER_CERT_SKEW_MS } = require('@varanda/core/lib/cert')
const { createRevokedSeeders } = require('@varanda/core/lib/seeder-revocations')
const { attachBlocklist, PROTOCOL_REVOKED_SEEDERS } = require('@varanda/core/lib/blocklist-net')
const { attachAdmission } = require('@varanda/core/lib/admission')
const { readRevokedSeeders, writeRevokedSeeders, REVOKED_SEEDERS_FILE } = require('@varanda/core/lib/store')
const { signRoster, issuerCountersign } = require('@varanda/core/lib/page')
const { openPageKeys } = require('../lib/account/page-keys')
const { openPagesStore } = require('../lib/account/pages-store')
const { createPagesWriter } = require('../lib/account/pages-writer')
const { createPagesGroups } = require('../lib/account/pages-groups')
const { createPagesDelegate } = require('../lib/account/pages-delegate')
const { createPagesNotices } = require('../lib/account/pages-notices')
const { createAccountRevokedSeeders } = require('../lib/account/revoked-seeders')

const NoiseSecretStream = require(require.resolve('@hyperswarm/secret-stream', {
  paths: [path.dirname(require.resolve('@varanda/core/lib/seeder'))]
}))

const PAGE_KEYS = 'ab'.repeat(32)
const DAY_MS = 24 * 60 * 60 * 1000

function noop () {}

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function delay (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function setup () {
  const assocKp = generateAssociationKeyPair()
  const issuerKp = crypto.keyPair()
  const issuerCert = createIssuerCert({ issuer: hex(issuerKp.publicKey) }, assocKp)
  return { assocKp, association: hex(assocKp.publicKey), issuerKp, issuerCert }
}

let nonceCount = 0
function nonce () {
  nonceCount++
  return (String(nonceCount) + 'n'.repeat(43)).slice(0, 43)
}

function newPage (ctx, keys, username) {
  const owner = crypto.keyPair()
  const { key, row } = keys.pending(nonce())
  keys.put(key, row)
  const cert = createIssuedCert({ member: key }, ctx.issuerKp, ctx.issuerCert)
  const usernameRecord = createUsernameRecord({ member: key, username }, ctx.issuerKp, ctx.issuerCert)
  const fields = { page: key, gen: 1, owner: hex(owner.publicKey), admins: [], prev: null, at: new Date().toISOString(), nonce: nonce(), association: ctx.association }
  const rosterRecord = issuerCountersign({ type: 'page-roster', ...fields, signature: signRoster(fields, owner) }, ctx.issuerKp, ctx.issuerCert)
  return { key, owner, args: { cert, usernameRecord, rosterRecord } }
}

// A loopback seeder: Noise responder, a seeder hello with `cert` (v2 when
// `expires` is given), and channel 3 holding `list`. It never adopts a list.
async function standIn (t, ctx, { expires = null } = {}) {
  const keyPair = crypto.keyPair()
  const key = hex(keyPair.publicKey)
  const cert = expires === null
    ? createSeederCert({ seeder: key }, ctx.assocKp)
    : createSeederCert({ seeder: key, date: new Date(Date.now() - 1000).toISOString(), expires }, ctx.assocKp)
  const sockets = []
  const server = http.createServer()
  const wss = new WebSocketServer({ server, path: '/seeder' })
  const s = {
    url: null,
    key,
    list: null,
    connections: 0,
    closed: 0,
    handles: [],
    push (list) {
      s.list = list
      for (const h of s.handles) h.announce()
    }
  }
  wss.on('connection', (ws) => {
    const noise = new NoiseSecretStream(false, createWebSocketStream(ws), { keyPair })
    noise.on('error', noop)
    noise.once('close', () => { s.closed++ })
    sockets.push(noise)
    noise.once('connect', () => {
      s.connections++
      Hypercore.createProtocolStream(noise)
      s.handles.push(attachBlocklist(noise, {
        protocol: PROTOCOL_REVOKED_SEEDERS,
        current: () => s.list,
        offer: async () => ({ adopted: false, reason: 'same' }),
        minIntervalMs: 0
      }))
      attachAdmission(noise, { role: 'seeder', cert, have: [] })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  s.url = 'http://127.0.0.1:' + server.address().port
  t.teardown(() => {
    for (const n of sockets) n.destroy()
    wss.close()
    server.close()
  }, { force: true })
  return s
}

function revokedList (ctx, seq, keys) {
  return createRevokedSeeders({ seq, revokedSeeders: keys }, ctx.assocKp)
}

test('revoked-seeders: a stored list loads, one for another association fails closed, an adopted one is written at 0600', async (t) => {
  const ctx = setup()
  const dir = tmpDir(t, 'varanda-account-')
  const named = hex(crypto.keyPair().publicKey)
  writeRevokedSeeders(dir, revokedList(ctx, 3, [named]))
  const state = createAccountRevokedSeeders({ dir, association: ctx.association })
  t.teardown(() => state.close())
  await state.ready()
  t.ok(state.revoked().has(named), 'the stored list is adopted')
  const opts = state.opts()
  t.is(opts.revokedSeeders, state.revoked(), 'opts carry the one live set')
  t.ok(Number.isFinite(opts.now))

  const other = setup()
  const dir2 = tmpDir(t, 'varanda-account-')
  writeRevokedSeeders(dir2, revokedList(other, 5, [named]))
  const foreign = createAccountRevokedSeeders({ dir: dir2, association: ctx.association })
  t.teardown(() => foreign.close())
  await t.exception(foreign.ready(), /ilegivel/, 'a list for another association rejects ready(): the pages stay off')
  t.is(foreign.revoked().size, 0)

  // An adoption over a link writes the file 0600.
  const s = await standIn(t, ctx)
  const dir3 = tmpDir(t, 'varanda-account-')
  const adopted = createAccountRevokedSeeders({ dir: dir3, association: ctx.association })
  t.teardown(() => adopted.close())
  await adopted.ready()
  const keys = openPageKeys({ dir: dir3, env: { VARANDA_PAGE_KEYS: PAGE_KEYS } })
  const writer = createPagesWriter({ dir: dir3, keys, association: ctx.association, seederWs: s.url, revokedSeeders: adopted })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  await until(() => writer.connected(), { name: 'link up' })
  await until(() => s.handles.some((h) => h.remoteHave !== null), { name: 'channel 3 open' })
  s.push(revokedList(ctx, 1, [named]))
  await until(() => adopted.revoked().has(named), { name: 'list adopted' })
  const file = path.join(dir3, REVOKED_SEEDERS_FILE)
  await until(() => fs.existsSync(file), { name: 'file written' })
  t.is(fs.statSync(file).mode & 0o777, 0o600, 'revoked-seeders.json is 0600')
  t.is(readRevokedSeeders(dir3).snapshot.seq, 1)
  t.ok(writer.connected(), 'a list that does not name this seeder keeps the link')
})

test('revoked-seeders: only a list never written is empty; a torn one with no copy or a wrong shape fails closed', async (t) => {
  const ctx = setup()
  const named = hex(crypto.keyPair().publicKey)

  const absent = createAccountRevokedSeeders({ dir: tmpDir(t, 'varanda-account-'), association: ctx.association })
  t.teardown(() => absent.close())
  await absent.ready()
  t.is(absent.revoked().size, 0, 'absent: an empty list')

  const tornDir = tmpDir(t, 'varanda-account-')
  fs.writeFileSync(path.join(tornDir, REVOKED_SEEDERS_FILE), '{"v":1,"snap')
  const torn = createAccountRevokedSeeders({ dir: tornDir, association: ctx.association })
  t.teardown(() => torn.close())
  await t.exception(torn.ready(), /ilegivel/, 'torn with no copy rejects ready()')

  const tornCopyDir = tmpDir(t, 'varanda-account-')
  writeRevokedSeeders(tornCopyDir, revokedList(ctx, 2, [named]))
  fs.writeFileSync(path.join(tornCopyDir, REVOKED_SEEDERS_FILE + '.prev'), '{"v":1,"snap')
  fs.writeFileSync(path.join(tornCopyDir, REVOKED_SEEDERS_FILE), '{"v":1,"snap')
  const tornCopy = createAccountRevokedSeeders({ dir: tornCopyDir, association: ctx.association })
  t.teardown(() => tornCopy.close())
  await t.exception(tornCopy.ready(), /ilegivel/, 'torn with a torn copy rejects ready()')

  const onlyCopyDir = tmpDir(t, 'varanda-account-')
  writeRevokedSeeders(onlyCopyDir, revokedList(ctx, 2, [named]))
  fs.writeFileSync(path.join(onlyCopyDir, REVOKED_SEEDERS_FILE), '{"v":1,"snap')
  const onlyCopy = createAccountRevokedSeeders({ dir: onlyCopyDir, association: ctx.association })
  t.teardown(() => onlyCopy.close())
  await onlyCopy.ready()
  t.ok(onlyCopy.revoked().has(named), 'torn with a valid copy reads the copy')

  const shapeDir = tmpDir(t, 'varanda-account-')
  writeRevokedSeeders(shapeDir, revokedList(ctx, 2, [named]))
  fs.writeFileSync(path.join(shapeDir, REVOKED_SEEDERS_FILE), JSON.stringify({ v: 1, snapshot: [] }))
  const shape = createAccountRevokedSeeders({ dir: shapeDir, association: ctx.association })
  t.teardown(() => shape.close())
  await t.exception(shape.ready(), /ilegivel/, 'a wrong shape rejects ready()')

  const badCopyDir = tmpDir(t, 'varanda-account-')
  fs.writeFileSync(path.join(badCopyDir, REVOKED_SEEDERS_FILE + '.prev'), JSON.stringify({ v: 2 }))
  const badCopy = createAccountRevokedSeeders({ dir: badCopyDir, association: ctx.association })
  t.teardown(() => badCopy.close())
  await t.exception(badCopy.ready(), /ilegivel/, 'a copy alone with a wrong shape rejects ready()')
})

test('revoked-seeders: a lock lost between the fsync and the rename keeps the file and the list', async (t) => {
  const ctx = setup()
  const s = await standIn(t, ctx)
  const dir = tmpDir(t, 'varanda-account-')
  const first = hex(crypto.keyPair().publicKey)
  const second = hex(crypto.keyPair().publicKey)
  writeRevokedSeeders(dir, revokedList(ctx, 1, [first]))
  const file = path.join(dir, REVOKED_SEEDERS_FILE)
  const before = fs.readFileSync(file)
  const beforeCopy = fs.readFileSync(file + '.prev')
  // Held for the check before the write, lost by the time of the rename.
  let asks = 0
  const guard = () => ++asks === 1
  const logs = []
  const state = createAccountRevokedSeeders({ dir, association: ctx.association, guard, log: (e) => logs.push(e) })
  t.teardown(() => state.close())
  await state.ready()
  const keys = openPageKeys({ dir, env: { VARANDA_PAGE_KEYS: PAGE_KEYS } })
  const writer = createPagesWriter({ dir, keys, association: ctx.association, seederWs: s.url, revokedSeeders: state })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  await until(() => writer.connected(), { name: 'link up' })
  await until(() => s.handles.some((h) => h.remoteHave !== null), { name: 'channel 3 open' })
  s.push(revokedList(ctx, 2, [second]))
  await until(() => logs.some((e) => e.reason === 'blocklist-offer-failed'), { name: 'offer refused' })
  t.ok(asks >= 2, 'the lock is asked again before the rename')
  t.ok(b4a.equals(fs.readFileSync(file), before), 'revoked-seeders.json is unchanged')
  t.ok(b4a.equals(fs.readFileSync(file + '.prev'), beforeCopy), 'the copy is unchanged')
  t.ok(state.revoked().has(first), 'the held list stays')
  t.absent(state.revoked().has(second), 'the refused list is not adopted')
  t.absent(logs.some((e) => e.reason === 'adotada'))
})

test('pages-writer: a list naming the linked seeder ends the link as seeder-revoked; its reconnect is refused', async (t) => {
  const ctx = setup()
  const s = await standIn(t, ctx)
  const dir = tmpDir(t, 'varanda-account-')
  const state = createAccountRevokedSeeders({ dir, association: ctx.association })
  t.teardown(() => state.close())
  await state.ready()
  const keys = openPageKeys({ dir, env: { VARANDA_PAGE_KEYS: PAGE_KEYS } })
  const logs = []
  const writer = createPagesWriter({ dir, keys, association: ctx.association, seederWs: s.url, revokedSeeders: state, log: (e) => logs.push(e) })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  await until(() => writer.connected(), { name: 'link up' })
  await until(() => s.handles.some((h) => h.remoteHave !== null), { name: 'channel 3 open' })

  s.push(revokedList(ctx, 1, [s.key]))
  await until(() => logs.some((e) => e.event === 'pages-link' && e.state === 'down'), { name: 'link down' })
  const down = logs.find((e) => e.event === 'pages-link' && e.state === 'down')
  t.is(down.reason, 'seeder-revoked')
  t.is(writer.connected(), false)

  // The backoff reconnect (1 s) meets a refused hello.
  await until(() => s.connections >= 2 && s.closed >= 2, { name: 'reconnect refused', timeoutMs: 10000 })
  t.is(logs.filter((e) => e.event === 'pages-link' && e.state === 'up').length, 1, 'the link never came up again')
  t.is(writer.connected(), false)
  t.absent(JSON.stringify(logs).includes(s.key), 'no log names the seeder key')
})

test('pages-writer: past expires + skew a v2 link ends as seeder-cert-expired, a v1 link stays up', async (t) => {
  const ctx = setup()
  const expires = new Date(Date.now() + DAY_MS).toISOString()
  const v2 = await standIn(t, ctx, { expires })
  const v1 = await standIn(t, ctx)
  let clock = Date.now()
  const now = () => clock

  async function linked (s) {
    const dir = tmpDir(t, 'varanda-account-')
    const state = createAccountRevokedSeeders({ dir, association: ctx.association, now, recheckMs: 50 })
    t.teardown(() => state.close())
    await state.ready()
    const keys = openPageKeys({ dir, env: { VARANDA_PAGE_KEYS: PAGE_KEYS } })
    const logs = []
    const writer = createPagesWriter({ dir, keys, association: ctx.association, seederWs: s.url, revokedSeeders: state, log: (e) => logs.push(e) })
    t.teardown(() => writer.close(), { force: true })
    await writer.ready()
    await until(() => writer.connected(), { name: 'link up' })
    return { writer, logs }
  }
  const a = await linked(v2)
  const b = await linked(v1)

  await delay(200)
  t.ok(a.writer.connected(), 'a v2 certificate before its expiry keeps the link')

  clock = Date.parse(expires) + SEEDER_CERT_SKEW_MS + 1
  await until(() => a.logs.some((e) => e.event === 'pages-link' && e.state === 'down'), { name: 'v2 link down' })
  t.is(a.logs.find((e) => e.event === 'pages-link' && e.state === 'down').reason, 'seeder-cert-expired')
  await until(() => v2.connections >= 2 && v2.closed >= 2, { name: 'v2 reconnect refused', timeoutMs: 10000 })
  t.is(a.logs.filter((e) => e.event === 'pages-link' && e.state === 'up').length, 1)

  t.ok(b.writer.connected(), 'a v1 certificate never expires')
  t.absent(b.logs.some((e) => e.event === 'pages-link' && e.state === 'down'))
})

test('pages-groups: a list naming the linked seeder ends its link as seeder-revoked', async (t) => {
  const ctx = setup()
  const s = await standIn(t, ctx)
  const dir = tmpDir(t, 'varanda-account-')
  const state = createAccountRevokedSeeders({ dir, association: ctx.association })
  t.teardown(() => state.close())
  await state.ready()
  const keys = openPageKeys({ dir, env: { VARANDA_PAGE_KEYS: PAGE_KEYS } })
  const pagesStore = openPagesStore(dir)
  const writer = createPagesWriter({ dir, keys, association: ctx.association })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  const logs = []
  const pg = createPagesGroups({ clearReplicas: false, dir, writer, pagesStore, keys, association: ctx.association, seederWs: s.url, revokedSeeders: state, log: (e) => logs.push(e) })
  t.teardown(() => pg.close(), { force: true })
  await pg.ready()
  await until(() => pg.connected(), { name: 'groups link up' })
  await until(() => s.handles.some((h) => h.remoteHave !== null), { name: 'channel 3 open' })

  s.push(revokedList(ctx, 1, [s.key]))
  const isDown = (e) => e.event === 'page-groups' && e.step === 'link' && e.state === 'down'
  await until(() => logs.some(isDown), { name: 'groups link down' })
  t.is(logs.find(isDown).reason, 'seeder-revoked')
  await until(() => s.connections >= 2 && s.closed >= 2, { name: 'reconnect refused', timeoutMs: 10000 })
  t.is(pg.connected(), false)
})

test('pages-delegate and pages-notices: a hello from a revoked seeder is refused', async (t) => {
  const ctx = setup()
  const s = await standIn(t, ctx)
  const dir = tmpDir(t, 'varanda-account-')
  writeRevokedSeeders(dir, revokedList(ctx, 1, [s.key]))
  const state = createAccountRevokedSeeders({ dir, association: ctx.association })
  t.teardown(() => state.close())
  await state.ready()
  const tmpRoot = tmpDir(t, 'varanda-delegate-tmp-')

  const logs = []
  const delegate = createPagesDelegate({ seederWs: s.url, association: ctx.association, revokedSeeders: state, tmpRoot, log: (e) => logs.push(e) })
  t.teardown(() => delegate.close())
  const r = await delegate.verify({ actor: hex(crypto.keyPair().publicKey), diary: hex(crypto.keyPair().publicKey) })
  t.alike(r, { ok: false, reason: 'indisponivel' })
  t.ok(logs.some((e) => e.event === 'page-delegate' && e.reason === 'semeador-nao-verificado'), 'the delegate refused the hello')
  t.ok(s.connections >= 1, 'the dial reached the seeder')

  const env = { VARANDA_PAGE_KEYS: PAGE_KEYS }
  const keys = openPageKeys({ dir, env })
  const writer = createPagesWriter({ dir, keys, association: ctx.association })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  const page = newPage(ctx, keys, 'feira')
  await writer.createPage(page.args)
  const nlogs = []
  const notices = createPagesNotices({ keys, writer, seederWs: s.url, association: ctx.association, revokedSeeders: state, env, tmpRoot, log: (e) => nlogs.push(e) })
  t.teardown(() => notices.close())
  await t.exception(notices.read(page.key, { limit: 10 }))
  t.ok(nlogs.some((e) => e.event === 'page-notices' && e.reason === 'semeador-nao-verificado'), 'notices refused the hello')
})

test('no revokedSeeders option: the four modules behave as before', async (t) => {
  const ctx = setup()
  const s = await standIn(t, ctx)
  // The stand-in holds a list naming itself; without the option no module
  // reads it, and the hello verifies.
  s.list = revokedList(ctx, 1, [s.key])
  const dir = tmpDir(t, 'varanda-account-')
  const env = { VARANDA_PAGE_KEYS: PAGE_KEYS }
  const keys = openPageKeys({ dir, env })
  const logs = []
  const writer = createPagesWriter({ dir, keys, association: ctx.association, seederWs: s.url, log: (e) => logs.push(e) })
  t.teardown(() => writer.close(), { force: true })
  await writer.ready()
  await until(() => writer.connected(), { name: 'link up' })
  t.is(await s.handles[0].supported, false, 'no channel 3 on the writer link')

  const pagesStore = openPagesStore(dir)
  const glogs = []
  const pg = createPagesGroups({ clearReplicas: false, dir, writer, pagesStore, keys, association: ctx.association, seederWs: s.url, log: (e) => glogs.push(e) })
  t.teardown(() => pg.close(), { force: true })
  await pg.ready()
  await until(() => pg.connected(), { name: 'groups link up' })
  t.is(await s.handles[1].supported, false, 'no channel 3 on the groups link')

  const tmpRoot = tmpDir(t, 'varanda-delegate-tmp-')
  const dlogs = []
  const delegate = createPagesDelegate({ seederWs: s.url, association: ctx.association, tmpRoot, log: (e) => dlogs.push(e), limits: { deadlineMs: 1500, blockTimeoutMs: 1000 } })
  t.teardown(() => delegate.close())
  const dialed = s.connections
  await delegate.verify({ actor: hex(crypto.keyPair().publicKey), diary: hex(crypto.keyPair().publicKey) })
  t.ok(s.connections > dialed, 'the delegate dialed the seeder')
  t.absent(dlogs.some((e) => e.reason === 'semeador-nao-verificado'), 'the delegate accepted the hello')

  const page = newPage(ctx, keys, 'feira')
  await writer.createPage(page.args)
  const nlogs = []
  const notices = createPagesNotices({ keys, writer, seederWs: s.url, association: ctx.association, env, tmpRoot, log: (e) => nlogs.push(e), limits: { requestTimeoutMs: 1000, deadlineMs: 3000 } })
  t.teardown(() => notices.close())
  const read = s.connections
  try { await notices.read(page.key, { limit: 10 }) } catch {}
  t.ok(s.connections > read, 'notices dialed the seeder')
  t.absent(nlogs.some((e) => e.reason === 'semeador-nao-verificado'), 'notices accepted the hello')

  await delay(200)
  t.ok(writer.connected(), 'the writer link stays up')
  t.ok(pg.connected(), 'the groups link stays up')
  t.absent(logs.some((e) => e.event === 'pages-link' && e.state === 'down'))

  t.exception.all(() => createPagesWriter({ dir, keys, association: ctx.association, revokedSeeders: () => {} }), /revokedSeeders/)
  t.exception.all(() => createPagesDelegate({ seederWs: s.url, association: ctx.association, revokedSeeders: {} }), /revokedSeeders/)
})

'use strict'

// apps/cli/lib/mod-apply.js (`mod apply --server`): pull the panel's
// decisions, reconcile with the local list, sign ONE snapshot, publish it
// (injected) and acknowledge it, against a loopback stand-in of the account
// service's challenge/pull/ack routes that records every body. The terminal
// is injected (`interactive`, `ask`): no test depends on a real TTY.

const test = require('brittle')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const assoc = require('@varanda/core/lib/assoc')
const { lockDataDir } = require('@varanda/core/lib/store')
const { loadKeyPairFile } = require('@varanda/core/lib/cert')
const { verifySnapshot, createSnapshot, createHiddenList, verifyHiddenList, MAX_BLOCKED, MAX_HIDDEN_POSTS } = require('@varanda/core/lib/blocklist')
const { verifyModRequest, canonicalBody } = require('@varanda/core/lib/mod-request')
const { apply, checkServer, MAX_UNATTENDED_BLOCKS, MAX_HIDES, PULL_BODY_CAP, REQUEST_TIMEOUT_MS, TRANSFER_TIMEOUT_MS } = require('../lib/mod-apply')
const { ACK_READ_MAX_MS } = require('../lib/account/mod-routes')
const { testnet, tmpDir } = require('./helpers/net')

const BIN = path.join(__dirname, '..', 'bin', 'varanda.js')
const A = 'aa'.repeat(32)
const B = 'bb'.repeat(32)
const X = 'cc'.repeat(32)
const C = 'ee'.repeat(32)
const SEEDER = 'dd'.repeat(32)
const CONFIRM = 'Assinar e publicar estas mudanças? [s/N] '
const CONFIRM_OPERATOR = 'Desbloquear também as chaves bloqueadas pela operação? [s/N] '
const MARK = ' (bloqueada pela operação)'

const cleanEnv = {}
for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('VARANDA_')) cleanEnv[k] = v

function cli (args) {
  return spawnSync(process.execPath, [BIN, ...args], { env: cleanEnv, encoding: 'utf8', timeout: 60000 })
}

function readList (modDir) {
  return JSON.parse(fs.readFileSync(path.join(modDir, 'blocklist.json'), 'utf8')).snapshot
}

function readHidden (modDir) {
  const file = path.join(modDir, 'hidden-posts.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8')).list
}

function logLines (modDir) {
  const file = path.join(modDir, 'moderation.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

// `mod init` + `assoc certify-moderator` + `mod cert add`.
function setup (t) {
  const root = tmpDir(t)
  const assocDir = path.join(root, 'assoc')
  const modDir = path.join(root, 'mod')
  const { publicKey: association } = assoc.initAssociation(assocDir)
  const init = cli(['mod', 'init', '--association', association, '--data', modDir])
  t.is(init.status, 0, init.stderr)
  const moderator = /^chave da moderação: ([0-9a-f]{64})\n$/.exec(init.stdout)[1]
  const certFile = path.join(root, 'moderator-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(assoc.issueModeratorCertificate(assocDir, { moderator })))
  const added = cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', modDir])
  t.is(added.status, 0, added.stderr)
  const secret = JSON.parse(fs.readFileSync(path.join(modDir, 'moderator.json'), 'utf8')).secretKey
  return { root, assocDir, modDir, association, moderator, secret }
}

// A second moderator dir for the same association (a key rotation).
function addModerator (t, ctx, name) {
  const modDir = path.join(ctx.root, name)
  const init = cli(['mod', 'init', '--association', ctx.association, '--data', modDir])
  t.is(init.status, 0, init.stderr)
  const moderator = /^chave da moderação: ([0-9a-f]{64})\n$/.exec(init.stdout)[1]
  const certFile = path.join(ctx.root, name + '-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(assoc.issueModeratorCertificate(ctx.assocDir, { moderator })))
  const added = cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', modDir])
  t.is(added.status, 0, added.stderr)
  const secret = JSON.parse(fs.readFileSync(path.join(modDir, 'moderator.json'), 'utf8')).secretKey
  return { ...ctx, modDir, moderator, secret }
}

function seedList (t, modDir, key) {
  const res = cli(['mod', 'block', key, '--new-list', '--no-publish', '--data', modDir])
  t.is(res.status, 0, res.stderr)
  return readList(modDir)
}

function nonce () {
  return crypto.randomBytes(32).toString('base64url')
}

// The stand-in account service. `state.pull` is the pull answer (or a
// function returning { status, type, body }); every request is recorded.
async function fakeServer (t) {
  const state = {
    requests: [],
    nonces: [],
    pull: { changes: [], published: { snapshot: null } },
    ack: null
  }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1')
      const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : null }
      state.requests.push(entry)
      const send = (status, body, type = 'application/json; charset=utf-8') => {
        res.writeHead(status, { 'content-type': type })
        res.end(typeof body === 'string' ? body : JSON.stringify(body) + '\n')
      }
      if (req.method === 'GET' && url.pathname === '/account/mod/api/challenge') {
        const n = nonce()
        state.nonces.push({ nonce: n, op: url.searchParams.get('op') })
        return send(200, { nonce: n })
      }
      if (req.method === 'POST' && url.pathname === '/account/mod/api/pull') {
        const answer = typeof state.pull === 'function' ? state.pull() : { status: 200, body: state.pull }
        return send(answer.status, answer.body, answer.type)
      }
      if (req.method === 'POST' && url.pathname === '/account/mod/api/ack') {
        if (state.ack) return send(state.ack.status, state.ack.body)
        // As the real service: the snapshot must be signed by the
        // certificate's moderator.
        if (entry.body.snapshot.moderator !== entry.body.cert.moderator) return send(400, { error: 'pedido-invalido' })
        if ('hiddenList' in entry.body && entry.body.hiddenList.moderator !== entry.body.cert.moderator) return send(400, { error: 'pedido-invalido' })
        return send(200, { ok: true, seq: entry.body.snapshot.seq })
      }
      send(404, { error: 'nao-encontrado' })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => new Promise((resolve) => server.close(resolve)), { force: true })
  state.origin = 'http://127.0.0.1:' + server.address().port
  state.byPath = (p) => state.requests.filter((r) => r.path === p)
  return state
}

// `delivered` may be a function of the protocol (undefined: the snapshot,
// 'varanda/blocklist/2': the hidden-posts list). `sent` keeps [signature,
// protocol] of every publish.
function publisher (delivered = true) {
  const calls = []
  const sent = []
  const publish = async (snapshot, protocol) => {
    calls.push(snapshot)
    sent.push([snapshot.signature, protocol])
    return { delivered: typeof delivered === 'function' ? delivered(protocol) : delivered, conflict: false, peers: 1 }
  }
  return { calls, sent, publish }
}

// An interactive run by default, answering `answers` in turn ('s' once they
// run out); every question asked is recorded.
async function run (ctx, srv, publish, extra = {}, answers = []) {
  const lines = []
  const asked = []
  let error = null
  let code = null
  const ask = async (question) => {
    asked.push(question)
    return answers.length > 0 ? answers.shift() : 's'
  }
  try {
    code = await apply({ dir: ctx.modDir, association: ctx.association, server: srv.origin, publish, print: (l) => lines.push(l), interactive: true, ask, ...extra })
  } catch (err) {
    error = err
  }
  return { code, error, lines, asked }
}

function verifySignatures (t, ctx, srv) {
  for (const req of srv.requests.filter((r) => r.method === 'POST')) {
    const op = req.path.endsWith('/pull') ? 'pull' : 'ack'
    const data = { changeIds: op === 'ack' ? req.body.changeIds : null, snapshot: op === 'ack' ? req.body.snapshot : null }
    if (op === 'ack' && 'hiddenList' in req.body) data.hiddenList = req.body.hiddenList
    const body = op === 'pull' ? canonicalBody('pull') : canonicalBody('ack', data)
    const fields = { origin: srv.origin, association: ctx.association, moderator: req.body.cert.moderator, nonce: req.body.nonce, op, body }
    t.is(req.body.cert.moderator, ctx.moderator)
    t.alike(verifyModRequest(fields, req.body.signature), { ok: true }, op + ' signature verifies for the origin')
    t.alike(verifyModRequest({ ...fields, origin: 'https://other.example' }, req.body.signature), { ok: false, reason: 'bad-signature' }, op + ' signature is bound to the origin')
    t.ok(srv.nonces.some((n) => n.nonce === req.body.nonce && n.op === op), op + ' uses a nonce issued for its op')
  }
}

test('two blocks and one unblock become one snapshot, published then acknowledged', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  srv.pull = {
    changes: [
      { id: 'c2', op: 'block', member: B, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' },
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' },
      { id: 'c3', op: 'unblock', member: X, at: '2026-10-24T10:00:03.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: first }
  }
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.is(res.code, 0)
  const snapshot = readList(ctx.modDir)
  t.is(snapshot.seq, first.seq + 1)
  t.alike(snapshot.blocked.slice().sort(), [A, B])
  // In the server's order (c2 before c1), never re-sorted by `at`.
  t.alike(res.lines, ['bloquear ' + B, 'bloquear ' + A, 'desbloquear ' + X + MARK, 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.alike(res.asked, [CONFIRM, CONFIRM_OPERATOR], 'X was blocked by `mod block`: a second confirmation')
  t.is(pub.calls.length, 1)
  t.is(pub.calls[0].signature, snapshot.signature)
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds.slice().sort(), ['c1', 'c2', 'c3'])
  t.alike(verifySnapshot(acks[0].body.snapshot, ctx.association), { ok: true })
  t.is(acks[0].body.snapshot.signature, snapshot.signature)
  t.alike(srv.byPath('/account/mod/api/challenge').map((r) => r.query), [
    { moderator: ctx.moderator, op: 'pull' },
    { moderator: ctx.moderator, op: 'ack' }
  ])
  verifySignatures(t, ctx, srv)
  const log = logLines(ctx.modDir).slice(1)
  t.alike(log.map((l) => [l.op, l.member, l.seq, l.source]).sort(), [['block', A, 2, 'painel'], ['block', B, 2, 'painel'], ['unblock', X, 2, 'painel']])
  t.is(logLines(ctx.modDir)[0].source, 'operacao', '`mod block` lines carry source operacao')
  const all = JSON.stringify(srv.requests) + res.lines.join('\n')
  t.absent(all.includes(ctx.secret), 'the moderator secret never leaves the machine')
})

test('after a rotation apply publishes the re-signed hidden-posts list right after the snapshot, and acks only once both are delivered', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const hid = cli(['mod', 'hide', B, '4', '--new-list', '--no-publish', '--data', ctx.modDir])
  t.is(hid.status, 0, hid.stderr)
  const rotated = addModerator(t, ctx, 'mod2')
  for (const f of ['blocklist.json', 'hidden-posts.json']) fs.copyFileSync(path.join(ctx.modDir, f), path.join(rotated.modDir, f))
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const calls = []
  let hiddenDelivered = false
  const publish = async (doc, protocol) => {
    calls.push([doc, protocol])
    return { delivered: protocol === undefined || hiddenDelivered, conflict: false, peers: 1 }
  }
  const failed = await run(rotated, srv, publish)
  t.ok(failed.error, 'an undelivered hidden-posts list fails the run')
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'no ack')
  t.is(calls.length, 2)
  t.is(calls[0][1], undefined, 'the snapshot first')
  t.is(calls[1][1], 'varanda/blocklist/2')
  const hidden = JSON.parse(fs.readFileSync(path.join(rotated.modDir, 'hidden-posts.json'), 'utf8')).list
  t.is(hidden.moderator, rotated.moderator, 're-signed under the new certificate')
  t.alike(hidden.hiddenPosts, [B + ':4'])
  t.is(calls[1][0].signature, hidden.signature)

  // The retry sends the same snapshot and the re-signed list again, then acks.
  hiddenDelivered = true
  const retried = await run(rotated, srv, publish)
  t.is(retried.error, null, retried.error && retried.error.message)
  t.is(retried.code, 0)
  t.alike(calls.slice(2).map(([doc, protocol]) => [doc.signature, protocol]), [[readList(rotated.modDir).signature, undefined], [hidden.signature, 'varanda/blocklist/2']])
  t.is(srv.byPath('/account/mod/api/ack').length, 1, 'acked once both are delivered')
})

test('after a failed channel 2 publish, an apply with a new decision still sends the re-signed hidden-posts list before the ack', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  t.is(cli(['mod', 'hide', B, '4', '--new-list', '--no-publish', '--data', ctx.modDir]).status, 0)
  const rotated = addModerator(t, ctx, 'mod2')
  for (const f of ['blocklist.json', 'hidden-posts.json']) fs.copyFileSync(path.join(ctx.modDir, f), path.join(rotated.modDir, f))
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const calls = []
  let hiddenDelivered = false
  const publish = async (doc, protocol) => {
    calls.push([doc, protocol])
    return { delivered: protocol === undefined || hiddenDelivered, conflict: false, peers: 1 }
  }
  t.ok((await run(rotated, srv, publish)).error, 'the channel 2 publish failed')
  const hidden = JSON.parse(fs.readFileSync(path.join(rotated.modDir, 'hidden-posts.json'), 'utf8')).list
  t.is(hidden.moderator, rotated.moderator)

  // A new decision before the retry: a new snapshot, nothing left to re-sign.
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' },
      { id: 'c2', op: 'block', member: C, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: first }
  }
  hiddenDelivered = true
  calls.length = 0
  const res = await run(rotated, srv, publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(calls.map(([doc, protocol]) => [doc.signature, protocol]), [[readList(rotated.modDir).signature, undefined], [hidden.signature, 'varanda/blocklist/2']])
  t.is(srv.byPath('/account/mod/api/ack').length, 1)
})

test('an empty pull with no local list makes no snapshot and no ack', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['nada a aplicar'])
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0)
  t.absent(fs.existsSync(path.join(ctx.modDir, 'blocklist.json')))
})

test('decisions in a dir with no list need --new-list', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: null } }
  const pub = publisher(true)
  const refused = await run(ctx, srv, pub.publish)
  t.ok(refused.error && refused.error.message.startsWith('este diretório não tem lista anterior'))
  t.absent(fs.existsSync(path.join(ctx.modDir, 'blocklist.json')))
  t.is(srv.byPath('/account/mod/api/ack').length, 0)
  const res = await run(ctx, srv, pub.publish, { newList: true })
  t.is(res.error, null, res.error && res.error.message)
  t.is(readList(ctx.modDir).seq, 1)
  t.alike(readList(ctx.modDir).blocked, [A])
  t.is(srv.byPath('/account/mod/api/ack').length, 1)
})

test('an empty pull with a local list and nothing published republishes and acks it with []', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['confirmado: seq 1'])
  t.is(pub.calls.length, 1)
  t.is(pub.calls[0].signature, first.signature)
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds, [])
  t.is(acks[0].body.snapshot.signature, first.signature)
  t.is(readList(ctx.modDir).seq, 1, 'no new snapshot')
  verifySignatures(t, ctx, srv)

  // Once the panel holds it, an empty pull has nothing to do.
  srv.pull = { changes: [], published: { snapshot: first } }
  const again = await run(ctx, srv, pub.publish)
  t.alike(again.lines, ['nada a aplicar'])
  t.is(pub.calls.length, 1)
  t.is(srv.byPath('/account/mod/api/ack').length, 1)
})

test('a publish timeout exits without an ack; the next run republishes the same bytes and acks', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  let delivered = false
  const pub = publisher(() => delivered)
  const failed = await run(ctx, srv, pub.publish)
  t.is(failed.error && failed.error.message, 'não foi possível publicar a lista')
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'no ack for an undelivered list')
  const written = readList(ctx.modDir)
  t.is(written.seq, 2, 'the list stays written')

  delivered = true
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['já estava bloqueada ' + A, 'confirmado: seq 2'])
  t.is(pub.calls.length, 2)
  t.is(pub.calls[1].seq, 2)
  t.is(pub.calls[1].signature, written.signature, 'same bytes republished')
  t.is(readList(ctx.modDir).signature, written.signature)
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds, ['c1'])
  t.is(acks[0].body.snapshot.signature, written.signature)
})

test('a decision cancelled after a failed publish is undone by the next apply', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  let delivered = false
  const pub = publisher(() => delivered)
  await run(ctx, srv, pub.publish)
  t.alike(readList(ctx.modDir).blocked.slice().sort(), [A, X])
  // D6: the panel compensates the claimed block with an unblock.
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' },
      { id: 'c2', op: 'unblock', member: A, at: '2026-10-24T10:00:05.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: first }
  }
  delivered = true
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  const snapshot = readList(ctx.modDir)
  t.is(snapshot.seq, 3)
  t.alike(snapshot.blocked, [X])
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds.slice().sort(), ['c1', 'c2'])
})

test('changes are walked in the server order even when the clock stepped back', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  // The store's order is insertion order: the unblock (a compensation) comes
  // after the block although its timestamp is earlier.
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:05.000Z', actor: 'pessoa' },
      { id: 'c2', op: 'unblock', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: first }
  }
  const pub = publisher(() => true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(readList(ctx.modDir).blocked, [X], 'the later intention (unblock) wins, not the later timestamp')
})

test('pending changes that cancel out in a dir with no list need --new-list, then sign the first list and ack', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const srv = await fakeServer(t)
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' },
      { id: 'c2', op: 'unblock', member: A, at: '2026-10-24T10:00:05.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: null }
  }
  const pub = publisher(true)
  const refused = await run(ctx, srv, pub.publish)
  t.ok(refused.error && refused.error.message.includes('--new-list'), refused.error && refused.error.message)
  t.absent(fs.existsSync(path.join(ctx.modDir, 'blocklist.json')), 'nothing signed without --new-list')
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'nothing acked without --new-list')

  const res = await run(ctx, srv, pub.publish, { newList: true })
  t.is(res.error, null, res.error && res.error.message)
  const snapshot = readList(ctx.modDir)
  t.is(snapshot.seq, 1)
  t.alike(snapshot.blocked, [])
  t.alike(res.lines, ['não estava bloqueada ' + A, 'aplicado: seq 1, 0 chaves bloqueadas'])
  t.alike(res.asked, [], 'no net change: nothing to confirm')
  t.is(pub.calls.length, 1)
  t.is(pub.calls[0].signature, snapshot.signature)
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds.slice().sort(), ['c1', 'c2'])
  t.is(acks[0].body.snapshot.signature, snapshot.signature)
  verifySignatures(t, ctx, srv)
})

test('after a moderator rotation a run with no net change signs the same sets with the new key', async (t) => {
  await testnet(t)
  const old = setup(t)
  const first = seedList(t, old.modDir, X)
  const ctx = addModerator(t, old, 'mod2')
  t.not(ctx.moderator, old.moderator)
  // README: the rotation copies blocklist.json into the new dir.
  fs.copyFileSync(path.join(old.modDir, 'blocklist.json'), path.join(ctx.modDir, 'blocklist.json'))
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: X, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  const snapshot = readList(ctx.modDir)
  t.is(snapshot.seq, first.seq + 1)
  t.is(snapshot.moderator, ctx.moderator, 'signed by the new moderator')
  t.ok(snapshot.moderatorDate > first.moderatorDate, 'the newer certificate wins')
  t.alike(snapshot.blocked, [X])
  t.alike(verifySnapshot(snapshot, ctx.association), { ok: true })
  t.alike(res.lines, ['já estava bloqueada ' + X, 'aplicado: seq 2, 1 chaves bloqueadas'])
  t.is(pub.calls.length, 1)
  t.is(pub.calls[0].signature, snapshot.signature)
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds, ['c1'])
  t.is(acks[0].body.snapshot.signature, snapshot.signature)
  t.is(acks[0].body.snapshot.moderator, acks[0].body.cert.moderator)
  verifySignatures(t, ctx, srv)
  t.absent((JSON.stringify(srv.requests) + res.lines.join('\n')).includes(ctx.secret))

  // The rotated list is now this moderator's: an empty pull has nothing to do.
  srv.pull = { changes: [], published: { snapshot } }
  const again = await run(ctx, srv, pub.publish)
  t.is(again.error, null, again.error && again.error.message)
  t.alike(again.lines, ['nada a aplicar'])
  t.is(readList(ctx.modDir).seq, 2)
  t.is(srv.byPath('/account/mod/api/ack').length, 1)
})

test('a full list takes an unblock and a replacement block in one run', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const kp = loadKeyPairFile(path.join(ctx.modDir, 'moderator.json'))
  const cert = JSON.parse(fs.readFileSync(path.join(ctx.modDir, 'moderator-cert.json'), 'utf8'))
  const keys = []
  for (let i = 1; i <= MAX_BLOCKED; i++) keys.push(i.toString(16).padStart(64, '0'))
  const full = createSnapshot({ seq: 1, blocked: keys, revokedIssuers: [] }, kp, cert)
  fs.writeFileSync(path.join(ctx.modDir, 'blocklist.json'), JSON.stringify({ v: 1, snapshot: full }), { mode: 0o600 })

  // B2's single-key command keeps its capacity message.
  const over = cli(['mod', 'block', A, '--no-publish', '--data', ctx.modDir])
  t.is(over.status, 1)
  t.is(over.stderr, 'erro: lista cheia (máximo ' + MAX_BLOCKED + ')\n')
  t.is(readList(ctx.modDir).seq, 1)

  const srv = await fakeServer(t)
  srv.pull = {
    changes: [
      { id: 'c1', op: 'unblock', member: keys[0], at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' },
      { id: 'c2', op: 'block', member: A, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: full }
  }
  t.ok(Buffer.byteLength(JSON.stringify(srv.pull)) > 1048576, 'the pull answer is over the old cap')
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  const snapshot = readList(ctx.modDir)
  t.is(snapshot.seq, 2)
  t.is(snapshot.blocked.length, MAX_BLOCKED)
  t.ok(snapshot.blocked.includes(A))
  t.absent(snapshot.blocked.includes(keys[0]))
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds.slice().sort(), ['c1', 'c2'])
})

test('a published snapshot ahead of the local list exits writing nothing', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const kp = loadKeyPairFile(path.join(ctx.modDir, 'moderator.json'))
  const cert = JSON.parse(fs.readFileSync(path.join(ctx.modDir, 'moderator-cert.json'), 'utf8'))
  const ahead = createSnapshot({ seq: first.seq + 1, blocked: [X, B], revokedIssuers: [] }, kp, cert)
  const before = fs.readFileSync(path.join(ctx.modDir, 'blocklist.json'))
  const logBefore = fs.readFileSync(path.join(ctx.modDir, 'moderation.jsonl'))
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: ahead } }
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error && res.error.message, 'lista local atrás da publicada; restaure o backup da moderação')
  t.alike(fs.readFileSync(path.join(ctx.modDir, 'blocklist.json')), before)
  t.alike(fs.readFileSync(path.join(ctx.modDir, 'moderation.jsonl')), logBefore)
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0)
})

test('pull and ack wait longer than the service gives an ack body; the challenges keep 10 s', async (t) => {
  t.is(REQUEST_TIMEOUT_MS, 10000)
  t.ok(TRANSFER_TIMEOUT_MS >= ACK_READ_MAX_MS + 5000, 'past the ack read deadline with room for the answer')
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  // request() arms its abort timer right before it calls fetch: the last
  // setTimeout delay seen when fetch is called is that request's timeout.
  const timeouts = []
  let lastDelay = null
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = function (fn, ms, ...rest) {
    lastDelay = ms
    return realSetTimeout.call(this, fn, ms, ...rest)
  }
  const fetch = (url, init) => {
    timeouts.push([new URL(url).pathname, lastDelay])
    return globalThis.fetch(url, init)
  }
  let res
  try {
    res = await run(ctx, srv, publisher(true).publish, { fetch })
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  t.is(res.error, null, res.error && res.error.message)
  t.alike(timeouts, [
    ['/account/mod/api/challenge', REQUEST_TIMEOUT_MS],
    ['/account/mod/api/pull', TRANSFER_TIMEOUT_MS],
    ['/account/mod/api/challenge', REQUEST_TIMEOUT_MS],
    ['/account/mod/api/ack', TRANSFER_TIMEOUT_MS]
  ])
})

test('malformed answers and a stale ack exit 1', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  const change = { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }
  const bad = [
    { status: 200, body: { changes: [], published: { snapshot: null }, extra: 1 } },
    { status: 200, body: { changes: [{ ...change, by: 'x' }], published: { snapshot: null } } },
    { status: 200, body: { changes: [(({ actor, ...rest }) => rest)(change)], published: { snapshot: null } } },
    { status: 200, body: { changes: [{ ...change, actor: 'operador' }], published: { snapshot: null } } },
    { status: 200, body: { changes: [change, change], published: { snapshot: null } } },
    { status: 200, body: { changes: [{ ...change, member: A.toUpperCase() }], published: { snapshot: null } } },
    { status: 200, body: { changes: [{ ...change, at: 'ontem' }], published: { snapshot: null } } },
    { status: 200, body: { changes: [], published: { snapshot: { ...first, seq: 9 } } } },
    { status: 200, body: { changes: new Array(1001).fill(0).map((_, i) => ({ ...change, id: 'c' + i })), published: { snapshot: null } } },
    { status: 200, body: '{"changes":[],', type: 'application/json' },
    { status: 200, body: '{"changes":[],"published":{"snapshot":null}}', type: 'text/html' },
    { status: 200, body: JSON.stringify({ changes: [], published: { snapshot: null }, pad: 'x'.repeat(PULL_BODY_CAP) }) },
    { status: 403, body: { error: 'nao-autorizado', detail: 1 } }
  ]
  for (const answer of bad) {
    srv.pull = () => answer
    const res = await run(ctx, srv, pub.publish)
    t.is(res.error && res.error.message, 'resposta inválida do servidor')
  }
  srv.pull = () => ({ status: 403, body: { error: 'nao-autorizado' } })
  const refused = await run(ctx, srv, pub.publish)
  t.is(refused.error && refused.error.message, 'o servidor recusou o pedido (nao-autorizado)')
  t.is(pub.calls.length, 0)
  t.is(readList(ctx.modDir).seq, first.seq)

  srv.pull = { changes: [change], published: { snapshot: first } }
  srv.ack = { status: 409, body: { error: 'defasado' } }
  const stale = await run(ctx, srv, pub.publish)
  t.is(stale.error && stale.error.message, 'o servidor tem uma lista mais nova; restaure o backup')
})

test('--server must be an https origin (http only on 127.0.0.1); --no-publish opens no socket', async (t) => {
  await testnet(t)
  for (const bad of ['http://example.com', 'http://10.0.0.1:8080', 'http://localhost:1234', 'https://varanda.example/', 'https://varanda.example/account', 'ftp://varanda.example', 'varanda.example', 'https://user@varanda.example']) {
    try {
      checkServer(bad)
      t.fail(bad + ' accepted')
    } catch (err) {
      t.is(err.code, 'USAGE')
      t.is(err.message, 'server inválido')
    }
  }
  t.is(checkServer('https://varanda.example'), 'https://varanda.example')
  t.is(checkServer('http://127.0.0.1:8790'), 'http://127.0.0.1:8790')

  const ctx = setup(t)
  seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const remote = cli(['mod', 'apply', '--server', 'http://example.com', '--seeder', SEEDER, '--data', ctx.modDir])
  t.is(remote.status, 2)
  t.is(remote.stderr, 'uso: server inválido\n')
  const noPublish = cli(['mod', 'apply', '--server', srv.origin, '--seeder', SEEDER, '--no-publish', '--data', ctx.modDir])
  t.is(noPublish.status, 2)
  t.is(noPublish.stderr, 'uso: apply publica; não aceita --no-publish\n')
  const missing = cli(['mod', 'apply', '--seeder', SEEDER, '--data', ctx.modDir])
  t.is(missing.status, 2)
  t.is(missing.stderr, 'uso: informe --server <origem>\n')

  // A second operator command while one holds the data-dir lock.
  const release = await lockDataDir(ctx.modDir)
  const locked = cli(['mod', 'apply', '--server', srv.origin, '--seeder', SEEDER, '--yes', '--data', ctx.modDir])
  release()
  t.is(locked.status, 1)
  t.is(locked.stderr, 'erro: outra operação de moderação em andamento\n')
  t.is(srv.requests.length, 0, 'no request reached the server')
})

test('without a terminal and without --yes nothing is pulled or signed', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'unblock', member: X, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const child = cli(['mod', 'apply', '--server', srv.origin, '--seeder', SEEDER, '--data', ctx.modDir])
  t.is(child.status, 1)
  t.is(child.stderr, 'erro: rode num terminal para revisar, ou use --yes para aplicar só os bloqueios\n')
  t.is(child.stdout, '')
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish, { interactive: false })
  t.is(res.error && res.error.message, 'rode num terminal para revisar, ou use --yes para aplicar só os bloqueios')
  t.alike(res.asked, [])
  t.is(srv.requests.length, 0, 'no request reached the server')
  t.is(pub.calls.length, 0)
  t.is(readList(ctx.modDir).signature, first.signature)
})

test('at a terminal the changes are shown and signed only on s or sim', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const logBefore = fs.readFileSync(path.join(ctx.modDir, 'moderation.jsonl'))
  const srv = await fakeServer(t)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const pub = publisher(true)
  for (const answer of ['n', '', 'yes', 'ss', 'não']) {
    const res = await run(ctx, srv, pub.publish, {}, [answer])
    t.is(res.error && res.error.message, 'nada assinado', JSON.stringify(answer) + ' refuses')
    t.alike(res.lines, ['bloquear ' + A], 'the change is shown before the question')
    t.alike(res.asked, [CONFIRM])
  }
  t.is(readList(ctx.modDir).signature, first.signature, 'nothing signed')
  t.alike(fs.readFileSync(path.join(ctx.modDir, 'moderation.jsonl')), logBefore, 'nothing logged')
  t.is(pub.calls.length, 0, 'nothing published')
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'nothing acked')

  const res = await run(ctx, srv, pub.publish, {}, [' SIM '])
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['bloquear ' + A, 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.is(readList(ctx.modDir).seq, 2)
  t.is(pub.calls.length, 1)
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c1'])
})

test('--yes applies blocks and holds unblocks; the next run at a terminal applies them', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  // A is blocked through the panel (source painel).
  srv.pull = { changes: [{ id: 'c0', op: 'block', member: A, at: '2026-10-24T10:00:00.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const yesBlock = await run(ctx, srv, pub.publish, { yes: true })
  t.is(yesBlock.error, null, yesBlock.error && yesBlock.error.message)
  t.alike(yesBlock.asked, [], '--yes never asks')
  t.alike(yesBlock.lines, ['bloquear ' + A, 'aplicado: seq 2, 2 chaves bloqueadas'])
  const second = readList(ctx.modDir)

  const held = [
    { id: 'c2', op: 'unblock', member: X, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' },
    { id: 'c3', op: 'unblock', member: A, at: '2026-10-24T10:00:03.000Z', actor: 'pessoa' }
  ]
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: B, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }, ...held], published: { snapshot: second } }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [])
  t.alike(res.lines, [
    'bloquear ' + B,
    'desbloquear ' + X + MARK,
    'desbloquear ' + A,
    'desbloqueios aguardando revisão no terminal: 2',
    'aplicado: seq 3, 3 chaves bloqueadas'
  ])
  const third = readList(ctx.modDir)
  t.alike(third.blocked, [A, B, X].sort(), 'only the block was signed')
  t.is(pub.calls[pub.calls.length - 1].signature, third.signature)
  let acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[acks.length - 1].body.changeIds, ['c1'], 'held ids are not acked')
  t.alike(logLines(ctx.modDir).filter((l) => l.seq === 3).map((l) => [l.op, l.member, l.source]), [['block', B, 'painel']])

  // Only held unblocks left: --yes signs and acks nothing.
  srv.pull = { changes: held, published: { snapshot: third } }
  const idle = await run(ctx, srv, pub.publish, { yes: true })
  t.is(idle.error, null, idle.error && idle.error.message)
  t.alike(idle.lines, ['desbloquear ' + X + MARK, 'desbloquear ' + A, 'desbloqueios aguardando revisão no terminal: 2', 'nada a aplicar'])
  t.is(readList(ctx.modDir).seq, 3)
  t.is(srv.byPath('/account/mod/api/ack').length, acks.length)

  // At a terminal the held changes are applied.
  const later = await run(ctx, srv, pub.publish)
  t.is(later.error, null, later.error && later.error.message)
  t.alike(later.asked, [CONFIRM, CONFIRM_OPERATOR])
  t.alike(later.lines, ['desbloquear ' + X + MARK, 'desbloquear ' + A, 'aplicado: seq 4, 1 chaves bloqueadas'])
  t.alike(readList(ctx.modDir).blocked, [B])
  acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[acks.length - 1].body.changeIds, ['c2', 'c3'])

  // --json reports how many unblocks were held.
  srv.pull = { changes: [{ id: 'c4', op: 'unblock', member: B, at: '2026-10-24T10:00:04.000Z', actor: 'pessoa' }], published: { snapshot: readList(ctx.modDir) } }
  const json = await run(ctx, srv, pub.publish, { yes: true, json: true })
  t.is(json.error, null, json.error && json.error.message)
  t.is(json.lines.length, 1)
  const out = JSON.parse(json.lines[0])
  t.is(out.outcome, 'nada')
  t.is(out.held, 1)
})

test('--yes refuses more than MAX_UNATTENDED_BLOCKS new blocks', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  const many = (n) => new Array(n).fill(0).map((_, i) => ({ id: 'b' + i, op: 'block', member: (i + 1).toString(16).padStart(64, '0'), at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }))
  t.is(MAX_UNATTENDED_BLOCKS, 100)
  srv.pull = { changes: many(101), published: { snapshot: first } }
  const over = await run(ctx, srv, pub.publish, { yes: true })
  t.is(over.error && over.error.message, 'muitos bloqueios de uma vez; rode no terminal para revisar')
  t.is(readList(ctx.modDir).signature, first.signature, 'nothing signed')
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0)

  // 100 new blocks pass; a block of a key already in the list is not new.
  srv.pull = { changes: [...many(100), { id: 'bx', op: 'block', member: X, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  const cap = await run(ctx, srv, pub.publish, { yes: true })
  t.is(cap.error, null, cap.error && cap.error.message)
  t.is(readList(ctx.modDir).blocked.length, 101)
  t.is(srv.byPath('/account/mod/api/ack')[0].body.changeIds.length, 101)
})

const HELD_NOTE = ' — aguarda revisão no terminal'

test('--yes holds a block every block change of which the AI made, marked (ia), and applies the human ones', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'ia' },
      { id: 'c2', op: 'block', member: B, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' },
      // The AI blocked, a person unblocked, the AI again: a person's unblock
      // endorses no block, so every BLOCK is the AI's and it is held too.
      { id: 'c3', op: 'block', member: C, at: '2026-10-24T10:00:03.000Z', actor: 'ia' },
      { id: 'c4', op: 'unblock', member: C, at: '2026-10-24T10:00:04.000Z', actor: 'pessoa' },
      { id: 'c5', op: 'block', member: C, at: '2026-10-24T10:00:05.000Z', actor: 'ia' }
    ],
    published: { snapshot: first }
  }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.is(res.code, 0)
  t.alike(res.asked, [], '--yes never asks')
  t.alike(res.lines, [
    'bloquear ' + A + ' (ia)' + HELD_NOTE,
    'bloquear ' + B,
    'bloquear ' + C + ' (ia)' + HELD_NOTE,
    'aplicado: seq 2, 2 chaves bloqueadas'
  ])
  t.alike(readList(ctx.modDir).blocked, [B, X].sort(), 'only the human block is signed')
  t.is(pub.calls.length, 1)
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c2'], 'the AI changes are not acked')

  // --json counts the held AI blocks.
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'ia' },
      { id: 'c3', op: 'block', member: C, at: '2026-10-24T10:00:03.000Z', actor: 'ia' }
    ],
    published: { snapshot: readList(ctx.modDir) }
  }
  const json = await run(ctx, srv, pub.publish, { yes: true, json: true })
  t.is(json.error, null, json.error && json.error.message)
  t.is(json.lines.length, 1)
  const out = JSON.parse(json.lines[0])
  t.is(out.outcome, 'nada')
  t.is(out.held, 2)
})

test('--yes with only AI blocks signs and acks nothing, like held unblocks; a terminal applies them', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  // Acknowledge the seeded list first, so the AI-only run starts idle.
  srv.pull = { changes: [], published: { snapshot: null } }
  t.is((await run(ctx, srv, pub.publish, { yes: true })).error, null)
  const acked = srv.byPath('/account/mod/api/ack').length
  const published = pub.calls.length

  const changes = [
    { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'ia' },
    { id: 'c2', op: 'block', member: B, at: '2026-10-24T10:00:02.000Z', actor: 'ia' }
  ]
  srv.pull = { changes, published: { snapshot: first } }
  const idle = await run(ctx, srv, pub.publish, { yes: true })
  t.is(idle.error, null, idle.error && idle.error.message)
  t.is(idle.code, 0)
  t.alike(idle.lines, ['bloquear ' + A + ' (ia)' + HELD_NOTE, 'bloquear ' + B + ' (ia)' + HELD_NOTE, 'nada a aplicar'])
  t.is(readList(ctx.modDir).signature, first.signature, 'nothing signed')
  t.is(pub.calls.length, published, 'nothing published')
  t.is(srv.byPath('/account/mod/api/ack').length, acked, 'nothing acked: the changes stay pending')

  // At a terminal the operator reads them and confirms.
  const later = await run(ctx, srv, pub.publish)
  t.is(later.error, null, later.error && later.error.message)
  t.alike(later.asked, [CONFIRM])
  t.alike(later.lines, ['bloquear ' + A + ' (ia)', 'bloquear ' + B + ' (ia)', 'aplicado: seq 2, 3 chaves bloqueadas'])
  t.alike(readList(ctx.modDir).blocked, [A, B, X].sort())
  const acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[acks.length - 1].body.changeIds, ['c1', 'c2'])
})

test('--yes applies a block with at least one human block change', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'ia' },
      { id: 'c2', op: 'block', member: A, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: first }
  }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['bloquear ' + A, 'aplicado: seq 2, 2 chaves bloqueadas'], 'a human block: no mark, not held')
  t.alike(readList(ctx.modDir).blocked, [A, X].sort())
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c1', 'c2'])
})

test('--yes applies an Excluir conta block (actor titular), marked as asked by the person', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = {
    changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'titular' }],
    published: { snapshot: first }
  }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['bloquear ' + A + ' (exclusão pedida pela pessoa)', 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.alike(readList(ctx.modDir).blocked, [A, X].sort())
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c1'])
})

test('--yes applies an AI block joined by an Excluir conta block of the same member', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = {
    changes: [
      { id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'ia' },
      { id: 'c2', op: 'block', member: A, at: '2026-10-24T10:00:02.000Z', actor: 'titular' }
    ],
    published: { snapshot: first }
  }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['bloquear ' + A + ' (exclusão pedida pela pessoa)', 'aplicado: seq 2, 2 chaves bloqueadas'], 'not held as an AI block')
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c1', 'c2'])
})

test('at a terminal an AI block is marked (ia) and applied after the confirmation', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [{ id: 'c1', op: 'block', member: A, at: '2026-10-24T10:00:01.000Z', actor: 'ia' }], published: { snapshot: first } }
  const refused = await run(ctx, srv, pub.publish, {}, ['n'])
  t.is(refused.error && refused.error.message, 'nada assinado')
  t.alike(refused.lines, ['bloquear ' + A + ' (ia)'])
  t.is(readList(ctx.modDir).signature, first.signature)

  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [CONFIRM])
  t.alike(res.lines, ['bloquear ' + A + ' (ia)', 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.alike(readList(ctx.modDir).blocked, [A, X].sort())
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c1'])
})

test('MAX_UNATTENDED_BLOCKS counts only the blocks --yes applies, not held AI blocks', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  const many = (n, actor, from) => new Array(n).fill(0).map((_, i) => ({ id: actor[0] + i, op: 'block', member: (from + i).toString(16).padStart(64, '0'), at: '2026-10-24T10:00:01.000Z', actor }))
  srv.pull = { changes: [...many(100, 'pessoa', 1), ...many(5, 'ia', 1000)], published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.is(readList(ctx.modDir).blocked.length, 101, '100 human blocks applied, the 5 AI ones held')
  t.is(srv.byPath('/account/mod/api/ack')[0].body.changeIds.length, 100)
  t.is(res.lines.filter((l) => l.endsWith(' (ia)' + HELD_NOTE)).length, 5)

  // 101 human blocks are still too many, whatever the AI queued.
  srv.pull = { changes: [...many(101, 'pessoa', 2000), ...many(5, 'ia', 1000)], published: { snapshot: readList(ctx.modDir) } }
  const over = await run(ctx, srv, pub.publish, { yes: true })
  t.is(over.error && over.error.message, 'muitos bloqueios de uma vez; rode no terminal para revisar')
})

test('an unblock of a key the operator blocked needs a second confirmation', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  // A line written before the source field existed reads as 'operacao'.
  const logFile = path.join(ctx.modDir, 'moderation.jsonl')
  const legacy = logLines(ctx.modDir).map(({ source, ...rest }) => JSON.stringify(rest) + '\n').join('')
  fs.writeFileSync(logFile, legacy, { mode: 0o600 })
  t.absent('source' in logLines(ctx.modDir)[0])
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [{ id: 'c0', op: 'block', member: A, at: '2026-10-24T10:00:00.000Z', actor: 'pessoa' }], published: { snapshot: first } }
  t.is((await run(ctx, srv, pub.publish)).error, null)
  const second = readList(ctx.modDir)

  srv.pull = {
    changes: [
      { id: 'c1', op: 'unblock', member: X, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' },
      { id: 'c2', op: 'unblock', member: A, at: '2026-10-24T10:00:02.000Z', actor: 'pessoa' },
      { id: 'c3', op: 'block', member: B, at: '2026-10-24T10:00:03.000Z', actor: 'pessoa' }
    ],
    published: { snapshot: second }
  }
  const res = await run(ctx, srv, pub.publish, {}, ['s', 'n'])
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [CONFIRM, CONFIRM_OPERATOR])
  t.alike(res.lines, [
    'desbloquear ' + X + MARK,
    'desbloquear ' + A,
    'bloquear ' + B,
    'desbloqueios aguardando revisão no terminal: 1',
    'aplicado: seq 3, 2 chaves bloqueadas'
  ])
  t.alike(readList(ctx.modDir).blocked, [B, X].sort(), 'X stays blocked, A is unblocked')
  const acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[acks.length - 1].body.changeIds.slice().sort(), ['c2', 'c3'], 'the change of X is held')

  // Refusing the first question signs nothing, whatever the second would be.
  srv.pull = { changes: [{ id: 'c1', op: 'unblock', member: X, at: '2026-10-24T10:00:01.000Z', actor: 'pessoa' }], published: { snapshot: readList(ctx.modDir) } }
  const refused = await run(ctx, srv, pub.publish, {}, ['n'])
  t.is(refused.error && refused.error.message, 'nada assinado')
  t.alike(refused.asked, [CONFIRM])
  t.is(readList(ctx.modDir).seq, 3)
})

// The panel's 'ocultar' decisions (#225): pending hides beside the changes.
const CH2 = 'varanda/blocklist/2'
const CONFIRM_HIDE_OPERATOR = 'Desocultar também as publicações ocultas pela operação? [s/N] '
const AT = '2026-10-24T10:00:01.000Z'
const ref = (author, seq) => author + ':' + seq
const hideRow = (id, post, op = 'hide') => ({ id, op, post, at: AT, actor: 'pessoa' })
const blockRow = (id, member, actor = 'pessoa') => ({ id, op: 'block', member, at: AT, actor })
const manyHides = (n, from = 1) => new Array(n).fill(0).map((_, i) => hideRow('h' + (from + i), ref(C, from + i)))
const manyBlocks = (n) => new Array(n).fill(0).map((_, i) => blockRow('b' + i, (i + 1).toString(16).padStart(64, '0')))

// A blocklist holding X (seq 1) and a hidden-posts list holding B:4 (seq 1),
// both from the operator's own commands.
function seedBoth (t, modDir) {
  const first = seedList(t, modDir, X)
  const hid = cli(['mod', 'hide', B, '4', '--new-list', '--no-publish', '--data', modDir])
  t.is(hid.status, 0, hid.stderr)
  return { first, hidden: readHidden(modDir) }
}

function snapshotOf (modDir) {
  return {
    list: fs.readFileSync(path.join(modDir, 'blocklist.json')),
    hidden: fs.existsSync(path.join(modDir, 'hidden-posts.json')) ? fs.readFileSync(path.join(modDir, 'hidden-posts.json')) : null,
    log: fs.readFileSync(path.join(modDir, 'moderation.jsonl'))
  }
}

test('a hide-only pull signs the hidden-posts list, publishes the snapshot then the list, and acks with it', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first, hidden } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const pub = publisher(true)
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [CONFIRM])
  t.alike(res.lines, ['ocultar ' + ref(A, 7), 'aplicado: seq 1, 1 chaves bloqueadas, 2 publicações ocultas (lista seq 2)'])

  const pulls = srv.byPath('/account/mod/api/pull')
  t.is(pulls[0].body.hides, true, 'the pull asks for the hides')
  t.alike(Object.keys(pulls[0].body).sort(), ['cert', 'hides', 'nonce', 'signature'])

  const list = readHidden(ctx.modDir)
  t.is(list.seq, hidden.seq + 1)
  t.alike(list.hiddenPosts, [ref(A, 7), ref(B, 4)].sort())
  t.alike(verifyHiddenList(list, ctx.association), { ok: true })
  const last = logLines(ctx.modDir).pop()
  t.alike([last.op, last.post, last.seq, last.source], ['hide', ref(A, 7), 2, 'painel'])
  t.is(readList(ctx.modDir).signature, first.signature, 'no new snapshot')
  t.alike(pub.sent, [[first.signature, undefined], [list.signature, CH2]], 'the snapshot first, then the list on channel 2')

  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds, ['h1'])
  t.is(acks[0].body.hiddenList.signature, list.signature)
  t.is(acks[0].body.snapshot.signature, first.signature)
  // pull over the two-byte body, ack over the three-key body.
  verifySignatures(t, ctx, srv)
  const fields = { origin: srv.origin, association: ctx.association, moderator: ctx.moderator, nonce: acks[0].body.nonce, op: 'ack' }
  const twoKey = canonicalBody('ack', { changeIds: acks[0].body.changeIds, snapshot: acks[0].body.snapshot })
  t.alike(verifyModRequest({ ...fields, body: twoKey }, acks[0].body.signature), { ok: false, reason: 'bad-signature' }, 'the signature binds the hidden list')

  // --json reports the hidden list's seq.
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const json = await run(ctx, srv, pub.publish, { yes: true, json: true })
  t.is(json.error, null, json.error && json.error.message)
  const out = JSON.parse(json.lines[0])
  t.is(out.hiddenSeq, 2)
  t.alike(out.changeIds, ['h1'])
})

test('an answer without hides keeps the pull and ack bytes as before', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  for (const pull of [{ changes: [blockRow('c1', A)], published: { snapshot: first } }, { changes: [blockRow('c2', C)], hides: [], published: { snapshot: null } }]) {
    srv.pull = pull
    const res = await run(ctx, srv, pub.publish)
    t.is(res.error, null, res.error && res.error.message)
    t.absent(res.lines[res.lines.length - 1].includes('ocultas'), 'the final line is unchanged')
    const acks = srv.byPath('/account/mod/api/ack')
    const body = acks[acks.length - 1].body
    t.alike(Object.keys(body).sort(), ['cert', 'changeIds', 'nonce', 'signature', 'snapshot'], 'no hiddenList')
    const fields = { origin: srv.origin, association: ctx.association, moderator: ctx.moderator, nonce: body.nonce, op: 'ack', body: canonicalBody('ack', { changeIds: body.changeIds, snapshot: body.snapshot }) }
    t.alike(verifyModRequest(fields, body.signature), { ok: true }, 'signed over the two-key body')
  }
  t.is(readHidden(ctx.modDir).seq, 1, 'the hidden list is untouched')
})

test('a hide by the AI, by the account owner, or with an unknown key signs nothing', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  const before = snapshotOf(ctx.modDir)
  const good = hideRow('h1', ref(A, 7))
  const bad = [
    { ...good, actor: 'ia' },
    { ...good, actor: 'titular' },
    { ...good, by: 'x' },
    (({ actor, ...rest }) => rest)(good),
    { ...good, op: 'block' },
    { ...good, post: A + ':07' },
    { ...good, post: A.toUpperCase() + ':7' },
    { ...good, post: A + ':0' },
    { ...good, at: 'ontem' }
  ]
  for (const h of bad) {
    srv.pull = { changes: [], hides: [h], published: { snapshot: first } }
    for (const yes of [false, true]) {
      const res = await run(ctx, srv, pub.publish, { yes })
      t.is(res.error && res.error.message, 'resposta inválida do servidor', JSON.stringify(h))
    }
  }
  // An id shared with a change, a repeated id, more hides than one list holds.
  t.is(MAX_HIDES, MAX_HIDDEN_POSTS)
  for (const pull of [
    { changes: [blockRow('h1', A)], hides: [good], published: { snapshot: first } },
    { changes: [], hides: [good, { ...good, post: ref(A, 8) }], published: { snapshot: first } },
    { changes: [], hides: manyHides(MAX_HIDES + 1), published: { snapshot: first } },
    { changes: [], hides: null, published: { snapshot: first } }
  ]) {
    srv.pull = pull
    const res = await run(ctx, srv, pub.publish)
    t.is(res.error && res.error.message, 'resposta inválida do servidor')
  }
  t.alike(snapshotOf(ctx.modDir), before, 'nothing signed or logged')
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0)
})

test('--yes signs a human block and holds a hide, an unhide and an AI block', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { hidden } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = {
    changes: [blockRow('c1', C), blockRow('c2', A, 'ia')],
    hides: [hideRow('h1', ref(A, 7)), hideRow('h2', ref(B, 4), 'unhide')],
    published: { snapshot: readList(ctx.modDir) }
  }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [])
  t.alike(res.lines, [
    'bloquear ' + C,
    'bloquear ' + A + ' (ia)' + HELD_NOTE,
    'ocultar ' + ref(A, 7),
    'desocultar ' + ref(B, 4) + ' (oculta pela operação)',
    'ocultações aguardando revisão no terminal: 1',
    'desocultações aguardando revisão no terminal: 1',
    'aplicado: seq 2, 2 chaves bloqueadas'
  ])
  const signed = readList(ctx.modDir)
  t.alike(signed.blocked, [C, X].sort(), 'the human block is signed, the AI block is not')
  t.ok(pub.sent.some(([sig, ch]) => sig === signed.signature && ch === undefined), 'the block is published')
  t.is(readHidden(ctx.modDir).signature, hidden.signature, 'the hidden list is not re-signed')
  t.is(readHidden(ctx.modDir).seq, hidden.seq)
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds, ['c1'], 'the hide, the unhide and the AI block stay pending')
  t.absent('hiddenList' in acks[0].body)

  // --json counts the held hide and unhide with the held AI block.
  srv.pull = { changes: [blockRow('c2', A, 'ia')], hides: [hideRow('h1', ref(A, 7)), hideRow('h2', ref(B, 4), 'unhide')], published: { snapshot: signed } }
  const json = await run(ctx, srv, pub.publish, { yes: true, json: true })
  t.is(json.error, null, json.error && json.error.message)
  const out = JSON.parse(json.lines[0])
  t.is(out.outcome, 'nada')
  t.is(out.held, 3)
  t.absent('hiddenSeq' in out)
  t.is(srv.byPath('/account/mod/api/ack').length, 1)
  t.is(readHidden(ctx.modDir).signature, hidden.signature)
})

test('--yes holds 101 net hides with no error and still signs the blocks; held hides do not use the block cap', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first, hidden } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [blockRow('c1', A)], hides: manyHides(101), published: { snapshot: first } }
  const over = await run(ctx, srv, pub.publish, { yes: true })
  t.is(over.error, null, over.error && over.error.message)
  t.alike(over.lines.slice(-2), ['ocultações aguardando revisão no terminal: 101', 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.is(readHidden(ctx.modDir).signature, hidden.signature, 'no hide signed')
  t.alike(readList(ctx.modDir).blocked, [A, X].sort(), 'the block is signed')
  let acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[0].body.changeIds, ['c1'], 'the hides stay pending')
  t.absent('hiddenList' in acks[0].body)

  // 100 human blocks pass beside 100 held hides.
  srv.pull = { changes: manyBlocks(100), hides: manyHides(100), published: { snapshot: readList(ctx.modDir) } }
  const cap = await run(ctx, srv, pub.publish, { yes: true })
  t.is(cap.error, null, cap.error && cap.error.message)
  t.is(readList(ctx.modDir).blocked.length, 102)
  t.is(readHidden(ctx.modDir).signature, hidden.signature, 'still no hide signed')
  acks = srv.byPath('/account/mod/api/ack')
  t.is(acks[1].body.changeIds.length, 100)
  t.absent('hiddenList' in acks[1].body)
})

test('at a terminal 101 net hides are signed after the confirmation', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: manyHides(101), published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [CONFIRM])
  t.is(readHidden(ctx.modDir).hiddenPosts.length, 102)
  t.is(srv.byPath('/account/mod/api/ack')[0].body.changeIds.length, 101)
})

test('an unhide of a post the operator hid is marked and needs a second confirmation', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(C, 1))], published: { snapshot: first } }
  t.is((await run(ctx, srv, pub.publish)).error, null)

  srv.pull = { changes: [], hides: [hideRow('h2', ref(B, 4), 'unhide'), hideRow('h3', ref(C, 1), 'unhide')], published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish, {}, ['s', 'n'])
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [CONFIRM, CONFIRM_HIDE_OPERATOR])
  t.alike(res.lines, [
    'desocultar ' + ref(B, 4) + ' (oculta pela operação)',
    'desocultar ' + ref(C, 1),
    'desocultações aguardando revisão no terminal: 1',
    'aplicado: seq 1, 1 chaves bloqueadas, 1 publicações ocultas (lista seq 3)'
  ])
  t.alike(readHidden(ctx.modDir).hiddenPosts, [ref(B, 4)], 'the operator hide stays')
  const acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[acks.length - 1].body.changeIds, ['h3'], 'the unhide of B:4 is held')

  // Accepted, the operator hide goes too.
  srv.pull = { changes: [], hides: [hideRow('h2', ref(B, 4), 'unhide')], published: { snapshot: first } }
  const both = await run(ctx, srv, pub.publish, {}, ['s', 's'])
  t.is(both.error, null, both.error && both.error.message)
  t.alike(both.asked, [CONFIRM, CONFIRM_HIDE_OPERATOR])
  t.alike(readHidden(ctx.modDir).hiddenPosts, [])
})

test('a dir with no hidden-posts list refuses hides without --new-list and starts one with it, keeping the blocklist', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const before = snapshotOf(ctx.modDir)
  const refused = await run(ctx, srv, pub.publish)
  t.ok(refused.error && refused.error.message.startsWith('este diretório não tem lista de publicações ocultas'), refused.error && refused.error.message)
  t.alike(snapshotOf(ctx.modDir), before, 'nothing signed')
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'nothing acked')

  const res = await run(ctx, srv, pub.publish, { newList: true })
  t.is(res.error, null, res.error && res.error.message)
  const list = readHidden(ctx.modDir)
  t.is(list.seq, 1)
  t.alike(list.hiddenPosts, [ref(A, 7)])
  t.is(readList(ctx.modDir).signature, first.signature, 'the blocklist is kept')
  t.alike(pub.sent, [[first.signature, undefined], [list.signature, CH2]])
  t.is(srv.byPath('/account/mod/api/ack')[0].body.hiddenList.signature, list.signature)
})

test('--yes with no hidden-posts list holds every post, a net-zero pair included, and still signs a human block', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [blockRow('c1', A)], hides: [hideRow('h1', ref(C, 1)), hideRow('h2', ref(A, 7)), hideRow('h3', ref(A, 7), 'unhide')], published: { snapshot: first } }

  // No hidden-posts list and no --new-list: a terminal stops, signing nothing.
  const before = snapshotOf(ctx.modDir)
  const terminal = await run(ctx, srv, pub.publish)
  t.ok(terminal.error && terminal.error.message.startsWith('este diretório não tem lista de publicações ocultas'))
  t.alike(snapshotOf(ctx.modDir), before)
  t.is(srv.byPath('/account/mod/api/ack').length, 0)

  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['bloquear ' + A, 'ocultar ' + ref(C, 1), 'não estava oculta ' + ref(A, 7), 'ocultações aguardando revisão no terminal: 2', 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.is(readHidden(ctx.modDir), null)
  t.alike(pub.sent, [[readList(ctx.modDir).signature, undefined]])
  const acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[0].body.changeIds, ['c1'], 'every hide row stays pending')
  t.absent('hiddenList' in acks[0].body)

  // --new-list does not let --yes start a hidden-posts list, not even for a
  // row that changes nothing: a first list only comes from a terminal.
  srv.pull = { changes: [], hides: [hideRow('h4', ref(B, 2), 'unhide')], published: { snapshot: readList(ctx.modDir) } }
  const fresh = await run(ctx, srv, pub.publish, { yes: true, newList: true })
  t.is(fresh.error, null, fresh.error && fresh.error.message)
  t.alike(fresh.lines, ['não estava oculta ' + ref(B, 2), 'ocultações aguardando revisão no terminal: 1', 'nada a aplicar'])
  t.is(readHidden(ctx.modDir), null, 'no hidden-posts list started')
  t.is(srv.byPath('/account/mod/api/ack').length, 1, 'nothing more acked')
})

test('--new-list with both lists is refused before the pull; with a blocklist and only blocks pending it is unused', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [blockRow('c1', A)], hides: [], published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish, { newList: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['bloquear ' + A, 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.is(readHidden(ctx.modDir), null, 'no hidden-posts list started')
  t.is(srv.byPath('/account/mod/api/ack').length, 1)

  t.is(cli(['mod', 'hide', B, '4', '--new-list', '--no-publish', '--data', ctx.modDir]).status, 0)
  const requests = srv.requests.length
  const both = await run(ctx, srv, pub.publish, { newList: true })
  t.is(both.error && both.error.message, 'este diretório já tem uma lista')
  t.is(srv.requests.length, requests, 'refused before any request')
})

test('a dir with no list at all needs --new-list for a hide, then signs both first lists', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: null } }
  const refused = await run(ctx, srv, pub.publish)
  t.ok(refused.error && refused.error.message.startsWith('este diretório não tem lista anterior'), refused.error && refused.error.message)
  t.absent(fs.existsSync(path.join(ctx.modDir, 'hidden-posts.json')), 'nothing written')
  t.absent(fs.existsSync(path.join(ctx.modDir, 'blocklist.json')))
  const yes = await run(ctx, srv, pub.publish, { yes: true })
  t.is(yes.error, null, yes.error && yes.error.message)
  t.alike(yes.lines, ['ocultar ' + ref(A, 7), 'ocultações aguardando revisão no terminal: 1', 'nada a aplicar'])
  t.is(srv.byPath('/account/mod/api/ack').length, 0)

  const res = await run(ctx, srv, pub.publish, { newList: true })
  t.is(res.error, null, res.error && res.error.message)
  t.is(readList(ctx.modDir).seq, 1)
  t.alike(readHidden(ctx.modDir).hiddenPosts, [ref(A, 7)])
  t.alike(res.lines, ['ocultar ' + ref(A, 7), 'aplicado: seq 1, 0 chaves bloqueadas, 1 publicações ocultas (lista seq 1)'])
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['h1'])
})

test('a full hidden-posts list fails before any write; --yes holds the hide and signs the block', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const kp = loadKeyPairFile(path.join(ctx.modDir, 'moderator.json'))
  const cert = JSON.parse(fs.readFileSync(path.join(ctx.modDir, 'moderator-cert.json'), 'utf8'))
  const refs = new Array(MAX_HIDDEN_POSTS).fill(0).map((_, i) => ref(B, i + 1))
  const full = createHiddenList({ seq: 1, hiddenPosts: refs }, kp, cert)
  fs.writeFileSync(path.join(ctx.modDir, 'hidden-posts.json'), JSON.stringify({ v: 1, list: full }), { mode: 0o600 })
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [blockRow('c1', A)], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const before = snapshotOf(ctx.modDir)
  const terminal = await run(ctx, srv, pub.publish)
  t.is(terminal.error && terminal.error.message, 'lista cheia (máximo ' + MAX_HIDDEN_POSTS + ')')
  t.alike(snapshotOf(ctx.modDir), before, 'nothing written')
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0)

  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines.slice(-2), ['ocultações aguardando revisão no terminal: 1', 'aplicado: seq 2, 2 chaves bloqueadas'])
  t.is(readHidden(ctx.modDir).signature, full.signature)
  t.alike(srv.byPath('/account/mod/api/ack')[0].body.changeIds, ['c1'])
})

test('a failed channel 2 publish sends no ack; the next run acks the same list', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  let hiddenDelivered = false
  const pub = publisher((protocol) => protocol === undefined || hiddenDelivered)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const failed = await run(ctx, srv, pub.publish)
  t.ok(failed.error, 'the run fails')
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'no ack')
  const list = readHidden(ctx.modDir)
  t.is(list.seq, 2)

  hiddenDelivered = true
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.asked, [], 'nothing left to confirm')
  t.alike(res.lines, ['já estava oculta ' + ref(A, 7), 'aplicado: seq 1, 1 chaves bloqueadas, 2 publicações ocultas (lista seq 2)'])
  t.is(readHidden(ctx.modDir).signature, list.signature, 'no seq bump')
  t.alike(pub.sent.slice(2), [[first.signature, undefined], [list.signature, CH2]])
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.is(acks[0].body.hiddenList.signature, list.signature)
})

test('under --yes a hide and its compensating unhide sign no edit and ack both ids', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first, hidden } = seedBoth(t, ctx.modDir)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7)), hideRow('h2', ref(A, 7), 'unhide')], published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  t.alike(res.lines, ['não estava oculta ' + ref(A, 7), 'aplicado: seq 1, 1 chaves bloqueadas, 1 publicações ocultas (lista seq 1)'])
  t.is(readHidden(ctx.modDir).signature, hidden.signature, 'no new list')
  const acks = srv.byPath('/account/mod/api/ack')
  t.alike(acks[0].body.changeIds, ['h1', 'h2'])
  t.is(acks[0].body.hiddenList.signature, hidden.signature)
})

test('after a rotation the old moderator hidden-posts list is re-signed before the ack', async (t) => {
  await testnet(t)
  const old = setup(t)
  const { first } = seedBoth(t, old.modDir)
  const ctx = addModerator(t, old, 'mod2')
  for (const f of ['blocklist.json', 'hidden-posts.json']) fs.copyFileSync(path.join(old.modDir, f), path.join(ctx.modDir, f))
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(B, 4))], published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  const list = readHidden(ctx.modDir)
  const snapshot = readList(ctx.modDir)
  t.is(list.moderator, ctx.moderator)
  t.is(list.seq, 2)
  t.alike(list.hiddenPosts, [ref(B, 4)])
  t.is(snapshot.moderator, ctx.moderator, 'the snapshot is re-signed with it')
  t.alike(res.lines, ['já estava oculta ' + ref(B, 4), 'confirmado: seq 2, 1 publicações ocultas (lista seq 2)'])
  t.alike(pub.sent, [[snapshot.signature, undefined], [list.signature, CH2]])
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.is(acks[0].body.hiddenList.moderator, ctx.moderator)
  t.is(acks[0].body.snapshot.signature, snapshot.signature)
  verifySignatures(t, ctx, srv)
})

test('a renewed certificate of the same key re-signs both stored lists before acking a hide that needs no edit', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const { first, hidden } = seedBoth(t, ctx.modDir)
  const oldCert = JSON.parse(fs.readFileSync(path.join(ctx.modDir, 'moderator-cert.json'), 'utf8'))
  const renewed = assoc.issueModeratorCertificate(ctx.assocDir, { moderator: ctx.moderator })
  t.ok(Date.parse(renewed.date) > Date.parse(oldCert.date), 'the renewal is newer')
  fs.writeFileSync(path.join(ctx.modDir, 'moderator-cert.json'), JSON.stringify(renewed), { mode: 0o600 })
  t.is(first.moderatorDate, oldCert.date)
  t.is(hidden.moderatorDate, oldCert.date)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(B, 4))], published: { snapshot: first } }
  const res = await run(ctx, srv, pub.publish, { yes: true })
  t.is(res.error, null, res.error && res.error.message)
  const list = readHidden(ctx.modDir)
  const snapshot = readList(ctx.modDir)
  t.is(list.moderatorDate, renewed.date, 'the hidden-posts list is re-signed under the renewal')
  t.is(snapshot.moderatorDate, renewed.date, 'the blocklist is re-signed under the renewal')
  t.alike(list.hiddenPosts, hidden.hiddenPosts, 'same posts')
  t.alike(snapshot.blocked, first.blocked, 'same keys')
  t.is(list.seq, hidden.seq + 1)
  t.is(snapshot.seq, first.seq + 1)
  t.alike(pub.sent, [[snapshot.signature, undefined], [list.signature, CH2]])
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.alike(acks[0].body.changeIds, ['h1'])
  t.is(acks[0].body.snapshot.signature, snapshot.signature)
  t.is(acks[0].body.hiddenList.signature, list.signature)
})

test('at a terminal a hide with no hidden-posts list fails before the question', async (t) => {
  await testnet(t)
  const ctx = setup(t)
  const first = seedList(t, ctx.modDir, X)
  const srv = await fakeServer(t)
  const pub = publisher(true)
  srv.pull = { changes: [blockRow('c1', A)], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const before = snapshotOf(ctx.modDir)
  const res = await run(ctx, srv, pub.publish)
  t.ok(res.error && res.error.message.startsWith('este diretório não tem lista de publicações ocultas'), res.error && res.error.message)
  t.alike(res.asked, [], 'never asked')
  t.alike(snapshotOf(ctx.modDir), before, 'nothing signed')
  t.is(pub.calls.length, 0)
  t.is(srv.byPath('/account/mod/api/ack').length, 0, 'nothing acked')
})

test('after a rotation whose publish failed, the next run publishes the stored re-signed lists before the ack', async (t) => {
  await testnet(t)
  const old = setup(t)
  const { first } = seedBoth(t, old.modDir)
  const ctx = addModerator(t, old, 'mod2')
  for (const f of ['blocklist.json', 'hidden-posts.json']) fs.copyFileSync(path.join(old.modDir, f), path.join(ctx.modDir, f))
  const srv = await fakeServer(t)
  let delivered = false
  const pub = publisher(() => delivered)
  srv.pull = { changes: [], hides: [hideRow('h1', ref(A, 7))], published: { snapshot: first } }
  const failed = await run(ctx, srv, pub.publish)
  t.ok(failed.error, 'the publish failed')
  t.is(srv.byPath('/account/mod/api/ack').length, 0)
  const snapshot = readList(ctx.modDir)
  const list = readHidden(ctx.modDir)
  t.is(snapshot.moderator, ctx.moderator, 'the blocklist was re-signed on disk')
  t.is(list.moderator, ctx.moderator)
  t.alike(list.hiddenPosts, [ref(A, 7), ref(B, 4)].sort())

  // The retry signs nothing new (applyHidden is not called again) and sends
  // what is stored: the re-signed blocklist, then the list.
  delivered = true
  pub.sent.length = 0
  const res = await run(ctx, srv, pub.publish)
  t.is(res.error, null, res.error && res.error.message)
  t.is(readList(ctx.modDir).signature, snapshot.signature, 'no new snapshot')
  t.is(readHidden(ctx.modDir).signature, list.signature, 'no new list')
  t.alike(pub.sent, [[snapshot.signature, undefined], [list.signature, CH2]])
  const acks = srv.byPath('/account/mod/api/ack')
  t.is(acks.length, 1)
  t.is(acks[0].body.snapshot.signature, snapshot.signature)
  t.is(acks[0].body.hiddenList.signature, list.signature)
  t.alike(acks[0].body.changeIds, ['h1'])
})

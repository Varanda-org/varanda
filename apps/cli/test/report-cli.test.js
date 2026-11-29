'use strict'

// `varanda report` end to end on loopback only: the real CLI process, a core
// identity made with `id create`, and the account service with a moderation
// store behind a small counting proxy. No DHT and no public network; the
// moderator's Google is a fake on 127.0.0.1.

const test = require('brittle')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { spawn } = require('node:child_process')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { createIssuerCert } = require('@varanda/core/lib/cert')
const { createGoogle } = require('../lib/account/google')
const { openAccountStore } = require('../lib/account/store')
const { openModerationStore } = require('../lib/account/moderation-store')
const { createAccountServer } = require('../lib/account/server')
const { SESSION_COOKIE, LOGIN_COOKIE } = require('../lib/account/mod-routes')
const { tmpDir } = require('./helpers/net')

const BIN = path.join(__dirname, '../bin/varanda.js')
const ORIGIN = 'https://varanda.test'
const CLIENT_ID = 'client-123.apps.googleusercontent.com'
const SUB_B = '2222222222222222222222'
const SUB_C = '3333333333333333333333'
const SUB_D = '4444444444444444444444'
const EMAIL_MOD = 'moderadora@example.test'
const EMAIL_D = 'dora@example.test'
const HEX128 = /[0-9a-f]{128}/i
const LINK_MESSAGE = 'uma identidade da CLI ainda não pode se vincular, denuncie pelo app'

function b64url (obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

function json (res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function listen (t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => new Promise((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  }), { force: true })
  return 'http://127.0.0.1:' + server.address().port
}

async function fakeGoogle (t) {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      const idToken = b64url({ alg: 'RS256', typ: 'JWT' }) + '.' + b64url({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: SUB_C, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.c2ln'
      if (pathname === '/token') return json(res, 200, { access_token: 'ya29.teste', token_type: 'Bearer', expires_in: 3599, id_token: idToken })
      if (pathname === '/userinfo') return json(res, 200, { sub: SUB_C, email: EMAIL_MOD, email_verified: true })
      res.writeHead(404).end()
    })
  })
  const base = await listen(t, server)
  return { authUrl: base + '/auth', tokenUrl: base + '/token', userinfoUrl: base + '/userinfo' }
}

// Every request the CLI makes, with its parsed body, then forwarded as is.
async function countingProxy (t, target) {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks)
      let body = null
      try { body = JSON.parse(raw.toString()) } catch {}
      seen.push({ method: req.method, path: req.url, body, headers: req.headers })
      const headers = {}
      for (const k of ['accept', 'content-type', 'x-varanda-client', 'origin']) {
        if (req.headers[k] !== undefined) headers[k] = req.headers[k]
      }
      try {
        const r = await fetch(target + req.url, { method: req.method, headers, body: req.method === 'POST' ? raw : undefined, redirect: 'manual' })
        const answer = Buffer.from(await r.arrayBuffer())
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Content-Length': answer.length })
        res.end(answer)
      } catch {
        res.destroy()
      }
    })
  })
  return { base: await listen(t, server), seen }
}

function keys () {
  const kp = crypto.keyPair()
  return { kp, hex: b4a.toString(kp.publicKey, 'hex') }
}

// The phone-link helper cannot link a core diary, so the row is written
// straight into the account store (as account-mod.test.js linkDirect).
async function linkDirect (accounts, iss, hex, username, sub, email) {
  const row = accounts.start({ member: hex, username })
  accounts.reserve(row.id)
  accounts.putGoogle(row.id, { sub, email })
  await accounts.finish(row.id, { signature: 'a'.repeat(128) }, iss.keyPair, iss.cert, iss.association)
}

// The CLI as a child process; async, so the in-process service keeps serving.
function cli (args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function lastJson (stdout) {
  const lines = stdout.trim().split('\n')
  return JSON.parse(lines[lines.length - 1])
}

function noSignature (t, r, name) {
  t.absent(HEX128.test(r.stdout) || HEX128.test(r.stderr), name + ': no signature in stdout or stderr')
}

// A CLI identity under the association; -> { data, key }.
async function cliIdentity (t, association) {
  const data = path.join(tmpDir(t, 'varanda-report-cli-'), 'member')
  const env = { VARANDA_ASSOCIATION: association }
  const created = await cli(['id', 'create', '--data', data], env)
  t.is(created.status, 0, created.stderr)
  const shown = await cli(['id', 'show', '--data', data, '--json'], env)
  t.is(shown.status, 0, shown.stderr)
  return { data, key: lastJson(shown.stdout).publicKey }
}

async function setup (t) {
  const root = tmpDir(t, 'varanda-report-svc-')
  const dir = path.join(root, 'account')
  const assoc = crypto.keyPair()
  const ikp = crypto.keyPair()
  const cert = createIssuerCert({ issuer: b4a.toString(ikp.publicKey, 'hex') }, assoc)
  const iss = { keyPair: ikp, cert, association: cert.association }
  const endpoints = await fakeGoogle(t)
  const accounts = openAccountStore(dir)
  const moderation = openModerationStore(dir, { association: iss.association })
  const bia = keys()
  const carol = keys()
  await linkDirect(accounts, iss, bia.hex, 'bia', SUB_B, 'bia@example.test')
  await linkDirect(accounts, iss, carol.hex, 'carol', SUB_C, EMAIL_MOD)
  const panelDir = path.join(root, 'panel')
  fs.mkdirSync(panelDir)
  const mk = (uri) => createGoogle({ clientId: CLIENT_ID, clientSecret: 'segredo', redirectUri: ORIGIN + uri, endpoints })
  const server = createAccountServer({
    association: iss.association,
    origin: ORIGIN,
    google: mk('/account/callback'),
    store: accounts,
    issuer: null,
    log: () => {},
    moderation,
    googleMod: mk('/account/mod/callback'),
    modEmails: [EMAIL_MOD],
    panelDir
  })
  const listener = await server.listen({ host: '127.0.0.1', port: 0 })
  t.teardown(() => listener.close(), { force: true })
  const service = 'http://127.0.0.1:' + listener.port
  const proxy = await countingProxy(t, service)

  async function api (method, pathname, { cookie } = {}) {
    const init = { method, redirect: 'manual', headers: {} }
    if (cookie) init.headers.cookie = cookie
    const res = await fetch(service + pathname, init)
    const text = await res.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, body: parsed, text }
  }

  const env = { VARANDA_ASSOCIATION: iss.association, VARANDA_ACCOUNT_ORIGIN: proxy.base }
  return { iss, accounts, moderation, bia, carol, api, proxy, env }
}

function cookieValue (res, name) {
  for (const line of res.headers.getSetCookie()) {
    const m = new RegExp('^' + name + '=([^;]*);').exec(line)
    if (m) return m[1]
  }
  return null
}

async function signIn (s) {
  const login = await s.api('GET', '/account/mod/login')
  const state = new URL(login.headers.get('location')).searchParams.get('state')
  const cb = await s.api('GET', '/account/mod/callback?state=' + state + '&code=codigo-1', { cookie: LOGIN_COOKIE + '=' + cookieValue(login, LOGIN_COOKIE) })
  return SESSION_COOKIE + '=' + cookieValue(cb, SESSION_COOKIE)
}

function openRows (s) {
  return s.moderation.list({ status: 'aberta', limit: 50 }).reports
}

test('report cli: a linked core identity reports a post, a repeat is a duplicate, and an account report has no seq', async (t) => {
  const s = await setup(t)
  const me = await cliIdentity(t, s.iss.association)
  await linkDirect(s.accounts, s.iss, me.key, 'dora', SUB_D, EMAIL_D)
  const K = s.bia.hex

  const first = await cli(['report', 'assedio', '--to', K + ':3', '--text', 'x', '--json', '--data', me.data], s.env)
  t.is(first.status, 0, first.stderr)
  const answer = lastJson(first.stdout)
  t.is(typeof answer.id, 'string')
  t.is(answer.duplicate, false)
  t.alike(Object.keys(answer).sort(), ['duplicate', 'id'])
  noSignature(t, first, 'first')

  t.alike(s.proxy.seen.map((r) => r.method + ' ' + r.path), ['POST /account/report/start', 'POST /account/report'])
  const sent = s.proxy.seen[1]
  t.alike(Object.keys(sent.body).sort(), ['member', 'nonce', 'quote', 'reason', 'seq', 'signature', 'signer', 'target', 'text'], 'exactly the spec body')
  t.is(sent.body.member, me.key)
  t.is(sent.headers['x-varanda-client'], 'app')
  t.is(sent.headers.origin, undefined, 'no Origin header')
  t.absent(first.stdout.includes(sent.body.nonce) || first.stderr.includes(sent.body.nonce), 'no nonce printed')
  t.absent(first.stdout.includes(sent.body.signer), 'no signer printed')

  let rows = openRows(s)
  t.is(rows.length, 1)
  t.is(rows[0].id, answer.id)
  t.is(rows[0].reporter, me.key, 'the reporter is the own diary key')
  t.is(rows[0].target, K)
  t.is(rows[0].seq, 3)
  t.is(rows[0].reason, 'assedio')
  t.is(rows[0].text, 'x')

  const cookie = await signIn(s)
  const list = await s.api('GET', '/account/mod/api/reports?estado=aberta', { cookie })
  t.is(list.status, 200, list.text)
  const shown = list.body.reports.find((r) => r.id === answer.id)
  t.alike(shown.reporter, { member: me.key, username: 'dora' }, 'the panel shows the @name')
  t.absent(list.text.includes(EMAIL_D), 'no e-mail in the panel')

  const again = await cli(['report', 'assedio', '--to', K + ':3', '--text', 'x', '--json', '--data', me.data], s.env)
  t.is(again.status, 0, again.stderr)
  t.alike(lastJson(again.stdout), { id: answer.id, duplicate: true })
  noSignature(t, again, 'repeat')
  rows = openRows(s)
  t.is(rows.length, 1, 'still one row')

  const plain = await cli(['report', 'assedio', '--to', K + ':3', '--text', 'x', '--data', me.data], s.env)
  t.is(plain.status, 0, plain.stderr)
  t.is(plain.stdout, 'denúncia já registrada (em aberto)\n')

  const K2 = keys().hex
  const account = await cli(['report', 'spam', '--member', K2, '--data', me.data], s.env)
  t.is(account.status, 0, account.stderr)
  t.is(account.stdout, 'denúncia enviada\n')
  noSignature(t, account, 'account')
  const accountRow = openRows(s).find((r) => r.target === K2)
  t.ok(accountRow, 'the account report is stored')
  t.is(accountRow.seq, null)
  t.is(accountRow.reason, 'spam')
  t.is(accountRow.reporter, me.key)
  t.is(s.proxy.seen[s.proxy.seen.length - 1].body.seq, null, 'seq null in the body')
})

test('report cli: an unlinked identity stops after start, before any signature', async (t) => {
  const s = await setup(t)
  const me = await cliIdentity(t, s.iss.association)
  const r = await cli(['report', 'spam', '--member', s.bia.hex, '--data', me.data], s.env)
  t.is(r.status, 1, r.stderr)
  t.ok(r.stderr.includes(LINK_MESSAGE), r.stderr)
  t.absent(r.stderr.includes('resultado incerto'), 'plain, not uncertain')
  noSignature(t, r, 'unlinked')
  t.alike(s.proxy.seen.map((x) => x.path), ['/account/report/start'], 'only start was asked')
  t.is(openRows(s).length, 0)
})

test('report cli: usage errors exit 2 without a request', async (t) => {
  const s = await setup(t)
  const me = await cliIdentity(t, s.iss.association)
  await linkDirect(s.accounts, s.iss, me.key, 'dora', SUB_D, EMAIL_D)
  const K = s.bia.hex
  const d = ['--data', me.data]
  const noOrigin = { VARANDA_ASSOCIATION: s.iss.association }
  const cases = [
    ['own key as --member', ['report', 'spam', '--member', me.key, ...d], s.env],
    ['own key in --to', ['report', 'spam', '--to', me.key + ':1', ...d], s.env],
    ['missing motivo', ['report', '--member', K, ...d], s.env],
    ['unknown motivo', ['report', 'chato', '--member', K, ...d], s.env],
    ['extra positional', ['report', 'spam', 'mais', '--member', K, ...d], s.env],
    ['both --to and --member', ['report', 'spam', '--to', K + ':1', '--member', K, ...d], s.env],
    ['neither --to nor --member', ['report', 'spam', ...d], s.env],
    ['text of 281 code points', ['report', 'spam', '--member', K, '--text', '\u{1F600}'.repeat(281), ...d], s.env],
    ['missing origin', ['report', 'spam', '--member', K, ...d], noOrigin],
    ['non-loopback http origin', ['report', 'spam', '--member', K, ...d], { ...noOrigin, VARANDA_ACCOUNT_ORIGIN: 'http://varanda.test' }],
    ['seq over the log bound', ['report', 'spam', '--to', K + ':100000', ...d], s.env],
    ['text with U+0007', ['report', 'spam', '--member', K, '--text', 'oi\u0007', ...d], s.env],
    ['text with a newline', ['report', 'spam', '--member', K, '--text', 'oi\ntchau', ...d], s.env]
  ]
  for (const [name, args, env] of cases) {
    const r = await cli(args, env)
    t.is(r.status, 2, name + ': ' + r.stderr)
    noSignature(t, r, name)
  }
  t.alike(s.proxy.seen, [], 'no request for any usage error')
  const max = await cli(['report', 'spam', '--member', K, '--text', '\u{1F600}'.repeat(280), '--json', ...d], s.env)
  t.is(max.status, 0, '280 code points are fine: ' + max.stderr)
})

test('report cli: a lost answer after the signature is uncertain and never resent', async (t) => {
  const assoc = crypto.keyPair()
  const ikp = crypto.keyPair()
  const association = createIssuerCert({ issuer: b4a.toString(ikp.publicKey, 'hex') }, assoc).association
  const me = await cliIdentity(t, association)
  let reports = 0
  const stub = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/account/report/start') return json(res, 200, { nonce: 'n'.repeat(43) })
      if (req.method === 'POST' && req.url === '/account/report') {
        reports++
        return req.socket.destroy()
      }
      res.writeHead(404).end()
    })
  })
  const base = await listen(t, stub)
  const r = await cli(['report', 'ilegal', '--to', keys().hex + ':2', '--data', me.data], { VARANDA_ASSOCIATION: association, VARANDA_ACCOUNT_ORIGIN: base })
  t.is(r.status, 1, r.stderr)
  t.ok(r.stderr.includes('resultado incerto'), r.stderr)
  noSignature(t, r, 'uncertain')
  t.is(reports, 1, 'exactly one POST to /account/report')
})

// A stand-in service: start answers `start` (a valid nonce by default) and
// /account/report answers `answer` = { status, body (object), raw (string),
// headers }; every request is counted by path.
async function stubService (t) {
  const s = {
    start: { status: 200, body: { nonce: 'n'.repeat(43) } },
    answer: null,
    seen: []
  }
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      s.seen.push(req.method + ' ' + req.url)
      const a = req.method === 'POST' && req.url === '/account/report/start'
        ? s.start
        : req.method === 'POST' && req.url === '/account/report' ? s.answer : null
      if (a === null) return res.writeHead(404).end()
      if (a.destroy) return req.socket.destroy()
      const body = a.raw !== undefined ? a.raw : a.body === undefined ? '' : JSON.stringify(a.body)
      res.writeHead(a.status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...a.headers })
      res.end(body)
    })
  })
  s.base = await listen(t, server)
  return s
}

async function stubIdentity (t) {
  const assoc = crypto.keyPair()
  const ikp = crypto.keyPair()
  const association = createIssuerCert({ issuer: b4a.toString(ikp.publicKey, 'hex') }, assoc).association
  const me = await cliIdentity(t, association)
  return { me, association }
}

function reportsSeen (stub) {
  return stub.seen.filter((x) => x === 'POST /account/report').length
}

test('report cli: definite and uncertain answers after the signature, each sent once', async (t) => {
  const { me, association } = await stubIdentity(t)
  const stub = await stubService(t)
  const env = { VARANDA_ASSOCIATION: association, VARANDA_ACCOUNT_ORIGIN: stub.base }
  const OFF = 'serviço indisponível'
  const cases = [
    ['503 limite', { status: 503, body: { error: 'limite' } }, 'limite atingido', false],
    ['429 limite-denuncias', { status: 429, body: { error: 'limite-denuncias' } }, 'limite diário de denúncias atingido', false],
    ['400 pedido-invalido', { status: 400, body: { error: 'pedido-invalido' } }, 'pedido inválido', false],
    ['503 indisponivel', { status: 503, body: { error: 'indisponivel' } }, OFF, true],
    ['500 empty body', { status: 500, raw: '' }, OFF, true],
    ['404 nao-encontrado', { status: 404, body: { error: 'nao-encontrado' } }, OFF, true],
    ['302 with limite', { status: 302, body: { error: 'limite' }, headers: { Location: stub.base + '/elsewhere' } }, OFF, true],
    ['202', { status: 202, body: { id: 'x', duplicate: false } }, OFF, true],
    ['200 []', { status: 200, body: [] }, OFF, true],
    ['200 uncertain', { status: 200, body: { uncertain: true } }, OFF, true],
    ['200 {}', { status: 200, body: {} }, OFF, true],
    ['200 with an error', { status: 200, body: { error: 'limite' } }, OFF, true],
    ['200 over 1 MiB', { status: 200, raw: JSON.stringify({ id: 'x', duplicate: false, pad: 'p'.repeat(1024 * 1024) }) }, OFF, true],
    ['421', { status: 421, body: { error: 'pedido-invalido' } }, 'pedido inválido', false],
    ['socket destroyed', { destroy: true }, OFF, true]
  ]
  for (const [name, a, text, uncertain] of cases) {
    stub.answer = a
    stub.seen.length = 0
    const r = await cli(['report', 'spam', '--member', keys().hex, '--data', me.data], env)
    t.is(r.status, 1, name + ': ' + r.stderr)
    t.ok(r.stderr.includes(text), name + ': ' + r.stderr)
    t.is(r.stderr.includes('resultado incerto'), uncertain, name + (uncertain ? ': uncertain' : ': definite'))
    t.is(reportsSeen(stub), 1, name + ': one POST, never resent')
    t.absent(stub.seen.includes('POST /elsewhere'), name + ': no redirect followed')
    noSignature(t, r, name)
  }
})

test('report cli: a 421 without a definite token is uncertain and sent once', async (t) => {
  const { me, association } = await stubIdentity(t)
  const stub = await stubService(t)
  stub.answer = { status: 421, raw: '' }
  const r = await cli(['report', 'spam', '--member', keys().hex, '--data', me.data], { VARANDA_ASSOCIATION: association, VARANDA_ACCOUNT_ORIGIN: stub.base })
  t.is(r.status, 1, r.stderr)
  t.ok(r.stderr.includes('resultado incerto'), r.stderr)
  t.is(reportsSeen(stub), 1, 'exactly one POST to /account/report')
})

test('report cli: a 307 is not followed to another host', async (t) => {
  const { me, association } = await stubIdentity(t)
  let elsewhere = 0
  const other = http.createServer((req, res) => {
    elsewhere++
    req.resume()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'x', duplicate: false }))
  })
  const otherBase = await listen(t, other)
  const stub = await stubService(t)
  stub.answer = { status: 307, raw: '', headers: { Location: otherBase + '/account/report' } }
  const r = await cli(['report', 'outro', '--to', keys().hex + ':5', '--data', me.data], { VARANDA_ASSOCIATION: association, VARANDA_ACCOUNT_ORIGIN: stub.base })
  t.is(r.status, 1, r.stderr)
  t.ok(r.stderr.includes('resultado incerto'), r.stderr)
  t.is(reportsSeen(stub), 1, 'exactly one POST')
  t.is(elsewhere, 0, 'the second host saw nothing')
  noSignature(t, r, '307')
})

test('report cli: a malformed nonce from start is a plain service error, before any signature', async (t) => {
  const { me, association } = await stubIdentity(t)
  const stub = await stubService(t)
  const env = { VARANDA_ASSOCIATION: association, VARANDA_ACCOUNT_ORIGIN: stub.base }
  for (const nonce of ['curto', 'n'.repeat(42), 'n'.repeat(129), 'n'.repeat(42) + '=', 7]) {
    stub.start = { status: 200, body: { nonce } }
    stub.answer = { status: 200, body: { id: 'x', duplicate: false } }
    stub.seen.length = 0
    const r = await cli(['report', 'spam', '--member', keys().hex, '--data', me.data], env)
    t.is(r.status, 1, JSON.stringify(nonce) + ': ' + r.stderr)
    t.ok(r.stderr.includes('serviço indisponível'), r.stderr)
    t.absent(r.stderr.includes('resultado incerto'), 'plain, nothing signed yet')
    t.is(reportsSeen(stub), 0, 'no report sent')
  }
})

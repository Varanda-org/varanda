'use strict'

// The seeder index reads (testimonial.pending, scrap.write, garden.help) on a runtime
// without AbortController, as Bare has: the read must still go out and keep
// its deadline over headers and body. Same harness as scraps.test.js; the
// stubs ignore the signal like apps/app/worklet/bare-fetch.js does.
const test = require('brittle')
const net = require('node:net')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { WebSocket } = require('ws')
const { testnet } = require('./helpers/net')
const { connectClient, errorOf } = require('./helpers/session')
const { createCert, generateAssociationKeyPair } = require('@varanda/core/lib/cert')
const { memoryNodeStorage } = require('../lib/node-storage')
const { createBrowserNode } = require('../lib/node')

const OTHER = 'ab'.repeat(32)
const UNAVAILABLE = ['NOT_FOUND', 'semeador indisponível']
const LIMIT = 5000

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

async function deadPort () {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

// answer(url, options) -> a Response-like or undefined (404); every URL and
// options object asked is recorded.
async function certified (t, { answer = () => undefined } = {}) {
  await testnet(t)
  const kp = generateAssociationKeyPair()
  const asked = []
  const options = []
  const internal = []
  const node = createBrowserNode({
    storage: memoryNodeStorage(),
    association: hex(kp.publicKey),
    seederUrl: 'ws://127.0.0.1:' + (await deadPort()) + '/seeder',
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    },
    onInternalError: (err) => internal.push(err),
    writeGate: false,
    peekTimeoutMs: 300,
    fetchMedia: async (url, opts) => {
      asked.push(url)
      options.push(opts)
      return (await answer(url, opts)) || new Response('não encontrado', { status: 404 })
    }
  })
  t.teardown(() => node.close(), { force: true })
  await node.setKeyPair(crypto.keyPair(), { prf: crypto.randomBytes(32) })
  const web = await connectClient(node, { timeoutMs: 30000 })
  const { publicKey } = await web.request('identity.create')
  await web.request('cert.add', { cert: createCert({ member: publicKey }, kp) })
  return { web, key: publicKey, asked, options, internal }
}

// The restore takes teardown order -1 so the global is back before the node
// closes, whatever close does without it.
function hideAbortController (t) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'AbortController')
  t.teardown(() => { if (saved) Object.defineProperty(globalThis, 'AbortController', saved) }, { order: -1 })
  delete globalThis.AbortController
  t.is(typeof AbortController, 'undefined', 'no AbortController, as on Bare')
}

async function errorPair (p) {
  const err = await errorOf(p)
  return [err && err.code, err && err.message]
}

// The shape bare-fetch hands out: a stream body, no text().
function bareResponse (url, { read, cancel }) {
  return {
    status: 200,
    ok: true,
    redirected: false,
    url,
    headers: { get: () => null },
    body: {
      getReader () { return { read, cancel, releaseLock () {} } },
      cancel
    }
  }
}

const never = () => new Promise(() => {})

test('without AbortController: the read goes out, no signal is passed', async (t) => {
  t.timeout(8000)
  const c = await certified(t, {
    answer: (url) => bareResponse(url, (() => {
      let sent = false
      return {
        read: async () => {
          if (sent) return { done: true }
          sent = true
          return { done: false, value: b4a.from('{"shown":[],"pending":[],"indexing":false,"complete":true}') }
        },
        cancel: async () => {}
      }
    })())
  })
  hideAbortController(t)
  let out = null
  const err = await errorOf(c.web.request('testimonial.pending', {}).then((r) => { out = r }))
  t.is(err, null, 'no error')
  t.alike(out, { items: [], kept: [], incomplete: false })
  t.ok(c.asked.some((u) => u.endsWith('/index/testimonials/' + c.key)), 'the index was asked')
  t.absent(c.options.some((o) => o && 'signal' in o), 'no signal passed')
  t.alike(c.internal, [])
})

test('without AbortController: a fetch that never settles ends at the deadline', async (t) => {
  t.timeout(8000)
  const c = await certified(t, { answer: never })
  hideAbortController(t)
  const start = Date.now()
  t.alike(await errorPair(c.web.request('testimonial.pending', {})), UNAVAILABLE)
  t.ok(Date.now() - start < LIMIT, 'under 5 s')
  t.alike(c.internal, [])
})

test('without AbortController: a body that never settles ends at the deadline and is cancelled', async (t) => {
  t.timeout(8000)
  let cancels = 0
  const c = await certified(t, {
    answer: (url) => bareResponse(url, { read: never, cancel: async () => { cancels++ } })
  })
  hideAbortController(t)
  const start = Date.now()
  t.alike(await errorPair(c.web.request('testimonial.pending', {})), UNAVAILABLE)
  t.ok(Date.now() - start < LIMIT, 'under 5 s')
  t.ok(cancels >= 1, 'the body was cancelled')
  t.alike(c.internal, [])
})

test('without AbortController: scrap.write against a 404 index is unavailable and writes nothing', async (t) => {
  t.timeout(8000)
  const c = await certified(t)
  hideAbortController(t)
  const start = Date.now()
  t.alike(await errorPair(c.web.request('scrap.write', { to: OTHER, text: 'oi' })), UNAVAILABLE)
  t.ok(Date.now() - start < LIMIT, 'under 5 s')
  t.alike(c.asked.map((u) => new URL(u).pathname).sort(), ['/index/follow/' + OTHER + '/' + c.key, '/index/scraps/' + OTHER].sort())
  const { entries } = await c.web.request('log.read', {})
  t.alike(entries.map((e) => e.record.type), ['member-cert'], 'only the member cert is in the log')
  t.alike(c.internal, [])
})

// The Varandinha help reads /index/garden/ through the same seederIndexJson:
// on Bare, before the guard, Regar on a followed balcony answered INTERNAL.
test('without AbortController: garden.help against a 404 index is unavailable and writes nothing', async (t) => {
  t.timeout(8000)
  const c = await certified(t)
  t.alike(await c.web.request('garden.set', { on: true }), { on: true })
  await c.web.request('follow.add', { key: OTHER })
  const before = (await c.web.request('log.read', {})).entries.map((e) => e.record.type)
  t.ok(before.includes('garden') && before.includes('follow'), 'own flag and follow in the diary')
  hideAbortController(t)
  const start = Date.now()
  t.alike(await errorPair(c.web.request('garden.help', { to: OTHER, pot: 0 })), UNAVAILABLE)
  t.ok(Date.now() - start < LIMIT, 'under 5 s')
  t.alike(c.asked.map((u) => new URL(u).pathname), ['/index/garden/' + OTHER])
  const { entries } = await c.web.request('log.read', {})
  t.alike(entries.map((e) => e.record.type), before, 'no garden-help written')
  t.alike(c.internal, [])
})

test('with AbortController: the signal is passed and aborted at the deadline', async (t) => {
  t.timeout(8000)
  let signal = null
  const c = await certified(t, { answer: (url, opts) => { signal = opts.signal; return never() } })
  t.is(typeof AbortController, 'function')
  const start = Date.now()
  t.alike(await errorPair(c.web.request('testimonial.pending', {})), UNAVAILABLE)
  t.ok(Date.now() - start < LIMIT, 'under 5 s')
  t.ok(signal && signal.aborted === true, 'the signal aborted')
  t.alike(c.internal, [])
})

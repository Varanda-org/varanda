'use strict'

// The dispatcher already serializes each envelope and calls
// send(message, text). Both ends of the phone bridge frame that text with
// encodeFrameText instead of stringifying the message a second time, and
// keep encodeFrame(message) for a caller that passes no text.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const rpc = require('@varanda/rpc')

const appDir = path.join(__dirname, '..')

function code (file) {
  const source = fs.readFileSync(path.join(appDir, file), 'utf8')
  return source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n')
}

test('native.js frames the client text and keeps the encodeFrame fallback', (t) => {
  const src = code('src/client/native.js')
  const imp = src.split('\n').find((line) => line.startsWith('import ') && line.endsWith("from '@varanda/rpc'"))
  t.ok(imp && /\bencodeFrameText\b/.test(imp) && /\bencodeFrame\b/.test(imp), 'both encoders imported')
  const start = src.indexOf('createClient({')
  t.ok(start !== -1, 'the client is created')
  const block = src.slice(start, src.indexOf('\n  })', start))
  t.ok(block.includes('send: (message, text) =>'), 'send takes the text')
  t.ok(block.includes("typeof text === 'string' ? encodeFrameText(text, MAX_REQUEST) : encodeFrame(message, MAX_REQUEST)"), 'text framed, message as fallback')
})

test('worklet/main.js frames the dispatcher text and keeps the encodeFrame fallback', (t) => {
  const src = code('worklet/main.js')
  const req = src.split('\n').find((line) => line.endsWith("require('@varanda/rpc')"))
  t.ok(req && /\bencodeFrameText\b/.test(req) && /\bencodeFrame\b/.test(req), 'both encoders required')
  const start = src.indexOf('function send (message, text) {')
  t.ok(start !== -1, 'send takes the text')
  const body = src.slice(start, src.indexOf('\n}\n', start))
  t.ok(body.includes("typeof text === 'string' ? encodeFrameText(text, MAX_MESSAGE) : encodeFrame(message, MAX_MESSAGE)"), 'text framed, message as fallback')
  t.is(src.split('send: (message, text) => {\n      send(message, text)').length, 3, 'the core and the web dispatchers pass the text on')
  t.absent(/send\(message\)/.test(src), 'no call drops the text')
})

// Runs worklet/main.js on the web path with the real rpc package and returns
// the frames written to the IPC and the dispatcher's send.
function runWorklet () {
  const source = fs.readFileSync(path.join(appDir, 'worklet', 'main.js'), 'utf8')
  const writes = []
  const calls = { encodeFrame: 0, encodeFrameText: 0 }
  let dispatcherOptions = null
  const stubs = {
    './unhandled': require('../worklet/unhandled'),
    '@varanda/rpc': {
      ...rpc,
      encodeFrame: (...args) => { calls.encodeFrame++; return rpc.encodeFrame(...args) },
      encodeFrameText: (...args) => { calls.encodeFrameText++; return rpc.encodeFrameText(...args) },
      createFrameDecoder: () => ({ push () {} }),
      createServerDispatcher (options) {
        dispatcherOptions = options
        return { opened: true, emit () {}, receive () {}, close () {} }
      }
    },
    '@varanda/core/lib/bare/fs': { constants: {} },
    'bare-crypto/global': {},
    'bare-encoding/global': {},
    './web-node': { createWebNode: () => ({ handlers: {}, attach () {} }) }
  }
  const req = (name) => {
    if (!(name in stubs)) throw new Error('unexpected require ' + name)
    return stubs[name]
  }
  const args = { kind: 'web', seederUrl: 'https://example.invalid', cacheDir: '/cache' }
  const Bare = { argv: [JSON.stringify(args)], version: 'v1.0.0', on () {} }
  const BareKit = { IPC: { write: (frame) => writes.push(frame), end () {}, on () {} } }
  const console = { error () {} }
  // eslint-disable-next-line no-new-func
  new Function('require', 'Bare', 'BareKit', 'console', source)(req, Bare, BareKit, console)
  return { writes, calls, send: (...a) => dispatcherOptions.send(...a) }
}

test('the worklet writes the frame of the dispatcher text, byte for byte', (t) => {
  const run = runWorklet()
  const message = { v: 1, id: 3, ok: true, result: { name: 'São João \u{1f600}' } }
  run.send(message, JSON.stringify(message))
  t.is(run.calls.encodeFrameText, 1, 'framed from the text')
  t.is(run.calls.encodeFrame, 0, 'no second stringify')
  t.alike(run.writes[0], rpc.encodeFrame(message, rpc.MAX_MESSAGE), 'same bytes as before')

  run.send(message)
  t.is(run.calls.encodeFrame, 1, 'no text: encodeFrame of the message')
  t.alike(run.writes[1], run.writes[0])
})

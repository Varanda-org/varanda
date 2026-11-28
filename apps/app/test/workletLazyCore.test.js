'use strict'

// A hosted phone starts this worklet with kind 'web'. mainWeb never opens a
// core session, so a load-time require of @varanda/core/lib/session pulled
// that module graph into every web start. The require stays on the core
// path, after the kind 'web' return. diagnostics() still reads the
// module-level bare fs constants, so that require stays at load.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')

const appDir = path.join(__dirname, '..')

function workletCode () {
  const source = fs.readFileSync(path.join(appDir, 'worklet', 'main.js'), 'utf8')
  return source.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n')
}

test('worklet/main.js does not require the core session at load', (t) => {
  const code = workletCode()
  const mainAt = code.indexOf('function main ()')
  t.ok(mainAt !== -1, 'main is defined')
  const prelude = code.slice(0, mainAt)
  t.absent(prelude.includes("require('@varanda/core/lib/session')"), 'core session stays off the load path')
})

test('the core session require is a string literal after the web return, before createSession', (t) => {
  const code = workletCode()
  const webReturn = code.indexOf("if (args.kind === 'web') return mainWeb(args)")
  const sessionRequire = code.indexOf("require('@varanda/core/lib/session')")
  const createCall = code.indexOf('createSession(')
  t.ok(webReturn !== -1, "kind 'web' returns to mainWeb")
  t.ok(sessionRequire !== -1, 'the specifier is a string literal')
  t.ok(createCall !== -1, 'createSession is called')
  t.is(code.split("require('@varanda/core/lib/session')").length, 2, 'required once')
  t.ok(webReturn < sessionRequire, 'after the kind web return')
  t.ok(sessionRequire < createCall, 'before createSession is used')
})

test('mainWeb does not name the core session module', (t) => {
  const code = workletCode()
  const start = code.indexOf('function mainWeb')
  t.ok(start !== -1, 'mainWeb is defined')
  const end = code.indexOf('\n}\n', start)
  t.ok(end > start, 'mainWeb has a body')
  t.absent(code.slice(start, end).includes('@varanda/core/lib/session'), 'the web path leaves it unnamed')
})

test('bare fs stays a module-level require before diagnostics', (t) => {
  const code = workletCode()
  const diagnosticsAt = code.indexOf('function diagnostics')
  t.ok(diagnosticsAt !== -1, 'diagnostics is defined')
  const fsLine = code.split('\n').find((line) => line.includes("require('@varanda/core/lib/bare/fs')"))
  t.is(fsLine, "const fs = require('@varanda/core/lib/bare/fs')")
  t.ok(code.indexOf("require('@varanda/core/lib/bare/fs')") < diagnosticsAt, 'before diagnostics')
})

// Runs worklet/main.js as Bare would, with every require stubbed, and
// returns the names it required and what it sent through the dispatcher.
function runWorklet (args, stubs) {
  const source = fs.readFileSync(path.join(appDir, 'worklet', 'main.js'), 'utf8')
  const required = []
  const emitted = []
  const errors = []
  let dispatcherOptions = null
  const base = {
    './unhandled': require('../worklet/unhandled'),
    '@varanda/rpc': {
      encodeFrame: () => new Uint8Array(4),
      createFrameDecoder: () => ({ push () {} }),
      createServerDispatcher (options) {
        dispatcherOptions = options
        return { opened: true, emit: (name, data) => emitted.push([name, data]), receive () {} }
      },
      MAX_REQUEST: 1024,
      MAX_MESSAGE: 1024
    },
    '@varanda/core/lib/bare/fs': { constants: { O_NOFOLLOW: 256, O_EXCL: 128 } }
  }
  const all = { ...base, ...stubs }
  const req = (name) => {
    required.push(name)
    if (!(name in all)) throw new Error('unexpected require ' + name)
    return all[name]
  }
  const Bare = { argv: [JSON.stringify(args)], version: 'v1.0.0', on () {} }
  const BareKit = { IPC: { write () {}, end () {}, on () {} } }
  const console = { error: (...parts) => errors.push(parts.join(' ')) }
  // eslint-disable-next-line no-new-func
  new Function('require', 'Bare', 'BareKit', 'console', source)(req, Bare, BareKit, console)
  return { required, emitted, errors, dispatcher: () => dispatcherOptions }
}

const fakeSession = () => ({ handlers: {}, attach () {}, suspend: async () => {}, resume () {} })

test('the core path with diagnostics starts and sends one diag line after the first answer', (t) => {
  const run = runWorklet({ kind: 'core', dataDir: '/data', diagnostics: true }, {
    '@varanda/core/lib/session': { createSession: () => fakeSession() },
    'bare-fs': { promises: {}, constants: { O_WRONLY: 1, O_CREAT: 2, O_EXCL: 4 } },
    'bare-path': { join: (...parts) => parts.join('/') },
    'bare-crypto': { randomBytes: () => new Uint8Array(16) },
    './web-node-parts': { createCoreMediaRead: () => ({ close: async () => {}, readFile: async () => null }) }
  })
  t.alike(run.errors, [], 'no configuration error')
  t.ok(run.required.includes('@varanda/core/lib/session'), 'the core path requires the session')
  const options = run.dispatcher()
  t.ok(options !== null, 'the dispatcher is up')
  options.send({ id: 1, ok: true, result: {} })
  options.send({ id: 2, ok: true, result: {} })
  const lines = run.emitted.filter(([name]) => name === 'warning').map(([, data]) => data.line)
  t.is(lines.length, 1, 'one diagnostics line')
  t.ok(lines[0].startsWith('diag structuredClone='), lines[0])
  t.ok(lines[0].includes('O_NOFOLLOW=yes') && lines[0].includes('O_EXCL=yes') && lines[0].includes('bare=v1.0.0'), 'reads the module-level fs constants')
})

test('the web path starts without ever requiring the core session', (t) => {
  const run = runWorklet({ kind: 'web', seederUrl: 'https://example.invalid', cacheDir: '/cache' }, {
    'bare-crypto/global': {},
    'bare-encoding/global': {},
    './web-node': { createWebNode: () => fakeSession() }
  })
  t.alike(run.errors, [], 'no configuration error')
  t.ok(run.dispatcher() !== null, 'the dispatcher is up')
  t.absent(run.required.includes('@varanda/core/lib/session'), 'the core session is never required')
})

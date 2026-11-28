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

'use strict'

// src/configStore.native.js (the saved installation address) and
// src/cryptoPolyfill.native.js with expo-file-system and expo-crypto replaced
// by in-memory stubs. Metro resolves the extensionless relative imports of
// these native modules; the hook below does the same for Node.
const { register } = require('node:module')
const { pathToFileURL } = require('node:url')
const test = require('brittle')

const fileSystem = `
const files = globalThis.__stubFiles = globalThis.__stubFiles || new Map()
export const Paths = { document: { uri: 'file:///stub/Documents/' } }
export class File {
  constructor (dir, name) { this.uri = dir.uri + name }
  get exists () { return files.has(this.uri) }
  create () { if (files.has(this.uri)) throw new Error('exists'); files.set(this.uri, '') }
  write (text) {
    // Like the real one: truncates in place, then fails part way.
    if (globalThis.__stubWriteFails) { files.set(this.uri, String(text).slice(0, 5)); throw new Error('disk full') }
    files.set(this.uri, String(text))
  }
  async text () {
    // A test can hold one read (the next, or a later one after skipping some);
    // it answers with the text it saw when asked. __stubTextFails: true fails
    // every read, a number fails that many reads from the next one.
    const text = files.get(this.uri)
    const gate = globalThis.__stubTextGate
    if (gate && globalThis.__stubTextGateSkip > 0) globalThis.__stubTextGateSkip--
    else if (gate) { globalThis.__stubTextGate = null; await gate }
    const fails = globalThis.__stubTextFails
    if (typeof fails === 'number' && fails > 0) { globalThis.__stubTextFails = fails - 1; throw new Error('unreadable') }
    if (text === undefined || fails === true) throw new Error('missing')
    return text
  }
  delete () { files.delete(this.uri) }
  move (dest) {
    if (!files.has(this.uri)) throw new Error('missing')
    if (files.has(dest.uri)) throw new Error('destination exists')
    if (globalThis.__stubMoveFails && globalThis.__stubMoveFails(this.uri, dest.uri)) throw new Error('move failed')
    files.set(dest.uri, files.get(this.uri))
    files.delete(this.uri)
    this.uri = dest.uri
  }
}
`
const expoCrypto = `
export function getRandomValues (array) { return globalThis.__stubRandom(array) }
`
const hooks = `
const stubs = {
  'expo-file-system': 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(fileSystem)}),
  'expo-crypto': 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(expoCrypto)})
}
export async function resolve (specifier, context, next) {
  if (stubs[specifier]) return { url: stubs[specifier], shortCircuit: true }
  if (/^\\.\\.?\\/[^.]*$/.test(specifier) && context.parentURL && context.parentURL.includes('/src/')) {
    return next(specifier + '.js', context)
  }
  return next(specifier, context)
}
`
register('data:text/javascript,' + encodeURIComponent(hooks), pathToFileURL(__filename))

const CONFIG = 'file:///stub/Documents/varanda-config.json'
const INSTALLATION = 'file:///stub/Documents/varanda-installation.json'
const DEFAULT = 'https://bora.varanda.app'

const files = () => globalThis.__stubFiles
const load = async () => ({
  store: await import('../src/configStore.native.js'),
  installation: await import('../src/installation.js'),
  appClient: await import('../src/appClient.js'),
  pin: await import('../src/associationPin.js')
})

async function reset () {
  const { installation, appClient } = await load()
  files().clear()
  installation.setInstallation(null)
  appClient.setAppClient(false)
  delete process.env.EXPO_PUBLIC_VARANDA_INSTALLATION
  delete process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION
  globalThis.__stubWriteFails = false
  globalThis.__stubMoveFails = null
  globalThis.__stubTextGate = null
  globalThis.__stubTextGateSkip = 0
  globalThis.__stubTextFails = false
}

test('no saved installation and no build-time value: the default installation', async (t) => {
  const { store, installation, appClient } = await load()
  await reset()
  t.is(await store.loadInstallation(), DEFAULT)
  t.is(installation.installationOrigin(), DEFAULT)
  t.is(appClient.isAppClient(), true)
  t.is(installation.resolveUrl('/account/status'), DEFAULT + '/account/status')
  t.is(files().size, 0, 'the default is not saved as a choice')
  await reset()
})

test('save writes its own file, never the core config, and load reads it back', async (t) => {
  const { store, installation, appClient } = await load()
  await reset()
  t.is(await store.saveInstallation('https://example.test/'), true)
  t.is(files().has(CONFIG), false, 'varanda-config.json untouched')
  t.alike(JSON.parse(files().get(INSTALLATION)), { v: 1, origin: 'https://example.test' })
  t.is(appClient.isAppClient(), true)

  installation.setInstallation(null)
  appClient.setAppClient(false)
  t.is(await store.loadInstallation(), 'https://example.test')
  t.is(installation.installationOrigin(), 'https://example.test')
  t.is(appClient.isAppClient(), true)
  t.is(installation.resolveUrl('/index/search/ab'), 'https://example.test/index/search/ab')
  t.is(await store.loadConfig(), null, 'no core config appears')
  await reset()
})

test('save refuses an invalid origin and changes nothing', async (t) => {
  const { store, installation, appClient } = await load()
  await reset()
  t.is(await store.saveInstallation('https://example.test'), true)
  for (const bad of ['http://example.test', 'https://example.test/x', 'https://u:p@example.test',
    'https://Example.test', 'javascript:alert(1)', '', 'example.test', 42, undefined, {}]) {
    t.is(await store.saveInstallation(bad), false, JSON.stringify(bad))
  }
  t.is(installation.installationOrigin(), 'https://example.test')
  t.alike(JSON.parse(files().get(INSTALLATION)), { v: 1, origin: 'https://example.test' })
  t.is(appClient.isAppClient(), true)
  await reset()
})

test('a failed write keeps the previous installation', async (t) => {
  const { store, installation } = await load()
  await reset()
  await store.saveInstallation('https://one.test')
  globalThis.__stubWriteFails = true
  await t.exception(store.saveInstallation('https://two.test'), /disk full/)
  t.is(installation.installationOrigin(), 'https://one.test')
  t.alike(JSON.parse(files().get(INSTALLATION)), { v: 1, origin: 'https://one.test' }, 'the saved file survives a write failing mid-way')
  t.alike([...files().keys()], [INSTALLATION], 'no temporary file is left behind')

  installation.setInstallation(null)
  t.is(await store.loadInstallation(), 'https://one.test', 'the next launch still has it')
  await reset()
})

test('a failed replace keeps the old file; a later save succeeds', async (t) => {
  const { store, installation } = await load()
  await reset()
  await store.saveInstallation('https://one.test')
  globalThis.__stubMoveFails = (from, to) => from.endsWith('.tmp') && to === INSTALLATION
  await t.exception(store.saveInstallation('https://two.test'), /move failed/)
  t.is(installation.installationOrigin(), 'https://one.test')
  t.alike([...files().keys()], [INSTALLATION])
  t.alike(JSON.parse(files().get(INSTALLATION)), { v: 1, origin: 'https://one.test' })

  globalThis.__stubMoveFails = null
  t.is(await store.saveInstallation('https://two.test'), true)
  t.alike([...files().keys()], [INSTALLATION])
  t.alike(JSON.parse(files().get(INSTALLATION)), { v: 1, origin: 'https://two.test' })
  await reset()
})

test('interrupted between the moves, the set-aside file still loads', async (t) => {
  const { store } = await load()
  await reset()
  files().set(INSTALLATION + '.bak', JSON.stringify({ v: 1, origin: 'https://one.test' }))
  files().set(INSTALLATION + '.tmp', '{"v":1,"origin":"https://tw')
  t.is(await store.loadInstallation(), 'https://one.test')
  t.is(await store.saveInstallation('https://two.test'), true)
  t.alike([...files().keys()], [INSTALLATION], 'stale files cleaned up')
  t.alike(JSON.parse(files().get(INSTALLATION)), { v: 1, origin: 'https://two.test' })
  await reset()
})

test('a malformed or hand-edited file is ignored', async (t) => {
  const { store, installation, appClient } = await load()
  for (const text of ['{', 'null', '[]', '{"v":2,"origin":"https://example.test"}', '{"v":1}',
    '{"v":1,"origin":"http://evil.test"}', '{"v":1,"origin":"https://example.test/path"}']) {
    await reset()
    files().set(INSTALLATION, text)
    t.is(await store.loadInstallation(), DEFAULT, text)
    t.is(installation.installationOrigin(), DEFAULT)
    t.is(appClient.isAppClient(), true)
    t.is(files().get(INSTALLATION), text, 'the bad file stays unchanged')
    await reset()
  }
  await reset()
})

test('the build-time value comes before the default; empty or invalid falls through to the default', async (t) => {
  const { store, installation, appClient } = await load()
  await reset()
  process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = 'https://built.test'
  t.is(await store.loadInstallation(), 'https://built.test')
  t.is(appClient.isAppClient(), true)

  await reset()
  process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = 'https://built.test'
  files().set(INSTALLATION, JSON.stringify({ v: 1, origin: 'https://saved.test' }))
  t.is(await store.loadInstallation(), 'https://saved.test', 'the saved choice wins')

  for (const value of ['', 'http://built.test', 'not a url']) {
    await reset()
    process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = value
    t.is(await store.loadInstallation(), DEFAULT, JSON.stringify(value))
    t.is(installation.installationOrigin(), DEFAULT)
    t.is(appClient.isAppClient(), true)
    await reset()
  }
  await reset()
})

test('saving null forgets the choice and falls back to the build-time value or the default', async (t) => {
  const { store, installation, appClient } = await load()
  await reset()
  await store.saveInstallation('https://saved.test')
  t.is(await store.saveInstallation(null), true)
  t.is(files().has(INSTALLATION), false)
  t.is(installation.installationOrigin(), DEFAULT)
  t.is(appClient.isAppClient(), true)

  process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = 'https://built.test'
  await store.saveInstallation('https://saved.test')
  await store.saveInstallation(null)
  t.is(installation.installationOrigin(), 'https://built.test')
  await reset()
})

// Discovery reads <installation>/varanda.json through a stubbed fetch: the
// tests never reach a network.
test('discovery on native asks the installation, never the network in tests', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  const asked = []
  try {
    await reset()
    t.is(await store.discoverConfig(), null, 'no installation, no discovery')

    await store.saveInstallation('https://example.test')
    globalThis.fetch = async (url, init) => {
      asked.push({ url, credentials: init && init.credentials, cache: init && init.cache })
      throw new Error('offline')
    }
    const statuses = []
    t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s.source) }), null)
    // No cache mode: React Native's fetch would append ?_=<time> for no-store.
    t.alike(asked, [{ url: 'https://example.test/varanda.json', credentials: 'omit', cache: undefined }])
    t.alike(statuses, ['none'])
    t.is(store.hostedPage, false)

    const association = 'ab'.repeat(32)
    const body = JSON.stringify({ v: 1, association })
    globalThis.fetch = async () => ({
      status: 200,
      redirected: false,
      headers: jsonHeaders(String(Buffer.byteLength(body))),
      text: async () => body
    })
    const config = await store.discoverConfig({ onStatus: (s) => statuses.push(s.source) })
    t.is(config && config.kind, 'hosted')
    t.is(config && config.association, association)
    t.is(config && config.seederUrl, 'wss://example.test/seeder')
    t.is(statuses[statuses.length - 1], 'live')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

const ASSOC_A = 'ab'.repeat(32)
const ASSOC_B = 'cd'.repeat(32)
function jsonHeaders (length) {
  return {
    get: (name) => {
      if (name === 'content-type') return 'application/json'
      if (name === 'content-length') return length
      return null
    }
  }
}
const jsonAnswer = (association, url) => async () => {
  const body = JSON.stringify({ v: 1, association })
  return { status: 200, redirected: false, url, headers: jsonHeaders(String(Buffer.byteLength(body))), text: async () => body }
}
const mediaAnswer = (association, url, media) => async () => {
  const body = JSON.stringify({ v: 1, association, media })
  return { status: 200, redirected: false, url, headers: jsonHeaders(String(Buffer.byteLength(body))), text: async () => body }
}
const invalidAnswer = (url) => async () => {
  const body = JSON.stringify({ v: 1, association: 'nope' })
  return { status: 200, redirected: false, url, headers: jsonHeaders(String(Buffer.byteLength(body))), text: async () => body }
}
const stored = () => JSON.parse(files().get(INSTALLATION))

test('native discovery: a late live answer is applied unless a newer one already was, and never from another installation', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  const answer = (media) => {
    const association = pin.DEFAULT_ASSOCIATION
    const body = JSON.stringify(media ? { v: 1, association, media } : { v: 1, association })
    return { status: 200, redirected: false, url: DEFAULT + '/varanda.json', headers: jsonHeaders(String(Buffer.byteLength(body))), text: async () => body }
  }
  const deferred = () => {
    let settle
    const promise = new Promise((resolve) => { settle = resolve })
    return { promise, resolve: settle }
  }
  try {
    await reset()
    await store.loadInstallation()
    installation.setMediaOrigin('https://old.example')
    const a = deferred()
    globalThis.fetch = () => a.promise
    const pa = store.discoverConfig()
    await ticks()
    globalThis.fetch = async () => { throw new Error('offline') }
    await store.discoverConfig()
    t.is(installation.mediaOrigin(), 'https://old.example', 'a transport failure changes nothing')
    a.resolve(answer(null))
    await pa
    t.is(installation.mediaOrigin(), null, 'the late live answer without media is not lost')

    const slow = deferred()
    globalThis.fetch = () => slow.promise
    const old = store.discoverConfig()
    await ticks()
    globalThis.fetch = async () => answer('https://new.varanda.app')
    await store.discoverConfig()
    t.is(installation.mediaOrigin(), 'https://new.varanda.app')
    slow.resolve(answer('https://stale.varanda.app'))
    await old
    t.is(installation.mediaOrigin(), 'https://new.varanda.app', 'the older answer, arriving last, is ignored')

    // An answer that settles after another installation was chosen is not applied.
    const gone = deferred()
    globalThis.fetch = () => gone.promise
    const pg = store.discoverConfig()
    await ticks()
    installation.setInstallation('https://other.test')
    gone.resolve(answer('https://late.varanda.app'))
    await pg
    t.is(installation.mediaOrigin(), null, 'not applied to the other installation')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('discovery on the default installation: offline leaves no file, live remembers no saved origin', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  const asked = []
  try {
    await reset()
    await store.loadInstallation()
    globalThis.fetch = async (url) => {
      asked.push(url)
      throw new Error('offline')
    }
    t.is(await store.discoverConfig(), null)
    t.alike(asked, [DEFAULT + '/varanda.json'])
    t.is(files().size, 0, 'offline discovery writes nothing')

    globalThis.fetch = jsonAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json')
    const config = await store.discoverConfig()
    t.is(config && config.kind, 'hosted')
    t.is(config && config.seederUrl, 'wss://bora.varanda.app/seeder')
    t.is(files().has(INSTALLATION), true, 'the live answer is remembered')
    const value = JSON.parse(files().get(INSTALLATION) || 'null')
    t.ok(value && !Object.hasOwn(value, 'origin'), 'the remembered answer has no saved origin')

    installation.setInstallation(null)
    t.is(await store.loadInstallation(), DEFAULT)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('discovery: only a canonical Content-Length within the cap is read', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.saveInstallation('https://example.test')
    let reads = 0
    const answer = (length, body) => async () => ({
      status: 200,
      redirected: false,
      url: 'https://example.test/varanda.json',
      headers: jsonHeaders(length),
      text: async () => { reads++; return body }
    })
    const body = JSON.stringify({ v: 1, association: ASSOC_A, pad: 'x'.repeat(23) })
    t.is(Buffer.byteLength(body), 120)

    for (const length of [null, '4097', '0120', '+120', '120 ', '1e2', '']) {
      const statuses = []
      globalThis.fetch = answer(length, body)
      t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s.source) }), null, JSON.stringify(length))
      t.alike(statuses, ['invalid'], JSON.stringify(length) + ': invalid')
      t.is(reads, 0, JSON.stringify(length) + ': nothing read')
    }

    globalThis.fetch = answer('120', body)
    const config = await store.discoverConfig()
    t.is(config && config.association, ASSOC_A, '120 with a 120-byte body is accepted')
    t.is(reads, 1)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('discovery: a redirect is never remembered and keeps the remembered answer', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.saveInstallation('https://example.test')
    globalThis.fetch = jsonAnswer(ASSOC_A, 'https://example.test/varanda.json')
    t.is((await store.discoverConfig()).association, ASSOC_A, 'same-origin url accepted')
    t.is(stored().discovered.association, ASSOC_A)

    for (const url of ['https://evil.test/varanda.json', 'https://example.test/other.json', 'not a url']) {
      globalThis.fetch = jsonAnswer(ASSOC_B, url)
      const statuses = []
      const config = await store.discoverConfig({ onStatus: (s) => statuses.push(s.source) })
      t.is(config && config.association, ASSOC_A, url + ': the remembered answer stands in')
      t.alike(statuses, ['remembered'], url)
      t.is(stored().discovered.association, ASSOC_A, url + ': not remembered')
    }

    // A redirect to HTML is a redirect too: the remembered answer is kept.
    globalThis.fetch = async () => ({
      status: 200,
      redirected: false,
      url: 'https://example.test/index.html',
      headers: { get: (name) => (name === 'content-type' ? 'text/html' : null) },
      text: async () => '<html></html>'
    })
    t.is((await store.discoverConfig()).association, ASSOC_A)
    t.is(stored().discovered.association, ASSOC_A)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('saving the same installation keeps its remembered answer; another drops it', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.saveInstallation('https://a.test')
    globalThis.fetch = jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')
    await store.discoverConfig()
    t.is(stored().discovered.association, ASSOC_A)

    t.is(await store.saveInstallation('https://a.test'), true)
    t.is(stored().discovered.association, ASSOC_A, 'same origin: kept')
    globalThis.fetch = async () => { throw new Error('offline') }
    t.is((await store.discoverConfig()).association, ASSOC_A, 'still usable offline')

    t.is(await store.saveInstallation('https://b.test'), true)
    t.alike(stored(), { v: 1, origin: 'https://b.test' }, 'another origin: dropped')
    t.is(await store.discoverConfig(), null)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('rememberedConfig: the remembered answer of this installation, from disk only', async (t) => {
  const { store, installation } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    t.is(await store.rememberedConfig(), null, 'no installation: null')
    await store.saveInstallation('https://a.test')
    t.is(await store.rememberedConfig(), null, 'nothing remembered yet: null')
    globalThis.fetch = jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')
    await store.discoverConfig()
    let asked = 0
    globalThis.fetch = async () => { asked++; throw new Error('no request expected') }
    const config = await store.rememberedConfig()
    t.is(config && config.association, ASSOC_A, 'remembered present')
    t.is(asked, 0, 'never a request')
    installation.setInstallation('https://b.test')
    t.is(await store.rememberedConfig(), null, 'another origin: not its answer')
    installation.setInstallation('https://a.test')
    files().set(INSTALLATION, '{broken')
    t.is(await store.rememberedConfig(), null, 'a damaged file: null, no throw')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

// preferRemembered: a returning member starts from the remembered answer at
// once; the live fetch only revalidates it in the background.
async function rememberA (store) {
  await store.saveInstallation('https://a.test')
  globalThis.fetch = jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')
  mustBeA(await store.discoverConfig())
}
function mustBeA (config) {
  if (!config || config.association !== ASSOC_A) throw new Error('setup: nothing remembered')
}
function revalidation () {
  let settle
  const settled = new Promise((resolve) => { settle = resolve })
  const verdicts = []
  return { settled, verdicts, onRevalidated: (v) => { verdicts.push(v); settle(v) } }
}
const ticks = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)) }

test('preferRemembered: the remembered answer is used at once, the fetch never awaited', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    let asked = 0
    let fail = null
    globalThis.fetch = (url, init) => {
      asked++
      // Never settles on its own (only the 8 s abort would end it).
      return new Promise((resolve, reject) => { fail = reject })
    }
    const statuses = []
    const r = revalidation()
    let done = false
    const pending = store.discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s.source), onRevalidated: r.onRevalidated })
    pending.then(() => { done = true })
    await ticks()
    t.ok(done, 'resolved without waiting for the installation')
    const config = await pending
    t.is(config && config.association, ASSOC_A)
    t.is(config && config.kind, 'hosted')
    t.alike(statuses, ['remembered'])
    t.is(asked, 1, 'the live fetch still runs, detached')
    t.alike(r.verdicts, [], 'nothing settled yet')
    fail(new Error('offline'))
    t.alike(await r.settled, { verdict: 'transport' })
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: the same answer revalidates as same', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    const r = revalidation()
    const statuses = []
    const config = await store.discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s.source), onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A)
    t.alike(await r.settled, { verdict: 'same' })
    await ticks()
    t.is(r.verdicts.length, 1, 'called exactly once')
    t.alike(statuses, ['remembered'], 'onStatus still called at most once')
    t.is(stored().discovered.association, ASSOC_A)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: a different association revalidates as refused; nothing of it is applied or remembered', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    const before = files().get(INSTALLATION)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A, 'the start uses the remembered answer')
    t.alike(await r.settled, { verdict: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }, 'no config carried')
    t.is(files().get(INSTALLATION), before, 'the remembered answer is untouched')
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')
    globalThis.fetch = async () => { throw new Error('offline') }
    t.is((await store.discoverConfig()).association, ASSOC_A, 'the offline fallback is still the remembered one')
    await ticks()
    t.is(r.verdicts.length, 1)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: a file unreadable during revalidation still refuses another association; nothing written', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    const before = files().get(INSTALLATION)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = async (url, init) => {
      // The fast path already read the file; from here on it cannot be read.
      globalThis.__stubTextFails = true
      return mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')()
    }
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A, 'the start uses the remembered answer')
    t.alike(await r.settled, { verdict: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }, 'the association the fast path returned still counts')
    await ticks()
    t.is(files().get(INSTALLATION), before, 'nothing written')
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')
    globalThis.__stubTextFails = false
    t.alike(stored(), { v: 1, origin: 'https://a.test', discovered: { v: 1, origin: 'https://a.test', association: ASSOC_A } }, 'the saved origin and its answer stay')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: an invalid body revalidates as invalid and flags the answer, keeping its association', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    globalThis.fetch = invalidAnswer('https://a.test/varanda.json')
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A)
    t.alike(await r.settled, { verdict: 'invalid' })
    t.alike(stored(), { v: 1, origin: 'https://a.test', discovered: { v: 1, origin: 'https://a.test', association: ASSOC_A, invalid: true } }, 'flagged, not forgotten')
    globalThis.fetch = async () => { throw new Error('offline') }
    t.is(await store.discoverConfig(), null, 'a flagged answer is not the offline fallback')
    t.is(await store.rememberedConfig(), null, 'nor the cold-start preview')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: a network failure revalidates as transport and keeps the answer', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    globalThis.fetch = async () => { throw new Error('offline') }
    const r = revalidation()
    await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.alike(await r.settled, { verdict: 'transport' })
    t.is(stored().discovered.association, ASSOC_A)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered without a remembered answer, or offline, keeps the usual path', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.saveInstallation('https://a.test')
    let release
    globalThis.fetch = () => new Promise((resolve) => { release = resolve })
    const r = revalidation()
    const statuses = []
    let done = false
    const pending = store.discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s.source), onRevalidated: r.onRevalidated })
    pending.then(() => { done = true })
    await ticks()
    t.absent(done, 'with nothing remembered the live answer is awaited')
    release(await jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')())
    const config = await pending
    t.is(config.association, ASSOC_A)
    t.alike(statuses, ['live'])
    await ticks()
    t.alike(r.verdicts, [], 'no revalidation without a remembered start')

    let asked = 0
    globalThis.fetch = async () => { asked++; throw new Error('offline') }
    const offline = []
    const r2 = revalidation()
    t.is((await store.discoverConfig({ preferRemembered: true, onLine: false, onStatus: (s) => offline.push(s.source), onRevalidated: r2.onRevalidated })).association, ASSOC_A)
    await ticks()
    t.is(asked, 0, 'offline: no fetch at all')
    t.alike(offline, ['remembered'])
    t.alike(r2.verdicts, [])
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: another installation chosen before the fetch settles: no callback', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    let release
    globalThis.fetch = () => new Promise((resolve) => { release = resolve })
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A)
    await store.saveInstallation('https://b.test')
    release(await jsonAnswer(ASSOC_B, 'https://a.test/varanda.json')())
    await ticks()
    t.alike(r.verdicts, [], 'the answer is not the new installation\'s')
    t.alike(stored(), { v: 1, origin: 'https://b.test' }, 'nothing remembered for b')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: another installation saved while the revalidation reads the file is not overwritten', async (t) => {
  const { store, installation } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    let open
    const gate = new Promise((resolve) => { open = resolve })
    globalThis.fetch = async (url, init) => {
      // Hold the revalidation's read-modify-write, past the read of the
      // remembered association for the pin check.
      globalThis.__stubTextGate = gate
      globalThis.__stubTextGateSkip = 1
      return jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')()
    }
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A)
    await ticks()
    t.absent(globalThis.__stubTextGate, 'the revalidation read is the one being held')
    t.ok(await store.saveInstallation('https://b.test'), 'b saved while the revalidation read is held')
    open()
    await ticks()
    t.alike(stored(), { v: 1, origin: 'https://b.test' }, 'the file still names b, nothing remembered for a')
    t.is(installation.installationOrigin(), 'https://b.test')
    t.is(await store.loadInstallation(), 'https://b.test')
    t.alike(r.verdicts, [], 'no callback for the old installation')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: another installation saved while the cache is read resolves null', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    let asked = 0
    globalThis.fetch = async () => { asked++; return jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')() }
    let open
    globalThis.__stubTextGate = new Promise((resolve) => { open = resolve })
    const r = revalidation()
    const pending = store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    await ticks()
    t.ok(await store.saveInstallation('https://b.test'), 'b saved while a\'s cache read is held')
    open()
    t.is(await pending, null, 'not a\'s config')
    await ticks()
    t.is(asked, 0, 'no live fetch for a')
    t.alike(r.verdicts, [])
    t.alike(stored(), { v: 1, origin: 'https://b.test' })
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('an older discovery settling after a newer one writes nothing and calls nothing', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    let release
    let asked = 0
    globalThis.fetch = () => {
      if (asked++ === 0) return new Promise((resolve) => { release = resolve })
      return jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')()
    }
    const r = revalidation()
    t.is((await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })).association, ASSOC_A)
    await ticks()
    t.is(asked, 1, 'the old revalidation fetch is held')
    const newer = []
    t.is((await store.discoverConfig({ onStatus: (s) => newer.push(s.source) })).association, ASSOC_A, 'a newer discovery completes')
    t.alike(newer, ['live'])
    const before = files().get(INSTALLATION)
    release(await invalidAnswer('https://a.test/varanda.json')())
    await ticks()
    t.is(files().get(INSTALLATION), before, 'the older invalid answer does not flag what the newer one remembered')
    t.absent(stored().discovered.invalid)
    t.alike(r.verdicts, [], 'the old callback was not called')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

// The association pin (associationPin.js): an installation's /varanda.json
// cannot swap the association under an app that already trusts another one.
test('pin: a first start on the default installation refuses another association, applying nothing', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.loadInstallation()
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_A, DEFAULT + '/varanda.json', 'https://evil.example')
    const statuses = []
    t.is(await store.discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s) }), null)
    t.alike(statuses, [{ source: 'refused', reason: 'pin', error: pin.PIN_REFUSED_TEXT }])
    t.is(files().size, 0, 'nothing written')
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')

    globalThis.fetch = mediaAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json', 'https://media.varanda.app')
    const config = await store.discoverConfig()
    t.is(config && config.association, pin.DEFAULT_ASSOCIATION, 'the pinned association is accepted')
    t.is(installation.mediaOrigin(), 'https://media.varanda.app')

    globalThis.fetch = mediaAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json', 'https://media.example')
    t.is((await store.discoverConfig()).association, pin.DEFAULT_ASSOCIATION, 'the answer is still accepted')
    t.is(installation.mediaOrigin(), null, 'a media host outside varanda.app is left out')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: the default installation spelled with a trailing dot keeps its pin and media rule', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.loadInstallation()
    t.ok(installation.setInstallation(DEFAULT + '.'))
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_A, DEFAULT + './varanda.json', 'https://evil.example')
    const statuses = []
    t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s) }), null)
    t.alike(statuses, [{ source: 'refused', reason: 'pin', error: pin.PIN_REFUSED_TEXT }])
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')

    globalThis.fetch = mediaAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + './varanda.json', 'https://evil.example')
    t.is((await store.discoverConfig()).association, pin.DEFAULT_ASSOCIATION)
    t.is(installation.mediaOrigin(), null, 'a media host outside varanda.app is left out')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: a remembered pinned answer revalidated with another association is refused; record and media unchanged', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.loadInstallation()
    globalThis.fetch = jsonAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json')
    t.is((await store.discoverConfig()).association, pin.DEFAULT_ASSOCIATION)
    const before = files().get(INSTALLATION)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_A, DEFAULT + '/varanda.json', 'https://evil.example')
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, pin.DEFAULT_ASSOCIATION)
    t.alike(await r.settled, { verdict: 'refused', reason: 'pin', error: pin.PIN_REFUSED_TEXT })
    t.is(files().get(INSTALLATION), before, 'the remembered answer is untouched')
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: a custom installation answering another association than the remembered one is refused', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    const before = files().get(INSTALLATION)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')
    const statuses = []
    const config = await store.discoverConfig({ onStatus: (s) => statuses.push(s) })
    t.is(config && config.association, ASSOC_A, 'the usable remembered answer is returned')
    t.alike(statuses, [{ source: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }])
    t.is(files().get(INSTALLATION), before, 'nothing written')
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: an invalid answer cannot clear the way for another association', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = invalidAnswer('https://a.test/varanda.json')
    const statuses = []
    t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s.source) }), null)
    t.alike(statuses, ['invalid'])
    t.is(installation.mediaOrigin(), null, 'an invalid answer drops the media, as before')
    t.alike(stored().discovered, { v: 1, origin: 'https://a.test', association: ASSOC_A, invalid: true }, 'flagged, association kept')

    globalThis.fetch = async () => { throw new Error('offline') }
    const offline = []
    t.is(await store.discoverConfig({ onStatus: (s) => offline.push(s.source) }), null, 'a flagged answer is not the offline fallback')
    t.alike(offline, ['none'])

    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')
    const refused = []
    t.is(await store.discoverConfig({ preferRemembered: true, onStatus: (s) => refused.push(s) }), null, 'the second step is refused')
    t.alike(refused, [{ source: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }])
    t.is(stored().discovered.association, ASSOC_A)
    t.is(stored().discovered.invalid, true, 'still flagged')
    t.is(installation.mediaOrigin(), 'https://old.example')

    globalThis.fetch = jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')
    const live = []
    t.is((await store.discoverConfig({ onStatus: (s) => live.push(s.source) })).association, ASSOC_A, 'the known association is accepted again')
    t.alike(live, ['live'])
    t.alike(stored().discovered, { v: 1, origin: 'https://a.test', association: ASSOC_A }, 'the flag is cleared')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: saving the same origin keeps a flagged record, which still refuses another association', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    globalThis.fetch = invalidAnswer('https://a.test/varanda.json')
    t.is(await store.discoverConfig(), null)
    const flagged = { v: 1, origin: 'https://a.test', association: ASSOC_A, invalid: true }
    t.alike(stored().discovered, flagged, 'flagged')

    t.ok(await store.saveInstallation('https://a.test'), 'the same origin saved again')
    t.alike(stored(), { v: 1, origin: 'https://a.test', discovered: flagged }, 'the flagged record is kept')

    const before = files().get(INSTALLATION)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')
    const statuses = []
    t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s) }), null, 'another association is still refused')
    t.alike(statuses, [{ source: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }])
    t.is(files().get(INSTALLATION), before, 'nothing written')
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: an invalid answer with nothing remembered writes nothing', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await store.saveInstallation('https://a.test')
    globalThis.fetch = invalidAnswer('https://a.test/varanda.json')
    t.is(await store.discoverConfig(), null)
    t.alike(stored(), { v: 1, origin: 'https://a.test' })
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('unreadable file on the awaited live path: another association is not taken as a first contact', async (t) => {
  const { store, installation } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    const before = files().get(INSTALLATION)
    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = async () => {
      globalThis.__stubTextFails = true
      return mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')()
    }
    const statuses = []
    t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s) }), null, 'nothing of the answer is used')
    t.alike(statuses, [{ source: 'none' }])
    t.is(installation.mediaOrigin(), 'https://old.example', 'its media is not applied')
    t.is(files().get(INSTALLATION), before, 'nothing written')
    globalThis.__stubTextFails = false
    t.alike(stored(), { v: 1, origin: 'https://a.test', discovered: { v: 1, origin: 'https://a.test', association: ASSOC_A } }, 'the saved origin and its answer stay')

    const truncated = before.slice(0, before.length - 10)
    files().set(INSTALLATION, truncated)
    globalThis.fetch = mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')
    const corrupt = []
    const config = await store.discoverConfig({ preferRemembered: true, onStatus: (s) => corrupt.push(s) })
    t.is(config && config.association, ASSOC_B, 'a file that does not parse holds nothing to keep: a first contact')
    t.alike(corrupt, [{ source: 'live', persisted: true }])
    t.is(installation.mediaOrigin(), 'https://evil.example')
    t.alike(stored(), { v: 1, discovered: { v: 1, origin: 'https://a.test', association: ASSOC_B } }, 'the corrupt file is repaired')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: on the default installation a file that does not parse is repaired by the pinned answer', async (t) => {
  const { store, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    files().set(INSTALLATION, '{"v":1,"discovered":{"v":1')
    t.is(await store.loadInstallation(), DEFAULT)
    globalThis.fetch = jsonAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json')
    const statuses = []
    const config = await store.discoverConfig({ onStatus: (s) => statuses.push(s) })
    t.is(config && config.association, pin.DEFAULT_ASSOCIATION)
    t.alike(statuses, [{ source: 'live', persisted: true }])
    t.alike(stored(), { v: 1, discovered: { v: 1, origin: DEFAULT, association: pin.DEFAULT_ASSOCIATION } }, 'the file now holds the record')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('the build installation running beside a saved origin never replaces that origin\'s record', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    const before = files().get(INSTALLATION)
    // As after a failed savedInstallation: the file still names a.test.
    installation.setInstallation(DEFAULT)
    globalThis.fetch = jsonAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json')
    const statuses = []
    const config = await store.discoverConfig({ onStatus: (s) => statuses.push(s) })
    t.is(config && config.association, pin.DEFAULT_ASSOCIATION, 'the live answer is used')
    t.alike(statuses, [{ source: 'live', persisted: false }])
    t.is(files().get(INSTALLATION), before, 'a.test and its association stay')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('unreadable file after a flagged record: the association read before the fetch still decides', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    globalThis.fetch = invalidAnswer('https://a.test/varanda.json')
    t.is(await store.discoverConfig(), null)
    t.is(stored().discovered.invalid, true, 'setup: flagged')
    const before = files().get(INSTALLATION)

    installation.setMediaOrigin('https://old.example')
    globalThis.fetch = async () => {
      globalThis.__stubTextFails = true
      return mediaAnswer(ASSOC_B, 'https://a.test/varanda.json', 'https://evil.example')()
    }
    const r = revalidation()
    const refused = []
    t.is(await store.discoverConfig({ preferRemembered: true, onStatus: (s) => refused.push(s), onRevalidated: r.onRevalidated }), null)
    t.alike(refused, [{ source: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }])
    t.is(installation.mediaOrigin(), 'https://old.example', 'the refused media is not applied')
    t.is(files().get(INSTALLATION), before, 'nothing written')

    globalThis.__stubTextFails = false
    globalThis.fetch = async () => {
      globalThis.__stubTextFails = true
      return jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')()
    }
    const same = []
    const config = await store.discoverConfig({ preferRemembered: true, onStatus: (s) => same.push(s) })
    t.is(config && config.association, ASSOC_A, 'the known association is accepted')
    t.alike(same, [{ source: 'live', persisted: false }], 'but not written over a file that could not be read')
    t.is(files().get(INSTALLATION), before, 'the saved origin is not dropped')
    await ticks()
    t.alike(r.verdicts, [], 'no revalidation without a usable remembered start')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('preferRemembered: an unreadable re-read with the same association is same and writes nothing', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    // Spelled differently from what a write produces, so any rewrite shows.
    const before = JSON.stringify(stored(), null, 2)
    files().set(INSTALLATION, before)
    globalThis.fetch = async () => {
      // Only the revalidation's re-read fails; a later read would succeed.
      globalThis.__stubTextFails = 1
      return jsonAnswer(ASSOC_A, 'https://a.test/varanda.json')()
    }
    const r = revalidation()
    const config = await store.discoverConfig({ preferRemembered: true, onRevalidated: r.onRevalidated })
    t.is(config.association, ASSOC_A)
    t.alike(await r.settled, { verdict: 'same' })
    await ticks()
    t.is(files().get(INSTALLATION), before, 'the saved origin and its answer are not rewritten')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('a record rewritten without its association during the fetch: the association read before still decides', async (t) => {
  const { store, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    globalThis.fetch = invalidAnswer('https://a.test/varanda.json')
    t.is(await store.discoverConfig(), null)
    t.is(stored().discovered.invalid, true, 'setup: flagged')

    const bare = JSON.stringify({ v: 1, origin: 'https://a.test' })
    globalThis.fetch = async () => {
      files().set(INSTALLATION, bare)
      return jsonAnswer(ASSOC_B, 'https://a.test/varanda.json')()
    }
    const refused = []
    t.is(await store.discoverConfig({ preferRemembered: true, onStatus: (s) => refused.push(s) }), null)
    t.alike(refused, [{ source: 'refused', reason: 'stored', error: pin.STORED_REFUSED_TEXT }])
    await ticks()
    t.is(files().get(INSTALLATION), bare, 'nothing written')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('saving an installation: a corrupt file is replaced, a read that throws writes nothing', async (t) => {
  const { store, installation } = await load()
  try {
    await reset()
    files().set(INSTALLATION, '{"v":1,"origin":"https://a.test","discovered":{"v":1')
    t.is(await store.saveInstallation('https://a.test'), true)
    t.alike(stored(), { v: 1, origin: 'https://a.test' })
    t.is(installation.installationOrigin(), 'https://a.test')

    await store.saveInstallation('https://b.test')
    const before = files().get(INSTALLATION)
    globalThis.__stubTextFails = true
    await t.exception(store.saveInstallation('https://a.test'), /Não foi possível ler a instalação salva/)
    globalThis.__stubTextFails = false
    t.is(files().get(INSTALLATION), before, 'the file is not rewritten')
    t.is(installation.installationOrigin(), 'https://b.test', 'the previous installation stays in memory')
  } finally {
    await reset()
  }
})

test('pin: choosing another installation and then this one again accepts a new association', async (t) => {
  const { store } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    await rememberA(store)
    t.ok(await store.saveInstallation('https://b.test'))
    t.ok(await store.saveInstallation('https://a.test'))
    globalThis.fetch = jsonAnswer(ASSOC_B, 'https://a.test/varanda.json')
    const statuses = []
    t.is((await store.discoverConfig({ onStatus: (s) => statuses.push(s.source) })).association, ASSOC_B)
    t.alike(statuses, ['live'])
    t.is(stored().discovered.association, ASSOC_B)
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: a build-time installation and association pin that installation only', async (t) => {
  const { store, installation, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    for (const built of ['https://built.test', 'https://built.test/', 'https://built.test:443']) {
      await reset()
      process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = built
      process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = ASSOC_A.toUpperCase()
      t.is(await store.loadInstallation(), 'https://built.test', built)
      globalThis.fetch = jsonAnswer(ASSOC_B, 'https://built.test/varanda.json')
      const statuses = []
      t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s) }), null, built + ': first contact with another association refused')
      t.alike(statuses, [{ source: 'refused', reason: 'pin', error: pin.PIN_REFUSED_TEXT }], built)
      t.is(files().size, 0, built + ': nothing written')
      globalThis.fetch = jsonAnswer(ASSOC_A, 'https://built.test/varanda.json')
      t.is((await store.discoverConfig()).association, ASSOC_A, built + ': the paired association is accepted')
      t.is((await store.rememberedConfig()).association, ASSOC_A, built + ': and usable from disk')
    }

    await reset()
    process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = 'https://built.test'
    process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = 'not-a-key'
    await store.loadInstallation()
    globalThis.fetch = jsonAnswer(ASSOC_A, 'https://built.test/varanda.json')
    const statuses = []
    t.is(await store.discoverConfig({ onStatus: (s) => statuses.push(s) }), null, 'a malformed build key refuses everything')
    t.alike(statuses, [{ source: 'refused', reason: 'build', error: pin.BUILD_REFUSED_TEXT }])
    t.is(files().size, 0)

    t.ok(await store.saveInstallation('https://other.test'))
    globalThis.fetch = jsonAnswer(ASSOC_B, 'https://other.test/varanda.json')
    t.is((await store.discoverConfig()).association, ASSOC_B, 'no effect on another installation')

    process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = ASSOC_A
    installation.setInstallation('https://third.test')
    globalThis.fetch = jsonAnswer(ASSOC_B, 'https://third.test/varanda.json')
    t.is((await store.discoverConfig()).association, ASSOC_B, 'a valid pair has no effect on another installation either')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('pin: on the default installation a remembered foreign association is not usable and a pinned answer replaces it', async (t) => {
  const { store, pin } = await load()
  const realFetch = globalThis.fetch
  try {
    await reset()
    files().set(INSTALLATION, JSON.stringify({ v: 1, discovered: { v: 1, origin: DEFAULT, association: ASSOC_A } }))
    t.is(await store.loadInstallation(), DEFAULT)
    t.is(await store.rememberedConfig(), null, 'not the cold-start preview')
    globalThis.fetch = async () => { throw new Error('offline') }
    t.is(await store.discoverConfig(), null, 'not the offline fallback')
    t.is(await store.discoverConfig({ onLine: false }), null)

    let release
    globalThis.fetch = () => new Promise((resolve) => { release = resolve })
    const statuses = []
    let done = false
    const pending = store.discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s.source) })
    pending.then(() => { done = true })
    await ticks()
    t.absent(done, 'not the fast start: the live answer is awaited')
    release(await jsonAnswer(pin.DEFAULT_ASSOCIATION, DEFAULT + '/varanda.json')())
    t.is((await pending).association, pin.DEFAULT_ASSOCIATION)
    t.alike(statuses, ['live'])
    t.alike(stored().discovered, { v: 1, origin: DEFAULT, association: pin.DEFAULT_ASSOCIATION }, 'replaced')
  } finally {
    globalThis.fetch = realFetch
    await reset()
  }
})

test('node.js starts from the remembered answer and guards every connect step', (t) => {
  const fs = require('node:fs')
  const path = require('node:path')
  const source = fs.readFileSync(path.join(__dirname, '../src/node.js'), 'utf8')
  const calls = source.split('discoverConfig({').slice(1)
  t.is(calls.length, 2, 'both discoverConfig calls')
  for (const call of calls) t.ok(/^[^}]*preferRemembered: true/.test(call), 'preferRemembered: true')
  const start = source.indexOf('const connectNow = useCallback(')
  const end = source.indexOf('// One connect at a time', start)
  t.ok(start > 0 && end > start)
  const body = source.slice(start, end)
  const awaits = body.split('\n').filter((line) => /\bawait (connectNode|saveConfig|conn\.request\('sync\.status'\)|identity\.status\(\))/.test(line))
  t.is(awaits.length, 4, 'connectNode, saveConfig, sync.status, identity.status')
  for (const name of ['connectNode', 'saveConfig', "conn.request('sync.status')", 'identity.status()']) {
    const at = body.indexOf('await ' + name)
    // connectNode's call spans its callbacks: the check must come before the
    // connection is installed.
    const after = name === 'connectNode'
      ? body.slice(at, body.indexOf('setConnection(conn)', at))
      : body.slice(at).split('\n').slice(1, 5).join('\n')
    t.ok(/obsolete\(|isCurrent\(/.test(after), name + ' is followed by a token check')
  }
  const catchAt = body.indexOf('} catch (err) {\n      ')
  t.ok(/isCurrent\(|obsolete\(/.test(body.slice(catchAt, catchAt + 200)), 'the error path checks the token')
})

test('crypto polyfill: installs only when missing, Web Crypto contract', async (t) => {
  const calls = []
  globalThis.__stubRandom = (array) => {
    calls.push(array.byteLength)
    for (let i = 0; i < array.length; i++) array[i] = 0xab
    return array
  }
  const { installGetRandomValues } = await import('../src/cryptoPolyfill.native.js')
  t.ok(typeof globalThis.crypto.getRandomValues === 'function', 'the global one is kept')

  const existing = { getRandomValues: () => 'mine' }
  t.is(installGetRandomValues({ crypto: existing }, globalThis.__stubRandom), false)
  t.is(existing.getRandomValues(), 'mine', 'never clobbered')

  const subtle = {}
  const keep = { subtle }
  const scope = { crypto: keep }
  t.is(installGetRandomValues(scope, globalThis.__stubRandom), true)
  t.is(scope.crypto, keep, 'the existing crypto object is kept')
  t.is(scope.crypto.subtle, subtle)

  const bare = {}
  t.is(installGetRandomValues(bare, globalThis.__stubRandom), true)
  const a = new Uint32Array(4)
  t.is(bare.crypto.getRandomValues(a), a, 'returns the same array')
  t.is(a[0], 0xabababab, 'every byte of a wider element is filled')
  const backing = new Uint8Array(8)
  const view = new Uint8Array(backing.buffer, 2, 4)
  bare.crypto.getRandomValues(view)
  t.alike([...backing], [0, 0, 0xab, 0xab, 0xab, 0xab, 0, 0], 'only the view is filled')
  t.ok(bare.crypto.getRandomValues(new Uint8Array(65536)), '65536 bytes allowed')
  t.exception.all(() => bare.crypto.getRandomValues(new Uint8Array(65537)), /65536/)
  t.exception.all(() => bare.crypto.getRandomValues(new Float64Array(2)), /integer/)
  t.exception.all(() => bare.crypto.getRandomValues([1, 2]), /integer/)
  t.exception.all(() => bare.crypto.getRandomValues(new DataView(new ArrayBuffer(4))), /integer/)

  const broken = {}
  installGetRandomValues(broken, () => undefined)
  t.exception(() => broken.crypto.getRandomValues(new Uint8Array(4)), /no random source/)
  t.ok(calls.length > 0)
})

'use strict'

// src/configStore.web.js discoverConfig on a hosted page: preferRemembered
// returns the remembered association of this origin at once and revalidates in
// the background, and the association pin (src/associationPin.js) refuses a
// swapped key. location, localStorage and fetch are stubbed; no network.
const test = require('brittle')
const { register } = require('module')

// The sources import their siblings without an extension (Metro style): map
// relative extensionless specifiers to .js for Node.
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve (specifier, context, next) {
  if (/^\\.\\.?\\//.test(specifier) && !/\\.[a-z]+$/.test(specifier)) specifier += '.js'
  return next(specifier, context)
}`))

const ASSOC = 'ab'.repeat(32)
const OTHER = 'cd'.repeat(32)
const ORIGIN = 'https://example.test'
const DEFAULT_ORIGIN = 'https://bora.varanda.app'
const DISCOVERED_KEY = 'varanda-web-discovered'

const store = new Map()
const at = (origin) => {
  const url = new URL(origin)
  globalThis.location = { protocol: url.protocol, host: url.host, hostname: url.hostname, origin, hash: '' }
}
at(ORIGIN)
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)) },
  removeItem: (k) => { store.delete(k) }
}

let fetchImpl
globalThis.fetch = (...args) => fetchImpl(...args)

const answer = (body, { status = 200, contentType = 'application/json' } = {}) => async () => ({
  status,
  redirected: false,
  headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
  body: null,
  text: async () => body
})
const liveJson = (association, media) => answer(JSON.stringify(media ? { v: 1, association, media } : { v: 1, association }))
const remember = (association, origin = ORIGIN) => store.set(DISCOVERED_KEY, JSON.stringify({ v: 1, origin, association }))
const remembered = () => JSON.parse(store.get(DISCOVERED_KEY) || 'null')
const load = () => import('../src/configStore.web.js')
const pinModule = () => import('../src/associationPin.js')
const media = () => import('../src/installation.js')

// Each test starts on the custom origin, with no build pair and nothing stored.
function fresh (origin = ORIGIN) {
  store.clear()
  delete process.env.EXPO_PUBLIC_VARANDA_INSTALLATION
  delete process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION
  at(origin)
}

function deferred () {
  let resolve
  const promise = new Promise((_resolve) => { resolve = _resolve })
  return { promise, resolve }
}

test('remembered first: resolves before the fetch settles, then reports same', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  const gate = deferred()
  fetchImpl = async (...args) => { await gate.promise; return liveJson(ASSOC)(...args) }
  const statuses = []
  const verdict = deferred()
  const config = await discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s), onRevalidated: verdict.resolve })
  t.is(config.association, ASSOC)
  t.is(config.seederUrl, 'wss://example.test/seeder')
  t.alike(statuses, [{ source: 'remembered' }])
  gate.resolve()
  t.alike(await verdict.promise, { verdict: 'same' })
})

test('a different association on revalidation is refused: record and media unchanged', async (t) => {
  const { discoverConfig } = await load()
  const { STORED_REFUSED_TEXT } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh()
  remember(ASSOC)
  setMediaOrigin('https://old.example')
  try {
    fetchImpl = liveJson(OTHER, 'https://cdn.example')
    const verdict = deferred()
    const config = await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
    t.is(config.association, ASSOC)
    t.alike(await verdict.promise, { verdict: 'refused', reason: 'stored', error: STORED_REFUSED_TEXT }, 'no config carried')
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC }, 'the stored association is not replaced')
    t.is(mediaOrigin(), 'https://old.example', 'the refused answer\'s media is not applied')
  } finally {
    setMediaOrigin(null)
  }
})

test('a record unreadable during revalidation still refuses another association', async (t) => {
  const { discoverConfig } = await load()
  const { STORED_REFUSED_TEXT } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh()
  remember(ASSOC)
  setMediaOrigin('https://old.example')
  const { getItem, setItem } = globalThis.localStorage
  const writes = []
  try {
    fetchImpl = async (...args) => {
      // The fast path already read the record; from here on it cannot be read.
      globalThis.localStorage.getItem = (k) => { if (k === DISCOVERED_KEY) throw new Error('blocked'); return getItem(k) }
      globalThis.localStorage.setItem = (k, v) => { writes.push(k); setItem(k, v) }
      return liveJson(OTHER, 'https://cdn.example')(...args)
    }
    const verdict = deferred()
    const config = await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
    t.is(config.association, ASSOC)
    t.alike(await verdict.promise, { verdict: 'refused', reason: 'stored', error: STORED_REFUSED_TEXT }, 'the association the fast path returned still counts')
    t.alike(writes, [], 'nothing written')
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC }, 'the stored association is not replaced')
    t.is(mediaOrigin(), 'https://old.example', 'the refused answer\'s media is not applied')
  } finally {
    globalThis.localStorage.getItem = getItem
    globalThis.localStorage.setItem = setItem
    setMediaOrigin(null)
  }
})

// From the next call on, reads of the remembered record throw `failures`
// times (Infinity: every time) and writes are recorded. -> { writes, restore }.
function breakReads (failures = Infinity) {
  const { getItem, setItem } = globalThis.localStorage
  const writes = []
  let left = failures
  globalThis.localStorage.getItem = (k) => {
    if (k === DISCOVERED_KEY && left > 0) { left--; throw new Error('blocked') }
    return getItem(k)
  }
  globalThis.localStorage.setItem = (k, v) => { writes.push(k); setItem(k, v) }
  return {
    writes,
    restore: () => {
      globalThis.localStorage.getItem = getItem
      globalThis.localStorage.setItem = setItem
    }
  }
}

test('an unreadable record on the awaited live path: another key is not taken as a first contact', async (t) => {
  const { discoverConfig } = await load()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh()
  remember(ASSOC)
  setMediaOrigin('https://old.example')
  let broken = null
  try {
    fetchImpl = async (...args) => {
      broken = breakReads()
      return liveJson(OTHER, 'https://cdn.example')(...args)
    }
    const statuses = []
    t.is(await discoverConfig({ onStatus: (s) => statuses.push(s) }), null, 'nothing of the answer is used')
    t.alike(statuses, [{ source: 'none' }])
    t.alike(broken.writes, [], 'nothing written')
    t.is(mediaOrigin(), 'https://old.example', 'its media is not applied')
    broken.restore()
    broken = null
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC })
  } finally {
    if (broken) broken.restore()
    setMediaOrigin(null)
  }
})

test('a value that does not parse holds nothing to keep: the live answer is taken and repairs it', async (t) => {
  const { discoverConfig } = await load()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh()
  store.set(DISCOVERED_KEY, '{"v":1,"origin":"https://example.te')
  setMediaOrigin('https://old.example')
  try {
    fetchImpl = liveJson(OTHER, 'https://cdn.example')
    const statuses = []
    const config = await discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s) })
    t.is(config && config.association, OTHER)
    t.alike(statuses, [{ source: 'live', persisted: true }])
    t.is(mediaOrigin(), 'https://cdn.example')
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: OTHER }, 'the value is rewritten')
  } finally {
    setMediaOrigin(null)
  }
})

test('an unreadable record after a flagged one: the key read before the fetch still decides', async (t) => {
  const { discoverConfig } = await load()
  const { STORED_REFUSED_TEXT } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh()
  const flagged = { v: 1, origin: ORIGIN, association: ASSOC, invalid: true }
  store.set(DISCOVERED_KEY, JSON.stringify(flagged))
  setMediaOrigin('https://old.example')
  let broken = null
  try {
    fetchImpl = async (...args) => {
      broken = breakReads()
      return liveJson(OTHER, 'https://cdn.example')(...args)
    }
    const statuses = []
    t.is(await discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s) }), null)
    t.alike(statuses, [{ source: 'refused', reason: 'stored', error: STORED_REFUSED_TEXT }])
    t.alike(broken.writes, [], 'nothing written')
    t.is(mediaOrigin(), 'https://old.example', 'the refused media is not applied')
    broken.restore()
    broken = null
    t.alike(remembered(), flagged)
  } finally {
    if (broken) broken.restore()
    setMediaOrigin(null)
  }
})

test('a record removed during the fetch after a flagged one: the key read before the fetch still decides', async (t) => {
  const { discoverConfig } = await load()
  const { STORED_REFUSED_TEXT } = await pinModule()
  fresh()
  store.set(DISCOVERED_KEY, JSON.stringify({ v: 1, origin: ORIGIN, association: ASSOC, invalid: true }))
  fetchImpl = async (...args) => {
    globalThis.localStorage.removeItem(DISCOVERED_KEY)
    return liveJson(OTHER)(...args)
  }
  const statuses = []
  t.is(await discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s) }), null)
  t.alike(statuses, [{ source: 'refused', reason: 'stored', error: STORED_REFUSED_TEXT }])
  t.is(remembered(), null, 'nothing written')
})

test('an unreadable re-read with the same key revalidates as same and writes nothing', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  let broken = null
  try {
    fetchImpl = async (...args) => {
      // Only the revalidation's re-read fails; a later read would succeed.
      broken = breakReads(1)
      return liveJson(ASSOC)(...args)
    }
    const verdict = deferred()
    const config = await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
    t.is(config.association, ASSOC)
    t.alike(await verdict.promise, { verdict: 'same' })
    t.alike(broken.writes, [], 'nothing written after a failed read')
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC })
  } finally {
    if (broken) broken.restore()
  }
})

test('bad JSON reports invalid and flags the remembered record instead of forgetting it', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  fetchImpl = answer('not json')
  const verdict = deferred()
  const config = await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
  t.is(config.association, ASSOC)
  t.alike(await verdict.promise, { verdict: 'invalid' })
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC, invalid: true })
})

test('an invalid answer with nothing remembered writes nothing', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  fetchImpl = answer('not json')
  const statuses = []
  t.is(await discoverConfig({ onStatus: (s) => statuses.push(s) }), null)
  t.alike(statuses, [{ source: 'invalid' }])
  t.is(store.has(DISCOVERED_KEY), false)
})

test('a network error reports transport and keeps the remembered config', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  fetchImpl = async () => { throw new Error('offline') }
  const verdict = deferred()
  const config = await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
  t.is(config.association, ASSOC)
  t.alike(await verdict.promise, { verdict: 'transport' })
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC })
})

test('with nothing remembered the live path runs and onRevalidated is never called', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  fetchImpl = liveJson(ASSOC)
  let called = 0
  const statuses = []
  const config = await discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s), onRevalidated: () => { called++ } })
  t.is(config.association, ASSOC)
  t.alike(statuses, [{ source: 'live', persisted: true }])
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC })
  await new Promise((resolve) => setTimeout(resolve, 10))
  t.is(called, 0)
})

test('a record of another origin is ignored', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC, 'https://evil.example')
  fetchImpl = liveJson(OTHER)
  let called = 0
  const config = await discoverConfig({ preferRemembered: true, onRevalidated: () => { called++ } })
  t.is(config.association, OTHER, 'the live answer, not the foreign record')
  t.is(called, 0)
})

test('a stale discovery reports nothing and writes nothing', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  const gate = deferred()
  fetchImpl = async (...args) => { await gate.promise; return answer('not json')(...args) }
  let stale = 0
  await discoverConfig({ preferRemembered: true, onRevalidated: () => { stale++ } })
  fetchImpl = liveJson(ASSOC)
  const verdict = deferred()
  await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
  t.alike(await verdict.promise, { verdict: 'same' })
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(stale, 0)
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC }, 'the older invalid answer did not flag the newer record')
})

test('a stale accepted answer does not clear a newer invalid flag', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  const gate = deferred()
  fetchImpl = async (...args) => { await gate.promise; return liveJson(ASSOC)(...args) }
  let stale = 0
  await discoverConfig({ preferRemembered: true, onRevalidated: () => { stale++ } })
  fetchImpl = answer('not json')
  const verdict = deferred()
  await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
  t.alike(await verdict.promise, { verdict: 'invalid' })
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(stale, 0)
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC, invalid: true })
})

test('without preferRemembered the live answer is awaited as before', async (t) => {
  const { discoverConfig } = await load()
  fresh()
  remember(ASSOC)
  fetchImpl = liveJson(ASSOC)
  const statuses = []
  const config = await discoverConfig({ onStatus: (s) => statuses.push(s) })
  t.is(config.association, ASSOC)
  t.alike(statuses, [{ source: 'live', persisted: true }])
})

test('without preferRemembered a different association is refused and the remembered one kept', async (t) => {
  const { discoverConfig } = await load()
  const { STORED_REFUSED_TEXT } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh()
  remember(ASSOC)
  setMediaOrigin('https://old.example')
  try {
    fetchImpl = liveJson(OTHER, 'https://cdn.example')
    const statuses = []
    const config = await discoverConfig({ onStatus: (s) => statuses.push(s) })
    t.is(config.association, ASSOC, 'the usable remembered config')
    t.alike(statuses, [{ source: 'refused', reason: 'stored', error: STORED_REFUSED_TEXT }])
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC })
    t.is(mediaOrigin(), 'https://old.example')
  } finally {
    setMediaOrigin(null)
  }
})

test('default origin: an answer with another key is refused, nothing stored, media unchanged', async (t) => {
  const { discoverConfig } = await load()
  const { PIN_REFUSED_TEXT } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh(DEFAULT_ORIGIN)
  setMediaOrigin('https://old.example')
  try {
    fetchImpl = liveJson(OTHER, 'https://cdn.example')
    const statuses = []
    t.is(await discoverConfig({ preferRemembered: true, onStatus: (s) => statuses.push(s) }), null)
    t.alike(statuses, [{ source: 'refused', reason: 'pin', error: PIN_REFUSED_TEXT }])
    t.is(store.has(DISCOVERED_KEY), false)
    t.is(mediaOrigin(), 'https://old.example')
  } finally {
    setMediaOrigin(null)
  }
})

test('default origin: the built-in key is accepted and remembered', async (t) => {
  const { discoverConfig } = await load()
  const { DEFAULT_ASSOCIATION } = await pinModule()
  fresh(DEFAULT_ORIGIN)
  fetchImpl = liveJson(DEFAULT_ASSOCIATION)
  const statuses = []
  const config = await discoverConfig({ onStatus: (s) => statuses.push(s) })
  t.is(config.association, DEFAULT_ASSOCIATION)
  t.alike(statuses, [{ source: 'live', persisted: true }])
  t.alike(remembered(), { v: 1, origin: DEFAULT_ORIGIN, association: DEFAULT_ASSOCIATION })
})

test('default origin: media is used only on a varanda.app host', async (t) => {
  const { discoverConfig } = await load()
  const { DEFAULT_ASSOCIATION } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh(DEFAULT_ORIGIN)
  setMediaOrigin('https://old.example')
  try {
    fetchImpl = liveJson(DEFAULT_ASSOCIATION, 'https://media.varanda.app')
    t.is((await discoverConfig()).association, DEFAULT_ASSOCIATION)
    t.is(mediaOrigin(), 'https://media.varanda.app')

    fetchImpl = liveJson(DEFAULT_ASSOCIATION, 'https://cdn.example')
    t.is((await discoverConfig()).association, DEFAULT_ASSOCIATION, 'the answer is still accepted')
    t.is(mediaOrigin(), null, 'a media host outside varanda.app is left out')

    remember(DEFAULT_ASSOCIATION, DEFAULT_ORIGIN)
    setMediaOrigin('https://old.example')
    const verdict = deferred()
    await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
    t.alike(await verdict.promise, { verdict: 'same' })
    t.is(mediaOrigin(), null, 'nor on revalidation')

    fresh()
    fetchImpl = liveJson(ASSOC, 'https://cdn.example')
    await discoverConfig()
    t.is(mediaOrigin(), 'https://cdn.example', 'another installation keeps its media')
  } finally {
    setMediaOrigin(null)
  }
})

test('default origin: a remembered key revalidated with another is refused, record and media unchanged', async (t) => {
  const { discoverConfig } = await load()
  const { DEFAULT_ASSOCIATION, PIN_REFUSED_TEXT } = await pinModule()
  const { mediaOrigin, setMediaOrigin } = await media()
  fresh(DEFAULT_ORIGIN)
  remember(DEFAULT_ASSOCIATION, DEFAULT_ORIGIN)
  setMediaOrigin('https://old.example')
  try {
    fetchImpl = liveJson(OTHER, 'https://cdn.example')
    const verdict = deferred()
    const config = await discoverConfig({ preferRemembered: true, onRevalidated: verdict.resolve })
    t.is(config.association, DEFAULT_ASSOCIATION)
    t.alike(await verdict.promise, { verdict: 'refused', reason: 'pin', error: PIN_REFUSED_TEXT })
    t.alike(remembered(), { v: 1, origin: DEFAULT_ORIGIN, association: DEFAULT_ASSOCIATION })
    t.is(mediaOrigin(), 'https://old.example')
  } finally {
    setMediaOrigin(null)
  }
})

test('default origin: a build pair naming it cannot move the pin', async (t) => {
  const { discoverConfig } = await load()
  const { PIN_REFUSED_TEXT } = await pinModule()
  fresh(DEFAULT_ORIGIN)
  process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = DEFAULT_ORIGIN
  process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = OTHER
  fetchImpl = liveJson(OTHER)
  const statuses = []
  t.is(await discoverConfig({ onStatus: (s) => statuses.push(s) }), null)
  t.alike(statuses, [{ source: 'refused', reason: 'pin', error: PIN_REFUSED_TEXT }])
  t.is(store.has(DISCOVERED_KEY), false)
})

test('default origin: a hand-written foreign record is not usable and the pinned answer replaces it', async (t) => {
  const { discoverConfig } = await load()
  const { DEFAULT_ASSOCIATION } = await pinModule()
  fresh(DEFAULT_ORIGIN)
  remember(ASSOC, DEFAULT_ORIGIN)
  fetchImpl = async () => { throw new Error('offline') }
  const offline = []
  t.is(await discoverConfig({ onStatus: (s) => offline.push(s) }), null, 'not the offline fallback')
  t.alike(offline, [{ source: 'none' }])
  fetchImpl = liveJson(DEFAULT_ASSOCIATION)
  let called = 0
  const config = await discoverConfig({ preferRemembered: true, onRevalidated: () => { called++ } })
  t.is(config.association, DEFAULT_ASSOCIATION, 'not the fast path: the live answer was awaited')
  t.alike(remembered(), { v: 1, origin: DEFAULT_ORIGIN, association: DEFAULT_ASSOCIATION })
  await new Promise((resolve) => setTimeout(resolve, 10))
  t.is(called, 0)
})

test('an invalid answer cannot clear the way for another key', async (t) => {
  const { discoverConfig } = await load()
  const { STORED_REFUSED_TEXT } = await pinModule()
  fresh()
  remember(ASSOC)
  const run = async (options) => {
    const statuses = []
    const config = await discoverConfig({ ...options, onStatus: (s) => statuses.push(s) })
    return { config, statuses }
  }

  fetchImpl = answer('not json')
  t.alike(await run({}), { config: null, statuses: [{ source: 'invalid' }] })
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC, invalid: true })

  t.alike(await run({ onLine: false }), { config: null, statuses: [{ source: 'none' }] }, 'a flagged record is not the offline fallback')

  fetchImpl = liveJson(OTHER)
  t.alike(await run({ preferRemembered: true }), { config: null, statuses: [{ source: 'refused', reason: 'stored', error: STORED_REFUSED_TEXT }] })
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC, invalid: true })

  fetchImpl = liveJson(ASSOC)
  const back = await run({})
  t.is(back.config.association, ASSOC)
  t.alike(back.statuses, [{ source: 'live', persisted: true }])
  t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC }, 'the same key clears the flag')
})

test('build pair on a custom origin pins it', async (t) => {
  const { discoverConfig } = await load()
  const { PIN_REFUSED_TEXT, BUILD_REFUSED_TEXT } = await pinModule()
  const statusOf = async () => {
    const statuses = []
    const config = await discoverConfig({ onStatus: (s) => statuses.push(s) })
    return { config, statuses }
  }

  for (const spelling of [ORIGIN, ORIGIN + '/', ORIGIN + ':443']) {
    fresh()
    process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = spelling
    process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = ASSOC.toUpperCase()
    fetchImpl = liveJson(OTHER)
    t.alike(await statusOf(), { config: null, statuses: [{ source: 'refused', reason: 'pin', error: PIN_REFUSED_TEXT }] }, spelling + ': another key, even at first contact')
    t.is(store.has(DISCOVERED_KEY), false)
    fetchImpl = liveJson(ASSOC)
    const accepted = await statusOf()
    t.is(accepted.config.association, ASSOC, spelling + ': the paired key')
    t.alike(remembered(), { v: 1, origin: ORIGIN, association: ASSOC })
  }

  fresh()
  process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = ORIGIN
  process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = 'not-a-key'
  fetchImpl = liveJson(ASSOC)
  t.alike(await statusOf(), { config: null, statuses: [{ source: 'refused', reason: 'build', error: BUILD_REFUSED_TEXT }] }, 'a malformed key refuses everything')
  t.is(store.has(DISCOVERED_KEY), false)

  fresh('https://other.test')
  process.env.EXPO_PUBLIC_VARANDA_INSTALLATION = ORIGIN
  process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION = ASSOC
  fetchImpl = liveJson(OTHER)
  const elsewhere = await statusOf()
  t.is(elsewhere.config.association, OTHER, 'another origin is not pinned by the pair')
  fresh()
})

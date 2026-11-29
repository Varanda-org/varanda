'use strict'

// src/media/keptLoad.js: the kept store read before any fetch, the keep after
// a verified fetch, and the purges (wipe, author drop, range revoke) that
// bump the generation during a fetch. The store is an in-memory fake; the
// registry (src/localCaches.js) and revokeMedia (src/media/cache.js) are real.
const test = require('brittle')

const loadKeptMod = () => import('../src/media/keptLoad.js')
const loadCaches = () => import('../src/localCaches.js')
const loadCache = () => import('../src/media/cache.js')

const A = 'a1'.repeat(32)
const CORE = 'c3'.repeat(32)
const BYTES = new Uint8Array([1, 2, 3, 4])

const desc = (over = {}) => ({
  core: CORE,
  mime: 'image/jpeg',
  start: 1,
  blocks: 1,
  bytes: 4,
  sha256: 'e5'.repeat(32),
  width: 10,
  height: 20,
  ...over
})

// Every retainKept call of any fake store: the registered one is made by an
// earlier test.
const retained = []
// Every releaseKept of the registered store (the first registerKeptStore
// call, in the test below).
const boundReleases = []
// What every fake store's keepOnlyKeptAuthors answers (the deleted URIs on
// the phone, a promise on the web); undefined is a store that cannot say.
let keepOnlyAnswer

function fakeStore () {
  const files = new Map()
  const calls = { keptUrl: 0, keep: 0, dropKeptRanges: [], dropKeptAuthors: [], keepOnlyKeptAuthors: [], wipeKept: 0 }
  const name = (kind, author, d) => kind + '/' + author + '-' + d.core + '-' + d.start
  return {
    files,
    calls,
    keptUrl (kind, author, d) {
      calls.keptUrl++
      return files.get(name(kind, author, d)) || null
    },
    keep (kind, author, d, bytes) {
      calls.keep++
      const uri = 'file:///kept/' + name(kind, author, d)
      files.set(name(kind, author, d), uri)
      return uri
    },
    dropKeptRanges (ranges) { calls.dropKeptRanges.push(ranges); files.clear() },
    dropKeptAuthors (keys) { calls.dropKeptAuthors.push([...keys]); files.clear() },
    keepOnlyKeptAuthors (keys) { calls.keepOnlyKeptAuthors.push([...keys]); return keepOnlyAnswer },
    wipeKept () { calls.wipeKept++; files.clear() },
    retainKept (kinds, entries) { retained.push([kinds, entries]); files.clear() }
  }
}

function deferred () {
  let resolve
  const promise = new Promise((_resolve) => { resolve = _resolve })
  return { promise, resolve }
}

async function setup (over = {}) {
  const { loadKept } = await loadKeptMod()
  const { cacheGeneration, setAllowedAuthors } = await loadCaches()
  setAllowedAuthors(null)
  const store = fakeStore()
  const fetched = { n: 0 }
  const args = {
    kind: 'posts',
    author: A,
    d: desc(),
    persist: true,
    keptUrl: store.keptUrl,
    keep: store.keep,
    fetchBytes: async () => { fetched.n++; return BYTES },
    urlFromBytes: (bytes, mime) => 'blob:fresh-' + mime,
    generation: cacheGeneration,
    ...over
  }
  return { loadKept, store, fetched, args }
}

test('a kept hit calls neither fetchBytes nor keep', async (t) => {
  const { loadKept, store, fetched, args } = await setup()
  store.files.set('posts/' + A + '-' + CORE + '-1', 'file:///kept/hit')
  t.is(await loadKept(args), 'file:///kept/hit')
  t.is(fetched.n, 0)
  t.is(store.calls.keep, 0)
})

test('a miss with persist fetches once, keeps and returns the kept URI', async (t) => {
  const { loadKept, store, fetched, args } = await setup()
  const url = await loadKept(args)
  t.is(url, 'file:///kept/posts/' + A + '-' + CORE + '-1')
  t.is(fetched.n, 1)
  t.is(store.calls.keep, 1)
  t.is(await loadKept(args), url, 'the next load is a hit')
  t.is(fetched.n, 1)
})

test('keep returning null falls back to urlFromBytes', async (t) => {
  const { loadKept, args } = await setup({ keep: () => null })
  t.is(await loadKept(args), 'blob:fresh-image/jpeg')
})

test('persist false never calls keptUrl or keep', async (t) => {
  const { loadKept, store, fetched, args } = await setup({ persist: false })
  t.is(await loadKept(args), 'blob:fresh-image/jpeg')
  t.is(fetched.n, 1)
  t.is(store.calls.keptUrl, 0)
  t.is(store.calls.keep, 0)
})

test('an author that is not lowercase hex64 never touches the store', async (t) => {
  for (const author of [A.toUpperCase(), 'ab', 'zz'.repeat(32), null, undefined, 42]) {
    const { loadKept, store, fetched, args } = await setup({ author })
    t.is(await loadKept(args), 'blob:fresh-image/jpeg')
    t.is(fetched.n, 1)
    t.is(store.calls.keptUrl, 0)
    t.is(store.calls.keep, 0)
  }
})

test('bytes that fail validate are refused and not kept', async (t) => {
  const { loadKept, store, args } = await setup({ kind: 'avatars', validate: () => false })
  await t.exception(loadKept(args), /foto inválida/)
  t.is(store.calls.keep, 0)
  t.is(store.files.size, 0)
})

test('bytes that pass validate are kept', async (t) => {
  const seen = []
  const { loadKept, store, args } = await setup({ kind: 'avatars', validate: (b, d) => { seen.push([b, d]); return true } })
  t.ok((await loadKept(args)).startsWith('file:///kept/avatars/'))
  t.is(seen.length, 1)
  t.is(seen[0][0], BYTES)
  t.is(store.calls.keep, 1)
})

test('fetch errors pass through and nothing is kept', async (t) => {
  const { loadKept, store, args } = await setup({ fetchBytes: async () => { throw new Error('não encontrada') } })
  await t.exception(loadKept(args), /não encontrada/)
  t.is(store.calls.keep, 0)
})

test('registerKeptStore wires the registry and revokeMedia, once', async (t) => {
  const { registerKeptStore } = await loadKeptMod()
  const caches = await loadCaches()
  const { onRevokedRanges, revokeMedia } = await loadCache()
  const store = { ...fakeStore(), releaseKept: (uri) => boundReleases.push(uri) }
  const deps = { onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store }
  t.is(registerKeptStore(deps), true)
  t.is(registerKeptStore(deps), false, 'second call is a no-op')
  t.is(registerKeptStore({ ...deps, store: fakeStore() }), false)

  const g = caches.cacheGeneration()
  revokeMedia([{ core: CORE, start: 0, blocks: 2 }])
  t.is(store.calls.dropKeptRanges.length, 1)
  t.alike(store.calls.dropKeptRanges[0], [{ core: CORE, start: 0, blocks: 2 }])
  t.ok(caches.cacheGeneration() > g, 'a revoke bumps the generation')

  caches.wipeLocalCaches()
  t.is(store.calls.wipeKept, 1)
  caches.dropAuthors([A])
  t.alike(store.calls.dropKeptAuthors, [[A]])
  caches.keepOnlyAuthors(new Set([A]))
  t.alike(store.calls.keepOnlyKeptAuthors, [[A]])
})

// The purges below go through the real registry and revokeMedia; the
// registration from the test above is already in place for the revoke.
async function race (t, purge) {
  const { loadKept, store, args } = await setup()
  const gate = deferred()
  const pending = loadKept({ ...args, fetchBytes: () => gate.promise })
  await purge()
  gate.resolve(BYTES)
  t.is(await pending, 'blob:fresh-image/jpeg', 'shown from memory')
  t.is(store.calls.keep, 0, 'not kept')
  t.is(store.files.size, 0)
}

test('a wipe during the fetch prevents the keep', async (t) => {
  const caches = await loadCaches()
  await race(t, () => caches.wipeLocalCaches())
})

test('an author drop during the fetch prevents the keep', async (t) => {
  const caches = await loadCaches()
  await race(t, () => caches.dropAuthors([A]))
})

test('a range revoke during the fetch prevents the keep', async (t) => {
  const { revokeMedia } = await loadCache()
  await race(t, () => revokeMedia([{ core: CORE, start: 1, blocks: 1 }]))
})

test('a keepOnlyAuthors during the fetch prevents the keep', async (t) => {
  const caches = await loadCaches()
  await race(t, () => caches.keepOnlyAuthors(new Set()))
})

test('a purge clears the in-memory URL cache so the next request loads again', async (t) => {
  const { registerKeptStore } = await loadKeptMod()
  const caches = await loadCaches()
  const { createMediaCache, onRevokedRanges } = await loadCache()
  const released = []
  const cache = createMediaCache({ max: 8, concurrency: 2, revoke: (url) => released.push(url) })
  registerKeptStore({ onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store: fakeStore(), cache })
  const purges = [
    () => caches.wipeLocalCaches(),
    () => caches.dropAuthors([A]),
    () => caches.keepOnlyAuthors(new Set())
  ]
  for (const purge of purges) {
    let loads = 0
    const load = async () => { loads++; return 'file:///kept/posts/x' + loads }
    t.is(await cache.get('k', load), 'file:///kept/posts/x1')
    t.is(await cache.get('k', load), 'file:///kept/posts/x1', 'served from memory')
    purge()
    t.is(cache.peek('k'), null, 'the entry is gone')
    t.is(await cache.get('k', load), 'file:///kept/posts/x2', 'loaded again')
    t.is(loads, 2)
    cache.clear()
  }
  t.ok(released.includes('file:///kept/posts/x1'), 'cleared URLs go through revoke')
})

// A keep-only (the follow list arriving) deletes only the kept files of
// authors no longer followed: the photos already on screen keep their URLs.
async function keepOnlyCache (t) {
  const { registerKeptStore } = await loadKeptMod()
  const caches = await loadCaches()
  const { createMediaCache, onRevokedRanges } = await loadCache()
  const released = []
  const cache = createMediaCache({ max: 8, concurrency: 2, revoke: (url) => released.push(url) })
  registerKeptStore({ onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store: fakeStore(), cache })
  t.teardown(() => { keepOnlyAnswer = undefined })
  await cache.get('gone', async () => 'file:///kept/posts/gone')
  await cache.get('kept', async () => 'file:///kept/posts/kept')
  await cache.get('shown', async () => 'blob:shown')
  return { caches, cache, released }
}

const settleLoads = () => new Promise((resolve) => setImmediate(resolve))

test('a keep-only lets go of only the kept files it deleted', async (t) => {
  const { caches, cache, released } = await keepOnlyCache(t)
  const { registerKeptStore } = await loadKeptMod()
  const { onRevokedRanges } = await loadCache()
  let plainCleared = 0
  registerKeptStore({ onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store: fakeStore(), cache: { clear () { plainCleared++ } } })
  keepOnlyAnswer = ['file:///kept/posts/gone']
  caches.keepOnlyAuthors(new Set([A]))
  t.is(cache.peek('gone'), null, 'the deleted file is forgotten')
  t.is(cache.peek('kept'), 'file:///kept/posts/kept', 'a kept file that stays still answers')
  t.is(cache.peek('shown'), 'blob:shown', 'a fetched photo on screen is not released')
  t.alike(released, ['file:///kept/posts/gone'])
  t.is(plainCleared, 1, 'a cache that cannot forget one URL is cleared')
})

test('a keep-only that deleted nothing leaves the memory cache and loads in flight alone', async (t) => {
  const { caches, cache, released } = await keepOnlyCache(t)
  const gate = deferred()
  let loads = 0
  const pending = cache.get('loading', () => { loads++; return gate.promise })
  await settleLoads()
  t.is(loads, 1, 'the load is running')
  keepOnlyAnswer = []
  caches.keepOnlyAuthors(new Set([A]))
  gate.resolve('blob:loaded')
  t.is(await pending, 'blob:loaded')
  t.is(loads, 1, 'no second load')
  for (const key of ['gone', 'kept', 'shown', 'loading']) t.ok(cache.peek(key) !== null, key + ' stays')
  t.alike(released, [])
})

test('a keep-only answered later (the web store) leaves the memory cache alone', async (t) => {
  const { caches, cache, released } = await keepOnlyCache(t)
  keepOnlyAnswer = Promise.resolve(true)
  caches.keepOnlyAuthors(new Set([A]))
  await keepOnlyAnswer
  for (const key of ['gone', 'kept', 'shown']) t.ok(cache.peek(key) !== null, key + ' stays')
  t.alike(released, [])
})

test('a load that read a file the keep-only deleted is not stored and runs again', async (t) => {
  const { caches, cache, released } = await keepOnlyCache(t)
  const gate = deferred()
  const urls = [gate.promise, Promise.resolve('file:///kept/posts/again')]
  let loads = 0
  const pending = cache.get('k', () => urls[loads++])
  await settleLoads()
  t.is(loads, 1, 'the load is running')
  keepOnlyAnswer = ['file:///kept/posts/gone']
  caches.keepOnlyAuthors(new Set([A]))
  gate.resolve('file:///kept/posts/gone')
  t.is(await pending, 'file:///kept/posts/again')
  t.is(loads, 2)
  t.is(cache.peek('k'), 'file:///kept/posts/again')
  t.is(cache.peek('shown'), 'blob:shown')
  t.is(released.filter((url) => url === 'file:///kept/posts/gone').length, 2, 'the stored entry and the late read are both released')
})

test('a load queued behind the limit before a wipe does not keep after it', async (t) => {
  const { loadKept } = await loadKeptMod()
  const caches = await loadCaches()
  const { createMediaCache } = await loadCache()
  const cache = createMediaCache({ max: 8, concurrency: 1 })
  const store = fakeStore()
  const gate = deferred()
  const first = cache.get('busy', () => gate.promise)
  t.is(cache.waiting, 0)
  const requestedGeneration = caches.cacheGeneration()
  const queued = cache.get('k', () => loadKept({
    kind: 'posts',
    author: A,
    d: desc(),
    persist: true,
    keptUrl: store.keptUrl,
    keep: store.keep,
    fetchBytes: async () => BYTES,
    urlFromBytes: (bytes, mime) => 'blob:fresh-' + mime,
    generation: caches.cacheGeneration,
    requestedGeneration
  }))
  t.is(cache.waiting, 1, 'the second load waits')
  caches.wipeLocalCaches()
  gate.resolve('blob:busy')
  await first
  t.is(await queued, 'blob:fresh-image/jpeg', 'shown from memory')
  t.is(store.calls.keep, 0, 'not kept')
  t.is(store.files.size, 0)
})

// Kept-only mode (src/ui/MediaView.js KeptOnlyContext, A Rua's cold-start
// preview): MediaView and Avatar load react-native, so their text is checked.
test('kept-only mode reads keptUrl and never reaches the loader or the fetch', (t) => {
  const fs = require('fs')
  const path = require('path')
  const strip = (src) => src.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m, str) => str || ' ')
  const media = strip(fs.readFileSync(path.join(__dirname, '../src/ui/MediaView.js'), 'utf8'))
  const avatar = strip(fs.readFileSync(path.join(__dirname, '../src/ui/Avatar.js'), 'utf8'))
  t.ok(media.includes('export const KeptOnlyContext = createContext(false)'), 'off by default')
  const helper = media.slice(media.indexOf('export function keptOnlyUrl'), media.indexOf('function useMedia'))
  t.ok(helper.includes('keptStore.keptUrl(kind, author, d)'))
  t.absent(/fetch|loadKept|cache\./.test(helper), 'the helper only reads the kept store')
  t.ok(media.includes('const canFetch = !keptOnly && hosted === true'), 'no fetch, no cache peek in kept-only mode')
  t.ok(media.includes('const hosted = useHosted()'), 'only the hosted flag, not the node value')
  t.ok(media.includes("keptOnlyUrl('posts', author, descriptor, persist)"))
  t.ok(media.includes("if (keptOnly) return kept !== null ? { state: 'ok', url: kept, retry: undefined } : { state: 'loading', url: null, retry: undefined }"), 'a miss is the loading tile')
  t.ok(avatar.includes('const canFetch = !keptOnly && hosted === true'), 'the avatar key stays null, so its loader never runs')
  t.ok(avatar.includes('const hosted = useHosted()'), 'only the hosted flag, not the node value')
  t.ok(avatar.includes("keptOnlyUrl('avatars', publicKey, picture, persist)"))
  t.ok(avatar.includes('if (keptOnly) return { url: kept, key: keptKey, reload: null }'), 'a miss is the initials, and an error never reloads')
})

test('an author outside the known allowed set is shown but not kept', async (t) => {
  const caches = await loadCaches()
  t.teardown(() => caches.setAllowedAuthors(null))
  caches.wipeLocalCaches()
  const { loadKept, store, fetched, args } = await setup()
  caches.setAllowedAuthors(new Set(['b2'.repeat(32)]))
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'still shown')
  t.is(fetched.n, 1)
  t.is(store.calls.keep, 0, 'not kept')
  caches.setAllowedAuthors(new Set([A]))
  t.is(await loadKept(args), 'file:///kept/posts/' + A + '-' + CORE + '-1', 'inside the set: kept')
  t.is(store.calls.keep, 1)
  store.files.clear()
  caches.setAllowedAuthors(null)
  t.is(await loadKept(args), 'file:///kept/posts/' + A + '-' + CORE + '-1', 'no set known: kept')
  t.is(store.calls.keep, 2)
})

test('an evicted or cleared URL releases the kept file through the caller\'s store', async (t) => {
  const { registerKeptStore } = await loadKeptMod()
  const caches = await loadCaches()
  const { createMediaCache, onRevokedRanges } = await loadCache()
  const released = []
  const store = { ...fakeStore(), releaseKept: (url) => released.push(url) }
  const cache = createMediaCache({ max: 1, revoke: () => {} })
  const deps = { onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store, cache }
  registerKeptStore(deps)
  registerKeptStore(deps)
  await cache.get('a', async () => 'file:///kept/posts/a')
  await cache.get('b', async () => 'file:///kept/posts/b')
  t.alike(released, ['file:///kept/posts/a'], 'LRU eviction releases once')
  caches.wipeLocalCaches()
  t.alike(released, ['file:///kept/posts/a', 'file:///kept/posts/b'], 'a purge clears and releases')
  const plain = createMediaCache({ max: 1, revoke: () => {} })
  registerKeptStore({ ...deps, store: fakeStore(), cache: plain })
  await plain.get('c', async () => 'file:///kept/posts/c')
  await plain.get('d', async () => 'file:///kept/posts/d')
  t.is(released.length, 2, 'a store without releaseKept is not called')
})

// Avatar persist means 'keep on disk': only the own key or a followed one.
test('source: avatar call sites persist only own or followed keys', (t) => {
  const fs = require('fs')
  const path = require('path')
  const read = (file) => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8')
  const pessoas = read('screens/Pessoas.js')
  t.ok(pessoas.includes("picture={pickAvatar(profile, row)} persist={typeof own === 'string' && row.key === own} />"), 'Pessoas: the own row only')
  t.ok(pessoas.includes('<OwnRow row={item} own={own} profile={profile} onOpen={onOpenMember} />'))
  t.ok(read('screens/PaginaAjustes.js').includes('publicKey={personKey} size={40} picture={(profile || {}).avatar} persist={false} />'), 'PaginaAjustes: roster never kept')
  t.ok(read('screens/Paginas.js').includes('publicKey={pageKey} size={44} picture={(profile || {}).avatar} persist={false} />'), 'Paginas: pages never kept')
  for (const file of ['screens/Pessoas.js', 'screens/PaginaAjustes.js', 'screens/Paginas.js']) {
    t.absent(/<Avatar[^>]*\spersist\s*\/>/.test(read(file)), file + ': no bare persist')
  }
  const strip = read('ui/MomentosStrip.js')
  t.ok(strip.includes('liveAuthors(data.authors, now)') && strip.includes('publicKey={ownKey}'), 'MomentosStrip: moments.read authors and the own key')
  t.ok(read('screens/Momentos.js').includes('viewerRings({ authors: data.authors, own: data.own, ownKey: own'), 'Momentos: moments.read authors and the own key')
})

test('a dropped author is shown but not kept, even when the allowed set lists them', async (t) => {
  const caches = await loadCaches()
  t.teardown(() => caches.wipeLocalCaches())
  caches.wipeLocalCaches()
  const { loadKept, store, args } = await setup()
  caches.dropAuthors([A])
  caches.keepOnlyAuthors(new Set([A]))
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'shown')
  t.is(store.calls.keep, 0, 'not kept again')
})

test('storeKindOf sends peek photos to their own kinds', async (t) => {
  const { storeKindOf } = await loadKeptMod()
  t.is(storeKindOf('posts', 'peek'), 'peekPosts')
  t.is(storeKindOf('avatars', 'peek'), 'peekAvatars')
  t.is(storeKindOf('posts', true), 'posts')
  t.is(storeKindOf('avatars', true), 'avatars')
  t.is(storeKindOf('posts', false), 'posts')
})

const STRANGER = 'b2'.repeat(32)

async function peekSetup (over = {}) {
  const lc = await loadCaches()
  lc.wipeLocalCaches()
  const s = await setup({ author: STRANGER, persist: 'peek', ...over })
  lc.setAllowedAuthors([A])
  return { ...s, lc }
}

// Enough timer turns for the held peek photos to be written slice by slice.
const settleHeld = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

test('a peek photo is kept in the peek kind only once block.list answered', async (t) => {
  const { loadKept, store, fetched, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'blocks unknown: shown, not kept at once')
  t.is(store.calls.keep, 0)
  t.is(fetched.n, 1)
  lc.noteBlocksKnown(lc.wipeEpoch())
  t.is(store.calls.keep, 0, 'not written within the call that opens the gate')
  await settleHeld()
  t.is(store.calls.keep, 1, 'kept once the gate opens, from the bytes already fetched')
  const uri = await loadKept(args)
  t.is(uri, 'file:///kept/peekPosts/' + STRANGER + '-' + CORE + '-1', 'kept under peekPosts')
  t.is(await loadKept(args), uri, 'read back from the peek kind')
  t.is(fetched.n, 1, 'the hit needs no fetch')
  t.is(await loadKept({ ...args, kind: 'avatars', persist: true }), 'blob:fresh-image/jpeg', 'persist true for a stranger outside the allowed set is not kept')
  t.absent(store.files.has('posts/' + STRANGER + '-' + CORE + '-1'), 'nothing in the main kinds')
})

test('a peek photo of a followed or blocked author is never kept', async (t) => {
  const { loadKept, store, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  t.is(await loadKept({ ...args, author: A }), 'blob:fresh-image/jpeg', 'followed: main kinds only')
  lc.dropAuthors([STRANGER])
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'blocked: not kept')
  t.is(store.calls.keep, 0)
})

const peekName = (d) => 'peekPosts/' + STRANGER + '-' + CORE + '-' + d.start

// A peek photo fetched before the gate opened: shown, held, not yet kept.
async function heldPeek (t, over = {}) {
  const s = await peekSetup(over)
  t.teardown(() => s.lc.wipeLocalCaches())
  s.lc.setAllowedAuthors(null)
  t.is(await s.loadKept(s.args), 'blob:fresh-image/jpeg', 'shown')
  t.is(s.store.calls.keep, 0, 'not kept at once')
  return s
}

async function openGate (lc, allowed = [A]) {
  lc.noteBlocksKnown(lc.wipeEpoch())
  lc.setAllowedAuthors(allowed)
  await settleHeld()
}

test('kept once the gate opens', async (t) => {
  const { loadKept, store, args, lc } = await heldPeek(t)
  lc.noteBlocksKnown(lc.wipeEpoch())
  await settleHeld()
  t.is(store.calls.keep, 0, 'the blocks alone do not open it')
  lc.setAllowedAuthors([A])
  await settleHeld()
  t.is(store.calls.keep, 1, 'noteBlocksKnown and setAllowedAuthors')
  t.ok(store.files.has(peekName(args.d)), 'in the peek kind')

  lc.wipeLocalCaches()
  lc.noteBlocksKnown(lc.wipeEpoch())
  const d2 = desc({ start: 2 })
  t.is(await loadKept({ ...args, d: d2 }), 'blob:fresh-image/jpeg')
  t.is(store.calls.keep, 1)
  keepOnlyAnswer = []
  t.teardown(() => { keepOnlyAnswer = undefined })
  lc.keepOnlyAuthors(new Set([A]))
  await settleHeld()
  t.is(store.calls.keep, 2, 'keepOnlyAuthors, though it bumps the generation')
  t.ok(store.files.has(peekName(d2)))
})

test('a held peek photo is not kept after a wipe, a drop or a revoke', async (t) => {
  const { revokeMedia } = await loadCache()
  const purges = {
    wipe: (lc) => lc.wipeLocalCaches(),
    'drop of the author': (lc) => lc.dropAuthors([STRANGER]),
    'drop of another author': (lc) => lc.dropAuthors(['d4'.repeat(32)]),
    'range revoke': () => revokeMedia([{ core: CORE, start: 1, blocks: 1 }])
  }
  for (const [name, purge] of Object.entries(purges)) {
    const { store, lc } = await heldPeek(t)
    purge(lc)
    await openGate(lc)
    t.is(store.calls.keep, 0, name)
  }
})

test('a held peek photo of an author who turned out followed is not kept', async (t) => {
  const { store, lc } = await heldPeek(t)
  await openGate(lc, [A, STRANGER])
  t.is(store.calls.keep, 0)
  t.is(store.files.size, 0, 'in no kind')
})

test('a held peek photo a later retain did not name is not kept', async (t) => {
  const { retainKept } = await loadKeptMod()
  const { loadKept, store, args, lc } = await heldPeek(t)
  const named = desc({ start: 2 })
  t.is(await loadKept({ ...args, d: named }), 'blob:fresh-image/jpeg')
  retainKept(['peekPosts', 'peekAvatars'], [{ kind: 'peekPosts', author: STRANGER, d: named }])
  await openGate(lc)
  t.is(store.calls.keep, 1, 'only the named one')
  t.ok(store.files.has(peekName(named)))
  t.absent(store.files.has(peekName(args.d)))
})

test('a held peek photo older than 60 s is not kept', async (t) => {
  const { setPeekHeldClockForTests } = await loadKeptMod()
  let now = 1000
  setPeekHeldClockForTests(() => now)
  t.teardown(() => setPeekHeldClockForTests(null))
  const { loadKept, store, args, lc } = await heldPeek(t)
  now += 30000
  const fresh = desc({ start: 2 })
  await loadKept({ ...args, d: fresh })
  now += 30001
  await openGate(lc)
  t.is(store.calls.keep, 1, 'only the one within 60 s')
  t.ok(store.files.has(peekName(fresh)))
  t.absent(store.files.has(peekName(args.d)))
})

test('the held peek photos stay within 64 entries and 4 MiB', async (t) => {
  const { loadKept, store, args, lc } = await heldPeek(t)
  for (let i = 2; i <= 65; i++) await loadKept({ ...args, d: desc({ start: i }) })
  await openGate(lc)
  t.is(store.calls.keep, 64, '64 of 65 kept')
  t.absent(store.files.has(peekName(args.d)), 'the oldest went first')
  t.ok(store.files.has(peekName(desc({ start: 65 }))))

  const MiB = 1024 * 1024
  const big = await heldPeek(t, { fetchBytes: async () => new Uint8Array(MiB) })
  for (let i = 2; i <= 5; i++) await big.loadKept({ ...big.args, d: desc({ start: i }) })
  await big.loadKept({ ...big.args, d: desc({ start: 6 }), fetchBytes: async () => new Uint8Array(4 * MiB + 1) })
  await openGate(big.lc)
  t.is(big.store.calls.keep, 4, '4 MiB of 5 MiB kept')
  t.absent(big.store.files.has(peekName(big.args.d)), 'the oldest went first')
  t.absent(big.store.files.has(peekName(desc({ start: 6 }))), 'one photo over 4 MiB is never held')
  t.ok(big.store.files.has(peekName(desc({ start: 5 }))))
})

test('a held peek photo written once the gate opens is released, so trim may delete it', async (t) => {
  const { store, args, lc } = await heldPeek(t)
  const before = boundReleases.length
  await openGate(lc)
  t.is(store.calls.keep, 1)
  t.alike(boundReleases.slice(before), ['file:///kept/' + peekName(args.d)], 'no screen holds its URI')
})

test('a held peek photo a load already kept is neither written again nor released', async (t) => {
  const { loadKept, store, args, lc } = await heldPeek(t)
  const before = boundReleases.length
  lc.noteBlocksKnown(lc.wipeEpoch())
  lc.setAllowedAuthors([A])
  const uri = await loadKept(args)
  t.is(uri, 'file:///kept/' + peekName(args.d), 'kept by a load before the held write ran, and shown')
  t.is(store.calls.keep, 1)
  await settleHeld()
  t.is(store.calls.keep, 1, 'not written again')
  t.is(boundReleases.length, before, 'the screen still holds it')
})

test('held peek photos expire on a timer, with no write', async (t) => {
  const { setPeekHeldClockForTests, peekHeldForTests } = await loadKeptMod()
  let now = 1000
  const armed = []
  const timers = {
    setTimeout: (fn, ms) => { armed.push({ fn, ms }); return armed.length },
    clearTimeout: (h) => { if (armed[h - 1]) armed[h - 1].fn = null }
  }
  setPeekHeldClockForTests(() => now, timers)
  t.teardown(() => setPeekHeldClockForTests(null))
  const { loadKept, store, args, lc } = await heldPeek(t)
  t.is(armed.length, 1, 'one timer')
  t.is(armed[0].ms, 60001, 'for the oldest entry\'s deadline')
  now += 30000
  await loadKept({ ...args, d: desc({ start: 2 }) })
  t.is(armed.length, 1, 'not armed again while one runs')
  t.alike(peekHeldForTests(), { size: 2, bytes: 8 })
  now += 30001
  armed[0].fn()
  t.alike(peekHeldForTests(), { size: 1, bytes: 4 }, 'the expired one is gone')
  t.is(armed.length, 2, 'armed again for the next one')
  t.is(armed[1].ms, 30000)
  now += 30000
  armed[1].fn()
  t.alike(peekHeldForTests(), { size: 0, bytes: 0 }, 'all gone')
  t.is(armed.length, 2, 'nothing left to arm')
  t.is(store.calls.keep, 0, 'expiry writes nothing')
  await openGate(lc)
  t.is(store.calls.keep, 0)

  lc.setAllowedAuthors(null)
  await loadKept({ ...args, d: desc({ start: 3 }) })
  t.is(armed.length, 3)
  lc.wipeLocalCaches()
  t.is(armed[2].fn, null, 'a purge stops the timer')
  t.alike(peekHeldForTests(), { size: 0, bytes: 0 })
})

// A peek fetch in flight while keepOnlyAuthors (ARua's follow list) opens
// the gate: its generation bump is no purge.
async function flightPeek (t) {
  const gate = deferred()
  const s = await peekSetup({ fetchBytes: () => gate.promise })
  t.teardown(() => s.lc.wipeLocalCaches())
  keepOnlyAnswer = []
  t.teardown(() => { keepOnlyAnswer = undefined })
  s.lc.setAllowedAuthors(null)
  const pending = s.loadKept(s.args)
  await new Promise((resolve) => setImmediate(resolve))
  return { ...s, gate, pending }
}

test('a peek fetch in flight across keepOnlyAuthors is kept', async (t) => {
  const a = await flightPeek(t)
  a.lc.noteBlocksKnown(a.lc.wipeEpoch())
  a.lc.keepOnlyAuthors(new Set([A]))
  a.gate.resolve(BYTES)
  t.is(await a.pending, 'file:///kept/' + peekName(a.args.d), 'kept at once: the gate opened')
  t.is(a.store.calls.keep, 1)

  const b = await flightPeek(t)
  b.lc.keepOnlyAuthors(new Set([A]))
  b.gate.resolve(BYTES)
  t.is(await b.pending, 'blob:fresh-image/jpeg', 'blocks still unknown: shown')
  t.is(b.store.calls.keep, 0)
  b.lc.noteBlocksKnown(b.lc.wipeEpoch())
  await settleHeld()
  t.is(b.store.calls.keep, 1, 'held, then kept once the blocks are known')
})

test('a peek fetch in flight across a wipe, a drop or a revoke is not kept, even when keepOnlyAuthors follows', async (t) => {
  const { revokeMedia } = await loadCache()
  const purges = {
    wipe: (lc) => lc.wipeLocalCaches(),
    'drop of another author': (lc) => lc.dropAuthors(['d4'.repeat(32)]),
    'range revoke': () => revokeMedia([{ core: CORE, start: 1, blocks: 1 }])
  }
  for (const [name, purge] of Object.entries(purges)) {
    const s = await flightPeek(t)
    purge(s.lc)
    s.lc.noteBlocksKnown(s.lc.wipeEpoch())
    s.lc.keepOnlyAuthors(new Set([A]))
    s.gate.resolve(BYTES)
    t.is(await s.pending, 'blob:fresh-image/jpeg', name + ': shown')
    await settleHeld()
    t.is(s.store.calls.keep, 0, name + ': not kept')
  }
})

test('a peek load queued across a revoke is not kept, even when keepOnlyAuthors opens the gate during its fetch', async (t) => {
  const { revokeMedia } = await loadCache()
  const gate = deferred()
  const { loadKept, store, args, lc } = await peekSetup({ fetchBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  keepOnlyAnswer = []
  t.teardown(() => { keepOnlyAnswer = undefined })
  lc.noteBlocksKnown(lc.wipeEpoch())
  lc.setAllowedAuthors(null)
  const requestedGeneration = lc.cacheGeneration()
  revokeMedia([{ core: CORE, start: 1, blocks: 1 }])
  const pending = loadKept({ ...args, requestedGeneration })
  await new Promise((resolve) => setImmediate(resolve))
  lc.keepOnlyAuthors(new Set([A]))
  gate.resolve(BYTES)
  t.is(await pending, 'blob:fresh-image/jpeg', 'shown')
  await settleHeld()
  t.is(store.calls.keep, 0, 'not kept')
})

test('a blocked author\'s peek copy is not read back', async (t) => {
  const { loadKept, store, fetched, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  store.files.set('peekPosts/' + STRANGER + '-' + CORE + '-1', 'file:///kept/old')
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'blocks unknown: the copy is not read')
  t.is(store.calls.keptUrl, 0)
  t.is(fetched.n, 1)
})

test('a seeded list reads a peek copy back before block.list answers', async (t) => {
  const { loadKept, store, fetched, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  store.files.set('peekPosts/' + STRANGER + '-' + CORE + '-1', 'file:///kept/peek')
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'no list: fetched instead')
  t.is(store.calls.keptUrl, 0)
  t.is(fetched.n, 1)
  lc.noteBlocksSeeded(lc.wipeEpoch())
  t.is(await loadKept(args), 'file:///kept/peek', 'seeded: read')
  t.is(fetched.n, 1, 'no fetch')
  lc.setAllowedAuthors(null)
  t.is(await loadKept(args), 'file:///kept/peek', 'no follow set needed')
  t.is(fetched.n, 1)
})

test('a seeded list never reads a denied author\'s peek copy', async (t) => {
  const { loadKept, store, fetched, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  store.files.set('peekPosts/' + STRANGER + '-' + CORE + '-1', 'file:///kept/peek')
  lc.noteBlocksSeeded(lc.wipeEpoch())
  lc.denyAuthors([STRANGER])
  t.is(await loadKept(args), 'blob:fresh-image/jpeg')
  t.is(store.calls.keptUrl, 0)
  t.is(store.calls.keep, 0)
  t.is(fetched.n, 1)
})

test('a peek fetch under only a seeded list is not kept', async (t) => {
  const { loadKept, store, fetched, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksSeeded(lc.wipeEpoch())
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'shown, not kept')
  t.is(store.calls.keptUrl, 1, 'the store was asked')
  t.is(store.calls.keep, 0)
  t.is(fetched.n, 1)
  lc.setAllowedAuthors(null)
  t.is(await loadKept(args), 'blob:fresh-image/jpeg')
  t.is(store.calls.keep, 0, 'nor without a follow set')
})

test('keptBytes: a seeded list reads the peek kind held as bytes', async (t) => {
  const reads = []
  const { loadKept, fetched, args, lc } = await peekSetup({
    keptBytes: async (kind) => { reads.push(kind); return new Uint8Array([6, 6, 6, 6]) },
    urlFromBytes: (bytes, mime) => 'blob:held-' + bytes[0]
  })
  t.teardown(() => lc.wipeLocalCaches())
  t.is(await loadKept({ ...args, urlFromBytes: (bytes, mime) => 'blob:fresh-' + mime }), 'blob:fresh-image/jpeg', 'no list: fetched')
  t.alike(reads, [], 'nothing read')
  lc.noteBlocksSeeded(lc.wipeEpoch())
  t.is(await loadKept(args), 'blob:held-6')
  t.alike(reads, ['peekPosts'])
  t.is(fetched.n, 1, 'only the first load fetched')
})

test('a purge during a peek fetch prevents the keep', async (t) => {
  const gate = deferred()
  const { loadKept, store, args, lc } = await peekSetup({ fetchBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  lc.dropAuthors(['d4'.repeat(32)])
  gate.resolve(BYTES)
  t.is(await pending, 'blob:fresh-image/jpeg')
  t.is(store.calls.keep, 0)
})

test('keptBytes: a hit of the right size makes no fetch; a wrong size or failure falls through', async (t) => {
  const urls = []
  const reads = []
  const answer = { value: new Uint8Array([9, 9, 9, 9]) }
  const { loadKept, fetched, args } = await setup({
    keptBytes: async (kind, author, d) => { reads.push(kind); return answer.value },
    urlFromBytes: (bytes, mime) => { urls.push([...bytes]); return 'blob:held-' + mime }
  })
  t.is(await loadKept(args), 'blob:held-image/jpeg')
  t.is(fetched.n, 0, 'no fetch')
  t.alike(urls, [[9, 9, 9, 9]])
  t.alike(reads, ['posts'])
  answer.value = new Uint8Array([9, 9, 9])
  t.is(await loadKept(args), 'file:///kept/posts/' + A + '-' + CORE + '-1', 'wrong size: fetched and kept')
  t.is(fetched.n, 1)
  const failing = await setup({ keptBytes: async () => { throw new Error('idb') } })
  t.is(await failing.loadKept(failing.args), 'file:///kept/posts/' + A + '-' + CORE + '-1', 'a failed read falls through to the fetch')
  t.is(failing.fetched.n, 1)
  const invalid = await setup({ keptBytes: async () => new Uint8Array(4), validate: (bytes) => bytes[0] !== 0 })
  await invalid.loadKept(invalid.args)
  t.is(invalid.fetched.n, 1, 'held bytes that fail validate fall through')
  const off = await setup({ persist: false, keptBytes: async () => { throw new Error('must not read') } })
  t.is(await off.loadKept(off.args), 'blob:fresh-image/jpeg', 'persist false reads nothing')
})

test('keptBytes: a purge during the read discards its bytes', async (t) => {
  const lc = await loadCaches()
  const gate = deferred()
  const { loadKept, fetched, args } = await setup({ keptBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  lc.bumpCacheGeneration()
  gate.resolve(new Uint8Array(4))
  await pending
  t.is(fetched.n, 1, 'fetched instead')
})

test('retainKept goes through the registered store and leaves the generation and memory alone', async (t) => {
  const { registerKeptStore, retainKept } = await loadKeptMod()
  const caches = await loadCaches()
  const { createMediaCache, onRevokedRanges } = await loadCache()
  const cache = createMediaCache({ max: 8, revoke: () => {} })
  registerKeptStore({ onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store: fakeStore(), cache })
  t.is(await cache.get('k', async () => 'file:///kept/posts/x'), 'file:///kept/posts/x')
  const g = caches.cacheGeneration()
  const before = retained.length
  const entries = [{ kind: 'peekPosts', author: A, d: desc() }]
  retainKept(['peekPosts', 'peekAvatars'], entries)
  t.is(retained.length, before + 1, 'the store retains')
  t.alike(retained[retained.length - 1], [['peekPosts', 'peekAvatars'], entries])
  t.is(caches.cacheGeneration(), g, 'the global generation stays, so other screens\' saves in flight still land')
  t.is(cache.peek('k'), 'file:///kept/posts/x', 'the in-memory cache keeps its entries')
})

test('a retain during a peek fetch prevents the keep', async (t) => {
  const { retainKept } = await loadKeptMod()
  const gate = deferred()
  const { loadKept, store, args, lc } = await peekSetup({ fetchBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  retainKept(['peekPosts', 'peekAvatars'], [])
  gate.resolve(BYTES)
  t.is(await pending, 'blob:fresh-image/jpeg', 'shown from memory')
  t.is(store.calls.keep, 0, 'not kept')
})

test('a main-kind keep in flight survives a retain', async (t) => {
  const { retainKept } = await loadKeptMod()
  const gate = deferred()
  const { loadKept, store, args } = await setup({ fetchBytes: () => gate.promise })
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  retainKept(['peekPosts', 'peekAvatars'], [])
  gate.resolve(BYTES)
  t.is(await pending, 'file:///kept/posts/' + A + '-' + CORE + '-1', 'kept as before')
  t.is(store.calls.keep, 1)
})

test('a peek fetch that overlapped a retain still keeps an entry the retain named', async (t) => {
  const { retainKept } = await loadKeptMod()
  const gate = deferred()
  const { loadKept, store, args, lc } = await peekSetup({ fetchBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  retainKept(['peekPosts', 'peekAvatars'], [{ kind: 'peekPosts', author: STRANGER, d: desc() }])
  gate.resolve(BYTES)
  t.is(await pending, 'file:///kept/peekPosts/' + STRANGER + '-' + CORE + '-1', 'kept: the saved page names it')
  t.is(store.calls.keep, 1)
})

test('a retain forgets only the memory entries of the peek files it deleted', async (t) => {
  const { registerKeptStore, retainKept } = await loadKeptMod()
  const caches = await loadCaches()
  const { createMediaCache, onRevokedRanges } = await loadCache()
  const cache = createMediaCache({ max: 8, revoke: () => {} })
  registerKeptStore({ onRevokedRanges, bumpCacheGeneration: caches.bumpCacheGeneration, registerLocalCache: caches.registerLocalCache, store: fakeStore(), cache })
  const { loadKept, args, lc } = await peekSetup()
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  const gone = desc({ start: 1 })
  const stays = desc({ start: 2 })
  const u1 = await cache.get('gone', () => loadKept({ ...args, d: gone }))
  const u2 = await cache.get('stays', () => loadKept({ ...args, d: stays }))
  t.ok(u1.startsWith('file:///kept/peekPosts/') && u2.startsWith('file:///kept/peekPosts/'))
  t.is(await cache.get('main', async () => 'file:///kept/posts/m'), 'file:///kept/posts/m')
  retainKept(['peekPosts', 'peekAvatars'], [{ kind: 'peekPosts', author: STRANGER, d: stays }])
  t.is(cache.peek('gone'), null, 'the deleted file\'s entry is forgotten, so it loads again')
  t.is(cache.peek('stays'), u2, 'a retained entry stays')
  t.is(cache.peek('main'), 'file:///kept/posts/m', 'other entries stay')
})

test('persistMode, copyKindOf and fetchPersist', async (t) => {
  const { persistMode, copyKindOf, fetchPersist } = await loadKeptMod()
  const lc = await loadCaches()
  t.teardown(() => lc.wipeLocalCaches())
  t.is(persistMode('peek'), 'peek')
  t.is(persistMode('copy'), 'copy')
  t.is(persistMode(false), false)
  t.is(persistMode(null), false)
  t.is(persistMode(undefined), false)
  t.is(persistMode(true), true)
  t.is(persistMode('other'), true)
  t.is(copyKindOf('avatars'), 'copyAvatars')
  t.is(copyKindOf('posts'), 'copyPosts')
  lc.wipeLocalCaches()
  t.is(fetchPersist(true, STRANGER), true)
  t.is(fetchPersist(false, A), false)
  t.is(fetchPersist('peek', A), false)
  t.is(fetchPersist('copy', A), false, 'allowed set unknown: not followed')
  lc.setAllowedAuthors([A])
  t.is(fetchPersist('copy', A), true, 'a followed author')
  t.is(fetchPersist('copy', STRANGER), false, 'a stranger never reaches the HTTP cache')
})

// A fresh module instance per platform: the shared one is registered with a
// fake store by an earlier test, and registerKeptStore runs once.
async function platformKeptLoad (tag, httpCacheKeeps) {
  const mod = await import('../src/media/keptLoad.js?' + tag)
  const noop = () => {}
  mod.registerKeptStore({ onRevokedRanges: noop, bumpCacheGeneration: noop, registerLocalCache: noop, store: { ...fakeStore(), httpCacheKeeps } })
  return mod
}

test('fetchPersist: the web never uses the HTTP cache; native answers as before', async (t) => {
  const lc = await loadCaches()
  t.teardown(() => lc.wipeLocalCaches())
  lc.wipeLocalCaches()
  lc.setAllowedAuthors([A])
  const webMod = await platformKeptLoad('web', false)
  const nativeMod = await platformKeptLoad('native', true)
  for (const mode of [true, 'copy', 'peek', false]) {
    t.is(webMod.fetchPersist(mode, A), false, 'web, followed author, ' + mode)
    t.is(webMod.fetchPersist(mode, STRANGER), false, 'web, stranger, ' + mode)
  }
  t.is(nativeMod.fetchPersist(true, A), true)
  t.is(nativeMod.fetchPersist(true, STRANGER), true)
  t.is(nativeMod.fetchPersist('copy', A), true)
  t.is(nativeMod.fetchPersist('copy', STRANGER), false)
  t.is(nativeMod.fetchPersist('peek', A), false)
  t.is(nativeMod.fetchPersist(false, A), false)
  const real = { web: await import('../src/media/keep.web.js') }
  t.is(real.web.httpCacheKeeps, false, 'keep.web.js says its HTTP cache cannot be purged')
})

async function copySetup (over = {}) {
  const lc = await loadCaches()
  lc.wipeLocalCaches()
  const s = await setup({ kind: 'avatars', author: STRANGER, persist: 'copy', ...over })
  lc.setAllowedAuthors([A])
  return { ...s, lc }
}

test('copy: a followed author is kept in the main kind, a stranger in the copy kind once blocks are known live', async (t) => {
  const { loadKept, store, fetched, args, lc } = await copySetup()
  t.teardown(() => lc.wipeLocalCaches())
  t.is(await loadKept({ ...args, author: A }), 'file:///kept/avatars/' + A + '-' + CORE + '-1', 'followed: main kind')
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'blocks unknown: a stranger is shown, not kept')
  t.is(store.calls.keep, 1)
  lc.noteBlocksSeeded(lc.wipeEpoch())
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'a seeded list keeps nothing')
  t.is(store.calls.keep, 1)
  lc.noteBlocksKnown(lc.wipeEpoch())
  const uri = await loadKept(args)
  t.is(uri, 'file:///kept/copyAvatars/' + STRANGER + '-' + CORE + '-1', 'kept under copyAvatars')
  t.absent(store.files.has('avatars/' + STRANGER + '-' + CORE + '-1'), 'nothing in the main kind')
  const n = fetched.n
  t.is(await loadKept(args), uri, 'read back')
  t.is(fetched.n, n, 'with no fetch')
  t.is(await loadKept({ ...args, kind: 'posts' }), 'file:///kept/copyPosts/' + STRANGER + '-' + CORE + '-1', 'posts go to copyPosts')
})

test('copy: the allowed set unknown keeps nothing', async (t) => {
  const { loadKept, store, args, lc } = await copySetup()
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  lc.setAllowedAuthors(null)
  t.is(await loadKept(args), 'blob:fresh-image/jpeg')
  t.is(await loadKept({ ...args, author: A }), 'blob:fresh-image/jpeg')
  t.is(store.calls.keep, 0)
})

test('copy: a seeded list reads a copy file back before the blocks are known live', async (t) => {
  const { loadKept, store, fetched, args, lc } = await copySetup()
  t.teardown(() => lc.wipeLocalCaches())
  store.files.set('copyAvatars/' + STRANGER + '-' + CORE + '-1', 'file:///kept/copy')
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'no list: the copy file is not read')
  t.is(fetched.n, 1)
  lc.noteBlocksSeeded(lc.wipeEpoch())
  t.is(await loadKept(args), 'file:///kept/copy', 'seeded: read')
  t.is(fetched.n, 1)
})

test('copy: keptBytes of the copy kind under the generation and validate checks', async (t) => {
  const reads = []
  const held = { value: new Uint8Array([7, 7, 7, 7]) }
  const { loadKept, fetched, args, lc } = await copySetup({
    keptBytes: async (kind) => { reads.push(kind); return kind === 'copyAvatars' ? held.value : null },
    urlFromBytes: (bytes, mime) => 'blob:held-' + bytes[0]
  })
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksSeeded(lc.wipeEpoch())
  t.is(await loadKept(args), 'blob:held-7')
  t.alike(reads, ['avatars', 'copyAvatars'], 'the main kind is read as bytes first, then the copy kind')
  t.is(fetched.n, 0)
  t.is(await loadKept({ ...args, validate: () => false }).catch((e) => e.message), 'foto inválida', 'held bytes failing validate fall through to the fetch')
  t.is(fetched.n, 1)
})

// The web has no file URI: its main store answers through keptBytes only.
test('copy: a main kind held as bytes answers first; the copy kind needs copyReadAllowed', async (t) => {
  const reads = []
  const held = new Map([['avatars', new Uint8Array([5, 5, 5, 5])], ['copyAvatars', new Uint8Array([7, 7, 7, 7])]])
  const { loadKept, fetched, args, lc } = await copySetup({
    keptBytes: async (kind) => { reads.push(kind); return held.get(kind) ?? null },
    urlFromBytes: (bytes, mime) => 'blob:held-' + bytes[0]
  })
  t.teardown(() => lc.wipeLocalCaches())
  t.is(await loadKept(args), 'blob:held-5', 'blocks unknown: the main kind still answers')
  t.alike(reads, ['avatars'], 'and the copy kind is not asked')
  held.delete('avatars')
  reads.length = 0
  t.is(await loadKept(args), 'blob:held-1', 'blocks unknown: no copy read, fetched')
  t.alike(reads, ['avatars'])
  t.is(fetched.n, 1)
  lc.noteBlocksSeeded(lc.wipeEpoch())
  reads.length = 0
  t.is(await loadKept(args), 'blob:held-7', 'blocks known: the copy kind answers after a main miss')
  t.alike(reads, ['avatars', 'copyAvatars'])
  held.set('avatars', new Uint8Array([5, 5, 5, 5]))
  lc.denyAuthors([STRANGER])
  reads.length = 0
  t.is(await loadKept(args), 'blob:held-1', 'a denied author: fetched and shown only')
  t.alike(reads, [], 'no kind is read as bytes')
})

test('copy: a denied author keeps nothing and no copy file is read', async (t) => {
  const { loadKept, store, fetched, args, lc } = await copySetup()
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  store.files.set('copyAvatars/' + STRANGER + '-' + CORE + '-1', 'file:///kept/copy')
  store.files.set('avatars/' + STRANGER + '-' + CORE + '-1', 'file:///kept/main')
  lc.denyAuthors([STRANGER])
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'fetched and shown only')
  t.is(store.calls.keptUrl, 0, 'no kept file is read')
  t.is(fetched.n, 1)
  t.is(store.calls.keep, 0)
  lc.setAllowedAuthors([A, STRANGER])
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'a denied followed author is not kept either')
  t.is(store.calls.keep, 0)
})

test('copy: a main hit wins over a copy hit', async (t) => {
  const { loadKept, store, args, lc } = await copySetup()
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  store.files.set('copyAvatars/' + STRANGER + '-' + CORE + '-1', 'file:///kept/copy')
  store.files.set('avatars/' + STRANGER + '-' + CORE + '-1', 'file:///kept/main')
  t.is(await loadKept(args), 'file:///kept/main')
  t.is(store.calls.keptUrl, 1, 'the copy kind is not asked')
})

test('copy: a purge during the fetch prevents the keep', async (t) => {
  const gate = deferred()
  const { loadKept, store, args, lc } = await copySetup({ fetchBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  lc.dropAuthors(['d4'.repeat(32)])
  gate.resolve(BYTES)
  t.is(await pending, 'blob:fresh-image/jpeg')
  t.is(store.calls.keep, 0)
})

test('copy: a peek retain during the fetch does not stop the keep', async (t) => {
  const { retainKept } = await loadKeptMod()
  const gate = deferred()
  const { loadKept, store, args, lc } = await copySetup({ fetchBytes: () => gate.promise })
  t.teardown(() => lc.wipeLocalCaches())
  lc.noteBlocksKnown(lc.wipeEpoch())
  const pending = loadKept(args)
  await new Promise((resolve) => setImmediate(resolve))
  retainKept(['peekPosts', 'peekAvatars'], [])
  gate.resolve(BYTES)
  t.is(await pending, 'file:///kept/copyAvatars/' + STRANGER + '-' + CORE + '-1')
  t.is(store.calls.keep, 1)
})

test('retainKept never hands the copy kinds to the store', async (t) => {
  const { retainKept } = await loadKeptMod()
  const before = retained.length
  retainKept(['copyPosts'], [])
  retainKept(['copyPosts', 'copyAvatars'], [])
  t.is(retained.length, before, 'a retain of copy kinds only does not reach the store')
  retainKept(['peekPosts', 'copyPosts', 'copyAvatars'], [])
  t.is(retained.length, before + 1)
  t.alike(retained[retained.length - 1][0], ['peekPosts'], 'the copy kinds are dropped')
})

test('a denied author\'s main file is not read back', async (t) => {
  const lc = await loadCaches()
  t.teardown(() => lc.wipeLocalCaches())
  lc.wipeLocalCaches()
  const { loadKept, store, fetched, args } = await setup()
  store.files.set('posts/' + A + '-' + CORE + '-1', 'file:///kept/old')
  lc.denyAuthors([A])
  t.is(await loadKept(args), 'blob:fresh-image/jpeg', 'fetched and shown only')
  t.is(store.calls.keptUrl, 0)
  t.is(fetched.n, 1)
})

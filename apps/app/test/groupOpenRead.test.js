// Grupo opens a hosted public group with one group.info and one group.read
// that already asks for marks. The markedOnce effect rereads only when that
// first read painted without marks and the public answer arrives later.
'use strict'

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { compileFunction } = require('node:vm')

const source = readFileSync(join(__dirname, '../src/screens/Grupo.js'), 'utf8')
const GROUP = 'ab'.repeat(32)
const PAGE = 'cd'.repeat(32)
const READERS = ['creator', 'admin', 'member']

function sliceOf (src) {
  const start = src.indexOf('  const readGroup = useCallback(async (before) => {')
  const endMark = '  }, [forumOn, asPage.page])'
  const end = src.indexOf(endMark, start)
  if (start < 0 || end < 0) throw new Error('open read slice not found')
  return src.slice(start, end + endMark.length)
}

const slice = sliceOf(source)

function tick () {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function openHarness (opts) {
  const {
    applyPage, EMPTY_PAGES, mergeNewest, reloadDone, reloadWalks, readMarks, readAsPage,
    pagePostVisibility, pageGroupErrorText, roleOf, PAGE_NO_KEY_TEXT, PAGE_GROUP_LOADING_TEXT
  } = await import('../src/groups.js')
  const calls = []
  const slots = []
  let cursor = 0
  let effects = []
  let pending = 0
  let dirty = false
  let info = null
  let pageVis = null
  let forumOn = false
  let api = null
  const hosted = opts.hosted !== false
  const asPage = opts.page ? { page: true, key: PAGE } : { page: false, key: null }
  const marksRef = { current: opts.marks === true }
  const infoRef = { current: null }
  const storeRef = { current: EMPTY_PAGES }
  const walksRef = { current: reloadWalks() }
  const seqRef = { current: 0 }
  const liveRef = { current: false }
  const paintedRef = { current: 0 }
  const reactionContextRef = { current: { read: 0, readStarts: new WeakMap(), unsure: new Map(), sending: new Set(), settled: new Map() } }

  function forumNow () {
    return !!(hosted && (asPage.page ? pageVis === 'public' : info !== null && info.visibility === 'public'))
  }
  function useRef (value) {
    const i = cursor++
    if (slots[i] === undefined) slots[i] = { current: value }
    return slots[i]
  }
  function useCallback (fn, deps) {
    const i = cursor++
    const prev = slots[i]
    const same = !!(prev && prev.deps && deps && prev.deps.length === deps.length && deps.every((d, j) => Object.is(d, prev.deps[j])))
    if (same) return prev.fn
    const wrapped = (...args) => {
      const result = fn(...args)
      if (result && typeof result.then === 'function') {
        pending += 1
        result.then(() => { pending -= 1 }, () => { pending -= 1 })
      }
      return result
    }
    slots[i] = { deps: deps ? deps.slice() : null, fn: wrapped }
    return wrapped
  }
  function useEffect (fn, deps) {
    const i = cursor++
    const prev = slots[i]
    const changed = !prev || !prev.deps || !deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]))
    if (!changed) return
    slots[i] = { deps: deps.slice() }
    effects.push(fn)
  }
  function setInfo (value) {
    info = value
    if (forumNow() !== forumOn) dirty = true
  }
  function setPageVis (value) {
    pageVis = value
    if (forumNow() !== forumOn) dirty = true
  }
  async function request (method, op) {
    calls.push({ method, op })
    return opts.onRequest(method, op)
  }
  async function loadInfo () {
    try {
      const value = await request('group.info', { group: GROUP })
      setInfo(value)
      return value
    } catch {
      return null
    }
  }
  function setStore (value) {
    storeRef.current = typeof value === 'function' ? value(storeRef.current) : value
  }

  const bound = {
    useCallback,
    useEffect,
    useRef,
    reactionContextRef,
    group: GROUP,
    marksRef,
    asPage,
    request,
    openLatch: { current: null },
    latchOpen: (prev, next) => next,
    openScope: { current: GROUP + '|' },
    readAsPage,
    pagesGroup: opts.pagesGroup || (async () => { throw new Error('pagesGroup') }),
    node: {},
    memberKeyOf: opts.memberKeyOf || (async () => { throw new Error('memberKeyOf') }),
    pagePostVisibility,
    pageVisRef: { current: { id: null, value: null } },
    setPageVis,
    setPageSeen () {},
    PAGE_NO_KEY_TEXT,
    pageGroupErrorText,
    PAGE_GROUP_LOADING_TEXT,
    setPageVisNote () {},
    walksRef,
    applyPage,
    EMPTY_PAGES,
    reloadDone,
    setWalkEnds () {},
    setStore,
    noteRead () {},
    storeRef,
    saveStamp: () => ({ gen: 0, binding: null }),
    liveRef,
    mergeNewest,
    armSave () {},
    pageRoleOf: () => null,
    setPageRole () {},
    cutRef: { current: null },
    onSeenRef: { current: null },
    open: true,
    seqRef,
    setRefreshing () {},
    loadedAt: null,
    setLoading () {},
    setPageStatusTick () {},
    setLoadError () {},
    setMoreError () {},
    setLoadedAt () {},
    Date,
    loadInfo,
    infoRef,
    readMarks,
    hosted,
    roleOf,
    ownKey: null,
    READERS,
    paintedRef,
    errorText: (err) => (err && err.message) || 'erro',
    forgetGroup () {},
    forumOn: false
  }
  const params = Object.keys(bound)
  const invoke = compileFunction(slice + '\nreturn { load, readGroup }\n', params)
  function render () {
    cursor = 0
    effects = []
    forumOn = forumNow()
    bound.forumOn = forumOn
    infoRef.current = info
    api = invoke(...params.map((name) => bound[name]))
  }
  async function drain () {
    for (let i = 0; i < 8; i++) {
      await tick()
      if (pending > 0) continue
      if (!dirty && effects.length === 0) return
      if (dirty) {
        dirty = false
        render()
      }
      const queued = effects.splice(0)
      for (const fn of queued) fn()
    }
  }
  async function boot () {
    render()
    for (const fn of effects.splice(0)) fn()
    await api.load()
    await drain()
  }
  return {
    calls,
    boot,
    drain,
    arrive (next) {
      info = next
      dirty = true
    }
  }
}

test('a public hosted group opens with one group.info and one group.read with marks', async (t) => {
  const h = await openHarness({
    onRequest (method) {
      if (method === 'group.info') return { visibility: 'public', role: 'member' }
      return { items: [] }
    }
  })
  await h.boot()
  t.alike(h.calls.map((c) => c.method), ['group.info', 'group.read'])
  t.is(h.calls[1].op.marks, true)
  t.is(h.calls[1].op.group, GROUP)
  t.absent(h.calls[1].op.before)
})

test('a private group opens with one read and no marks', async (t) => {
  const h = await openHarness({
    onRequest (method) {
      if (method === 'group.info') return { visibility: 'private', role: 'member' }
      return { items: [] }
    }
  })
  await h.boot()
  t.alike(h.calls.map((c) => c.method), ['group.info', 'group.read'])
  t.absent(h.calls[1].op.marks)
})

test('info fails then succeeds: exactly one marked reread', async (t) => {
  let failed = true
  const h = await openHarness({
    onRequest (method) {
      if (method === 'group.info') {
        if (failed) throw new Error('sem rede')
        return { visibility: 'public', role: 'member' }
      }
      return { items: [] }
    }
  })
  await h.boot()
  t.alike(h.calls.map((c) => c.method), ['group.info'], 'a failed info paints no read')
  failed = false
  h.arrive({ visibility: 'public', role: 'member' })
  await h.drain()
  t.alike(h.calls.map((c) => c.method), ['group.info', 'group.info', 'group.read'])
  t.is(h.calls[2].op.marks, true)
  await h.drain()
  t.is(h.calls.length, 3, 'the marked pass does not repeat')
})

test('a page group is unchanged: one read, no marks, no group.info', async (t) => {
  const h = await openHarness({
    page: true,
    // Left set by a read as the person on the same mounted screen: only the
    // page guard keeps marks off a page read.
    marks: true,
    onRequest () {
      return { items: [], visibility: 'public' }
    },
    pagesGroup: async () => ({ items: [] }),
    memberKeyOf: async () => PAGE
  })
  await h.boot()
  t.alike(h.calls.map((c) => c.method), ['group.read'])
  t.is(h.calls[0].op.page, PAGE)
  t.is(h.calls[0].op.group, GROUP)
  t.absent(h.calls[0].op.marks)
})

'use strict'

// The race behind a lost read row on the Android private chat
// (docs/verification/fix-chat-older-page-window.md), replayed on the real
// VirtualizedList source. React runs a class component's queued setState
// updaters and then getDerivedStateFromProps, so a render that carries both
// the list's own window update and an older page is: updater, then derive.

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { transformSync } = require('@babel/core')

const LISTS = dirname(require.resolve('@react-native/virtualized-lists/package.json'))
const PLUGINS = [
  require.resolve('babel-plugin-syntax-hermes-parser'),
  require.resolve('@babel/plugin-transform-flow-strip-types'),
  [require.resolve('@babel/plugin-transform-react-jsx'), { runtime: 'automatic' }],
  require.resolve('@babel/plugin-transform-modules-commonjs')
]
const NATIVE = {
  I18nManager: { getConstants: () => ({ isRTL: false }) },
  Platform: { OS: 'android', select: (choices) => choices.android ?? choices.default },
  RefreshControl: () => null,
  ScrollView: () => null,
  View: () => null,
  StyleSheet: { create: (styles) => styles, flatten: (style) => style, compose: (a, b) => [a, b] },
  findNodeHandle: () => null
}
const FLAGS = new Proxy({}, { get: () => () => false })

function loader (stubs) {
  const cache = new Map()
  return function load (file) {
    if (cache.has(file)) return cache.get(file).exports
    const { code } = transformSync(readFileSync(file, 'utf8'), { babelrc: false, configFile: false, filename: file, plugins: PLUGINS })
    const module = { exports: {} }
    cache.set(file, module)
    const req = (spec) => {
      if (Object.hasOwn(stubs, spec)) return stubs[spec]
      if (spec.startsWith('.')) return load(resolve(dirname(file), spec.endsWith('.js') ? spec : spec + '.js'))
      return require(spec)
    }
    // eslint-disable-next-line no-new-func
    new Function('require', 'module', 'exports', '__DEV__', code)(req, module, module.exports, false)
    return module.exports
  }
}

function realList () {
  const load = loader({ 'react-native': NATIVE, 'react-native/src/private/featureflags/ReactNativeFeatureFlags': FLAGS })
  return load(join(LISTS, 'Lists/VirtualizedList.js')).default
}

const KEEP_ROW = Object.freeze({ minIndexForVisible: 0 })
const rows = (from, to) => Array.from({ length: to - from }, (_, i) => ({ key: 'm' + (from + i) }))
const props = (data, config = KEEP_ROW) => ({
  data,
  getItem: (d, i) => d[i],
  getItemCount: (d) => d.length,
  keyExtractor: (row) => row.key,
  maintainVisibleContentPosition: config,
  initialNumToRender: 8
})
// The measured chat: 30 rows open with the view at the top and the window on
// [0, 26]; an older page of 30 lands, then the last one of 9.
const OPEN = rows(39, 69)
const PAGE = rows(9, 69)
const LAST = rows(0, 69)
const merge = (state, partial) => partial == null ? state : { ...state, ...partial }
const inWindow = (state, index) => index >= state.cellsAroundViewport.first && index <= state.cellsAroundViewport.last

function opened (List, derive, config) {
  const cells = { first: 0, last: 26 }
  const state = { cellsAroundViewport: cells, renderMask: List._createRenderMask(props(OPEN, config), cells), firstVisibleItemKey: 'm39', pendingScrollUpdateCount: 0 }
  return merge(state, derive(props(OPEN, config), state))
}

// _updateCellsToRender's updater with the new props: at offset 0 it keeps
// [0, 26] and builds the mask for the new item count.
function raced (List, state, data, config) {
  const cells = { first: 0, last: 26 }
  return { ...state, cellsAroundViewport: cells, renderMask: List._createRenderMask(props(data, config), cells) }
}

test('the pinned list still builds its window update from the props of the render', (t) => {
  t.is(require('@react-native/virtualized-lists/package.json').version, '0.83.10', 'a new version needs this race checked again')
  const source = readFileSync(join(LISTS, 'Lists/VirtualizedList.js'), 'utf8')
  t.ok(source.includes('if (itemCount === prevState.renderMask.numCells()) {\n      return prevState;'), 'derive skips on an equal cell count')
  t.ok(/_updateCellsToRender = \(\) => \{[\s\S]*?this\.setState[^\n]*\(\(state, props\) => \{[\s\S]*?_createRenderMask\(\s*props,/.test(source), 'the updater masks with its own props')
  const List = realList()
  const derive = List.getDerivedStateFromProps
  const state = raced(List, opened(List, derive), PAGE)
  const next = merge(state, derive(props(PAGE), state))
  t.alike(next.cellsAroundViewport, { first: 0, last: 26 }, 'the window did not move')
  t.is(next.firstVisibleItemKey, 'm39', 'the key went stale')
  t.absent(inWindow(next, 30), 'the read row left the window')
  // With the stale key, the last page moves the window by 39 rows, not 9.
  const last = merge(next, derive(props(LAST), next))
  t.alike(last.cellsAroundViewport, { first: 39, last: 65 })
  t.absent(inWindow(last, 9))
})

test('a chat keeps the read row when its window update lands with the older page', async (t) => {
  const { prependSafeDerive } = await import('../src/prependWindow.js')
  const List = realList()
  const derive = prependSafeDerive(List.getDerivedStateFromProps, (p) => p.maintainVisibleContentPosition === KEEP_ROW)
  let state = raced(List, opened(List, derive), PAGE)
  state = merge(state, derive(props(PAGE), state))
  t.alike(state.cellsAroundViewport, { first: 30, last: 56 }, 'moved by the 30 new rows')
  t.ok(inWindow(state, 30), 'm39 stays mounted')
  t.is(state.firstVisibleItemKey, 'm9')
  t.is(state.pendingScrollUpdateCount, 1, 'the window waits for the native shift')
  // The reader goes back to the top: the window follows, with no new rows.
  state = raced(List, { ...state, pendingScrollUpdateCount: 0 }, PAGE)
  state = merge(state, derive(props(PAGE), state))
  t.alike(state.cellsAroundViewport, { first: 0, last: 26 })
  // The last page races too, and moves by its own 9 rows.
  state = raced(List, state, LAST)
  state = merge(state, derive(props(LAST), state))
  t.alike(state.cellsAroundViewport, { first: 9, last: 35 })
  t.ok(inWindow(state, 9), 'm9 stays mounted')
  t.is(state.firstVisibleItemKey, 'm0')
})

test('without the race the wrapper returns what the list returns', async (t) => {
  const { SEEN, prependSafeDerive } = await import('../src/prependWindow.js')
  const List = realList()
  const own = List.getDerivedStateFromProps
  const derive = prependSafeDerive(own, (p) => p.maintainVisibleContentPosition === KEEP_ROW)
  const strip = (state) => { const { [SEEN]: _, ...rest } = state; return rest }
  const cases = [
    ['an older page alone', (s) => s, PAGE],
    ['rows added at the end in the same render', (s) => raced(List, s, [...OPEN, ...rows(69, 75)]), [...OPEN, ...rows(69, 75)]],
    ['the same count with other rows', (s) => s, rows(100, 130)]
  ]
  for (const [name, before, data] of cases) {
    const ours = before(opened(List, derive))
    const theirs = before(opened(List, own))
    t.alike(strip(merge(ours, derive(props(data), ours))), merge(theirs, own(props(data), theirs)), name)
  }
  const plain = opened(List, own, KEEP_ROW)
  const other = Object.freeze({ minIndexForVisible: 0, autoscrollToTopThreshold: 24 })
  const racing = raced(List, plain, PAGE, other)
  t.is(derive(props(PAGE, other), racing), own(props(PAGE, other), racing), 'another list config is untouched')
})

test('an idle render leaves the list state as it is', async (t) => {
  const { prependSafeDerive } = await import('../src/prependWindow.js')
  const List = realList()
  const derive = prependSafeDerive(List.getDerivedStateFromProps, (p) => p.maintainVisibleContentPosition === KEEP_ROW)
  const state = opened(List, derive)
  t.is(derive(props(OPEN), state), null, 'no new object, so no render loop')
  const moved = { ...state, cellsAroundViewport: { first: 2, last: 28 } }
  const next = derive(props(OPEN), moved)
  t.alike(next.prependSeen, { count: 30, cells: moved.cellsAroundViewport }, 'a moved window is remembered')
  t.is(derive(props(OPEN), merge(moved, next)), null)
})

test('native lists install the wrapper once per config, and the web has none', (t) => {
  const List = realList()
  const own = List.getDerivedStateFromProps
  const load = loader({ 'react-native': { VirtualizedList: List } })
  const { keepRowThroughPrepends } = load(join(__dirname, '../src/ui/prependGuard.native.js'))
  const first = Object.freeze({ minIndexForVisible: 0 })
  const second = Object.freeze({ minIndexForVisible: 0 })
  keepRowThroughPrepends(first)
  keepRowThroughPrepends(second)
  t.is(List.getDerivedStateFromProps.original, own, 'a second install wraps the list function, not the wrapper')
  const racing = (config) => raced(List, opened(List, List.getDerivedStateFromProps, config), PAGE, config)
  t.ok(inWindow(merge(racing(second), List.getDerivedStateFromProps(props(PAGE, second), racing(second))), 30), 'the current config keeps the row')
  t.absent(inWindow(merge(racing(first), List.getDerivedStateFromProps(props(PAGE, first), racing(first))), 30), 'an old config is left as the list has it')
  const web = readFileSync(join(__dirname, '../src/ui/prependGuard.web.js'), 'utf8')
  t.absent(web.includes('import'), 'the web module imports nothing')
  const list = readFileSync(join(__dirname, '../src/ui/RefreshableList.js'), 'utf8')
  t.ok(list.includes("import { keepRowThroughPrepends } from './prependGuard'\n"))
  const call = list.indexOf('keepRowThroughPrepends(KEEP_ROW)\n')
  t.ok(call > list.indexOf('const KEEP_ROW = Object.freeze({ minIndexForVisible: 0 })\n'), 'the chats config, once it exists')
  t.ok(list.indexOf('keepRowThroughPrepends(KEEP_ROW)\n', call + 1) < 0, 'once')
})

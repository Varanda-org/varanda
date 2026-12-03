'use strict'

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')
const list = readFileSync(join(__dirname, '../src/ui/RefreshableList.js'), 'utf8')

function mount (renderAll, node) {
  const start = list.indexOf('const setList = useCallback(')
  const end = list.indexOf('}, [listRef])', start) + '}, [listRef])'.length
  const calls = []
  class FlatList {}
  FlatList.prototype.scrollToEnd = function (params) { calls.push({ this: this, params }) }
  const setList = runInNewContext(list.slice(start, end).replace('const setList = ', ''), {
    useCallback: (fn) => fn,
    renderAllRef: { current: renderAll },
    list: { current: null },
    listRef: { current: null },
    FlatList
  })
  setList(node)
  return { calls, node }
}

test('an unanimated end goes to the scroll view command', async (t) => {
  const ends = []
  const node = { getScrollResponder: () => ({ scrollToEnd: (p) => ends.push(p) }) }
  const { calls } = mount(false, node)
  const params = { animated: false }
  node.scrollToEnd(params)
  t.is(ends.length, 1)
  t.is(ends[0], params)
  t.is(calls.length, 0)
})

test('an unanimated end falls back to FlatList without a responder', async (t) => {
  const a = { }
  const m1 = mount(false, a)
  a.scrollToEnd({ animated: false })
  t.is(m1.calls.length, 1)
  const b = { getScrollResponder: () => null }
  const m2 = mount(false, b)
  b.scrollToEnd({ animated: false })
  t.is(m2.calls.length, 1)
})

test('animated and param-less ends always use FlatList', async (t) => {
  const node = { getScrollResponder: () => ({ scrollToEnd: () => t.fail('responder used') }) }
  const { calls } = mount(false, node)
  node.scrollToEnd({ animated: true })
  node.scrollToEnd()
  t.is(calls.length, 2)
  t.is(calls[1].params, undefined)
})

test('the web full render still scrolls to the DOM end', async (t) => {
  const offsets = []
  const node = {
    getScrollableNode: () => ({ scrollHeight: 900, clientHeight: 300 }),
    scrollToOffset: (o) => offsets.push(o)
  }
  const { calls } = mount(true, node)
  node.scrollToEnd({ animated: false })
  t.is(offsets.length, 1)
  t.is(offsets[0].offset, 600)
  t.is(offsets[0].animated, false)
  t.is(calls.length, 0)
})

test('chats keep the row without the top autoscroll', async (t) => {
  const keepRow = list.match(/const KEEP_ROW = .*/)[0]
  t.absent(keepRow.includes('autoscrollToTopThreshold'))
  t.ok(list.includes('const KEEP_VISIBLE = Object.freeze({ minIndexForVisible: 0, autoscrollToTopThreshold: 24 })'))
  t.ok(list.includes('maintainVisibleContentPosition={keepVisiblePosition ? (keepRowOnly ? KEEP_ROW : KEEP_VISIBLE) : undefined}'))
})

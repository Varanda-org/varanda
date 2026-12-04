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

function mountRest (onScrollRest) {
  const start = list.indexOf('  const scrollRest = useRef(onScrollRest)')
  const end = list.indexOf('    if (r.rest) scrollRest.current()\n  }, [])', start) + '    if (r.rest) scrollRest.current()\n  }, [])'.length
  const timers = new Map()
  let serial = 0
  const clock = { now: 0 }
  const env = {
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    onScrollRest,
    Date: { now: () => clock.now },
    setTimeout: (fn, ms) => { timers.set(++serial, { fn, at: clock.now + ms }); return serial },
    clearTimeout: (id) => { timers.delete(id) }
  }
  return import('../src/scrollRest.js').then(({ NO_GESTURE, restStep }) => {
    const step = runInNewContext(list.slice(start, end) + '\ngestureStep', { ...env, NO_GESTURE, restStep })
    const advance = (ms) => {
      const until = clock.now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        clock.now = due[1].at
        due[1].fn()
      }
      clock.now = until
    }
    return { step, advance, timers, clock }
  })
}

test('the list reports one rest after a native drag, with or without momentum', async (t) => {
  let rests = 0
  const m = await mountRest(() => rests++)
  // Android: a momentum begin and end follow every drag.
  m.step('hold')
  m.advance(16)
  m.step('frame')
  m.step('release')
  m.step('coast')
  m.advance(16)
  m.step('frame')
  m.advance(60)
  m.step('settled')
  t.is(rests, 1)
  m.advance(1000)
  t.is(rests, 1, 'the quiet timer does not report it again')
  t.is(m.timers.size, 0)
  // iOS with no deceleration: nothing follows the drag's end.
  m.step('hold')
  m.step('frame')
  m.step('release')
  m.advance(149)
  t.is(rests, 1)
  m.advance(1)
  t.is(rests, 2)
  // A scroll the app made (iOS ends it with a momentum end).
  m.step('frame')
  m.step('settled')
  m.advance(1000)
  t.is(rests, 2)
})

test('web inertia frames postpone the rest until they stop', async (t) => {
  let rests = 0
  const m = await mountRest(() => rests++)
  m.step('hold')
  m.step('frame')
  m.step('release')
  for (let i = 0; i < 20; i++) {
    m.advance(16)
    m.step('frame')
  }
  t.is(rests, 0, 'still moving 320 ms after the finger lifted')
  m.advance(149)
  t.is(rests, 0)
  m.advance(1)
  t.is(rests, 1)
  t.is(m.timers.size, 0)
})

test('a list that does not ask for rests keeps no gesture timer', async (t) => {
  const m = await mountRest(undefined)
  m.step('nudge')
  m.step('frame')
  m.step('release')
  t.is(m.timers.size, 0)
})

test('the list feeds the rest from native drag and momentum events and from web input', async (t) => {
  t.ok(list.includes('onScrollEndDrag={web ? undefined : nativeDragEnd}'))
  t.ok(list.includes('onMomentumScrollBegin={coastBegin}'))
  t.ok(list.includes('onMomentumScrollEnd={coastEnd}'))
  const onScroll = list.slice(list.indexOf('  const onScroll = useCallback('), list.indexOf('  const contentSizeChange = useRef('))
  t.ok(onScroll.includes("gestureStep('frame')"))
  const web = list.slice(list.indexOf('    const onWheel = (e) => {'), list.indexOf('  }, [distance, progress, notifyUserScroll, gestureStep])'))
  t.ok(web.includes("gestureStep('nudge')"), 'wheel and keys')
  t.ok(web.includes("gestureStep('hold')"), 'mouse down')
  t.ok(web.includes("view.addEventListener('mouseup', onMouseUp, { passive: true })"), 'the button can come up outside the list')
  t.ok(web.includes("view.removeEventListener('mouseup', onMouseUp, { passive: true })"))
  const touches = list.slice(list.indexOf('  const touchStartDrag = useCallback('), list.indexOf('  const coastBegin ='))
  t.is(touches.split("gestureStep('hold')").length - 1, 2, 'a touch and a native drag hold')
  t.is(touches.split("gestureStep('release')").length - 1, 3, 'the last finger up, a cancel and a native drag end release')
})

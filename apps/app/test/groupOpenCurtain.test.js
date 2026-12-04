'use strict'

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')

const src = readFileSync(join(__dirname, '../src/screens/Grupo.js'), 'utf8')

const COVER = '{covered ? <View style={styles.curtain}><Skeleton /></View> : null}'

function sliceFrom (needle, endNeedle) {
  const at = src.indexOf(needle)
  if (at < 0) return null
  const end = src.indexOf(endNeedle, at)
  if (end < 0) return null
  return src.slice(at, end + endNeedle.length)
}

// The render block that resets a new open and latches a list already on screen.
const renderLatch = sliceFrom('  if (curtainScopeRef.current !== curtainScope) {', '  curtainLatchRef.current = rows.length > 0 && plan === null && unreadHint !== true')
const coveredAt = src.indexOf('  const covered = ')
const coveredStmt = coveredAt < 0 ? null : src.slice(coveredAt, src.indexOf('\n', coveredAt))

function session (openCurtain) {
  const shownBeforePlanRef = { current: false }
  const openStartRef = { current: 0 }
  const curtainScopeRef = { current: 'same' }
  const curtainLatchRef = { current: false }
  const clock = { now: 0 }
  return (patch) => {
    clock.now = patch.elapsed
    const env = {
      rows: patch.rows,
      plan: patch.plan,
      unreadHint: patch.hint,
      placed: patch.placed,
      asPage: patch.asPage || { page: false },
      inTopics: patch.inTopics === true,
      shownBeforePlanRef,
      openStartRef,
      curtainScopeRef,
      curtainLatchRef,
      curtainScope: 'same',
      openCurtain,
      Date: { now: () => clock.now }
    }
    if (renderLatch) runInNewContext(renderLatch, env)
    if (!coveredStmt) return false
    return runInNewContext(coveredStmt + '\ncovered', env)
  }
}

test('the cover is an overlay from openCurtain, not a faded list', (t) => {
  t.is(src.split('openCurtain(').length, 2, 'covered comes only from openCurtain')
  t.ok(coveredStmt && coveredStmt.includes('asPage.page || inTopics ? false : openCurtain('), 'a page read and Tópicos skip it')
  t.absent(/opacity[^\n]{0,120}covered|covered[^\n]{0,120}opacity/.test(src), 'no opacity tied to covered')
  const areaAt = src.indexOf('<View style={styles.chatArea}>')
  const listAt = src.indexOf('<GroupChatList', areaAt)
  const coverAt = src.indexOf(COVER, listAt)
  const areaEnd = src.indexOf('</GroupListSlots.Provider>', coverAt)
  const area = src.slice(areaAt, areaEnd)
  t.ok(areaAt > 0 && listAt > areaAt && coverAt > listAt, 'the cover is a sibling after the list')
  t.ok(area.indexOf('</View>', area.indexOf(COVER) + COVER.length) > 0, 'the wrapper closes after the cover')
  t.ok(area.includes('accessibilityElementsHidden={covered ? true : undefined}'))
  t.ok(area.includes("importantForAccessibility={covered ? 'no-hide-descendants' : undefined}"))
  t.ok(area.includes('aria-hidden={covered ? true : undefined}'))
  t.absent(area.includes("pointerEvents='none'"), 'the cover catches touches')
  t.absent(/opacity/.test(area), 'the list under the cover keeps its own opacity')
  for (const prop of ['onLayout={chatLayout}', 'onContentSizeChange={chatContentSize}', 'onScrollToIndexFailed={indexFailed}', 'onViewableItemsChanged={viewable}', 'keepVisiblePosition={placed}']) {
    t.ok(area.includes(prop), prop)
  }
  t.ok(src.includes('chatArea: { flex: 1 }'))
  t.ok(src.includes('curtain: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.bg }'))
  t.ok(src.includes('if (rows.length > 0 && plan === null && unreadHint !== true) shownBeforePlanRef.current = true'))
  t.is(src.split('ListEmptyComponent={GroupListEmpty}').length, 2)
  // The landing walk scrolls under the cover, which counts as away from the end.
  t.is(src.split('<JumpToEnd ').length, 2)
  t.ok(src.includes('{!inTopics && jump.show && !covered ? <JumpToEnd '), 'no jump button over the cover')
})

test('a hinted open stays covered until the row is placed, then stays open', async (t) => {
  const { openCurtain } = await import('../src/readPosition.js')
  const paint = session(openCurtain)
  const rows = [{ key: 'a' }]
  const step = (plan, placed) => paint({ rows, plan, hint: true, placed, elapsed: 0 })
  t.alike([
    step(null, false),
    step({ kind: 'older' }, false),
    step({ kind: 'older' }, false),
    step({ kind: 'row' }, false),
    step({ kind: 'row' }, true),
    step({ kind: 'row' }, true)
  ], [true, true, true, true, false, false])
})

test('stored rows painted before any plan are never covered', async (t) => {
  const { openCurtain } = await import('../src/readPosition.js')
  const paint = session(openCurtain)
  const rows = [{ key: 'a' }]
  t.alike([
    paint({ rows, plan: null, hint: undefined, placed: false, elapsed: 0 }),
    paint({ rows, plan: { kind: 'row' }, hint: undefined, placed: false, elapsed: 0 })
  ], [false, false])
})

test('an open with no stored rows covers only once a row plan exists', async (t) => {
  const { openCurtain } = await import('../src/readPosition.js')
  const paint = session(openCurtain)
  const rows = [{ key: 'a' }]
  t.alike([
    paint({ rows: [], plan: null, hint: undefined, placed: false, elapsed: 0 }),
    paint({ rows, plan: { kind: 'row' }, hint: undefined, placed: false, elapsed: 0 }),
    paint({ rows, plan: { kind: 'row' }, hint: undefined, placed: true, elapsed: 0 })
  ], [false, true, false])
})

test('a hinted older walk uncovers at the deadline and stays open', async (t) => {
  const { openCurtain, OPEN_CURTAIN_MS } = await import('../src/readPosition.js')
  t.is(OPEN_CURTAIN_MS, 2500)
  const paint = session(openCurtain)
  const rows = [{ key: 'a' }]
  const step = (elapsed) => paint({ rows, plan: { kind: 'older' }, hint: true, placed: false, elapsed })
  t.ok(step(OPEN_CURTAIN_MS - 1))
  t.absent(step(OPEN_CURTAIN_MS))
  t.absent(step(OPEN_CURTAIN_MS + 40))
})

test('a page read and the topics tab are never covered', async (t) => {
  const { openCurtain } = await import('../src/readPosition.js')
  const paint = session(openCurtain)
  const rows = [{ key: 'a' }]
  const base = { rows, plan: { kind: 'row' }, hint: true, placed: false, elapsed: 0 }
  t.absent(paint({ ...base, asPage: { page: true } }))
  t.absent(paint({ ...base, inTopics: true }))
})

test('a new open drops the previous list and the scope effect keeps this render\'s latch', async (t) => {
  const { OPEN_CURTAIN_MS } = await import('../src/readPosition.js')
  t.ok(renderLatch, 'the render latch is in the screen')
  const fresh = (hint, rows) => {
    const shownBeforePlanRef = { current: true }
    const openStartRef = { current: 1 }
    const curtainScopeRef = { current: '' }
    const curtainLatchRef = { current: false }
    runInNewContext(renderLatch, {
      rows,
      plan: null,
      unreadHint: hint,
      shownBeforePlanRef,
      openStartRef,
      curtainScopeRef,
      curtainLatchRef,
      curtainScope: 'g|me|p',
      Date: { now: () => 80 }
    })
    return { shown: shownBeforePlanRef.current, openStart: openStartRef.current, latch: curtainLatchRef.current }
  }
  const hinted = fresh(true, [{ key: 'a' }])
  t.absent(hinted.shown, 'a hint does not keep the previous list')
  t.absent(hinted.latch)
  t.is(hinted.openStart, 80)
  const seen = fresh(undefined, [{ key: 'a' }])
  t.ok(seen.shown, 'stored rows with no hint latch again on the new open')
  t.ok(seen.latch)

  const start = src.indexOf('  useEffect(() => {\n    clearKeyboardTimers(keyboardTimers)\n    away.current = false')
  const deps = src.indexOf('  }, [group, ownKey, asPage.key])', start)
  t.ok(start > 0 && deps > start)
  const effect = src.slice(start, src.indexOf('\n', deps) + 1)
  const run = (latch) => {
    const shownBeforePlanRef = { current: true }
    const curtainLatchRef = { current: latch }
    const openStartRef = { current: 1 }
    let delay = null
    let fired = null
    const cleared = []
    let ticks = 0
    let cleanup
    const openRun = { current: null }
    runInNewContext(effect, {
      clearKeyboardTimers () {},
      keyboardTimers: { current: [] },
      scrollFrame: { current: {} },
      away: { current: true },
      userScrolled: { current: true },
      olderState: { current: null },
      olderInitial: () => ({ fresh: true }),
      setShowJump () {},
      setFlashKey () {},
      setQuoteToast () {},
      openRun,
      cursorRef: { current: 'a' },
      viewableRef: { current: ['a'] },
      setPlaced () {},
      setOpenFailed () {},
      setCursor () {},
      shownBeforePlanRef,
      curtainLatchRef,
      openStartRef,
      setCurtainTick: () => { ticks++ },
      OPEN_CURTAIN_MS,
      Date: { now: () => 5000 },
      setTimeout: (fn, ms) => { fired = fn; delay = ms; return 9 },
      clearTimeout: (id) => { cleared.push(id) },
      openTimer: { current: 4 },
      quoteTimer: { current: 5 },
      jumpTimer: { current: 6 },
      group: 'g',
      ownKey: 'me',
      asPage: { key: 'p' },
      useEffect: (fn) => { cleanup = fn() }
    })
    return { shown: shownBeforePlanRef.current, openStart: openStartRef.current, delay, fired, cleared, get ticks () { return ticks }, get openStartNow () { return openStartRef.current }, openRun, cleanup }
  }
  const kept = run(true)
  t.ok(kept.shown, 'the effect puts back a latch this render took')
  t.is(kept.openStart, 5000)
  t.is(kept.delay, OPEN_CURTAIN_MS)
  kept.fired()
  t.is(kept.ticks, 1, 'the deadline forces one re-render')
  t.is(kept.openStartNow, 5000 - OPEN_CURTAIN_MS, 'the deadline counts as reached even if the clock reads a hair early')
  kept.openRun.current.placed = true
  kept.fired()
  t.is(kept.ticks, 1, 'a placed open is not rendered again')
  kept.cleanup()
  t.ok(kept.cleared.includes(9), 'the deadline timer is cleared with the open')
  t.absent(run(false).shown, 'a render that did not latch stays uncovered')
})

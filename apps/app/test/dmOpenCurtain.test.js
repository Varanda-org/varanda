'use strict'

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')

const src = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')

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
const coveredAt = src.indexOf('  const covered = openCurtain(')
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
      shownBeforePlanRef,
      openStartRef,
      curtainScopeRef,
      curtainLatchRef,
      curtainScope: patch.scope || 'same',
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
  t.ok(coveredStmt && coveredStmt.startsWith('  const covered = openCurtain('), 'no page or topics exception')
  t.absent(coveredStmt.includes('asPage') || coveredStmt.includes('inTopics'))
  t.absent(/opacity[^\n]{0,120}covered|covered[^\n]{0,120}opacity/.test(src), 'no opacity tied to covered')
  const outerAt = src.indexOf('<View style={styles.chatArea}>')
  const innerAt = src.indexOf('<View style={styles.chatArea} collapsable={false} accessibilityElementsHidden=', outerAt)
  const listAt = src.indexOf('<RefreshableList', innerAt)
  const coverAt = src.indexOf(COVER, listAt)
  const areaEnd = src.indexOf('</EmbedBandBottom.Provider>', coverAt)
  const area = src.slice(outerAt, areaEnd)
  const innerTag = src.slice(innerAt, src.indexOf('>', innerAt) + 1)
  const beforeCover = src.slice(0, coverAt)
  t.ok(outerAt > 0 && innerAt > outerAt && listAt > innerAt && coverAt > listAt, 'the cover is a sibling after the list')
  t.ok(beforeCover.lastIndexOf('</View>') > listAt, 'the inner view closes before the cover')
  t.ok(area.indexOf('</View>', area.indexOf(COVER) + COVER.length) > 0, 'the wrapper closes after the cover')
  t.ok(innerTag.includes('accessibilityElementsHidden={covered ? true : undefined}'))
  t.ok(innerTag.includes("importantForAccessibility={covered ? 'no-hide-descendants' : undefined}"))
  t.ok(innerTag.includes('aria-hidden={covered ? true : undefined}'))
  t.is(src.split('accessibilityElementsHidden=').length, 2, 'the a11y props are only on the inner view')
  t.is(src.split('importantForAccessibility=').length, 2)
  t.is(src.split('aria-hidden=').length, 2)
  t.absent(area.includes("pointerEvents='none'"), 'the cover catches touches')
  t.absent(/opacity/.test(area), 'the list under the cover keeps its own opacity')
  for (const prop of ['keepVisiblePosition={placed}', 'onScrollFrame={trackBottom}', 'onLayout={(e) => {', 'onContentSizeChange={(width, height) => {', 'onUserScroll={userScroll}', 'onScrollToIndexFailed={indexFailed}', 'onViewableItemsChanged={viewable}']) {
    t.ok(area.includes(prop), prop)
  }
  t.ok(src.includes('chatArea: { flex: 1 }'))
  t.ok(src.includes('curtain: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.bg }'))
  t.ok(src.includes('if (rows.length > 0 && plan === null && unreadHint !== true) shownBeforePlanRef.current = true'))
  t.ok(renderLatch, 'the render latch is in the screen')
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

// A core node learns its own key after the thread opens, which changes the scope mid-open.
test('a scope change mid-open restarts the clock without covering a list already seen', async (t) => {
  const { openCurtain } = await import('../src/readPosition.js')
  const rows = [{ key: 'a' }]
  const hinted = session(openCurtain)
  t.alike([
    hinted({ rows, plan: null, hint: true, placed: false, elapsed: 0, scope: 'peer|null|null' }),
    hinted({ rows, plan: null, hint: true, placed: false, elapsed: 2000, scope: 'peer|null|me' }),
    hinted({ rows, plan: { kind: 'row' }, hint: true, placed: false, elapsed: 4000, scope: 'peer|null|me' }),
    hinted({ rows, plan: { kind: 'row' }, hint: true, placed: true, elapsed: 4100, scope: 'peer|null|me' })
  ], [true, true, true, false], 'a hinted open stays covered across the change, its deadline counted from it')
  const plain = session(openCurtain)
  t.alike([
    plain({ rows, plan: null, hint: undefined, placed: false, elapsed: 0, scope: 'peer|null|null' }),
    plain({ rows, plan: null, hint: undefined, placed: false, elapsed: 10, scope: 'peer|null|me' }),
    plain({ rows, plan: { kind: 'row' }, hint: undefined, placed: false, elapsed: 20, scope: 'peer|null|me' })
  ], [false, false, false], 'stored rows seen before and after the change are never covered')
})

test('the list draws the rows the latch reads, and no jump button sits over the cover', (t) => {
  t.is(src.split('data={rows}').length, 2, 'one list fed by rows')
  const rowsAt = src.indexOf('  const rows = useMemo(')
  t.ok(rowsAt > 0 && rowsAt < src.indexOf('  if (curtainScopeRef.current !== curtainScope) {'), 'the latch reads the rows built just above it')
  t.ok(renderLatch && renderLatch.includes('rows.length > 0 && plan === null'))
  t.is(src.split('<JumpToEnd ').length, 2)
  t.ok(src.includes('{jump.show && !covered ? <JumpToEnd '), 'the landing walk under the cover counts as away, so the button waits for the cover to lift')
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
      curtainScope: 'peer|page|me',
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
  const deps = src.indexOf('  }, [peer, pageKey, ownKey])', start)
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
      peer: 'peer',
      pageKey: 'page',
      ownKey: 'me',
      useEffect: (fn) => { cleanup = fn() }
    })
    return { shown: shownBeforePlanRef.current, openStart: openStartRef.current, delay, fired, cleared, get ticks () { return ticks }, get openStartNow () { return openStartRef.current }, openRun, cleanup }
  }
  const kept = run(true)
  t.ok(kept.shown, 'the effect puts back a latch this render took')
  t.is(kept.openStart, 5000)
  t.is(kept.delay, null, 'the deadline timer has its own effect')
  t.is(kept.ticks, 0)
  kept.cleanup()
  t.alike(kept.cleared, [4, 5, 6], 'the open clears its own timers')
  t.absent(run(false).shown, 'a render that did not latch leaves the new open free to cover')
})

test('the deadline timer starts with the first render that draws the thread', async (t) => {
  const { OPEN_CURTAIN_MS } = await import('../src/readPosition.js')
  const start = src.indexOf('  useEffect(() => {\n    if (!ready) return undefined\n    const curtainTimer = setTimeout(')
  const deps = src.indexOf('  }, [curtainScope, ready])', start)
  t.ok(start > 0 && deps > start, 'one timer effect per open, armed once the thread is unlocked')
  const effect = src.slice(start, src.indexOf('\n', deps) + 1)
  const run = (ready, openStart = 5000) => {
    const openStartRef = { current: openStart }
    const openRun = { current: { placed: false } }
    let delay = null
    let fired = null
    const cleared = []
    let ticks = 0
    let cleanup
    runInNewContext(effect, {
      ready,
      curtainScope: 'peer|null|me',
      openRun,
      openStartRef,
      setCurtainTick: () => { ticks++ },
      OPEN_CURTAIN_MS,
      Date: { now: () => 5000 },
      setTimeout: (fn, ms) => { fired = fn; delay = ms; return 9 },
      clearTimeout: (id) => { cleared.push(id) },
      useEffect: (fn) => { cleanup = fn() }
    })
    return { delay, fired, cleared, cleanup, openRun, get ticks () { return ticks }, get openStart () { return openStartRef.current } }
  }
  const locked = run(false)
  t.is(locked.delay, null, 'a locked thread arms no deadline')
  t.is(locked.cleanup, undefined)
  const open = run(true)
  t.is(open.delay, OPEN_CURTAIN_MS)
  open.fired()
  t.is(open.ticks, 1, 'the deadline forces one re-render')
  t.is(open.openStart, 5000 - OPEN_CURTAIN_MS, 'the deadline counts as reached even if the clock reads a hair early')
  open.openRun.current.placed = true
  open.fired()
  t.is(open.ticks, 1, 'a placed open is not rendered again')
  open.cleanup()
  t.alike(open.cleared, [9], 'the deadline timer is cleared with the open')
  t.is(run(true, 5000 - 1000).delay, OPEN_CURTAIN_MS - 1000, 'a thread unlocked again mid-open waits only for what is left of the deadline')
  t.is(run(true, 1).delay, 0, 'a deadline already past fires at once')
})

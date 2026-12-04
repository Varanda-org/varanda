'use strict'

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')
const source = (file) => readFileSync(join(__dirname, '../src', file), 'utf8')

test('swipePlan preserves the back edge, vertical scroll and right swipe thresholds', async (t) => {
  const { swipePlan } = await import('../src/chatGestures.js')
  for (const [dx, dy, x] of [[72, 0, 23], [8, 0, 24], [-72, 0, 100], [55, 28, 100], [56, -29, 100], [0, 0, 100], [NaN, 0, 100], [56, 0, undefined]]) {
    t.is(swipePlan(dx, dy, x), 'ignore')
  }
  t.is(swipePlan(9, 0, 24), 'track')
  t.is(swipePlan(55, 0, 100), 'track')
  t.is(swipePlan(56, 28, 24), 'reply')
  t.is(swipePlan(56, -28, 24), 'reply')
  t.is(swipePlan(100, 0, 100), 'reply')
})

test('SwipeReply uses the real PanResponder touch history through grant and release', async (t) => {
  const { swipePlan } = await import('../src/chatGestures.js')
  const PanResponder = require('react-native-web/dist/cjs/vendor/react-native/PanResponder')
  const src = source('ui/SwipeReply.js')
  const body = src.slice(src.indexOf('  const { colors }'), src.indexOf('  return ('))
  function mount ({ reduce = false, disabled = false, startX = 100, type = 'touch', pointerType, fingers = 1 } = {}) {
    const positions = []
    const haptics = []
    let replies = 0
    const env = {
      useTheme: () => ({ colors: {} }),
      useReduceMotion: () => reduce,
      useRef: (current) => ({ current }),
      useEffect: () => {},
      Animated: {
        Value: class {
          setValue (value) { positions.push(value) }
          stopAnimation () {}
        },
        timing: () => ({ start () {} })
      },
      PanResponder,
      swipePlan,
      tap: (kind) => haptics.push(kind),
      onReply: () => replies++,
      disabled
    }
    const { responder, latest } = runInNewContext(body + '\nconst mounted = { responder: responder.current, latest }\nmounted', env)
    const h = responder.panHandlers
    let stamp = 1
    let granted = false
    let claimed = false
    const track = {
      touchActive: true,
      startPageX: startX,
      startPageY: 100,
      startTimeStamp: stamp,
      currentPageX: startX,
      currentPageY: 100,
      currentTimeStamp: stamp,
      previousPageX: startX,
      previousPageY: 100,
      previousTimeStamp: stamp
    }
    const history = { touchBank: [track], numberActiveTouches: fingers, indexOfSingleActiveTouch: 0, mostRecentTimeStamp: stamp }
    const event = (phase) => ({
      touchHistory: history,
      nativeEvent: { type: type + phase, pointerType, touches: Array.from({ length: history.numberActiveTouches }, () => ({ pageX: track.currentPageX, pageY: track.currentPageY })) }
    })
    t.absent(h.onStartShouldSetResponderCapture(event('start')), 'start capture leaves taps and long presses alone')
    t.absent(h.onStartShouldSetResponder(event('start')))
    return {
      positions,
      haptics,
      latest,
      get replies () { return replies },
      get claimed () { return claimed },
      move (x, y = 100) {
        track.previousPageX = track.currentPageX
        track.previousPageY = track.currentPageY
        track.previousTimeStamp = stamp
        track.currentPageX = x
        track.currentPageY = y
        track.currentTimeStamp = ++stamp
        history.mostRecentTimeStamp = stamp
        const e = event('move')
        if (!granted && (h.onMoveShouldSetResponderCapture(e) || h.onMoveShouldSetResponder(e))) {
          claimed = granted = true
          h.onResponderGrant(e)
        }
        if (granted) h.onResponderMove(e)
      },
      addFinger () {
        history.numberActiveTouches++
        if (granted) h.onResponderStart(event('start'))
      },
      terminate () {
        if (granted) h.onResponderTerminate(event('cancel'))
      },
      release () {
        history.numberActiveTouches = 0
        track.touchActive = false
        if (granted) {
          h.onResponderEnd(event('end'))
          h.onResponderRelease(event('end'))
        }
      }
    }
  }
  for (const reduce of [false, true]) {
    const h = mount({ reduce })
    h.move(172, 101)
    h.move(173, 101)
    t.ok(h.claimed, 'right swipe claims before x0 is assigned')
    t.is(h.positions.at(-1), 72, 'first post-grant move keeps the original displacement')
    t.alike(h.haptics, ['light'], 'haptic fires once when the move crosses the threshold')
    h.move(200, 102)
    t.is(h.replies, 0)
    h.release()
    h.release()
    t.is(h.replies, 1, 'start 100 to 200 replies exactly once')
    t.alike(h.haptics, ['light'])
    const icon = src.match(/opacity: (.+?) }\]/)[1]
    t.is(runInNewContext(icon, { reduce, x: { interpolate: () => 1 } }), 1, 'icon still gives feedback under reduced motion')
    const translate = src.match(/translateX: (.+?) }/)[1]
    t.is(runInNewContext(translate, { reduce, x: 72 }), reduce ? 0 : 72)
  }
  for (const options of [{ startX: 10 }, { type: 'mouse' }, { pointerType: 'mouse' }, { pointerType: 'pen' }, { fingers: 2 }, { disabled: true }]) {
    const h = mount(options)
    h.move((options.startX || 100) + 72)
    t.absent(h.claimed, JSON.stringify(options) + ' never claims')
    h.release()
    t.is(h.replies, 0)
  }
  const vertical = mount()
  vertical.move(120, 180)
  t.absent(vertical.claimed, 'vertical scrolling stays with the list')
  vertical.release()
  t.is(vertical.replies, 0)
  const fast = mount()
  fast.move(172)
  fast.release()
  t.is(fast.replies, 1)
  t.alike(fast.haptics, ['light'], 'a swipe that crosses on the grant event still taps once')
  const edge = mount()
  edge.move(172)
  edge.move(173)
  edge.move(150)
  t.alike(edge.haptics, ['light'], 'crossing is a haptic even if the release does not reply')
  const short = mount()
  short.move(172)
  short.move(173)
  short.move(130)
  t.alike(short.haptics, ['light'])
  const slow = mount()
  slow.move(130)
  slow.move(150)
  t.alike(slow.haptics, [], 'below the threshold stays silent')
  slow.release()
  short.move(130)
  short.release()
  t.is(short.replies, 0, 'ending at dx 30 does not reply')
  const backtrack = mount()
  backtrack.move(172)
  backtrack.move(105)
  t.is(backtrack.positions.at(-1), 5, 'below threshold keeps tracking')
  backtrack.move(99)
  t.is(backtrack.positions.at(-1), 0, 'translation never goes negative')
  backtrack.move(200)
  backtrack.release()
  t.is(backtrack.replies, 1, 'backtracking does not cancel')
  const diagonal = mount({ reduce: true })
  diagonal.move(172, 101)
  diagonal.move(160, 140)
  t.is(diagonal.positions.at(-1), 0, 'a diagonal move that can no longer reply lets go at once')
  diagonal.release()
  t.is(diagonal.replies, 0)
  for (const cancel of [(h) => h.terminate(), (h) => h.addFinger(), (h) => h.move(120, 180), (h) => { h.latest.current.disabled = true }]) {
    const h = mount()
    h.move(172)
    cancel(h)
    h.move(200)
    h.release()
    t.is(h.replies, 0, 'cancelled or disabled swipe never replies')
  }
})

test('chat scrolling keeps arrivals away and hides the jump button at the end', async (t) => {
  const { atEnd, awayAfterFrame } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  for (const file of ['Grupo', 'Mensagem']) {
    const src = source('screens/' + file + '.js')
    const start = src.indexOf('  const trackBottom =')
    let shown = false
    const env = {
      useCallback: (fn) => fn,
      pinToEnd,
      atEnd,
      awayAfterFrame,
      openHeading: () => false,
      olderStep,
      olderState: { current: olderInitial() },
      userScrolled: { current: false },
      olderLive: { current: { hasNext: false, loading: false, failed: false, loadOlder: null } },
      scrollFrame: { current: {} },
      setShowJump: (value) => { shown = value },
      endPin: { current: { pinned: false, newest: 'b', lastY: null } },
      lastY: { current: null },
      atBottom: { current: true },
      away: { current: false },
      openRun: { current: { watch: false } },
      latestKeyRef: { current: 'b' }
    }
    const track = runInNewContext(src.slice(start, src.indexOf('  useEffect(', start)) + '\ntrackBottom', env)
    track({ y: 100, contentHeight: 1600, layoutHeight: 400 })
    t.ok(shown, file + ' shows jump while reading above')
    t.ok(env.away.current)
    env.latestKeyRef.current = 'c'
    env.endPin.current = pinToEnd(env.endPin.current, { kind: 'newest', newest: 'c' })
    let follows = 0
    const followStart = src.indexOf('  const followEnd =')
    const follow = runInNewContext(src.slice(followStart, src.indexOf('  const releaseEnd =', followStart)) + '\nfollowEnd', {
      ...env,
      listRef: { current: { scrollToEnd: () => follows++ } },
      settleTimer: { current: null },
      clearTimeout () {},
      setTimeout: () => 1
    })
    follow()
    t.is(follows, 0, file + ' does not follow an arrival while away')
    track({ y: 1300, contentHeight: 1700, layoutHeight: 400 })
    t.absent(shown)
    t.absent(env.away.current)
    follow()
    t.is(follows, 1, file + ' follows again after returning')
    env.endPin.current.pinned = true
    track({ y: 1400, contentHeight: 2200, layoutHeight: 400 })
    t.absent(env.away.current, file + ' an automatic frame does not count as leaving')
  }
})

test('a drag that comes to rest at the end pins it again, so a row that grows later is followed', async (t) => {
  const { atEnd, awayAfterFrame } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  for (const file of ['Grupo', 'Mensagem']) {
    const src = source('screens/' + file + '.js')
    let heading = false
    const env = {
      useCallback: (fn) => fn,
      pinToEnd,
      atEnd,
      awayAfterFrame,
      openHeading: () => heading,
      olderStep,
      olderState: { current: olderInitial() },
      userScrolled: { current: false },
      olderLive: { current: { hasNext: false, loading: false, failed: false, loadOlder: null } },
      clearKeyboardTimers () {},
      keyboardTimers: { current: [] },
      openRun: { current: { started: false, watch: false } },
      settleOpen () {},
      scrollFrame: { current: {} },
      setShowJump () {},
      endPin: { current: { pinned: true, newest: 'b', lastY: null } },
      lastY: { current: null },
      atBottom: { current: true },
      away: { current: false },
      latestKeyRef: { current: 'b' }
    }
    env.releaseEnd = () => { env.endPin.current = pinToEnd(env.endPin.current, { kind: 'user' }) }
    const start = src.indexOf('  const userScroll =')
    const { track, scroll, rest } = runInNewContext(src.slice(start, src.indexOf('  useEffect(', start)) + '\n;({ track: trackBottom, scroll: userScroll, rest: restEnd })', env)
    let follows = 0
    const followStart = src.indexOf('  const followEnd =')
    const follow = runInNewContext(src.slice(followStart, src.indexOf('  const releaseEnd =', followStart)) + '\nfollowEnd', {
      ...env,
      listRef: { current: { scrollToEnd: () => follows++ } },
      settleTimer: { current: null },
      clearTimeout () {},
      setTimeout: () => 1
    })
    let content = 1600
    const frame = (y) => track({ y, contentHeight: content, layoutHeight: 400 })
    // onContentSizeChange: a photo, a card or a player in the last row loads.
    const grow = (by) => {
      content += by
      env.scrollFrame.current.known = content
      env.scrollFrame.current.contentHeight = content
      follow()
    }
    frame(1200)
    scroll()
    t.absent(env.endPin.current.pinned, file + ' the drag releases the pin when it begins')
    frame(900)
    frame(500)
    t.ok(env.away.current)
    frame(900)
    frame(1200)
    t.absent(env.away.current, file + ' back at the end')
    t.absent(env.endPin.current.pinned, file + ' still released until the drag comes to rest')
    rest()
    t.ok(env.endPin.current.pinned, file + ' the rest at the end pins it again')
    grow(200)
    t.is(follows, 1, file + ' the row that grew is followed to the end')

    // A drag that comes to rest away from the end stays released.
    frame(1400)
    scroll()
    frame(1000)
    frame(700)
    rest()
    t.absent(env.endPin.current.pinned, file + ' a rest away from the end keeps the release')
    grow(200)
    t.is(follows, 1, file + ' nothing pulls the reader down')
    t.ok(env.away.current)

    // An older page grew the list above a frame that still carries the old
    // height: by the known height the view is not at the end.
    frame(content - 400)
    scroll()
    env.scrollFrame.current.known = content + 1500
    rest()
    t.absent(env.endPin.current.pinned, file + ' a stale frame is not the end')

    // The opening still heads for an unread row: its clamp is not the end.
    heading = true
    env.scrollFrame.current.known = content
    frame(content - 400)
    rest()
    t.absent(env.endPin.current.pinned, file + ' no pin while the landing is on its way')
    heading = false
    rest()
    t.ok(env.endPin.current.pinned)
  }
})

test('an estimate scroll that clamps at the end during the landing does not let a new row pull the view down', async (t) => {
  const { atEnd, awayAfterFrame } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  for (const file of ['Grupo', 'Mensagem']) {
    const src = source('screens/' + file + '.js')
    t.ok(src.includes('  const openHeading = () => !openRun.current.placed && planRef.current !== null && planRef.current.kind !== \'end\'\n'), file + ' knows when the open heads for a row')
    const start = src.indexOf('  const trackBottom =')
    let shown = null
    let heading = true
    const env = {
      useCallback: (fn) => fn,
      pinToEnd,
      atEnd,
      awayAfterFrame,
      openHeading: () => heading,
      olderStep,
      olderState: { current: olderInitial() },
      userScrolled: { current: false },
      olderLive: { current: { hasNext: false, loading: false, failed: false, loadOlder: null } },
      scrollFrame: { current: {} },
      setShowJump: (value) => { shown = value },
      // As the open driver leaves them when the plan heads for a row.
      endPin: { current: { pinned: false, newest: 'b', lastY: null } },
      lastY: { current: null },
      atBottom: { current: false },
      away: { current: true },
      openRun: { current: { watch: false } },
      latestKeyRef: { current: 'b' }
    }
    const track = runInNewContext(src.slice(start, src.indexOf('  useEffect(', start)) + '\ntrackBottom', env)
    let follows = 0
    const followStart = src.indexOf('  const followEnd =')
    const follow = () => runInNewContext(src.slice(followStart, src.indexOf('  const releaseEnd =', followStart)) + '\nfollowEnd', {
      ...env,
      listRef: { current: { scrollToEnd: () => follows++ } },
      settleTimer: { current: null },
      clearTimeout () {},
      setTimeout: () => 1
    })()
    // scrollToOffset(average * index) on a partly measured list: the frame
    // lands at the end before the rows above are measured.
    track({ y: 1200, contentHeight: 1600, layoutHeight: 400 })
    t.ok(env.away.current, file + ' a clamped estimate frame is not the person reaching the end')
    t.is(shown, true, file + ' the button stays')
    env.endPin.current = pinToEnd(env.endPin.current, { kind: 'newest', newest: 'c' })
    follow()
    t.is(follows, 0, file + ' a row arriving mid-landing is not followed to the end')
    heading = false
    track({ y: 1250, contentHeight: 1650, layoutHeight: 400 })
    t.absent(env.away.current, file + ' once landed, the end is the end again')
    t.is(shown, false)
  }
})

test('DM loads older pages near the top only after the person scrolled, once per visit, never after an error', async (t) => {
  const { atEnd, awayAfterFrame } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  const src = source('screens/Mensagem.js')
  const start = src.indexOf('  const userScroll =')
  const end = src.indexOf('  useEffect(', start)
  t.ok(start > 0 && end > start)
  const body = src.slice(start, end)
  for (const call of ['send(', 'dm(', 'request(', 'setDraft', 'dm.seen']) t.absent(body.includes(call), 'the scroll path never ' + call)
  let loads = 0
  let releases = 0
  const env = {
    useCallback: (fn) => fn,
    pinToEnd,
    atEnd,
    awayAfterFrame,
    openHeading: () => false,
    olderStep,
    olderState: { current: olderInitial() },
    userScrolled: { current: false },
    olderLive: { current: { hasNext: true, loading: false, failed: false, loadOlder: () => { loads++ } } },
    releaseEnd: () => { releases++ },
    clearKeyboardTimers () {},
    keyboardTimers: { current: [] },
    openRun: { current: { started: false } },
    settleOpen () {},
    scrollFrame: { current: {} },
    setShowJump () {},
    endPin: { current: { pinned: true, newest: 'b', lastY: null } },
    lastY: { current: null },
    atBottom: { current: true },
    away: { current: false },
    latestKeyRef: { current: 'b' }
  }
  const { track, scroll } = runInNewContext(body + '\n;({ track: trackBottom, scroll: userScroll })', env)
  const frame = (y) => track({ y, contentHeight: 1600, layoutHeight: 400 })
  frame(0)
  t.is(loads, 0, 'the first layout at the top does not load')
  frame(120)
  frame(1200)
  t.is(loads, 0, 'the opening scroll to the end passes the top without loading')
  scroll()
  t.is(releases, 1, 'a user scroll still releases the end pin')
  t.ok(env.userScrolled.current)
  frame(600)
  t.is(loads, 0, 'away from the top nothing loads')
  frame(150)
  t.is(loads, 1, 'near the top after a scroll loads once')
  frame(90)
  frame(0)
  t.is(loads, 1, 'staying near the top does not load again')
  env.olderLive.current.loading = true
  frame(700)
  frame(100)
  t.is(loads, 1, 'no second page while one loads')
  env.olderLive.current.loading = false
  frame(700)
  env.olderLive.current.hasNext = false
  frame(100)
  t.is(loads, 1, 'nothing older, nothing to load')
  env.olderLive.current.hasNext = true
  frame(700)
  env.olderLive.current.failed = true
  frame(100)
  t.is(loads, 1, 'after an error only the pill retries')
  env.olderLive.current.failed = false
  frame(80)
  t.is(loads, 1, 'an error cleared near the top waits for the person to leave first')
  frame(700)
  frame(80)
  t.is(loads, 2, 'returning to the top loads again')
  t.ok(src.includes("<Pill label='mensagens anteriores' onPress={loadOlder} pending={loadingMore} />"), 'the pill stays as the manual load')
  t.ok(src.includes("olderLive.current = { hasNext: !!next, loading: loadingMore, failed: loadError !== '', loadOlder }"))
  t.ok(src.includes('onUserScroll={userScroll}'))
})

test('group loads older pages near the top only after the person scrolled, once per visit, never after an error', async (t) => {
  const { atEnd, awayAfterFrame } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  const src = source('screens/Grupo.js')
  const start = src.indexOf('  const userScroll =')
  const end = src.indexOf('  useEffect(', start)
  t.ok(start > 0 && end > start)
  const body = src.slice(start, end)
  for (const call of ['send(', 'group(', 'request(', 'setDraft', 'markSeen', 'group.seen', 'typing']) t.absent(body.includes(call), 'the scroll path never ' + call)
  let loads = 0
  let releases = 0
  const env = {
    useCallback: (fn) => fn,
    pinToEnd,
    atEnd,
    awayAfterFrame,
    openHeading: () => false,
    olderStep,
    olderState: { current: olderInitial() },
    userScrolled: { current: false },
    olderLive: { current: { hasNext: true, loading: false, failed: false, loadOlder: () => { loads++ } } },
    releaseEnd: () => { releases++ },
    clearKeyboardTimers () {},
    keyboardTimers: { current: [] },
    openRun: { current: { started: false } },
    settleOpen () {},
    scrollFrame: { current: {} },
    setShowJump () {},
    endPin: { current: { pinned: true, newest: 'b', lastY: null } },
    lastY: { current: null },
    atBottom: { current: true },
    away: { current: false },
    latestKeyRef: { current: 'b' }
  }
  const { track, scroll } = runInNewContext(body + '\n;({ track: trackBottom, scroll: userScroll })', env)
  const frame = (y) => track({ y, contentHeight: 1600, layoutHeight: 400 })
  frame(0)
  t.is(loads, 0, 'the first layout at the top does not load')
  frame(0)
  t.is(loads, 0, 'a resize frame at the top does not load either')
  frame(120)
  frame(1200)
  t.is(loads, 0, 'the opening scroll to the end passes the top without loading')
  scroll()
  t.is(releases, 1, 'a user scroll still releases the end pin')
  t.is(loads, 0, 'the scroll gesture alone never loads')
  t.ok(env.userScrolled.current)
  frame(600)
  t.is(loads, 0, 'away from the top nothing loads')
  frame(150)
  t.is(loads, 1, 'near the top after a scroll loads once')
  frame(90)
  frame(0)
  t.is(loads, 1, 'staying near the top does not load again')
  env.olderLive.current.loading = true
  frame(700)
  frame(100)
  t.is(loads, 1, 'no second page while one loads')
  env.olderLive.current.loading = false
  frame(700)
  env.olderLive.current.hasNext = false
  frame(100)
  t.is(loads, 1, 'nothing older, nothing to load')
  env.olderLive.current.hasNext = true
  frame(700)
  env.olderLive.current.failed = true
  frame(100)
  t.is(loads, 1, 'after an error only the pill retries')
  env.olderLive.current.failed = false
  frame(80)
  t.is(loads, 1, 'an error cleared near the top waits for the person to leave first')
  frame(700)
  frame(80)
  t.is(loads, 2, 'returning to the top loads again')
  t.ok(src.includes("<Pill label='Mensagens anteriores' onPress={loadOlder} pending={loadingMore} />"), 'the pill stays as the manual load')
  t.ok(src.includes("olderLive.current = { hasNext: reader && !!store.next, loading: loadingMore, failed: moreError !== '', loadOlder }"))
  const list = src.slice(src.indexOf('<RefreshableList'), src.indexOf('\n      />', src.indexOf('<RefreshableList')))
  t.ok(list.includes('onUserScroll={userScroll}'))
})

function mountKeyboardScroll (file) {
  const src = source('screens/' + file + '.js')
  const timers = new Map()
  const effects = []
  let serial = 0
  let scrolls = 0
  let showKeyboard
  const env = {
    useCallback: (fn) => fn,
    useEffect: (fn) => effects.push(fn),
    Keyboard: {
      addListener (event, listener) {
        if (event === 'keyboardDidShow') showKeyboard = listener
        return { remove () {} }
      }
    },
    setTimeout (fn, ms) {
      const id = ++serial
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => timers.delete(id),
    listRef: { current: { scrollToEnd: () => { scrolls++ } } },
    atBottom: { current: true },
    away: { current: false },
    keyboardTimers: { current: [] },
    scrollFrame: { current: {} },
    userScrolled: { current: false },
    olderState: { current: null },
    openRun: { current: null },
    openTimer: { current: null },
    quoteTimer: { current: null },
    jumpTimer: { current: null },
    cursorRef: { current: null },
    viewableRef: { current: [] },
    peer: 'peer',
    pageKey: null,
    ownKey: 'me',
    group: 'group',
    asPage: { key: null },
    olderInitial: () => ({}),
    setShowJump () {},
    setFlashKey () {},
    setQuoteToast () {},
    setPlaced () {},
    setOpenFailed () {},
    setCursor () {},
    releaseEnd () {},
    settleOpen () {},
    shownBeforePlanRef: { current: false },
    curtainLatchRef: { current: false },
    openStartRef: { current: 0 },
    setCurtainTick () {},
    OPEN_CURTAIN_MS: 2500,
    Date: { now: () => 0 }
  }
  const helperStart = src.indexOf('function clearKeyboardTimers (')
  const helper = helperStart === -1 ? '' : src.slice(helperStart, src.indexOf('\n}', helperStart) + 2)
  const resetStart = src.indexOf('  useEffect(', src.indexOf('  const jumpTimer ='))
  const resetEnd = src.indexOf('\n\n', resetStart)
  const scrollStart = src.indexOf('  const userScroll =')
  const scrollEnd = src.indexOf('  // A size change', scrollStart)
  const keyboardStart = src.lastIndexOf('  useEffect(', src.indexOf("Keyboard.addListener('keyboardDidShow'", scrollEnd))
  const keyboardEnd = src.indexOf('\n\n', keyboardStart)
  const userScroll = runInNewContext([
    helper,
    src.slice(resetStart, resetEnd),
    src.slice(scrollStart, scrollEnd),
    src.slice(keyboardStart, keyboardEnd),
    'userScroll'
  ].join('\n'), env)
  const [resetConversation, listenForKeyboard] = effects
  const cleanup = resetConversation()
  listenForKeyboard()
  return {
    atBottom: env.atBottom,
    away: env.away,
    showKeyboard,
    userScroll,
    changeConversation () {
      cleanup()
      resetConversation()
    },
    flushTimers (through = Infinity) {
      for (const [id, { fn, ms }] of timers) {
        if (ms > through) continue
        timers.delete(id)
        fn()
      }
      return scrolls
    }
  }
}

for (const file of ['Mensagem', 'Grupo']) {
  test(file + ' cancels keyboard scrolls when the reader drags', (t) => {
    const chat = mountKeyboardScroll(file)
    chat.showKeyboard()
    chat.userScroll()
    t.is(chat.flushTimers(), 0)
  })

  test(file + ' keeps the unread landing when the keyboard opens before a scroll frame', (t) => {
    const chat = mountKeyboardScroll(file)
    chat.away.current = true
    chat.showKeyboard()
    t.is(chat.flushTimers(), 0)
  })

  test(file + ' retries the keyboard scroll after an intermediate scroll frame', (t) => {
    const chat = mountKeyboardScroll(file)
    chat.showKeyboard()
    t.is(chat.flushTimers(50), 1)
    chat.atBottom.current = false
    t.is(chat.flushTimers(300), 2)
  })

  test(file + ' cancels keyboard scrolls when the conversation changes', (t) => {
    const chat = mountKeyboardScroll(file)
    chat.showKeyboard()
    chat.changeConversation()
    t.is(chat.flushTimers(), 0)
  })
}

test('quote jumps settle once, preserve the pin on failure and cancel on navigation or user scroll', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial } = await import('../src/olderTrigger.js')
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    const timers = new Map()
    const jumps = []
    const announcements = []
    let serial = 0
    let flash = null
    let toast = false
    const env = {
      rows: [{ key: 'one' }, { key: 'two' }],
      rowsRef: { current: [{ key: 'one' }, { key: 'two' }] },
      listRef: { current: { scrollToIndex: (options) => jumps.push(options) } },
      away: { current: false },
      endPin: { current: { pinned: true } },
      pinToEnd,
      jumpTimer: { current: null },
      quoteTimer: { current: null },
      setTimeout: (fn, ms) => { timers.set(++serial, { fn, ms }); return serial },
      clearTimeout: (id) => timers.delete(id),
      setFlashKey: (key) => { flash = key },
      setQuoteToast: (value) => { toast = value },
      AccessibilityInfo: { announceForAccessibility: (text) => announcements.push(text) },
      indexJump: { current: null },
      useCallback: (fn) => fn
    }
    const fire = (id) => {
      const timer = timers.get(id)
      timers.delete(id)
      if (timer) timer.fn()
    }
    const start = src.indexOf('  const scrollToKey =')
    const end = src.indexOf(file === 'Mensagem' ? '  // The thread as offer input:' : '  const hide =', start)
    const jump = runInNewContext(src.slice(start, end) + '\nscrollToKey', env)
    jump('one')
    t.absent(env.endPin.current.pinned, file + ' releases after a successful scroll')
    t.ok(env.away.current)
    t.is(jumps[0].index, 0)
    t.is(flash, null, 'flash waits until the target has settled')
    t.is(timers.get(env.jumpTimer.current).ms, 120)
    fire(env.jumpTimer.current)
    t.is(jumps.length, 2, file + ' scrolls again even if the first estimated offset succeeded')
    t.is(jumps[1].index, 0)
    t.is(flash, 'one')
    t.is(timers.size, 1, 'only the flash timer remains, no scroll loop')
    fire(env.quoteTimer.current)
    t.is(flash, null)
    jump('missing')
    t.is(jumps.length, 2)
    t.ok(toast)
    t.is(announcements.at(-1), 'Mensagem fora do trecho carregado')
    fire(env.quoteTimer.current)
    t.absent(toast)
    const list = env.listRef.current
    env.listRef.current = { scrollToIndex: () => { throw new Error('not measured') } }
    env.away.current = false
    const pin = env.endPin.current = { pinned: true }
    jump('two')
    t.absent(env.away.current, file + ' failed jump leaves away untouched')
    t.is(env.endPin.current, pin, 'failed jump leaves the pin untouched')
    t.ok(toast)
    t.absent(timers.has(env.jumpTimer.current), 'no retry after a failed first scroll')
    env.listRef.current = list
    jump('two')
    const releaseStart = src.indexOf('  const releaseEnd =')
    const releaseEnd = src.indexOf('  }, [])', releaseStart) + '  }, [])'.length
    runInNewContext(src.slice(releaseStart, releaseEnd) + '\nreleaseEnd()', env)
    fire(env.jumpTimer.current)
    t.is(jumps.length, 3, 'user scrolling cancels the follow-up')
    jump('one')
    env.rowsRef.current = [{ key: 'older' }, { key: 'one' }, { key: 'two' }]
    fire(env.jumpTimer.current)
    t.is(jumps.at(-1).index, 1, file + ' the follow-up finds the row again after an older page landed')
    env.rowsRef.current = [{ key: 'one' }, { key: 'two' }]
    fire(env.quoteTimer.current)

    let deps = null
    let cleanup
    const context = {
      ...env,
      clearKeyboardTimers () {},
      keyboardTimers: { current: [] },
      scrollFrame: { current: {} },
      peer: 'peer',
      pageKey: null,
      ownKey: 'me',
      group: 'group',
      asPage: { key: null },
      ready: true,
      isTop: true,
      olderInitial,
      userScrolled: { current: true },
      olderState: { current: { fired: true } },
      openRun: { current: { started: true, placed: true, older: 2, tries: 3 } },
      openTimer: { current: null },
      cursorRef: { current: 'one' },
      viewableRef: { current: ['one'] },
      setPlaced: (value) => { context.placed = value },
      setOpenFailed: (value) => { context.failed = value },
      setCursor: (value) => { context.cursor = value },
      shownBeforePlanRef: { current: false },
      curtainLatchRef: { current: false },
      openStartRef: { current: 0 },
      setCurtainTick () {},
      OPEN_CURTAIN_MS: 2500,
      Date: { now: () => 0 },
      setShowJump: (value) => { context.shown = value },
      useEffect: (effect, next) => {
        if (deps && next.every((value, i) => value === deps[i])) return
        if (cleanup) cleanup()
        deps = next
        cleanup = effect()
      }
    }
    const resetStart = src.indexOf('  useEffect(', src.indexOf('  const jumpTimer ='))
    const resetEnd = src.indexOf('\n', src.indexOf('\n  }, [', resetStart) + 1)
    const reset = () => runInNewContext(src.slice(resetStart, resetEnd), context)
    reset()
    jump('one')
    context.shown = true
    context.isTop = false
    context.ready = false
    reset()
    t.ok(env.away.current, file + ' covered screen keeps away state')
    t.ok(context.shown)
    t.ok(timers.has(env.jumpTimer.current), 'covered screen keeps the quote follow-up')
    fire(env.jumpTimer.current)
    t.is(jumps.length, 7)
    jump('two')
    context.peer = 'other'
    context.group = 'other'
    reset()
    fire(env.jumpTimer.current)
    t.is(jumps.length, 8, 'changed conversation cancels the follow-up')
    t.absent(env.away.current)
    t.absent(context.userScrolled.current, file + ' another thread waits for a new scroll before loading older pages')
    t.alike(context.olderState.current, olderInitial())
    if (file === 'Mensagem') {
      t.is(JSON.stringify(context.openRun.current), JSON.stringify({ started: false, placed: false, older: 0, tries: 0, grown: 0, watch: false }), 'another thread lands again')
      t.is(context.cursorRef.current, null)
      t.is(context.placed, false)
    }
    t.absent(context.shown)
    jump('one')
    cleanup()
    fire(env.jumpTimer.current)
    t.is(jumps.length, 9, 'unmount cancels the follow-up')
  }
})

test('new own DM returns to the end while incoming messages preserve the reading position', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  const src = source('screens/Mensagem.js')
  const start = src.indexOf('  useEffect(() => {\n    if (!loaded || newest')
  const end = src.indexOf('\n\n', start)
  const followStart = src.indexOf('  const followEnd =')
  const followEnd = src.indexOf('  const releaseEnd =', followStart)
  for (const mine of [false, true]) {
    let follows = 0
    let settles = 0
    const env = {
      loaded: true,
      newest: 'new',
      gestureRows: [{ key: 'new', mine }],
      useEffect: (fn) => fn(),
      useCallback: (fn) => fn,
      away: { current: true },
      endPin: { current: { pinned: false, newest: 'old' } },
      jumpTimer: { current: 1 },
      settleTimer: { current: null },
      latestKeyRef: { current: 'new' },
      pinToEnd,
      clearTimeout () {},
      setTimeout: () => 2,
      setShowJump () {},
      openRun: { current: { started: true } },
      planRef: { current: { kind: 'row', key: 'x' } },
      releaseEnd () {},
      settleOpen: () => { settles++ },
      listRef: { current: { scrollToEnd: () => follows++ } }
    }
    runInNewContext(src.slice(followStart, followEnd) + src.slice(start, end), env)
    t.is(env.away.current, !mine)
    t.is(follows, mine ? 1 : 0)
    t.is(settles, mine ? 1 : 0, 'an own send ends a landing still on its way')
    t.ok(env.endPin.current.pinned)
  }
})

test('DM open lands on the first unread: the first newest run skips followEnd on a row or older plan', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  const src = source('screens/Mensagem.js')
  const start = src.indexOf('  useEffect(() => {\n    if (!loaded || newest')
  const end = src.indexOf('\n\n', start)
  const followStart = src.indexOf('  const followEnd =')
  const followEnd = src.indexOf('  const releaseEnd =', followStart)
  for (const kind of ['end', 'row', 'older', null]) {
    let follows = 0
    let releases = 0
    let settles = 0
    const env = {
      loaded: true,
      newest: 'new',
      gestureRows: [{ key: 'new', mine: false }],
      useEffect: (fn) => fn(),
      useCallback: (fn) => fn,
      away: { current: false },
      endPin: { current: { pinned: true, newest: '' } },
      jumpTimer: { current: null },
      settleTimer: { current: null },
      latestKeyRef: { current: 'new' },
      pinToEnd,
      clearTimeout () {},
      setTimeout: () => 2,
      setShowJump () {},
      openRun: { current: { started: false } },
      planRef: { current: kind === null ? null : { kind, key: 'new' } },
      releaseEnd: () => { releases++ },
      settleOpen: () => { settles++ },
      listRef: { current: { scrollToEnd: () => follows++ } }
    }
    runInNewContext(src.slice(followStart, followEnd) + src.slice(start, end), env)
    const lands = kind === 'row' || kind === 'older'
    t.ok(env.openRun.current.started)
    t.is(follows, lands ? 0 : 1, kind + ' open follows the end only without unread')
    t.is(env.away.current, lands)
    t.is(releases, lands ? 1 : 0)
    t.is(settles, lands ? 0 : 1, 'an end open is placed at once')
  }
})

test('DM marks seen only after the landing, and the viewability handler stays off the scroll path', (t) => {
  const src = source('screens/Mensagem.js')
  const effect = src.slice(src.indexOf('  const endShown ='), src.indexOf('  const userScroll ='))
  t.ok(effect.includes("newest === '' || !placed) {"), 'dm.seen waits for placed')
  t.ok(effect.includes('seenAt.current = { peer, upTo }'))
  t.ok(effect.includes('setTimeout(() => flushSeen.current(), 400)'))
  t.absent(src.includes("dm('dm.seen', { peer, upTo: null"), 'never a null upTo')
  const scroll = src.slice(src.indexOf('  const userScroll ='), src.indexOf('  useEffect(', src.indexOf('  const userScroll =')))
  t.absent(scroll.includes('const viewable ='), 'the viewability handler is outside the scroll path')
  t.ok(src.indexOf('  const viewable = useCallback(') > 0)
  t.ok(src.includes('onViewableItemsChanged={viewable}'))
  t.ok(src.includes('onScrollToIndexFailed={indexFailed}'))
  const cursor = src.slice(src.indexOf('  const moveCursor ='), src.indexOf('  const settleOpen ='))
  t.ok(cursor.includes('if (!openRun.current.placed) return'), 'the cursor ignores rows before the landing')
})

test('DM quote jump to an unmeasured row reports it through onScrollToIndexFailed and keeps the pin', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  const src = source('screens/Mensagem.js')
  const start = src.indexOf('  const scrollToKey =')
  const end = src.indexOf('  // The thread as offer input:', start)
  const announcements = []
  const env = {
    rows: [{ key: 'one' }],
    rowsRef: { current: [{ key: 'one' }] },
    away: { current: false },
    endPin: { current: { pinned: true } },
    pinToEnd,
    jumpTimer: { current: null },
    quoteTimer: { current: null },
    indexJump: { current: null },
    useCallback: (fn) => fn,
    setTimeout: () => 1,
    clearTimeout () {},
    setFlashKey () {},
    setQuoteToast () {},
    AccessibilityInfo: { announceForAccessibility: (text) => announcements.push(text) }
  }
  const { jump, failed } = runInNewContext(src.slice(start, end) + '\n;({ jump: scrollToKey, failed: indexFailed })', env)
  env.listRef = { current: { scrollToIndex: ({ index }) => failed({ index, averageItemLength: 50 }) } }
  jump('one')
  t.is(announcements.at(-1), 'Mensagem fora do trecho carregado')
  t.ok(env.endPin.current.pinned, 'a failed jump puts the pin back')
  t.absent(env.away.current)
  t.is(env.indexJump.current, null)
})

test('group open lands on the first unread: the first newest run skips followEnd on a row or older plan', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  const src = source('screens/Grupo.js')
  const start = src.indexOf('  useEffect(() => {\n    if (lastId === null) return')
  const end = src.indexOf('\n\n', start)
  const followStart = src.indexOf('  const followEnd =')
  const followEnd = src.indexOf('  const releaseEnd =', followStart)
  const openStart = src.indexOf('  const startOpen = () => {')
  const openEnd = src.indexOf('  const last = rows', openStart)
  t.ok(start > 0 && openStart > 0 && openEnd > openStart)
  for (const kind of ['end', 'row', 'older', null]) {
    let follows = 0
    let releases = 0
    let settles = 0
    const env = {
      lastId: 'w:2',
      useEffect: (fn) => fn(),
      useCallback: (fn) => fn,
      useRef: (current) => ({ current }),
      away: { current: false },
      endPin: { current: { pinned: true, newest: null } },
      settleTimer: { current: null },
      pinToEnd,
      clearTimeout () {},
      setTimeout: () => 2,
      openRun: { current: { started: false } },
      planRef: { current: kind === null ? null : { kind, key: 'w:2' } },
      releaseEnd: () => { releases++ },
      settleOpen: () => { settles++ },
      listRef: { current: { scrollToEnd: () => follows++ } }
    }
    runInNewContext(src.slice(followStart, followEnd) + src.slice(openStart, openEnd) + src.slice(start, end), env)
    const lands = kind === 'row' || kind === 'older'
    t.is(env.openRun.current.started, kind !== null, 'not loaded yet: the driver starts it')
    t.is(follows, lands ? 0 : 1, kind + ' open follows the end only without unread')
    t.is(env.away.current, lands)
    t.is(releases, lands ? 1 : 0)
    t.is(settles, kind === 'end' ? 1 : 0, 'an end open is placed at once')
  }
})

// The first read latches firstUnread before rows paint, while loadedAt is
// still null. The plan has to exist on that render: an absent target with no
// rows is an end plan, and that would settle the open before the row arrives.
test('group open plans the latched unread as soon as rows exist, while loadedAt is still null', async (t) => {
  const { openPlan } = await import('../src/readPosition.js')
  const src = source('screens/Grupo.js')
  const start = src.indexOf('  const plan = ')
  const end = src.indexOf('\n', start)
  t.ok(start > 0 && end > start)
  const line = src.slice(start, end)
  const base = {
    openPlan,
    reader: true,
    store: { next: 'older' },
    openRun: { current: { older: 0 } },
    loadingMore: false,
    openFailed: false
  }
  const planOf = (env) => runInNewContext(line + '\nplan', { ...base, ...env })
  const latched = { writer: 'w', seq: 1 }
  t.alike(planOf({ loadedAt: null, openFirst: latched, openKey: 'w:1', rowKeys: ['w:1', 'w:2'] }), { kind: 'row', key: 'w:1' }, 'latched unread with rows is a row plan before loadedAt')
  t.alike(planOf({ loadedAt: null, openFirst: latched, openKey: 'w:0', rowKeys: ['w:1'] }), { kind: 'older' }, 'a latched unread still off the painted rows asks for an older page')
  t.is(planOf({ loadedAt: null, openFirst: latched, openKey: 'w:1', rowKeys: [] }), null, 'latched unread with no rows stays null')
  t.is(planOf({ loadedAt: null, openFirst: null, openKey: null, rowKeys: ['w:1'] }), null, 'nothing latched stays null')
  t.alike(planOf({ loadedAt: 1, openFirst: null, openKey: null, rowKeys: ['w:1'] }), { kind: 'end' }, 'loadedAt with no unread still opens at the end')
  t.alike(planOf({ loadedAt: 1, openFirst: latched, openKey: 'w:1', rowKeys: ['w:1'] }), { kind: 'row', key: 'w:1' }, 'loadedAt with a painted target still opens on that row')
  t.alike(planOf({ loadedAt: 1, openFirst: latched, openKey: 'w:0', rowKeys: [], reader: false, store: { next: null } }), { kind: 'end' }, 'once loaded, an absent target with no rows is an end plan')
})

test('group marks seen only after the landing, and the viewability handler stays off the scroll path', (t) => {
  const src = source('screens/Grupo.js')
  const cut = src.slice(src.indexOf('  const seenAt = seenCut(rawItems)'), src.indexOf('  const seenKey ='))
  t.ok(cut.includes('if (!placed) cutRef.current = null'), 'no cut-off before the landing')
  const effect = src.slice(src.indexOf('  const visible = node.visible !== false'), src.indexOf('  olderLive.current = {'))
  t.ok(effect.includes("error: loadError !== ''") && effect.includes('placed,\n      painted: paintedRef.current === seqRef.current'), 'group.seen waits for placed')
  t.ok(effect.includes('setTimeout(() => flushSeen.current(), Math.min(400, SEEN_MAX_WAIT_MS - waited))'))
  t.is(src.split("request('group.seen'").length, 2, 'one group.seen call, in markSeen')
  const scroll = src.slice(src.indexOf('  const userScroll ='), src.indexOf('  useEffect(', src.indexOf('  const userScroll =')))
  t.absent(scroll.includes('const viewable ='), 'the viewability handler is outside the scroll path')
  t.ok(src.indexOf('  const viewable = useCallback(') > 0)
  t.ok(src.includes('onViewableItemsChanged={viewable}'))
  t.ok(src.includes('onScrollToIndexFailed={indexFailed}'))
  const cursor = src.slice(src.indexOf('  const moveCursor ='), src.indexOf('  const settleOpen ='))
  t.ok(cursor.includes('if (!openRun.current.placed) return'), 'the cursor ignores rows before the landing')
  const driver = src.slice(src.indexOf("    if (openKind === 'older') {"), src.indexOf("    if (openKind === 'end') {"))
  t.ok(driver.includes('walksRef.current.target() !== null'), 'no older page during a reload walk-back')
})

test('group quote jump to an unmeasured row reports it through onScrollToIndexFailed and keeps the pin', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  const src = source('screens/Grupo.js')
  const start = src.indexOf('  const scrollToKey =')
  const end = src.indexOf('  const hide = async', start)
  const announcements = []
  const env = {
    rows: [{ key: 'one' }],
    rowsRef: { current: [{ key: 'one' }] },
    away: { current: false },
    endPin: { current: { pinned: true } },
    pinToEnd,
    jumpTimer: { current: null },
    quoteTimer: { current: null },
    indexJump: { current: null },
    useCallback: (fn) => fn,
    setTimeout: () => 1,
    clearTimeout () {},
    setFlashKey () {},
    setQuoteToast () {},
    AccessibilityInfo: { announceForAccessibility: (text) => announcements.push(text) }
  }
  const { jump, failed } = runInNewContext(src.slice(start, end) + '\n;({ jump: scrollToKey, failed: indexFailed })', env)
  env.listRef = { current: { scrollToIndex: ({ index }) => failed({ index, averageItemLength: 50 }) } }
  jump('one')
  t.is(announcements.at(-1), 'Mensagem fora do trecho carregado')
  t.ok(env.endPin.current.pinned, 'a failed jump puts the pin back')
  t.absent(env.away.current)
  t.is(env.indexJump.current, null)
})

test('JumpToEnd is a 36 pt button with a 44 pt target, the unread count on its corner, the count as hint and a fade', (t) => {
  const src = source('ui/JumpToEnd.js')
  t.ok(src.includes('width: 36, height: 36'))
  t.ok(src.includes('hitSlop={4}'))
  t.ok(src.includes("accessibilityLabel='ir para o fim' accessibilityHint={hint}"))
  t.ok(src.includes("{text !== ''\n") && src.includes('numberOfLines={1}>{text}</Text>'), 'the count is drawn, not only spoken')
  t.ok(src.includes('aria-hidden><Text style={styles.countText}'), 'the drawn count stays out of the reader, the hint says it')
  t.ok(src.includes('duration: motion.fast'))
  t.ok(src.includes('useReduceMotion'))
})

test('JumpToEnd anchor has real bounds and lets the list through, so the button stays tappable on iOS and web', (t) => {
  const src = source('ui/JumpToEnd.js')
  t.absent(/anchor: \{ height: 0/.test(src), 'a zero-height parent clips touches outside its bounds')
  t.ok(/anchor: \{ height: [1-9]\d*,/.test(src))
  t.ok(src.includes("pointerEvents='box-none'"))
  t.absent(/button: \{ position: 'absolute'/.test(src), 'the button sits in the anchor flow, not outside it')
})

test('both chats show the jump button whenever away from the end, with the unread count below', async (t) => {
  const { jumpState, unreadBelow } = await import('../src/readPosition.js')
  const rows = [{ key: 'a', mine: true }, { key: 'u1' }, { key: 'u2' }, { key: 'm', mine: true }, { key: 'u3' }]
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    const line = src.match(/\n {2}const jump = (jumpState\(.+\))\n/)
    t.ok(line, file + ' computes the button in one place')
    const condition = src.match(/\{([^{}\n]+) \? <JumpToEnd/)[1]
    t.ok(src.includes('<JumpToEnd text={jump.text} hint={jump.hint} onPress={scrollToEnd} />'))
    // inTopics: Grupo hides the cue on its Tópicos tab; Mensagem has no such tab.
    const render = (env) => {
      const ctx = { jumpState, unreadBelow, rows, gestureRows: rows, inTopics: false, covered: false, ...env }
      ctx.jump = runInNewContext(line[1], ctx)
      return { shown: runInNewContext(condition, ctx), jump: ctx.jump }
    }
    const landing = render({ showJump: true, cursor: null, openKey: 'u1' })
    t.ok(landing.shown, file + ' heading for the first unread shows the button')
    t.is(landing.jump.text, '3', file + ' with the whole unread run below')
    const read = render({ showJump: true, cursor: 'u2', openKey: 'u1' })
    t.is(read.jump.text, '1', file + ' counts only what is below the cursor, never own rows')
    t.is(read.jump.hint, '1 mensagem nova')
    const near = render({ showJump: true, cursor: 'u3', openKey: 'u1' })
    t.ok(near.shown, file + ' away with nothing unread still shows the button, without a count')
    t.is(near.jump.text, '')
    t.absent(render({ showJump: false, cursor: 'u1', openKey: 'u1' }).shown, file + ' at the end the button goes away')
    if (file === 'Grupo') t.absent(render({ showJump: true, cursor: null, openKey: 'u1', inTopics: true }).shown, 'never on Tópicos')
    t.absent(render({ showJump: true, cursor: null, openKey: 'u1', covered: true }).shown, file + ' never over the open cover')
  }
})

test('DM keeps the original quoted-preview condition and group capability wording', (t) => {
  const src = source('screens/Mensagem.js')
  const start = src.indexOf('  const quoted =')
  const end = src.indexOf('  const reply =', start)
  const env = { quoteAuthor: () => '', quoteMine: () => false, quoteMissing: () => false, quoteHandle: '', peer: 'peer', quoteTarget: () => ({ key: 'one' }), scrollToKey () {} }
  for (const replyTo of [null, undefined, '', 'quote']) {
    const quoted = runInNewContext(src.slice(start, end) + '\nquoted', { ...env, item: { key: 'two', replyTo } })
    if (replyTo == null) t.is(quoted, null)
    else {
      t.is(quoted.text, replyTo)
      t.is(typeof quoted.onPress, 'function')
    }
  }
  const missing = runInNewContext(src.slice(start, end) + '\nquoted', { ...env, quoteMissing: () => true, item: { key: 'two', replyTo: 'quote' } })
  t.is(missing.text, 'quote')
  t.is(missing.onPress, undefined)
  t.ok(source('screens/Grupo.js').includes('Comunidades disponíveis no site da associação ou no app ligado à instalação.'))
})

test('empty chat starters only fill the draft and respect writing capability', (t) => {
  const cases = {
    Grupo: {
      loadedAt: 1, loadError: '', canPost: true, node: { online: true, passkey: { status: { unlocked: true } } }, post: { pending: false }, pagePending: false, postHold: null, check: null, mediaHold: null, sendingMedia: false
    },
    Mensagem: {
      loaded: true, loadError: '', old: null, folder: 'inbox', blockNote: null, blocks: new Set(), peer: 'peer', node: { online: true }, post: { pending: false }, hold: null, mediaHold: null, sendingMedia: false
    }
  }
  for (const [file, env] of Object.entries(cases)) {
    const src = source('screens/' + file + '.js')
    const start = src.indexOf('        ListEmptyComponent=')
    const end = src.indexOf('\n        }', start)
    const empty = src.slice(start, end)
    const gate = empty.match(/\{(loaded(?:At)?[^\n]+)\n/)[1]
    const enabled = (change = {}) => !!runInNewContext(gate, { ...env, ...change })
    t.ok(enabled(), file + ' offers starters only inside the empty slot')
    t.absent(enabled({ node: { online: false } }))
    t.absent(enabled({ loadError: 'failed' }))
    t.absent(enabled({ sendingMedia: true }))
    t.absent(enabled({ mediaHold: {} }))
    t.absent(enabled({ post: { pending: true } }))
    if (file === 'Grupo') {
      t.absent(enabled({ canPost: false }), 'membership, acting mode and group state gate writing')
      t.absent(enabled({ node: { online: true, passkey: { status: { unlocked: false } } } }), 'locked')
      t.absent(enabled({ postHold: {} }))
      t.absent(enabled({ pagePending: true }))
      t.absent(src.includes('Só na versão web'))
    } else {
      t.absent(enabled({ folder: 'request' }))
      t.absent(enabled({ old: 'a'.repeat(64) }), 'an old-key thread is read-only')
      t.absent(enabled({ blockNote: 'blocked' }))
      t.absent(enabled({ blocks: new Set(['peer']) }))
      t.absent(enabled({ hold: {} }))
    }
    t.ok(empty.includes("['Oi', 'Tudo bem?']"))
    const handler = empty.match(/onPress=\{(\(\) => setDraft[^}]+)\}/)[1]
    for (const text of ['Oi', 'Tudo bem?']) {
      for (const typed of ['', 'Olá']) {
        let draft = typed
        runInNewContext(handler, { text, setDraft: (update) => { draft = update(draft) } })()
        t.is(draft, typed ? typed + '\n' + text : text, 'starters preserve an existing draft')
      }
    }
  }
})

test('SwipeReply provides RowShift with the value its transform uses', (t) => {
  const src = source('ui/SwipeReply.js')
  t.ok(src.includes('transform: [{ translateX: reduce ? 0 : x }]'))
  t.ok(src.includes('<RowShift.Provider value={reduce ? null : x}>{children}</RowShift.Provider>'))
})

test('group open whose rows painted before the read starts the older walk from the driver', (t) => {
  const src = source('screens/Grupo.js')
  const start = src.indexOf('  useEffect(() => {\n    const run = openRun.current\n    if (openKind === null')
  const end = src.indexOf('\n\n', start)
  t.ok(start > 0)
  for (const kind of ['older', 'row', 'end']) {
    let loads = 0
    let places = 0
    let follows = 0
    const env = {
      useEffect: (fn) => fn(),
      openKind: kind,
      openRowKey: null,
      loadingMore: false,
      rowKeys: [],
      walkEnds: 0,
      openRun: { current: { started: false, placed: false, older: 0 } },
      startOpenRef: { current: () => { env.openRun.current.started = true; return kind === 'end' } },
      olderLive: { current: { loading: false, loadOlder: () => { loads++ } } },
      walksRef: { current: { target: () => null } },
      settleOpen () {},
      away: { current: true },
      setShowJump () {},
      latestKeyRef: { current: null },
      endPin: { current: { pinned: false } },
      followEnd: () => { follows++ },
      placeOpenRow: () => { places++ }
    }
    runInNewContext(src.slice(start, end), env)
    t.is(loads, kind === 'older' ? 1 : 0, kind + ': the walk starts in the same run')
    t.is(env.openRun.current.older, kind === 'older' ? 1 : 0)
    t.is(places, kind === 'row' ? 1 : 0)
    t.is(follows, kind === 'end' ? 1 : 0)
  }
})

test('content-size frames place the open row without spending its tries, bounded', async (t) => {
  const { GROWTH_PLACES, settleStep } = await import('../src/readPosition.js')
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    const start = src.indexOf('  const placeOpenRow = useCallback(')
    const end = src.indexOf('  }, [settleOpen])', start) + '  }, [settleOpen])'.length
    let scrolls = 0
    let settles = 0
    const env = {
      useCallback: (fn) => fn,
      openRun: { current: { started: true, placed: false, tries: 2, grown: 0 } },
      planRef: { current: { kind: 'row', key: 'b' } },
      rowKeysRef: { current: ['a', 'b'] },
      listRef: { current: { scrollToIndex: () => { scrolls++ } } },
      indexJump: { current: null },
      openTimer: { current: null },
      settleStep,
      GROWTH_PLACES,
      settleOpen: () => { settles++ },
      clearTimeout () {},
      setTimeout: () => 1
    }
    const place = runInNewContext(src.slice(start, end) + '\n;placeOpenRow', env)
    for (let i = 0; i < GROWTH_PLACES + 5; i++) place(true)
    t.is(env.openRun.current.tries, 2, file + ': growth spends no try')
    t.is(env.openRun.current.grown, GROWTH_PLACES, file + ': growth is bounded')
    t.is(scrolls, GROWTH_PLACES)
    place()
    t.is(env.openRun.current.tries, 3, file + ': a timed pass spends one')
    t.is(settles, 0)
    t.ok(src.includes('if (openHeading()) placeOpenRow(true)\n'), file + ': growth places the row while the open heads for it')
    t.ok(src.includes('else followEnd()'), file + ': and follows the end otherwise')
  }
})

// On native, VirtualizedList freezes its render window after a prepend under
// maintainVisibleContentPosition until a scroll event arrives. The open walk
// prepends an older page while the list is still shorter than its view, so no
// scroll event ever came: the list kept its first 8 rows and the landing gave up.
test('the chats keep the visible row in place only after the landing, so the older page of the open walk renders', (t) => {
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    t.ok(src.includes('keepVisiblePosition={placed}'), file + ': the list keeps its position only once placed')
    t.absent(/keepVisiblePosition\s*\n/.test(src), file + ': never from the first render')
    t.ok(src.includes('const [placed, setPlaced] = useState(false)'), file + ': an open starts unplaced')
    const reset = src.indexOf('    setPlaced(false)')
    t.ok(reset > 0 && reset < src.indexOf('  const settleOpen = useCallback('), file + ': and each new open resets it')
    const settle = src.slice(src.indexOf('  const settleOpen = useCallback('), src.indexOf('  }, [moveCursor])'))
    t.ok(settle.includes('setPlaced(true)'), file + ': the landing turns it on')
  }
  const list = source('ui/RefreshableList.js')
  t.ok(list.includes('maintainVisibleContentPosition={keepVisiblePosition ? (keepRowOnly ? KEEP_ROW : KEEP_VISIBLE) : undefined}'), 'off means no maintainVisibleContentPosition at all')
})

test('the end counts as shown only when the cursor reached the newest row', async (t) => {
  const { atEnd, landingAway } = await import('../src/readPosition.js')
  const atBottom = { y: 600, contentHeight: 1000, layoutHeight: 400 }
  const above = { y: 100, contentHeight: 1000, layoutHeight: 400 }
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    t.ok(src.includes('  const endShown = placed && latestKey !== null && cursor === latestKey\n'), file + ': no sticky end open')
    const start = src.indexOf('  const settleOpen = useCallback(')
    const end = src.indexOf('  }, [moveCursor])', start) + '  }, [moveCursor])'.length
    const settle = (toEnd, frame) => {
      const seen = { cursor: null, jump: null }
      const env = {
        atEnd,
        landingAway,
        useCallback: (fn) => fn,
        openRun: { current: { placed: false } },
        openTimer: { current: null },
        indexJump: { current: null },
        latestKeyRef: { current: 'z' },
        cursorRef: { current: null },
        scrollFrame: { current: frame },
        away: { current: true },
        setPlaced () {},
        setCursor: (key) => { seen.cursor = key },
        setShowJump: (show) => { seen.jump = show },
        moveCursor () {},
        clearTimeout () {}
      }
      runInNewContext(src.slice(start, end) + '\n;settleOpen', env)(toEnd)
      t.ok(env.openRun.current.placed)
      return { ...seen, away: env.away.current }
    }
    t.is(settle(true, above).cursor, 'z', file + ': an end open starts the cursor at the newest row')
    t.is(settle(undefined, above).cursor, null)
    const short = settle(undefined, atBottom)
    t.is(short.away, false, file + ': a row landing clamped at the end is at the end')
    t.is(short.jump, false, file + ': and shows no jump button')
    const long = settle(undefined, above)
    t.is(long.away, true, file + ': a row landing above the end stays away')
    t.is(long.jump, true, file + ': with the jump button')
  }
})

// The web lands on the first message of a never-read chat with no scroll
// frame, at times before the list measured itself: its zero sizes read as the
// end, and the jump button never showed.
test('a landing no scroll frame followed is decided by the sizes, and a list not laid out stays away', async (t) => {
  const { atEnd, awayAfterFrame, landingAway } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    const settleStart = src.indexOf('  const settleOpen = useCallback(')
    const settleEnd = src.indexOf('  }, [moveCursor])', settleStart) + '  }, [moveCursor])'.length
    const watchStart = src.indexOf('  const watchLanding =')
    const trackStart = src.indexOf('  const trackBottom =')
    t.ok(watchStart > 0 && trackStart > watchStart, file + ': watchLanding sits before trackBottom')
    let shown = null
    const env = {
      atEnd,
      awayAfterFrame,
      landingAway,
      pinToEnd,
      olderStep,
      useCallback: (fn) => fn,
      openRun: { current: { placed: false, watch: false } },
      openTimer: { current: null },
      indexJump: { current: null },
      latestKeyRef: { current: 'z' },
      cursorRef: { current: null },
      scrollFrame: { current: { y: 0, contentHeight: 0, layoutHeight: 0 } },
      away: { current: true },
      setPlaced () {},
      setCursor () {},
      setShowJump: (show) => { shown = show },
      moveCursor () {},
      clearTimeout () {},
      openHeading: () => false,
      olderState: { current: olderInitial() },
      userScrolled: { current: false },
      olderLive: { current: { hasNext: false, loading: false, failed: false, loadOlder: null } },
      endPin: { current: { pinned: false, newest: 'z', lastY: null } },
      lastY: { current: null },
      atBottom: { current: false }
    }
    const code = src.slice(settleStart, settleEnd) + '\n' + src.slice(watchStart, src.indexOf('  useEffect(', trackStart))
    const { settle, watch, track } = runInNewContext(code + '\n;({ settle: settleOpen, watch: watchLanding, track: trackBottom })', env)
    const size = (change) => {
      Object.assign(env.scrollFrame.current, change)
      watch()
    }
    settle()
    t.is(env.away.current, true, file + ': a landing before the list measured itself stays away')
    t.is(shown, true, file + ': with the jump button')
    size({ contentHeight: 482 })
    t.is(shown, true, file + ': no list height yet')
    size({ layoutHeight: 600 })
    t.is(shown, false, file + ': the first rows fit on screen, so the view is at the end')
    size({ contentHeight: 2680 })
    t.is(shown, true, file + ': the rest of the chat rendered below, so it is away again')
    track({ y: 2080, contentHeight: 2680, layoutHeight: 600 })
    t.is(shown, false, file + ': the person scrolled to the end')
    t.is(env.openRun.current.watch, false, file + ': a scroll frame ends the watch')
    size({ y: 0, contentHeight: 5000 })
    t.is(shown, false, file + ': later sizes leave it to the frames')
    t.ok(src.includes('  const scrollToEnd = () => {\n    clearTimeout(jumpTimer.current)\n    openRun.current.watch = false\n'), file + ': the jump ends the watch')
    t.ok(/(?:onLayout=\{|chatLayout: )\(e\) => \{\n\s+scrollFrame\.current\.layoutHeight = e\.nativeEvent\.layout\.height\n\s+watchLanding\(\)\n/.test(src), file + ': the list height decides')
    t.ok(/scrollFrame\.current\.contentHeight = height\n\s+watchLanding\(\)\n/.test(src), file + ': and so does the content height')
  }
  t.ok(source('screens/Mensagem.js').includes('      if (openRun.current.started) settleOpen()\n      openRun.current.watch = false\n'), 'an own send ends the watch')
  t.ok(source('ui/RefreshableList.js').includes("    if (typeof listLayout.current === 'function') listLayout.current(e)\n"), 'the list passes its layout on')
})

test('a failed older page during the open leaves only the end to mark', (t) => {
  const dm = source('screens/Mensagem.js')
  t.ok(dm.includes('  const openMissed = openKey !== null && !rowKeys.includes(openKey) && openFailed\n'))
  t.ok(dm.includes("  const upTo = !openMissed && cursorRow && typeof cursorRow.id === 'string' ? cursorRow.id : null\n"), 'DM: no upTo past a page that failed')
  const group = source('screens/Grupo.js')
  t.ok(group.includes('  const openMissed = openKey !== null && !rowKeys.includes(openKey) && openFailed\n'))
  const cut = group.slice(group.indexOf('  const seenAt = seenCut(rawItems)'), group.indexOf('  const seenKey ='))
  t.ok(cut.includes('else cutRef.current = cursorItem && !openMissed ?'), 'group: no cut past a page that failed')
  t.ok(cut.includes('else if (endShown) cutRef.current = seenAt'), 'the end still marks')
})

test('an older page that fails stays failed for the whole open, through later refreshes', async (t) => {
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    t.ok(src.includes('loading: loadingMore, failed: openFailed })'), file + ': the plan reads the sticky flag, not the live error')
    t.is(src.split('setOpenFailed(false)').length, 2, file + ': only the reset of the open clears it')
    const reset = src.slice(src.indexOf('    openRun.current = { started: false'), src.indexOf('    return () => {', src.indexOf('    openRun.current = { started: false')))
    t.ok(reset.includes('setOpenFailed(false)'), file + ': cleared when another chat opens')
  }
  const failing = async () => { throw new Error('falhou') }
  const calls = []
  const record = (name) => (v) => calls.push([name, v])
  const dm = source('screens/Mensagem.js')
  const dmLoad = dm.slice(dm.indexOf('  const loadOlder = async () => {'), dm.indexOf('  olderLive.current = {'))
  const context = { live: true }
  const dmEnv = {
    peer: 'a'.repeat(64),
    nextRef: { current: 'c1' },
    loadingMore: false,
    endPin: { current: {} },
    pinToEnd: (state) => state,
    setLoadingMore: record('loading'),
    reactionContextRef: { current: context },
    dm: failing,
    olderErr: { current: false },
    setLoadError: record('error'),
    errorText: (err) => err.message,
    setOpenFailed: record('failed')
  }
  await runInNewContext(dmLoad + '\nloadOlder', { ...dmEnv })()
  t.alike(calls, [['loading', true], ['error', 'falhou'], ['failed', true], ['loading', false]], 'DM: failed before the spinner stops, in one batch')
  calls.length = 0
  const moved = { current: context }
  // The person opened another conversation while the page was in flight.
  await runInNewContext(dmLoad + '\nloadOlder', { ...dmEnv, reactionContextRef: moved, dm: async () => { moved.current = { live: true }; throw new Error('falhou') } })()
  t.absent(calls.some(([name]) => name === 'failed'), 'DM: a page of another conversation does not fail this open')
  calls.length = 0
  const group = source('screens/Grupo.js')
  const groupLoad = group.slice(group.indexOf('  const loadOlder = useCallback(async () => {'), group.indexOf('\n\n  const rawItems'))
  const groupEnv = {
    useCallback: (fn) => fn,
    storeRef: { current: { next: { at: 'a', writer: 'w', seq: 1 } } },
    loadingMore: false,
    endPin: { current: {} },
    pinToEnd: (state) => state,
    setLoadingMore: record('loading'),
    setMoreError: record('error'),
    readGroup: failing,
    readNewest () {},
    commitRead () {},
    errorText: (err) => err.message,
    setOpenFailed: record('failed')
  }
  await runInNewContext(groupLoad + '\nloadOlder', groupEnv)()
  t.alike(calls, [['loading', true], ['error', ''], ['error', 'falhou'], ['failed', true], ['loading', false]], 'group: failed before the spinner stops, in one batch')
})

test('a reload walk that ends without a commit wakes the group open it held back', async (t) => {
  const src = source('screens/Grupo.js')
  const walk = src.slice(src.indexOf('  const walkOlder = useCallback(async (walk, read) => {'), src.indexOf('  }, [readGroup, noteRead])') + '  }, [readGroup, noteRead])'.length)
  t.ok(walk.length > 100)
  for (const ended of [true, false]) {
    let ends = 0
    let stores = 0
    const env = {
      useCallback: (fn) => fn,
      walksRef: { current: { current: () => true, target: () => ({ pages: 3 }), end: () => ended } },
      applyPage: () => ({ next: { at: 'a', writer: 'w', seq: 1 } }),
      EMPTY_PAGES: {},
      reloadDone: () => false,
      readGroup: async () => { throw new Error('falhou') },
      setStore: () => { stores++ },
      noteRead () {},
      setWalkEnds: (fn) => { ends = fn(ends) }
    }
    await runInNewContext(walk + '\nwalkOlder', env)({ token: 1, target: { pages: 3 } }, {})
    t.is(ends, ended ? 1 : 0, ended ? 'a failed walk that ends says so' : 'a superseded walk leaves it to the newer one')
    t.is(stores, 0, 'nothing committed')
  }
  const newest = src.slice(src.indexOf('  const readNewest = useCallback('), src.indexOf('  }, [readGroup, noteRead, walkOlder, asPage.page])'))
  t.ok(newest.includes('if (walks.end(walk.token)) setWalkEnds((n) => n + 1)'), 'a failed newest read ends its walk the same way')
  t.ok(src.includes('  }, [openKind, openRowKey, loadingMore, rowKeys, walkEnds, settleOpen, placeOpenRow, followEnd])'), 'the open driver runs again on a walk end')
  const start = src.indexOf('  useEffect(() => {\n    const run = openRun.current\n    if (openKind === null')
  const driver = src.slice(start, src.indexOf('\n\n', start))
  let loads = 0
  let target = { pages: 3 }
  const env = {
    useEffect: (fn) => fn(),
    openKind: 'older',
    openRowKey: null,
    loadingMore: false,
    rowKeys: [],
    walkEnds: 0,
    openRun: { current: { started: true, placed: false, older: 1 } },
    startOpenRef: { current: () => false },
    olderLive: { current: { loading: false, loadOlder: () => { loads++ } } },
    walksRef: { current: { target: () => target } },
    settleOpen () {},
    followEnd () {},
    placeOpenRow () {}
  }
  runInNewContext(driver, { ...env })
  t.is(loads, 0, 'held back during the walk')
  target = null
  runInNewContext(driver, { ...env, walkEnds: 1 })
  t.is(loads, 1, 'goes on once the walk ended')
  t.is(env.openRun.current.older, 2)
})

// A page answered before React rendered its request batches loadingMore true
// and false into one render: the open walk of a conversation stopped after one
// older page, short of the first unread message.
test('the DM open walk asks the next older page when a page lands in the same tick', (t) => {
  const src = source('screens/Mensagem.js')
  const start = src.indexOf('  useEffect(() => {\n    const run = openRun.current\n    if (!run.started || run.placed || openKind === null) return')
  t.ok(start > 0)
  const driver = src.slice(start, src.indexOf('\n\n', start))
  let last = null
  // React's rule: the effect runs again only when a dependency changed.
  const useEffect = (fn, deps) => {
    if (last !== null && deps.every((dep, i) => Object.is(dep, last[i]))) return
    last = deps
    fn()
  }
  let loads = 0
  const run = { started: true, placed: false, older: 0 }
  const live = { current: { loading: false, loadOlder: () => { loads++ } } }
  const keep = { settleOpen () {}, placeOpenRow () {}, followEnd () {} }
  const render = (next) => runInNewContext(driver, { useEffect, openKind: 'older', openRowKey: null, loadingMore: false, next, newest: 'n', openRun: { current: run }, olderLive: live, ...keep })
  render('c1')
  t.is(loads, 1, 'the first older page')
  render('c1')
  t.is(loads, 1, 'no page landed, no new ask')
  render('c2')
  t.is(loads, 2, 'the page landed with loadingMore false on both renders, and the walk goes on')
  t.is(run.older, 2)
})

test('the group list stays under a sibling cover until the unread row is placed', (t) => {
  const src = source('screens/Grupo.js')
  const area = src.indexOf('<View style={styles.chatArea}>')
  const list = src.indexOf('<GroupChatList', area)
  const cover = src.indexOf('{covered ? <View style={styles.curtain}><Skeleton /></View> : null}', list)
  const close = src.indexOf('</View>', cover)
  t.ok(area > 0 && list > area && cover > list && close > cover, 'the cover is a sibling after the list, inside the wrapper')
  t.ok(src.includes('keepVisiblePosition={placed}'), 'the list still keeps its position only once placed')
  const empty = src.slice(src.indexOf('ListEmptyComponent={GroupListEmpty}'), src.indexOf('\n', src.indexOf('ListEmptyComponent={GroupListEmpty}')))
  t.is(empty.trim(), 'ListEmptyComponent={GroupListEmpty}', 'the cover is not the empty slot')
  t.absent(empty.includes('curtain'))
  t.absent(empty.includes('covered'))
})

function followSource (src) {
  const start = src.indexOf('  const followEnd =')
  const end = src.indexOf('  const releaseEnd =', start)
  return start > 0 && end > start ? src.slice(start, end) : ''
}

function contentSizeSource (src) {
  const named = src.indexOf('chatContentSize: (width, height) => {')
  if (named > 0) {
    const end = src.indexOf('\n    }', named)
    return src.slice(named, end + '\n    }'.length).replace('chatContentSize:', 'const chatContentSize =') + '\nchatContentSize'
  }
  const marker = 'onContentSizeChange={(width, height) => {'
  const start = src.indexOf(marker)
  const close = src.indexOf('\n              }}', start)
  if (start < 0 || close < 0) return ''
  const arrow = src.slice(src.indexOf('(width, height) => {', start), close + '\n              }'.length)
  return 'const chatContentSize = ' + arrow + '\nchatContentSize'
}

function queuedScrolls () {
  const calls = []
  const settles = []
  return {
    calls,
    settleTimer: { current: null },
    listRef: { current: { scrollToEnd: (opts) => calls.push(opts) } },
    clearTimeout (id) {
      if (id !== null && id !== undefined) settles[id - 1] = null
    },
    setTimeout (fn) {
      settles.push(fn)
      return settles.length
    },
    flush () {
      const before = calls.length
      for (const fn of settles) if (typeof fn === 'function') fn()
      return calls.length > before
    }
  }
}

// An own send used to scroll animated, then unanimated 50 ms later. On Android
// the unanimated scroll does not cancel the running animator, so the view jumped.
test('an own send follows the laid-out end without animation, then again after the row mounts', async (t) => {
  const { pinToEnd } = await import('../src/dm-screen.js')
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    const scroll = queuedScrolls()
    const env = {
      useCallback: (fn) => fn,
      useEffect: (fn) => fn(),
      pinToEnd,
      away: { current: false },
      endPin: { current: { pinned: true, newest: file === 'Mensagem' ? 'old' : null, lastY: null } },
      jumpTimer: { current: null },
      settleTimer: scroll.settleTimer,
      openRun: { current: { started: true, watch: false } },
      planRef: { current: { kind: 'end' } },
      listRef: scroll.listRef,
      clearTimeout: scroll.clearTimeout,
      setTimeout: scroll.setTimeout,
      setShowJump () {},
      loaded: true,
      newest: 'new',
      gestureRows: [{ key: 'new', mine: true }],
      releaseEnd () {},
      settleOpen () {},
      lastId: 'w:9'
    }
    const followSrc = followSource(src)
    t.ok(followSrc.includes('settleTimer.current = setTimeout('), file + ': the settle timer stays')
    if (file === 'Mensagem') {
      const start = src.indexOf('  useEffect(() => {\n    if (!loaded || newest')
      const end = src.indexOf('\n\n', start)
      t.ok(start > 0 && end > start)
      runInNewContext(followSrc + src.slice(start, end), env)
    } else {
      const scrollStart = src.indexOf('  const scrollToEnd = () => {\n    clearTimeout(jumpTimer.current)\n')
      const scrollEnd = src.indexOf('\n  // Moves the read cursor over the rows on screen', scrollStart)
      const lastStart = src.indexOf('  useEffect(() => {\n    if (lastId === null) return')
      const lastEnd = src.indexOf('\n\n', lastStart)
      t.ok(scrollStart > 0 && scrollEnd > scrollStart && lastStart > 0 && lastEnd > lastStart)
      runInNewContext(followSrc + src.slice(scrollStart, scrollEnd) + '\nscrollToEnd()\n' + src.slice(lastStart, lastEnd), env)
    }
    const settled = scroll.flush()
    t.ok(settled, file + ': the settle timer scrolls again')
    t.ok(scroll.calls.length >= 2, file + ': the first scroll and the settle both run')
    for (const opts of scroll.calls) t.is(opts && opts.animated, false, file + ': scrollToEnd is unanimated')
  }
})

// A short growth still counts as the end (within the slop), and it still follows.
test('content growth while pinned follows the end without animation, including 30 px at the end', async (t) => {
  const { atEnd } = await import('../src/readPosition.js')
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    t.ok(/scrollFrame\.current\.known = height\n\s+scrollFrame\.current\.contentHeight = height\n\s+watchLanding\(\)/.test(src), file + ': the known height is recorded above the frame height')
    const previous = { y: 1352, contentHeight: 2000, layoutHeight: 648 }
    t.ok(atEnd(previous), file + ': the frame before a 30 px growth is the end')
    const scroll = queuedScrolls()
    const frame = { current: { ...previous } }
    const env = {
      useCallback: (fn) => fn,
      away: { current: false },
      endPin: { current: { pinned: true, newest: 'old', lastY: previous.y } },
      settleTimer: scroll.settleTimer,
      listRef: scroll.listRef,
      clearTimeout: scroll.clearTimeout,
      setTimeout: scroll.setTimeout,
      scrollFrame: frame,
      openHeading: () => false,
      watchLanding () {},
      placeOpenRow () {}
    }
    const body = followSource(src) + '\n' + contentSizeSource(src)
    t.ok(body.includes('chatContentSize'), file + ': the content-size handler is sliced')
    const onContentSize = runInNewContext(body, env)
    onContentSize(0, previous.contentHeight + 30)
    t.is(frame.current.known, 2030, file + ': the laid-out height is the one the next frame is judged against')
    t.is(frame.current.contentHeight, 2030)
    t.ok(scroll.flush(), file + ': the settle scrolls again')
    t.ok(scroll.calls.length >= 2)
    for (const opts of scroll.calls) t.is(opts && opts.animated, false, file + ': growth follows without animation')
  }
})

// After an older page, a native frame can still report the old content height.
// known is the height onContentSizeChange already reported (4283 here).
test('a stale content height after an older page does not read as the end', async (t) => {
  const { atEnd, awayAfterFrame } = await import('../src/readPosition.js')
  const { pinToEnd } = await import('../src/dm-screen.js')
  const { olderInitial, olderStep } = await import('../src/olderTrigger.js')
  const stale = { y: 1472, contentHeight: 2120, layoutHeight: 648 }
  const landed = { y: 3635, contentHeight: 4283, layoutHeight: 648 }
  t.ok(atEnd(stale), 'without the known height the stale frame is the end')
  t.absent(atEnd({ ...stale, known: 4283 }), 'the known height keeps that frame away from the end')
  t.ok(atEnd({ ...landed, known: 4283 }), 'the real end is the end')
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    t.ok(src.includes('known: scrollFrame.current.known'), file + ': trackBottom judges the end against the laid-out height')
    const start = src.indexOf('  const trackBottom =')
    let shown = null
    const env = {
      useCallback: (fn) => fn,
      pinToEnd,
      atEnd,
      awayAfterFrame,
      openHeading: () => false,
      olderStep,
      olderState: { current: olderInitial() },
      userScrolled: { current: false },
      olderLive: { current: { hasNext: false, loading: false, failed: false, loadOlder: null } },
      scrollFrame: { current: { known: 4283 } },
      setShowJump: (value) => { shown = value },
      endPin: { current: { pinned: false, newest: 'z', lastY: null } },
      lastY: { current: null },
      atBottom: { current: false },
      away: { current: true },
      openRun: { current: { watch: true } }
    }
    const track = runInNewContext(src.slice(start, src.indexOf('  useEffect(', start)) + '\ntrackBottom', env)
    track(stale)
    t.ok(env.away.current, file + ': the stale frame stays away')
    t.ok(shown, file + ': and keeps the jump button')
    t.is(env.scrollFrame.current.known, 4283, file + ': the frame keeps the laid-out height')
    track(landed)
    t.absent(env.away.current, file + ': the real end clears away')
    t.absent(shown, file + ': and hides the jump button')
    const resetStart = src.indexOf('  useEffect(', src.indexOf('  const jumpTimer ='))
    const resetEnd = src.indexOf('\n', src.indexOf('\n  }, [', resetStart) + 1)
    const held = { current: { known: 5000 } }
    runInNewContext(src.slice(resetStart, resetEnd), {
      clearKeyboardTimers () {},
      keyboardTimers: { current: [] },
      away: { current: true },
      userScrolled: { current: true },
      olderState: { current: null },
      olderInitial: () => ({ fresh: true }),
      setShowJump () {},
      setFlashKey () {},
      setQuoteToast () {},
      openRun: { current: null },
      cursorRef: { current: null },
      viewableRef: { current: [] },
      setPlaced () {},
      setOpenFailed () {},
      setCursor () {},
      shownBeforePlanRef: { current: false },
      curtainLatchRef: { current: false },
      openStartRef: { current: 0 },
      setCurtainTick () {},
      OPEN_CURTAIN_MS: 2500,
      Date: { now: () => 0 },
      setTimeout: () => 1,
      clearTimeout () {},
      openTimer: { current: null },
      quoteTimer: { current: null },
      jumpTimer: { current: null },
      peer: 'peer',
      pageKey: null,
      ownKey: 'me',
      group: 'group',
      asPage: { key: null },
      scrollFrame: held,
      useEffect: (fn) => fn()
    })
    t.is(held.current.known, undefined, file + ': a new conversation drops the previous height')
  }
})

test('chats pass keepRowOnly on the line after keepVisiblePosition', (t) => {
  for (const file of ['Mensagem', 'Grupo']) {
    const src = source('screens/' + file + '.js')
    const at = src.indexOf('keepVisiblePosition={placed}\n')
    t.ok(at >= 0, file + ': the list keeps its position only once placed')
    const next = src.slice(at + 'keepVisiblePosition={placed}\n'.length)
    t.ok(/^[ ]+keepRowOnly\n/.test(next), file + ': keepRowOnly is the next line')
  }
  t.absent(source('screens/ARua.js').includes('keepRowOnly'), 'A Rua keeps the 24 px autoscroll to the top')
})

test('neither chat animates a scroll to the end', (t) => {
  for (const file of ['Mensagem', 'Grupo']) {
    t.absent(source('screens/' + file + '.js').includes('scrollToEnd({ animated: true })'), file + ' never animates scrollToEnd')
  }
})

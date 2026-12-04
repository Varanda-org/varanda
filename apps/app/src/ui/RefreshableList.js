/* global __DEV__, cancelAnimationFrame, requestAnimationFrame */
// The one list A Rua, Diário and Seguindo use: a FlatList with
// pull-to-refresh, infinite scroll, scroll-to-top on a signal and an optional
// "new items" pill. Native refreshes through RefreshControl; on the web
// (react-native-web's RefreshControl renders nothing) there is no visible
// refresh button: the touch pull is read from the touches on the wrapper View
// (src/pull.js pullState), and a desktop wheel or trackpad pull from a PASSIVE
// `wheel` listener on the list's scrollable DOM node (getScrollableNode(); no
// listener when it is missing) fed to src/pull.js wheelPullState. Both show
// the same indicator. A wheel pull fires on release: when it is armed and the
// wheel then stays idle for WHEEL_DECAY_MS (trackpad inertia keeps it going
// until it ends), onRefresh runs once; an idle pull that is not armed just
// hides the indicator. A visually hidden 'Atualizar' button (web only; off
// screen until it gets keyboard focus, then shown at the top right) serves
// keyboard and screen-reader users.
//
// Invariants:
// - never double-load: onLoadMore runs once per end reach, and never while
//   loadingMore, refreshing or at the end; a failed page is retried only by
//   the person (scrolling out of the end region and back, or the footer's
//   'tentar de novo'), never by itself, so a failing node is not hammered;
// - pagination never stalls while the end is in view: every busy span and
//   every layout checks the end again, a list shorter than the screen loads
//   by itself, and AUTO_DRY_MAX pages in a row that the list asked for and
//   that showed nothing new pause it behind a 'carregar mais' button, so
//   hidden records never become a request loop;
// - never call onRefresh while refreshing: one refresh at a time, whether it
//   comes from the touch pull, the wheel pull, the hidden action or
//   RefreshControl;
// - the pill never covers the first row's actions: it is centred and only
//   the pill itself takes touches, while the row actions sit in the left
//   column under the avatar;
// - a refresh awaits the node's syncNow before onRefresh, once per gesture;
//   never a page reload
//   (the browser's own pull-to-refresh is stopped by the CSS in
//   public/index.html, not by preventDefault, which passive listeners ignore);
// - thumbnail prefetch and the optional caller share one viewability callback
//   and one constant config for the life of the list: FlatList throws if
//   either identity changes.
// Empty and short lists stay pullable: the gesture is on the wrapper, not on
// the content height.

import { Component, Profiler, createElement, isValidElement, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { Animated, FlatList, Platform, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native'
import { EMPTY_WHEEL, MIN_SPIN_MS, PULL_THRESHOLD, WHEEL_DECAY_MS, pullDecision, pullState, spinRemaining, wheelPullState } from '../pull'
import { endStep, nearListEnd, spanEnd } from '../paging'
import { useNodeHandle } from '../node'
import { beginRenderPhase, bootMark, bootMarkOnce, createFrameStats, endRenderPhase, frameLine, frameSummary, monotonicNow, onRenderProfile, perfEnabled, perfOn, rowStatsLine } from '../perfMarks'
import { SETTLE_MS, claimScroll, createScrollDriver, scrollWanted } from '../perfScroll'
import { anchorShift, isPrepend, pickAnchor } from '../webAnchor'
import { NO_GESTURE, restStep } from '../scrollRest'
import { Spinner } from './index'
import { Icon } from './Icon'
import { useThumbnailPrefetch } from './MediaView'
import { NewItemsPill } from './States'
import { keepRowThroughPrepends } from './prependGuard'
import { EmbedRow, keptRowKeys, orphanCuts, renderScroll, rowKeyOf, rowOrder, touchedNow, useEmbedHost } from './EmbedLayer'
import { EmbedHost, PerfListId, ScreenVisible } from './screenVisible'
import { motion, type } from './theme'
import { useStyles, useTheme } from './ThemeProvider'

const web = Platform.OS === 'web'
const INDICATOR = 36
// onEndReachedThreshold, in visible lengths from the end.
const END_THRESHOLD = 0.6
// After a span that changed the row count, the end is checked again this
// long after the commit if no onContentSizeChange came first.
const LAYOUT_SETTLE_MS = 100
// An onLoadMore call that started no load or refresh within this long is
// treated as a no-op (see check()).
const UNSTARTED_MS = 1500
// WheelEvent.deltaMode: lines and pages are turned into pixels.
const LINE_PX = 16
// Dev-only frame sampler (EXPO_PUBLIC_VARANDA_PERF=1): a scroll is over this
// long after its last event.
const FRAMES_IDLE_MS = 1000
const FRAME_TAIL_MS = 17
const FRAMES_PERF = perfEnabled({ EXPO_PUBLIC_VARANDA_PERF: process.env.EXPO_PUBLIC_VARANDA_PERF }, typeof __DEV__ !== 'undefined' && __DEV__)

// A touch that starts in a text field or inside a text selection is not a pull.
function ignoredTarget (target) {
  if (typeof document === 'undefined' || !target) return false
  const tag = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : ''
  if (tag === 'input' || tag === 'textarea' || target.isContentEditable === true) return true
  const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
  if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
    try {
      if (sel.containsNode(target, true)) return true
    } catch {}
  }
  return false
}

function renderSlot (slot) {
  if (!slot) return null
  return isValidElement(slot) ? slot : createElement(slot)
}

// keepVisiblePosition (A Rua): rows merged above the one being read keep it
// in place on native instead of moving it by their height. Near the top the
// list still follows new rows up, so a reload after the pill shows them.
// react-native-web 0.21 drops the prop. WebAnchor handles an older page
// landing in chat lists that opt into allRowsOnWeb. The browser's own scroll
// anchoring covers other size changes and the other lists.
// Within 24 px of the top the native helper scrolls to offset 0 after rows
// are prepended (MaintainVisibleScrollPositionHelper.kt,
// RCTScrollViewComponentView.mm), which takes a chat reader off the row being
// read. Chats pass keepRowOnly to keep the row without that autoscroll.
const KEEP_VISIBLE = Object.freeze({ minIndexForVisible: 0, autoscrollToTopThreshold: 24 })
const KEEP_ROW = Object.freeze({ minIndexForVisible: 0 })
// Chats also keep the row when the list's own window update lands in the same
// render as the older page (../prependWindow.js).
keepRowThroughPrepends(KEEP_ROW)
// Fewer rows per pass than FlatList's defaults (10 first, 10 per batch, 21
// screens): the first rows paint sooner on a slow phone, and 7 screens still
// keep a fast fling inside rendered content.
const FIRST_ROWS = 8
const ROWS_PER_BATCH = 8
const WINDOW_SCREENS = 7
// Web chats need all loaded rows at once, with a finite cap for window math.
// Spread after the props above, so it overrides them.
const ALL_ROWS = 100000
const ALL_ROWS_PROPS = Object.freeze({ initialNumToRender: ALL_ROWS, maxToRenderPerBatch: ALL_ROWS, windowSize: ALL_ROWS })
// A row counts once a tenth of it is on screen, with no delay: waiting would
// let off-screen peeks start before the list has said what is in view.
// FlatList rejects a viewabilityConfig whose identity changes.
const VIEWABILITY_CONFIG = Object.freeze({
  itemVisiblePercentThreshold: 10,
  minimumViewTime: 0
})

class WebAnchor extends Component {
  // React's chat-list pattern uses getSnapshotBeforeUpdate because it runs
  // before React changes the DOM. With no autoscrollToTopThreshold on the
  // web, loading an older page at the top keeps the row being read in place.
  // The anchor's bottom edge is kept: a prepended page changes the first old
  // row at its top (its day separator moves to the older page).
  getSnapshotBeforeUpdate (prevProps) {
    const { active, getNode, data, keyOf } = this.props
    if (!active || prevProps.data === data) return null
    try {
      if (!isPrepend(prevProps.data, data, keyOf)) return null
      const node = getNode()
      // With every row on screen there is no reading position: the older page
      // shows above them, as on native near the top.
      if (!node || node.scrollHeight <= node.clientHeight) return null
      const nodeTop = node.getBoundingClientRect().top
      const rows = Array.from(node.querySelectorAll('[data-row]'))
      const rects = rows.map((row) => {
        const { top, bottom } = row.getBoundingClientRect()
        return { top: top - nodeTop, bottom: bottom - nodeTop }
      })
      const index = pickAnchor(rects)
      return index === -1 ? null : { el: rows[index], bottom: rects[index].bottom }
    } catch {
      return null
    }
  }

  componentDidUpdate (prevProps, prevState, snapshot) {
    try {
      if (!snapshot?.el.isConnected) return
      const node = this.props.getNode()
      if (!node) return
      const now = snapshot.el.getBoundingClientRect().bottom - node.getBoundingClientRect().top
      const shift = anchorShift(snapshot.bottom, now)
      if (shift !== 0) node.scrollTop += shift
    } catch {}
  }

  render () {
    return null
  }
}

export function RefreshableList ({
  data,
  renderItem: renderItemProp,
  keyExtractor,
  extraData,
  ListHeaderComponent,
  ListFooterComponent,
  ListEmptyComponent,
  contentContainerStyle,
  onRefresh,
  refreshing,
  onLoadMore,
  loadingMore,
  loadMoreError,
  atEnd,
  scrollToTopSignal,
  newItems,
  newItemsTop,
  listRef,
  perfId,
  keepVisiblePosition = false,
  keepRowOnly = false,
  allRowsOnWeb = false,
  onScrollFrame,
  onContentSizeChange,
  onLayout: onListLayout,
  onUserScroll,
  onDragState,
  onScrollRest,
  onScrollToIndexFailed,
  onViewableItemsChanged,
  mediaPersistOf
}) {
  const styles = useStyles(makeStyles)
  const { colors } = useTheme()
  const node = useNodeHandle()
  const syncNow = node && node.syncNow
  // Loaded players live in a layer of the list's own scroll content, not in
  // their rows (./EmbedLayer): a row this list unmounts keeps its player.
  const host = useEmbedHost()
  const busy = useRef(false) // one refresh across web and native gestures
  const [spinning, setSpinning] = useState(false)
  const list = useRef(null)
  const renderAll = web && allRowsOnWeb
  const renderAllRef = useRef(renderAll)
  renderAllRef.current = renderAll
  const setList = useCallback((node) => {
    list.current = node
    if (node && renderAllRef.current) {
      // FlatList uses a frame estimate before measurement. With every row
      // rendered, the DOM height gives the exact end. The scroller's own
      // scrollTo is react-native-web's ({ x, y }), so the offset goes through
      // FlatList.
      node.scrollToEnd = (params) => {
        const animated = params ? params.animated : true
        const scroller = node.getScrollableNode?.()
        const end = scroller ? scroller.scrollHeight - scroller.clientHeight : NaN
        if (Number.isFinite(end)) node.scrollToOffset({ offset: Math.max(0, end), animated })
        else FlatList.prototype.scrollToEnd.call(node, params)
      }
    } else if (node) {
      // FlatList.scrollToEnd aims at the highest measured frame plus the
      // average row length while the last row is unmeasured (VirtualizedList
      // scrollToEnd, ListMetricsAggregator), so a taller new row stops short.
      // The scroll view's own unanimated command uses the laid-out content
      // height (ReactScrollViewManager.kt, RCTScrollViewComponentView.mm).
      // Animated calls stay on FlatList: the native animated command targets
      // the content height, past the last offset.
      node.scrollToEnd = (params) => {
        if (!params || params.animated !== false) return FlatList.prototype.scrollToEnd.call(node, params)
        const responder = node.getScrollResponder?.()
        if (responder && typeof responder.scrollToEnd === 'function') responder.scrollToEnd(params)
        else FlatList.prototype.scrollToEnd.call(node, params)
      }
    }
    if (typeof listRef === 'function') listRef(node)
    else if (listRef) listRef.current = node
  }, [listRef])
  const getScrollNode = useCallback(() => list.current?.getScrollableNode?.() ?? null, [])
  const userScroll = useRef(onUserScroll)
  userScroll.current = onUserScroll
  const notifyUserScroll = useCallback(() => {
    if (typeof userScroll.current === 'function') userScroll.current()
  }, [])
  // A person's scroll that came to rest (src/scrollRest.js), for lists that
  // ask. Native feeds it the scroll view's drag and momentum events; the web
  // has none, so its touch, mouse, wheel and key handlers stand in.
  const scrollRest = useRef(onScrollRest)
  scrollRest.current = onScrollRest
  const gesture = useRef(NO_GESTURE)
  const restTimer = useRef(null)
  const gestureStep = useCallback((kind) => {
    if (typeof scrollRest.current !== 'function') return
    const r = restStep(gesture.current, { kind, now: Date.now() })
    gesture.current = r.state
    if (r.wait !== null || r.state.phase !== 'coast') {
      clearTimeout(restTimer.current)
      restTimer.current = null
    }
    if (r.wait !== null) {
      restTimer.current = setTimeout(() => {
        restTimer.current = null
        gestureStep('tick')
      }, r.wait)
    }
    if (r.rest) scrollRest.current()
  }, [])
  // Dev perf only: the first rows mark and the scripted scroll (src/perfScroll).
  const profiled = (node) => perfOn && perfId ? <PerfListId.Provider value={perfId}><Profiler id={'list:' + perfId} onRender={onRenderProfile}>{node}</Profiler></PerfListId.Provider> : node
  const hasRows = Array.isArray(data) && data.length > 0
  const perfIdRef = useRef(perfId)
  perfIdRef.current = perfId
  // perfOn never changes while the app runs, so this hook call is stable.
  const screenVisible = perfOn ? useContext(ScreenVisible) : false
  // Started once per mount and never restarted: rows that empty and come back
  // (a refresh) would otherwise send the scroll back to the top mid-run. It
  // waits for the list's screen to be the visible one (a hidden tab with a
  // cached snapshot has rows too), and the per-launch claim is taken only
  // when the scroll starts, so a list that is never shown never spends it.
  // Hidden before the start: the wait is dropped and begins again when shown.
  // Hidden mid-run: the run is stopped and discarded (no run=scroll line).
  // Both hold with no rows too (a hidden tab mid-refresh).
  const scripted = useRef(null)
  useEffect(() => {
    if (!perfOn || !perfId) return undefined
    if (hasRows) bootMarkOnce('first-rows:' + perfId)
    const current = scripted.current
    if (!screenVisible) {
      if (current !== null && current.timer !== null) {
        clearTimeout(current.timer)
        scripted.current = null
      } else if (current !== null && current.driver !== null) {
        current.driver.stop()
        current.driver = null
        endFrames()
        rowStatsLine(perfId)
        endRenderPhase()
        console.log('perf: scroll-aborted list=' + perfId + ' hidden')
      }
      return undefined
    }
    if (!hasRows || current !== null || !scrollWanted(perfId, perfOn)) return undefined
    const run = { timer: null, driver: null }
    scripted.current = run
    run.timer = setTimeout(() => {
      run.timer = null
      if (!claimScroll(perfId)) return
      run.driver = createScrollDriver({
        now: monotonicNow,
        raf: (fn) => requestAnimationFrame(fn),
        cancel: (h) => cancelAnimationFrame(h),
        scrollTo: (offset) => {
          // Keeps one frames sample over the whole run, clamped stretches too.
          sampleFrames()
          if (list.current) list.current.scrollToOffset({ offset, animated: false })
        },
        notify: notifyUserScroll,
        max: () => Math.max(0, metrics.current.content - metrics.current.layout),
        onSegment: (i, seg) => console.log('perf: scroll-segment ' + i + ' ' + (seg.dir > 0 ? 'down' : 'up')),
        onDone: () => {
          run.driver = null
          console.log('perf: frames ' + frameLine(endFrames()) + ' list=' + perfId + ' run=scroll ' + rowStatsLine(perfId))
          endRenderPhase()
          bootMark('scroll-done:' + perfId)
        }
      })
      bootMark('scroll-start:' + perfId)
      endFrames()
      // Drops the row counts from before the scroll, so the run's line covers the run only.
      rowStatsLine(perfId)
      beginRenderPhase('scroll:' + perfId)
      run.driver.start()
    }, SETTLE_MS)
    return undefined
  }, [hasRows, perfId, screenVisible, notifyUserScroll])
  useEffect(() => () => {
    const run = scripted.current
    if (run === null) return
    if (run.timer !== null) clearTimeout(run.timer)
    if (run.driver !== null) {
      run.driver.stop()
      endRenderPhase()
    }
  }, [])
  const userTouch = useRef(false)
  const userWheelAt = useRef(null)

  // Infinite scroll. check() is the one place that starts a page (endStep):
  // - `fired` allows one onLoadMore per end reach; it is re-armed when a busy
  //   span ends without failing, when data changes outside a span, and when
  //   the person scrolls out of the end region (which also clears `dry` and
  //   the pause);
  // - an end reach that comes while a page loads or a refresh runs is not
  //   remembered: the end of that span checks again (spanEnd), right away or
  //   after the new rows are laid out (onContentSizeChange);
  // - `dry` counts the list's own pages in a row that showed no new row;
  //   at AUTO_DRY_MAX the list pauses and the footer offers 'carregar mais';
  // - a failed page (loadMoreError) is left to the caller's footer retry.
  // Callers pass onLoadMore only while it would start a page: a call that
  // starts nothing leaves `fired` set until the data changes or the person
  // scrolls.
  const fired = useRef(false)
  const dry = useRef(0)
  const span = useRef(null) // { len, refreshed, own, started } while a load or refresh runs
  const layoutTimer = useRef(null)
  const measured = useRef(false)
  // Fresh content metrics arrived: the span end's layout wait is over.
  const endLayoutWait = () => {
    if (layoutTimer.current === null) return
    clearTimeout(layoutTimer.current)
    layoutTimer.current = null
  }
  const [paused, setPaused] = useState(false)
  const metrics = useRef({ offset: 0, content: 0, layout: 0 })
  const busyNow = !!loadingMore || !!refreshing || spinning
  const len = Array.isArray(data) ? data.length : 0
  const hasLoader = typeof onLoadMore === 'function'
  const ends = useRef(null)
  ends.current = { onLoadMore, atEnd: !!atEnd, loadMoreError: !!loadMoreError, busyNow, len }
  const checkRef = useRef(null)
  const unstartedTimer = useRef(null)
  const startPage = useCallback(() => {
    const l = ends.current
    fired.current = true
    span.current = { len: l.len, refreshed: false, own: true, started: false, at: Date.now() }
    l.onLoadMore()
    // If that call started nothing, look again once it counts as a no-op,
    // even if no render or scroll comes in between.
    if (unstartedTimer.current) clearTimeout(unstartedTimer.current)
    unstartedTimer.current = setTimeout(() => {
      unstartedTimer.current = null
      if (checkRef.current) checkRef.current()
    }, UNSTARTED_MS + 50)
  }, [])
  const check = useCallback(() => {
    // New rows not measured yet (the span end set the timer): any check now
    // would read the old content height and ask for one page too many.
    if (layoutTimer.current !== null) return
    // Before the first content height a viewport alone looks like the end.
    if (!measured.current) return
    const l = ends.current
    // A call that never started a span (the caller's own guard returned:
    // offline, a first load still running) is forgotten after a while, so a
    // later render can try again instead of leaving the end latched.
    const s = span.current
    if (fired.current && s !== null && s.own && !s.started && Date.now() - s.at >= UNSTARTED_MS) {
      span.current = null
      fired.current = false
    }
    const step = endStep({
      canLoad: typeof l.onLoadMore === 'function',
      atEnd: l.atEnd,
      failed: l.loadMoreError,
      busy: l.busyNow || busy.current,
      near: nearListEnd(metrics.current, END_THRESHOLD),
      fired: fired.current,
      dry: dry.current
    })
    if (step === 'paused') setPaused(true)
    else if (step === 'load') startPage()
  }, [startPage])
  checkRef.current = check
  // Loads one page by hand from the pause; its own count starts over.
  const loadByHand = useCallback(() => {
    const l = ends.current
    if (l.busyNow || busy.current || l.atEnd || l.loadMoreError || typeof l.onLoadMore !== 'function') return
    dry.current = 0
    setPaused(false)
    startPage()
  }, [startPage])
  // Data that changes outside a span (a first load the list does not see as
  // busy, a deletion) re-arms the end reach; a page that never started is
  // forgotten. It runs before the span end below, which may start the next
  // page in the same commit.
  const lastLen = useRef(len)
  useEffect(() => {
    const grew = len > lastLen.current
    lastLen.current = len
    if (ends.current.busyNow || busy.current) return
    if (span.current !== null && !span.current.started) span.current = null
    fired.current = false
    // New rows from outside the list (a reload): the dry count starts over.
    if (grew) {
      dry.current = 0
      setPaused(false)
    }
  }, [data])
  useEffect(() => {
    if (busyNow) {
      if (span.current === null) span.current = { len, refreshed: false, own: false, started: true }
      else span.current.started = true
      if (refreshing || spinning) span.current.refreshed = true
      return
    }
    const s = span.current
    if (s === null || !s.started) return
    span.current = null
    const r = spanEnd({ dry: dry.current, startLen: s.len, len, failed: !!loadMoreError, refreshed: s.refreshed, own: s.own })
    dry.current = r.dry
    if (r.dry === 0) setPaused(false)
    if (r.check === 'none') return
    fired.current = false
    if (r.check === 'now') {
      check()
      return
    }
    // The new rows may already be laid out (a refresh whose rows rendered
    // while the indicator still spun): no onContentSizeChange will come, so
    // check once more after it would have; `fired` makes a second call a no-op.
    if (layoutTimer.current) clearTimeout(layoutTimer.current)
    layoutTimer.current = setTimeout(() => {
      layoutTimer.current = null
      check()
    }, LAYOUT_SETTLE_MS)
  }, [busyNow, refreshing, spinning, len, loadMoreError, check])
  const prevAtEnd = useRef(!!atEnd)
  useEffect(() => {
    // More pages again (a refresh, a sync): the list starts counting afresh.
    if (prevAtEnd.current && !atEnd) {
      fired.current = false
      dry.current = 0
      setPaused(false)
    }
    prevAtEnd.current = !!atEnd
    check()
  }, [atEnd, hasLoader, loadMoreError, check])
  // Every commit checks the end too: conditions a caller guards on (being
  // online, a first load) change without a scroll or a layout. check() is
  // pure until it starts a page, so this costs nothing at rest.
  useEffect(() => { check() })
  const showPaused = paused && !atEnd && !busyNow && !loadMoreError && hasLoader

  // Scroll to the top whenever the signal changes (not on mount).
  const lastSignal = useRef(scrollToTopSignal)
  useEffect(() => {
    if (scrollToTopSignal === lastSignal.current) return
    lastSignal.current = scrollToTopSignal
    if (list.current) list.current.scrollToOffset({ offset: 0, animated: true })
  }, [scrollToTopSignal])

  // Web pull-to-refresh state.
  const atTop = useRef(true)
  const touch = useRef(null) // { startX, startY, lock, armed } while a single touch is tracked
  const mounted = useRef(true)
  const timer = useRef(null)
  const anim = useRef(null)
  const distance = useRef(new Animated.Value(0)).current
  const progress = useRef(new Animated.Value(0)).current
  const [showIndicator, setShowIndicator] = useState(false)
  // The hidden 'Atualizar' action has keyboard focus (it is shown then).
  const [actionFocused, setActionFocused] = useState(false)
  // Wheel pull: the wheelPullState state and its idle (release) timer.
  const wheel = useRef(EMPTY_WHEEL)
  const wheelTimer = useRef(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      touch.current = null
      if (timer.current) clearTimeout(timer.current)
      if (wheelTimer.current) clearTimeout(wheelTimer.current)
      wheelTimer.current = null
      if (layoutTimer.current) clearTimeout(layoutTimer.current)
      layoutTimer.current = null
      if (unstartedTimer.current) clearTimeout(unstartedTimer.current)
      unstartedTimer.current = null
      clearTimeout(restTimer.current)
      restTimer.current = null
      if (anim.current) anim.current.stop()
    }
  }, [])

  const hide = useCallback(() => {
    if (anim.current) anim.current.stop()
    const run = Animated.parallel([
      Animated.timing(distance, { toValue: 0, duration: motion.normal, useNativeDriver: false }),
      Animated.timing(progress, { toValue: 0, duration: motion.normal, useNativeDriver: false })
    ])
    anim.current = run
    run.start(({ finished }) => {
      if (finished && mounted.current) {
        setShowIndicator(false)
        setSpinning(false)
      }
    })
  }, [distance, progress])

  const runRefresh = useCallback(() => {
    if (busy.current || refreshing || typeof onRefresh !== 'function') return
    busy.current = true
    if (anim.current) anim.current.stop()
    distance.setValue(PULL_THRESHOLD)
    progress.setValue(1)
    setShowIndicator(true)
    setSpinning(true)
    const startedAt = Date.now()
    const settle = () => {
      if (!mounted.current) return
      timer.current = setTimeout(() => {
        timer.current = null
        busy.current = false
        if (mounted.current) hide()
      }, spinRemaining({ startedAt, now: Date.now(), min: MIN_SPIN_MS }))
    }
    const pending = (async () => {
      if (typeof syncNow === 'function') await syncNow()
      if (mounted.current) await onRefresh()
    })()
    pending.then(settle, settle)
  }, [refreshing, onRefresh, syncNow, distance, progress, hide])

  // The wheel listener is attached once; it reads the current values here.
  const live = useRef(null)
  live.current = { refreshing: !!refreshing, runRefresh, hide }
  useEffect(() => {
    if (!web) return
    const host = list.current
    const node = host && typeof host.getScrollableNode === 'function' ? host.getScrollableNode() : null
    if (!node || typeof node.addEventListener !== 'function') return
    const reset = () => {
      if (wheelTimer.current) clearTimeout(wheelTimer.current)
      wheelTimer.current = null
      const was = wheel.current.active
      wheel.current = EMPTY_WHEEL
      return was
    }
    const onIdle = () => {
      wheelTimer.current = null
      const s = wheel.current
      wheel.current = EMPTY_WHEEL
      if (!mounted.current || busy.current) return
      const l = live.current
      if (pullDecision({ armed: s.armed, refreshing: l.refreshing }) === 'refresh') l.runRefresh()
      else l.hide()
    }
    const onWheel = (e) => {
      // A pinch zoom (ctrlKey) or a touch pull in progress is not a wheel pull.
      if (e.ctrlKey || touch.current !== null) return
      gestureStep('nudge')
      const now = Date.now()
      if (!userTouch.current && (userWheelAt.current === null || now - userWheelAt.current > WHEEL_DECAY_MS)) notifyUserScroll()
      userWheelAt.current = now
      const unit = e.deltaMode === 1 ? LINE_PX : (e.deltaMode === 2 ? (node.clientHeight || 1) : 1)
      const l = live.current
      const s = wheelPullState(wheel.current, {
        deltaY: e.deltaY * unit,
        atTop: node.scrollTop <= 0,
        refreshing: l.refreshing || busy.current,
        now: Date.now()
      })
      if (!s.active) {
        if (reset() && !busy.current) l.hide()
        return
      }
      wheel.current = s
      if (anim.current) anim.current.stop()
      distance.setValue(s.distance)
      progress.setValue(s.progress)
      setShowIndicator(true)
      if (wheelTimer.current) clearTimeout(wheelTimer.current)
      wheelTimer.current = setTimeout(onIdle, WHEEL_DECAY_MS)
    }
    // A keyboard scroll moves in small smooth steps that never look like a
    // move up to the frame heuristic, and a scrollbar drag has no wheel.
    const onKeyDown = (e) => {
      gestureStep('nudge')
      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home' || (e.key === ' ' && e.shiftKey)) notifyUserScroll()
    }
    // A scrollbar drag holds the gesture until the button comes up, which can
    // happen outside the list.
    const onMouseDown = () => {
      notifyUserScroll()
      gestureStep('hold')
    }
    const onMouseUp = () => gestureStep('release')
    const view = node.ownerDocument ? node.ownerDocument.defaultView : null
    node.addEventListener('wheel', onWheel, { passive: true })
    node.addEventListener('keydown', onKeyDown, { passive: true })
    node.addEventListener('mousedown', onMouseDown, { passive: true })
    if (view) view.addEventListener('mouseup', onMouseUp, { passive: true })
    return () => {
      node.removeEventListener('wheel', onWheel, { passive: true })
      node.removeEventListener('keydown', onKeyDown, { passive: true })
      node.removeEventListener('mousedown', onMouseDown, { passive: true })
      if (view) view.removeEventListener('mouseup', onMouseUp, { passive: true })
      reset()
    }
  }, [distance, progress, notifyUserScroll, gestureStep])

  // A ref, so a new callback each render does not rebuild onScroll.
  const scrollFrame = useRef(onScrollFrame)
  scrollFrame.current = onScrollFrame
  // Created only with the marks on, so a normal build has no sampler, timer
  // or raf loop here.
  const frames = useRef(null)
  const framesTimer = useRef(null)
  const framesLastEvent = useRef(0)
  const sampleFrames = useCallback(() => {
    if (!FRAMES_PERF) return
    if (frames.current === null) frames.current = createFrameStats({ raf: (fn) => requestAnimationFrame(fn), now: monotonicNow })
    frames.current.start()
    framesLastEvent.current = monotonicNow()
    if (framesTimer.current) clearTimeout(framesTimer.current)
    framesTimer.current = setTimeout(() => {
      framesTimer.current = null
      // Frames past the last scroll event (plus one at 60 Hz) are idle.
      const s = frames.current.stop(framesLastEvent.current + FRAME_TAIL_MS)
      if (s === null || s.count === 0) return
      console.log('perf: frames ' + frameLine(s) + ' list=' + (perfIdRef.current || '-') + ' ' + rowStatsLine(perfIdRef.current))
    }, FRAMES_IDLE_MS)
  }, [])
  // Stops the sampler now (the scripted scroll's end) and gives its summary.
  const endFrames = useCallback(() => {
    if (framesTimer.current) clearTimeout(framesTimer.current)
    framesTimer.current = null
    const s = frames.current === null ? null : frames.current.stop()
    return s === null ? frameSummary([]) : s
  }, [])
  useEffect(() => () => {
    if (framesTimer.current) clearTimeout(framesTimer.current)
    framesTimer.current = null
    if (frames.current !== null) frames.current.stop()
  }, [])
  const onScroll = useCallback((e) => {
    const ne = e.nativeEvent
    if (FRAMES_PERF) sampleFrames()
    gestureStep('frame')
    if (typeof scrollFrame.current === 'function') {
      scrollFrame.current({ y: ne.contentOffset.y, contentHeight: ne.contentSize.height, layoutHeight: ne.layoutMeasurement.height })
    }
    atTop.current = ne.contentOffset.y <= 0
    metrics.current = { offset: ne.contentOffset.y, content: ne.contentSize.height, layout: ne.layoutMeasurement.height }
    measured.current = true
    if (nearListEnd(metrics.current, END_THRESHOLD)) check()
    else if (fired.current || dry.current > 0 || paused) {
      // Leaving the end region re-arms the end reach, as FlatList does.
      fired.current = false
      dry.current = 0
      setPaused(false)
    }
  }, [check, paused, sampleFrames, gestureStep])
  const contentSizeChange = useRef(onContentSizeChange)
  contentSizeChange.current = onContentSizeChange
  // Short lists never scroll: their end reach comes from laying them out.
  const handleContentSizeChange = useCallback((w, h) => {
    metrics.current = { ...metrics.current, content: h }
    measured.current = true
    endLayoutWait()
    check()
    // Rows above a player moved it: its card places the frame again.
    host.contentChanged()
    if (typeof contentSizeChange.current === 'function') contentSizeChange.current(w, h)
  }, [check])
  const listLayout = useRef(onListLayout)
  listLayout.current = onListLayout
  const onLayout = useCallback((e) => {
    metrics.current = { ...metrics.current, layout: e.nativeEvent.layout.height }
    check()
    if (typeof listLayout.current === 'function') listLayout.current(e)
  }, [check])

  // Most screens pass an inline keyExtractor: as a dependency it would give
  // renderRow a new identity on every render, and FlatList would render every
  // mounted row again.
  const keyOf = useRef(keyExtractor)
  keyOf.current = keyExtractor
  // WebAnchor finds the rows of a web chat by this mark.
  const markedItem = useCallback((info) => <View dataSet={{ row: '1' }}>{renderItemProp(info)}</View>, [renderItemProp])
  const renderItem = renderAll ? markedItem : renderItemProp
  // Each row tells its music cards which row they are in, so the frame kept
  // for a row is found again when the list mounts that row anew.
  const renderRow = useCallback((info) => (
    <EmbedRow row={rowKeyOf(keyOf.current, info.item, info.index)}>{renderItem(info)}</EmbedRow>
  ), [renderItem])
  // A row that left the data, or whose item became a tombstone, has no player
  // to come back to. A prepend keeps every row, so it drops nothing; a first
  // page read again only cuts the older rows off for now, so their untouched
  // players wait EMBED_CUT_MS, and go then even with no further change.
  const cut = useRef({ order: null, kept: new Set(), deadlines: new Map(), timer: null })
  const pruneOrphans = useCallback(() => {
    const c = cut.current
    if (c.timer !== null) clearTimeout(c.timer)
    c.timer = null
    const next = orphanCuts(host.keep.list(), c.kept, c.order, c.deadlines, Date.now(), touchedNow)
    c.deadlines = next.deadlines
    if (next.drop.length > 0) {
      const drop = new Set(next.drop)
      host.keep.prune((row, key) => !drop.has(key))
    }
    if (next.wait !== null) c.timer = setTimeout(pruneOrphans, next.wait)
  }, [host])
  useEffect(() => {
    const c = cut.current
    const orphans = host.keep.list().filter((entry) => entry.orphan === true).map((entry) => entry.row)
    c.order = rowOrder(data, keyOf.current, c.order, orphans)
    c.kept = keptRowKeys(data, keyOf.current)
    pruneOrphans()
  }, [data])
  useEffect(() => () => {
    if (cut.current.timer !== null) clearTimeout(cut.current.timer)
    cut.current.timer = null
  }, [])

  // FlatList requires one callback identity across data and caller changes.
  const prefetchThumbnails = useThumbnailPrefetch(data, mediaPersistOf)
  const onViewableRef = useRef(onViewableItemsChanged)
  onViewableRef.current = onViewableItemsChanged
  const onViewable = useRef((info) => {
    if (!mounted.current) return
    const fn = onViewableRef.current
    if (typeof fn === 'function') fn(info)
    prefetchThumbnails(info)
  }).current

  // The indicator is never left visible without an active pull or a running
  // refresh: every path that abandons a tracked gesture (a second finger, a
  // rejected lock, a start while tracking) hides it unless a refresh is busy.
  const onTouchStart = useCallback((e) => {
    const ev = e.nativeEvent
    if (!userTouch.current) notifyUserScroll()
    userTouch.current = true
    const abandoned = touch.current !== null
    touch.current = null
    if (abandoned && !busy.current) hide()
    if (!atTop.current || busy.current || refreshing) return
    if (!ev.touches || ev.touches.length !== 1) return
    if (ignoredTarget(e.target)) return
    const t = ev.touches[0]
    touch.current = { startX: t.pageX, startY: t.pageY, lock: null, armed: false }
  }, [refreshing, hide, notifyUserScroll])

  const onTouchMove = useCallback((e) => {
    const cur = touch.current
    if (!cur) return
    const ev = e.nativeEvent
    if (!ev.touches || ev.touches.length !== 1) {
      touch.current = null
      if (!busy.current) hide()
      return
    }
    const t = ev.touches[0]
    const s = pullState({
      startX: cur.startX,
      startY: cur.startY,
      x: t.pageX,
      y: t.pageY,
      atTop: atTop.current,
      refreshing: refreshing || busy.current,
      lock: cur.lock
    })
    cur.lock = s.lock
    cur.armed = s.armed
    if (s.lock === 'rejected') {
      touch.current = null
      if (!busy.current) hide()
      return
    }
    if (s.active) {
      if (anim.current) anim.current.stop()
      distance.setValue(s.distance)
      progress.setValue(s.progress)
      setShowIndicator(true)
    }
  }, [refreshing, distance, progress, hide])

  const onTouchEnd = useCallback((e) => {
    if (!e.nativeEvent.touches || e.nativeEvent.touches.length === 0) userTouch.current = false
    const cur = touch.current
    touch.current = null
    if (busy.current) return
    if (!cur) {
      // No gesture tracked (it was abandoned earlier): a still-visible
      // indicator has nothing to wait for.
      if (showIndicator) hide()
      return
    }
    if (pullDecision({ armed: cur.armed, refreshing: !!refreshing }) === 'refresh') runRefresh()
    else hide()
  }, [refreshing, runRefresh, hide, showIndicator])

  const onTouchCancel = useCallback(() => {
    userTouch.current = false
    touch.current = null
    if (!busy.current) hide()
  }, [hide])

  // Whether a finger is on the list, for callers that must not act on a pause
  // in scroll frames while it is held. Native reports the scroll view's drag
  // events; web has no such events, so its touch handlers report the same.
  const dragState = useRef(onDragState)
  dragState.current = onDragState
  const dragBegin = useCallback(() => dragState.current?.(true), [])
  const dragEnd = useCallback(() => dragState.current?.(false), [])
  const touchStartDrag = useCallback((e) => {
    onTouchStart(e)
    dragBegin()
    gestureStep('hold')
  }, [onTouchStart, dragBegin, gestureStep])
  const touchEndDrag = useCallback((e) => {
    onTouchEnd(e)
    if (!e.nativeEvent.touches || e.nativeEvent.touches.length === 0) {
      dragEnd()
      gestureStep('release')
    }
  }, [onTouchEnd, dragEnd, gestureStep])
  const touchCancelDrag = useCallback(() => {
    onTouchCancel()
    dragEnd()
    gestureStep('release')
  }, [onTouchCancel, dragEnd, gestureStep])
  const nativeDragBegin = useCallback(() => {
    notifyUserScroll()
    dragBegin()
    gestureStep('hold')
  }, [notifyUserScroll, dragBegin, gestureStep])
  const nativeDragEnd = useCallback(() => {
    dragEnd()
    gestureStep('release')
  }, [dragEnd, gestureStep])
  const coastBegin = useCallback(() => gestureStep('coast'), [gestureStep])
  const coastEnd = useCallback(() => gestureStep('settled'), [gestureStep])

  // The caller's footer (spinner, end text, error with retry), then, only
  // while paused after dry pages, a note and the by-hand 'carregar mais'.
  const footer = (
    <>
      {renderSlot(ListFooterComponent)}
      {showPaused
        ? (
          <View style={styles.moreBar}>
            <Text style={styles.pausedText}>Nada novo nas últimas páginas.</Text>
            <Pressable
              accessibilityRole='button'
              accessibilityLabel='carregar mais'
              onPress={loadByHand}
              hitSlop={4}
              style={({ pressed }) => [styles.moreAction, pressed && styles.pressed]}
            >
              <Text style={styles.moreText}>carregar mais</Text>
            </Pressable>
          </View>
          )
        : null}
    </>
  )

  const rotate = progress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '180deg'] })

  return (
    <View
      style={styles.wrap}
      onTouchStart={web ? touchStartDrag : undefined}
      onTouchMove={web ? onTouchMove : undefined}
      onTouchEnd={web ? touchEndDrag : undefined}
      onTouchCancel={web ? touchCancelDrag : undefined}
    >
      {web
        ? (
          <Pressable
            accessibilityRole='button'
            accessibilityLabel='Atualizar'
            accessibilityState={{ disabled: !!refreshing || spinning }}
            disabled={!!refreshing || spinning}
            onPress={runRefresh}
            onFocus={() => setActionFocused(true)}
            onBlur={() => setActionFocused(false)}
            style={({ pressed }) => [actionFocused ? styles.webAction : styles.hiddenAction, pressed && styles.pressed]}
          >
            <Icon name='atualizar' size={16} color={colors.soft} />
            <Text style={styles.webText}>Atualizar</Text>
          </Pressable>
          )
        : null}
      <EmbedHost.Provider value={host}>
        {profiled(
          <FlatList
            ref={setList}
            style={styles.list}
            data={data}
            renderItem={renderRow}
            keyExtractor={keyExtractor}
            extraData={extraData}
            initialNumToRender={FIRST_ROWS}
            maxToRenderPerBatch={ROWS_PER_BATCH}
            windowSize={WINDOW_SCREENS}
            {...(renderAll ? ALL_ROWS_PROPS : null)}
            ListHeaderComponent={ListHeaderComponent}
            ListFooterComponent={footer}
            ListEmptyComponent={ListEmptyComponent}
            contentContainerStyle={contentContainerStyle}
            onEndReached={check}
            onEndReachedThreshold={END_THRESHOLD}
            onScrollToIndexFailed={onScrollToIndexFailed}
            keyboardShouldPersistTaps='handled'
            onScroll={onScroll}
            onScrollBeginDrag={web ? undefined : nativeDragBegin}
            onScrollEndDrag={web ? undefined : nativeDragEnd}
            onMomentumScrollBegin={coastBegin}
            onMomentumScrollEnd={coastEnd}
            onContentSizeChange={handleContentSizeChange}
            onLayout={onLayout}
            scrollEventThrottle={16}
            dataSet={{ pull: 'y' }}
            maintainVisibleContentPosition={keepVisiblePosition ? (keepRowOnly ? KEEP_ROW : KEEP_VISIBLE) : undefined}
            onViewableItemsChanged={onViewable}
            viewabilityConfig={VIEWABILITY_CONFIG}
            renderScrollComponent={renderScroll}
            refreshControl={web
              ? undefined
              : <RefreshControl refreshing={!!refreshing || spinning} onRefresh={runRefresh} tintColor={colors.accent} colors={[colors.accent]} progressBackgroundColor={colors.card} />}
          />
        )}
        {renderAll && <WebAnchor active={keepVisiblePosition} getNode={getScrollNode} data={data} keyOf={keyExtractor} />}
      </EmbedHost.Provider>
      {web && showIndicator
        ? (
          <Animated.View
            pointerEvents='none'
            accessible={false}
            importantForAccessibility='no-hide-descendants'
            style={[
              styles.indicator,
              {
                opacity: spinning ? 1 : progress,
                transform: [
                  { translateY: Animated.subtract(distance, INDICATOR) },
                  { rotate: spinning ? '0deg' : rotate }
                ]
              }
            ]}
          >
            {spinning ? <Spinner /> : <Icon name='atualizar' size={18} color={colors.accent} />}
          </Animated.View>
          )
        : null}
      {newItems ? <NewItemsPill top={newItemsTop} label={newItems.label} visible={!!newItems.visible} onPress={() => newItems.onPress && newItems.onPress()} /> : null}
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  wrap: { flex: 1, backgroundColor: colors.bg },
  list: { flex: 1, backgroundColor: colors.bg },
  // Off screen and invisible, yet focusable and read by screen readers.
  hiddenAction: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: 1,
    height: 1,
    overflow: 'hidden',
    opacity: 0
  },
  webAction: {
    position: 'absolute',
    top: 8,
    right: 8,
    zIndex: 4,
    borderRadius: 999,
    backgroundColor: colors.card,
    boxShadow: '0px 2px 8px rgba(0,0,0,0.15)',
    minHeight: 44,
    minWidth: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 10
  },
  webText: { ...type.postMeta, color: colors.soft },
  moreBar: { alignItems: 'center', paddingBottom: 12 },
  moreAction: { minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 12 },
  moreText: { ...type.postMeta, color: colors.accent, fontWeight: '600' },
  pausedText: { ...type.postMeta, color: colors.soft },
  pressed: { opacity: 0.6 },
  indicator: {
    position: 'absolute',
    top: 0,
    alignSelf: 'center',
    width: INDICATOR,
    height: INDICATOR,
    borderRadius: INDICATOR / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    boxShadow: '0px 2px 8px rgba(0,0,0,0.15)',
    zIndex: 3
  }
})

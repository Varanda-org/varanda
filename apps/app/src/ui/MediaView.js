/* global __DEV__ */
// One photo of a post. Only a hosted node (node.hosted: the hosted web app or
// the native app on an installation) fetches it: the bytes come from the
// installation's /media route and are shown only after ../media/fetch.js
// verified their length and SHA-256 against the descriptor, as an Image with
// a blob: URL on the web or a cache file:// URI natively (../media/display,
// never anything else). With varanda-serve or a manual configuration, a
// neutral 'foto' tile is shown and nothing is fetched. While loading: a soft placeholder (the
// parent gives the tile its aspect ratio). On failure: 'foto indisponível';
// a tap retries. A 404 (blocks reach the seeder a moment after the post), a
// 502, 503 or 504 of our own origin (an update restarts the seeder) or a
// network error is first retried automatically on the ladder of
// ../media/cache.js while the tile is mounted (retryDelay); a length or
// SHA-256 mismatch never is.
// URLs live in a shared LRU (../media/cache.js). Photos with persist also go
// to the kept store (../media/keptLoad.js), read back on the next start with
// no fetch. persist (default true) is
// false for authors the device does not follow: their photos are fetched with
// cache: 'no-store' on the web so nothing of them is kept on the device
// (natively no cache option: see fetchMedia). persist 'peek' (a stranger the
// Espiadinha shows) is fetched the same way; only the bounded peek kinds of
// the kept store may hold it. persist 'copy' (a reopened screen's saved copy)
// is fetched as true for a followed author and as false for anyone else
// (../media/keptLoad.js fetchPersist). On the web every photo is fetched
// no-store, whatever persist says: the kept store there is IndexedDB, and the
// browser HTTP cache is never used to keep one (../media/keep.web.js).
// `uri` (instead of author and descriptor): a device-local blob: or file://
// URI another module already verified (chat photos, ../media/chatMedia.js);
// it is shown as is and nothing is fetched. Any other scheme is refused.
// "Sincronizar só no Wi-Fi" on a metered connection (../media/networkHold.js):
// a photo neither in the cache nor in the kept store is not fetched; the tile
// says 'Toque para carregar' and a tap loads it. With tapRetry false the
// tile stays a soft placeholder and the parent keeps the press. The person's
// own photos and the full-screen viewer (MediaDemandContext) are not held.

import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { fetch as expoFetch } from 'expo/fetch'
import rpc from '@varanda/rpc'
import { Animated, PixelRatio, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { perfMarks, useHosted, useMemberKey } from '../node'
import { isMetered, subscribeMetered } from '../online'
import { onWifiOnly, wifiOnly } from '../wifiOnly'
import { HELD_LABEL, createHeldWaiters, createTapAllow, heldError, isHeld, mediaHeld, ownMedia } from '../media/networkHold'
import { fetchMedia, validDescriptor } from '../media/fetch'
import { nativeSubtle } from '../media/hash'
import { perfEnabled } from '../perfMarks'
import { createMediaCache, mediaKey, onRevokedRanges, retryDelay } from '../media/cache'
import { currentStep, errorIsFinal, failStep, firstKept, lostView, mainRequest, markLost, rowVariants, thumbBoundsOk, underRequest, underlayFor } from '../media/variant'
import { createThumbnailPrefetch } from '../media/prefetch'
import { prefetchLoad } from '../media/prefetchLoad'
import { ScreenCovered, ScreenVisible } from './screenVisible'
import { revokeUrl, urlFromBytes } from '../media/display'
import * as keptStore from '../media/keep'
import { copyKindOf, fetchPersist, loadKept, persistMode, registerKeptStore } from '../media/keptLoad'
import { bumpCacheGeneration, cacheGeneration, copyReadAllowed, deniedAuthor, registerLocalCache } from '../localCaches'
import { isAppClient } from '../appClient'
import { Icon } from './Icon'
import { MediaBackdrop } from './MediaBackdrop'
import { useReduceMotion } from './StackLayer'
import { useStyles, useTheme } from './ThemeProvider'
import { motion } from './theme'

// The native app streams media through expo/fetch so the byte cap stops the
// download (see fetchMedia); the web keeps the global fetch.
const mediaFetch = () => (isAppClient() ? expoFetch : undefined)

// The photo hash: natively expo-crypto's digest (../media/hash.native.js),
// on the web WebCrypto (nativeSubtle undefined keeps fetch.js's default).
// The 'media-hash' timing only in a dev bundle with EXPO_PUBLIC_VARANDA_PERF;
// the literal member access is what Expo inlines. Avatar uses it too.
const HASH_PERF = perfEnabled({ EXPO_PUBLIC_VARANDA_PERF: process.env.EXPO_PUBLIC_VARANDA_PERF }, typeof __DEV__ !== 'undefined' && __DEV__)
export const mediaHashDeps = () => (HASH_PERF ? { subtle: nativeSubtle, marks: perfMarks() } : { subtle: nativeSubtle })

const cache = createMediaCache({ max: 64, concurrency: 4, revoke: revokeUrl })

// A deleted photo leaves the kept store too, and sign-out, lock, reset,
// block and unfollow reach it through the registry. Avatar calls this too;
// whichever module loads first registers, once per run.
registerKeptStore({ onRevokedRanges, bumpCacheGeneration, registerLocalCache, store: keptStore, cache })

const isShownUrl = (url) => typeof url === 'string' && (url.startsWith('blob:') || url.startsWith('file:'))

// Kept-only mode (A Rua's cold-start preview, ../screens/ARua.js): photos and
// avatars come from the kept store alone, read synchronously whatever
// node.hosted says, since the node is still starting. A miss stays the
// loading tile (initials for an avatar) and nothing is fetched nor handed to
// the in-memory cache. Off by default: everywhere else nothing changes.
export const KeptOnlyContext = createContext(false)

// True inside a layer the person opened on purpose (the full-screen viewer):
// its photos load even while the network hold is on.
export const MediaDemandContext = createContext(false)

// Photos the person tapped to load on a metered connection, for this run.
// Lock, sign-out, reset and a change of identity forget them with the other
// local caches, so the next person does not see which photos were loaded.
const tapAllow = createTapAllow()
registerLocalCache({ wipe: () => tapAllow.clear() })

// A held tile wakes when the same photo loads anywhere else.
const heldWaiters = createHeldWaiters()

const subscribeWifiOnly = (fn) => onWifiOnly(fn)

// The switch and the connection, read by every photo tile. On the web
// isMetered is always false, so nothing is held.
function useNetworkHold () {
  const metered = useSyncExternalStore(subscribeMetered, isMetered, isMetered)
  const wifi = useSyncExternalStore(subscribeWifiOnly, wifiOnly, wifiOnly)
  return { metered, wifiOnly: wifi }
}

// -> the kept file URI, or null. Only what loadKept would keep may be read:
// persist and a lowercase hex64 author. Never a peek copy: the cold-start
// preview does not show the Espiadinha. persist 'copy' reads the main kind,
// then the copy kind once loadKept would read it (copyReadAllowed), never
// for a denied author.
export function keptOnlyUrl (kind, author, d, persist) {
  if (persist === false || persist === 'peek' || typeof author !== 'string' || !/^[0-9a-f]{64}$/.test(author)) return null
  try {
    if (persist === 'copy' && deniedAuthor(author)) return null
    const url = keptStore.keptUrl(kind, author, d)
    if (isShownUrl(url)) return url
    if (persist !== 'copy' || !copyReadAllowed(author)) return null
    const copy = keptStore.keptUrl(copyKindOf(kind), author, d)
    return isShownUrl(copy) ? copy : null
  } catch {
    return null
  }
}

// -> { state: 'off' | 'loading' | 'ok' | 'error' | 'held', url, retry }
// 'held': the network hold kept the fetch (the kept store was still read);
// retry is the tap that loads it.
// keepAs: true, false, 'peek' or 'copy', handed to loadKept as is. A
// stranger's photo ('peek', or 'copy' of an author not followed) is fetched
// as transient (fetchPersist false): never the unmanaged HTTP cache, only the
// bounded kinds of the kept store may hold it.
// thumb true: a post thumbnail. Fetched bytes, and the web's kept bytes,
// must decode to at most 640 px a side before they are shown or kept; a
// native kept URI was written only after that check. Any error is final (no
// retry ladder): the row moves on to the full size.
function useMedia (author, descriptor, keepAs, thumb = false) {
  const persist = persistMode(keepAs)
  const hosted = useHosted()
  const keptOnly = useContext(KeptOnlyContext) === true
  const canFetch = !keptOnly && hosted === true
  const valid = validDescriptor(descriptor)
  const key = valid ? mediaKey(descriptor) : null
  const net = useNetworkHold()
  const memberKey = useMemberKey()
  const demand = useContext(MediaDemandContext) === true
  const own = ownMedia(author, memberKey)
  const held = mediaHeld({ ...net, own, demand })
  // The cache shares one queued load per key, so the hold is read live when
  // that load starts: a tap, Wi-Fi coming back or a move to mobile data
  // reaches it, even once its tile is gone.
  const exemptRef = useRef(false)
  exemptRef.current = own || demand
  const kept = useMemo(() => (keptOnly && key ? keptOnlyUrl('posts', author, descriptor, persist) : null), [keptOnly, key, author, persist])
  const [attempt, setAttempt] = useState(0)
  // Automatic retries done for this key (bounded by retryDelay).
  const autoRef = useRef({ key: null, done: 0 })
  const [result, setResult] = useState(() => {
    const hit = canFetch && key ? cache.peek(key) : null
    return hit ? { key, url: hit, error: false } : { key: null, url: null, error: false }
  })
  useEffect(() => {
    if (!canFetch || !key) return
    if (autoRef.current.key !== key) autoRef.current = { key, done: 0 }
    let alive = true
    let timer = null
    let unwait = null
    const hit = cache.peek(key)
    if (hit) {
      setResult({ key, url: hit, error: false })
      return
    }
    setResult({ key, url: null, error: false })
    const holdNow = () => mediaHeld({ wifiOnly: wifiOnly(), metered: isMetered(), own: exemptRef.current }) && !tapAllow.has(key)
    const fresh = attempt > 0
    const isThumb = thumb
    // Read now, not when the load leaves the queue: a purge while it waits
    // must still prevent the keep.
    const requestedGeneration = cacheGeneration()
    const load = () => loadKept({
      kind: 'posts',
      author,
      d: descriptor,
      persist,
      keptUrl: keptStore.keptUrl,
      keptBytes: keptStore.keptBytes,
      keep: keptStore.keep,
      fetchBytes: (d) => {
        if (holdNow()) throw heldError()
        return fetchMedia(author, d, { ...mediaHashDeps(), fresh, persist: fetchPersist(persist, author), fetch: mediaFetch() })
      },
      urlFromBytes,
      generation: cacheGeneration,
      requestedGeneration,
      validate: isThumb ? thumbBytesOk : undefined
    })
    cache.get(key, load).then(
      (url) => {
        heldWaiters.loaded(key)
        if (alive) setResult({ key, url, error: false })
      },
      (err) => {
        if (!alive) return
        if (isHeld(err)) {
          // The shared load may belong to another tile, or have run before a
          // tap or Wi-Fi: load again once this tile is no longer held.
          if (holdNow()) {
            setResult({ key, url: null, error: false, held: true })
            unwait = heldWaiters.wait(key, () => {
              const url = cache.peek(key)
              if (alive && url) setResult({ key, url, error: false })
            })
          } else setAttempt((n) => n + 1)
          return
        }
        const delay = retryDelay(err, autoRef.current.done)
        if (delay === null || errorIsFinal(err, isThumb)) {
          setResult({ key, url: null, error: true })
          return
        }
        // Still 'loading' while an automatic retry is pending; the retry goes
        // through the cache again (shared, at most 4 at once).
        autoRef.current.done++
        timer = setTimeout(() => { if (alive) setAttempt((n) => n + 1) }, delay)
      }
    )
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
      if (unwait !== null) unwait()
    }
    // The descriptor is identified by its key (deps omit the object itself).
  }, [canFetch, author, key, attempt, keepAs, thumb, held])
  // A tap on a held photo allows it for the run; on a failed one it retries.
  const retry = () => {
    if (key) tapAllow.add(key)
    setAttempt((n) => n + 1)
  }
  if (keptOnly) return kept !== null ? { state: 'ok', url: kept, retry: undefined } : { state: 'loading', url: null, retry: undefined }
  if (!canFetch) return { state: 'off', url: null, retry }
  if (!key) return { state: 'error', url: null, retry }
  if (result.key !== key) return { state: 'loading', url: null, retry }
  if (result.error) return { state: 'error', url: null, retry }
  if (result.held) return { state: 'held', url: null, retry }
  if (isShownUrl(result.url)) return { state: 'ok', url: result.url, retry }
  return { state: 'loading', url: null, retry }
}

const thumbBytesOk = (bytes) => thumbBoundsOk(rpc.mediaBounds(bytes, 'image/jpeg'))

export function useThumbnailPrefetch (rows, persistOf) {
  const hosted = useHosted()
  const keptOnly = useContext(KeptOnlyContext) === true
  const visible = useContext(ScreenVisible)
  const covered = useContext(ScreenCovered)
  // Prefetch is automatic, so the network hold stops it; a held tile still
  // reads the kept store when it is shown.
  const net = useNetworkHold()
  const enabled = hosted === true && !keptOnly && visible && !covered && !mediaHeld(net)
  const mounted = useRef(true)
  const prefetch = useMemo(() => createThumbnailPrefetch({
    cache,
    mounted,
    load: prefetchLoad({
      keptUrl: keptStore.keptUrl,
      keptBytes: keptStore.keptBytes,
      keep: keptStore.keep,
      generation: cacheGeneration,
      fetchMedia,
      mediaHashDeps,
      mediaFetch,
      urlFromBytes,
      thumbBytesOk
    })
  }), [])
  const current = useRef(null)
  current.current = { rows, enabled, persistOf }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      prefetch.cancel()
    }
  }, [prefetch])
  useEffect(() => {
    prefetch.configure({ rows, enabled, persistOf })
  }, [rows, enabled, persistOf, prefetch])
  return useMemo(() => info => {
    if (!mounted.current) return
    prefetch.configure(current.current)
    prefetch.viewable(info)
  }, [prefetch])
}

// Android's Image fades for 300 ms on its own (fadeDuration). iOS and the web
// have no such prop, and the web warns if it is passed through.
const imageFadeOff = Platform.OS === 'android' ? { fadeDuration: 0 } : null

// react-native-web has no native driver and warns if asked.
const NATIVE_DRIVER = Platform.OS !== 'web'

function startImageFade (opacity, reduceMotion, shown) {
  // Hidden until its own bitmap is ready. Reduced motion snaps to full opacity.
  const duration = reduceMotion ? 0 : motion.fast
  const toValue = 1
  if (duration === 0) {
    opacity.setValue(toValue)
    if (typeof shown === 'function') shown()
    return null
  }
  // Native driver off the JS thread so a feed of fades does not cost scroll
  // frames. The photo and its placeholder share this one value and nothing
  // JS-driven touches their styles, so the drivers do not mix.
  // isInteraction false: a feed of fades must not hold the list window (loopMotion).
  const run = Animated.timing(opacity, {
    toValue,
    duration,
    useNativeDriver: NATIVE_DRIVER,
    isInteraction: false
  })
  // shown (optional): the fade-in ended.
  run.start(({ finished } = {}) => { if (finished && typeof shown === 'function') shown() })
  return run
}

// Mounted with key={url}. Resetting one shared value during MediaView's
// render reaches the mounted Animated nodes (react-native-web scheduleUpdate),
// and a cached bitmap can fire onLoad during commit, before any effect.
// bare: no loading tint of its own, for a photo that fades in over its
// thumbnail. onError: the bitmap did not decode. onShown: the fade-in ended.
function FadingPhoto ({ url, fit, dark, reduceMotion, bare = false, onError, onShown }) {
  const styles = useStyles(makeStyles)
  const opacity = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current
  const fadeRun = useRef(null)
  const loadedRef = useRef(false)
  const shownRef = useRef(onShown)
  shownRef.current = onShown
  const shown = () => { if (typeof shownRef.current === 'function') shownRef.current() }
  // A reduced-motion setting that arrives late settles a fade already running.
  useEffect(() => {
    if (!reduceMotion) return
    fadeRun.current = null
    // Natively the stop syncs the JS value to the mid-fade opacity through a
    // callback, so 1 is set after it, not before.
    opacity.stopAnimation(() => opacity.setValue(1))
    // A stopped fade never reports its end. Keep the underlay until the bitmap loads.
    if (loadedRef.current) shown()
  }, [reduceMotion, opacity])
  useEffect(() => () => {
    if (fadeRun.current) fadeRun.current.stop()
  }, [])
  // The placeholder clears as the photo arrives, so a contained photo in a
  // viewer is not framed by the loading tint.
  const cover = useMemo(() => opacity.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }), [opacity])
  const reveal = () => {
    loadedRef.current = true
    if (fadeRun.current) fadeRun.current.stop()
    fadeRun.current = startImageFade(opacity, reduceMotion, shown)
  }
  return (
    <>
      {!bare && <Animated.View style={[styles.fill, dark ? styles.loadingDark : styles.loading, { opacity: cover }]} />}
      <Animated.Image
        source={{ uri: url }}
        style={[styles.fill, { opacity }]}
        resizeMode={fit}
        accessibilityIgnoresInvertColors
        onLoad={reveal}
        onError={onError}
        {...imageFadeOff}
      />
    </>
  )
}

const LOST_NONE = { full: '', under: '' }

// tapRetry false: a failed photo stays a plain image (no retry button of its
// own), for a parent control that owns the press, such as a Mural tile; the
// automatic retries still run. backdrop true: a contained photo sits over a
// blurred, dimmed copy of itself, so the tile keeps its size.
// thumbs (with postMedia, the post's media, and index, this photo's slot): a
// row photo loads the post's thumbnail when ../media/variant.js pickVariant
// allows it for the tile's measured width, and the full size once if the
// thumbnail fails (its hash check, a 404 or a bitmap that does not decode).
// A wider tile loads the full size over its thumbnail (underlayFor), which
// shows meanwhile and unmounts once the full size has faded in. If the full
// size is already at hand, the thumbnail loads only if that bitmap fails to
// draw. A viewer passes no thumbs.
export function MediaView ({ author, descriptor, uri, label = 'foto', fit = 'cover', style, onPress, dark, persist = true, tapRetry = true, backdrop = false, tabIndex, postMedia, thumbs, index = 0 }) {
  const styles = useStyles(makeStyles)
  const { colors } = useTheme()
  const reduceMotion = useReduceMotion()
  const local = uri !== undefined
  const variants = !local && thumbs != null && Array.isArray(postMedia)
  const [widthPx, setWidthPx] = useState(0)
  const dpr = PixelRatio.get()
  const order = variants ? rowVariants({ media: postMedia, thumbs, index, widthPx, dpr }) : null
  const orderKey = order === null ? '' : order.map((d) => (validDescriptor(d) ? mediaKey(d) : '')).join('|')
  const [fallback, setFallback] = useState({ key: '', step: 0 })
  const [lost, setLost] = useState(LOST_NONE)
  const keep = persistMode(persist)
  // Kept-only cold start fetches nothing, so it shows whichever step is kept.
  const keptOnly = useContext(KeptOnlyContext) === true
  const keptStep = useMemo(() => (keptOnly && order !== null ? firstKept(order, (d) => keptOnlyUrl('posts', author, d, keep) !== null) : null), [keptOnly, orderKey, author, keep])
  const step = keptStep !== null ? keptStep : currentStep(fallback, orderKey)
  const waiting = variants && order === null
  const { d: rowActive, final: thumbStep } = mainRequest(variants ? order : null, step)
  const active = !variants ? descriptor : rowActive
  const fetched = useMedia(author, local ? null : active, keep, thumbStep)
  const underlay = variants && order !== null && order.length === 1 ? underlayFor({ media: postMedia, thumbs, index, widthPx, dpr }) : null
  const full = underlay !== null ? order[0] : null
  const fullKey = full !== null ? mediaKey(full) : ''
  const fullAtHand = useMemo(() => full !== null && (Boolean(cache.peek(fullKey)) || keptOnlyUrl('posts', author, full, keep) !== null), [fullKey, author, keep])
  const underKey = underlay !== null ? mediaKey(underlay) : ''
  const [underSeen, setUnderSeen] = useState('')
  const [fadedUrl, setFadedUrl] = useState('')
  const fullOk = fetched.state === 'ok'
  const drawn = local
    ? (isShownUrl(uri) ? uri : '')
    : (fullOk && typeof fetched.url === 'string' ? fetched.url : '')
  const drawnRef = useRef('')
  drawnRef.current = drawn
  const fullLost = !thumbStep && drawn !== '' && lost.full === drawn
  const under = local ? null : underRequest({ underlay, fullAtHand, fullOk, underShown: underKey !== '' && underSeen === underKey, faded: fullOk && fadedUrl === fetched.url, lost: fullLost })
  const below = useMedia(author, under, keep, true)
  const underRef = useRef('')
  underRef.current = typeof below.url === 'string' ? below.url : ''
  const underBroken = below.state === 'ok' && lost.under !== '' && lost.under === below.url
  const showUnder = under !== null && below.state === 'ok' && !underBroken
  useEffect(() => { if (showUnder) setUnderSeen(underKey) }, [showUnder, underKey])
  useEffect(() => {
    if (!variants || order === null || fetched.state !== 'error') return
    setFallback((f) => failStep(f, orderKey, order, step))
  }, [variants, orderKey, step, fetched.state])
  const drawnNow = drawn
  const broken = thumbStep
    ? () => setFallback((f) => failStep(f, orderKey, order, step))
    : () => setLost((l) => markLost(l, 'full', drawnNow, drawnRef.current))
  const lostState = fullLost ? lostView({ under: under !== null, state: below.state, broken: underBroken, keptOnly }) : null
  const again = () => {
    if (lostState === 'held') {
      if (typeof below.retry === 'function') below.retry()
      return
    }
    if (!local && validDescriptor(active)) cache.forget(mediaKey(active), drawn)
    if (underBroken && under !== null) cache.forget(mediaKey(under), below.url)
    setLost(LOST_NONE)
    if (typeof below.retry === 'function') below.retry()
    if (typeof fetched.retry === 'function') fetched.retry()
  }
  const measure = (event) => {
    const w = event.nativeEvent.layout.width
    if (w > 0 && w !== widthPx) setWidthPx(w)
  }
  const { state, url, retry } = fullLost
    ? { state: lostState, url: null, retry: again }
    : local
      ? { state: isShownUrl(uri) ? 'ok' : 'error', url: isShownUrl(uri) ? uri : null, retry: undefined }
      : waiting && fetched.state !== 'off'
        ? { state: 'loading', url: null, retry: undefined }
        : fetched
  const failed = state === 'error'
  // A held full size over a thumbnail already on the device shows that
  // thumbnail, and a tap opens the viewer as usual.
  const heldTile = state === 'held' && !showUnder
  // A tap on a held row allows its whole chain (thumbnail, then the full
  // size), so a thumbnail that fails does not ask for a second tap.
  const tap = heldTile && order !== null
    ? () => {
        for (const d of order) if (validDescriptor(d)) tapAllow.add(mediaKey(d))
        retry()
      }
    : retry
  const press = failed || heldTile ? (tapRetry ? tap : undefined) : onPress
  const a11y = failed
    ? label + (tapRetry ? ', indisponível; toque para tentar de novo' : ', indisponível')
    : heldTile && tapRetry ? label + ', ' + HELD_LABEL.toLowerCase() : label
  let inner
  if (state === 'ok' || ((state === 'loading' || state === 'held') && showUnder)) {
    // One shape while loading and loaded, so the thumbnail is not remounted
    // when the full size arrives over it.
    inner = (
      <>
        {state === 'ok' && backdrop && <MediaBackdrop url={url} />}
        {showUnder && <FadingPhoto key={'under:' + below.url} url={below.url} fit={fit} dark={dark} reduceMotion={reduceMotion} onError={() => setLost((l) => markLost(l, 'under', below.url, underRef.current))} />}
        {state === 'ok' && <FadingPhoto key={url} url={url} fit={fit} dark={dark} reduceMotion={reduceMotion} bare={showUnder} onError={broken} onShown={showUnder ? () => setFadedUrl(url) : undefined} />}
      </>
    )
  } else if (heldTile) {
    inner = tapRetry
      ? (
        <View style={[styles.fill, styles.neutral, dark && styles.neutralDark]}>
          <Icon name='baixo' size={22} color={dark ? '#d8d8d8' : colors.soft} />
          <Text style={[styles.neutralText, dark && styles.neutralTextDark]}>{HELD_LABEL}</Text>
        </View>
        )
      : <View style={[styles.fill, dark ? styles.loadingDark : styles.loading]} />
  } else if (state === 'loading') {
    inner = <View style={[styles.fill, dark ? styles.loadingDark : styles.loading]} />
  } else {
    inner = (
      <View style={[styles.fill, styles.neutral, dark && styles.neutralDark]}>
        <Icon name='image' size={22} color={dark ? '#d8d8d8' : colors.soft} />
        <Text style={[styles.neutralText, dark && styles.neutralTextDark]}>{failed ? 'foto indisponível' : 'foto'}</Text>
      </View>
    )
  }
  if (typeof press !== 'function') {
    return (
      <View style={[styles.tile, style]} accessible accessibilityRole='image' accessibilityLabel={a11y} onLayout={variants ? measure : undefined}>
        {inner}
      </View>
    )
  }
  return (
    <Pressable
      style={({ pressed }) => [styles.tile, style, pressed && styles.pressed]}
      accessibilityRole='button'
      accessibilityLabel={a11y}
      tabIndex={tabIndex}
      onPress={press}
      onLayout={variants ? measure : undefined}
    >
      {inner}
    </Pressable>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  tile: { overflow: 'hidden' },
  fill: { ...StyleSheet.absoluteFillObject },
  loading: { backgroundColor: colors.skeleton },
  loadingDark: { backgroundColor: 'rgba(255,255,255,0.08)' },
  neutral: { backgroundColor: colors.skeleton, alignItems: 'center', justifyContent: 'center', gap: 6 },
  neutralDark: { backgroundColor: 'rgba(255,255,255,0.08)' },
  neutralText: { fontSize: 13, lineHeight: 16, color: colors.soft },
  neutralTextDark: { color: '#d8d8d8' },
  pressed: { opacity: 0.85 }
})

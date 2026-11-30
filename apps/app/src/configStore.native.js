// The non-secret node configuration, as JSON in the app's document dir
// (next to, not inside, the node's own data dir "varanda").

/* global fetch, AbortController */

import { File, Paths } from 'expo-file-system'
import { revive } from './config'
import { installationOrigin, setInstallation, setMediaOrigin } from './installation'
import { setAppClient } from './appClient'
import { hostedOutcome, redirectedAway, rememberedHosted, MAX_DISCOVERY_BYTES } from './discoverHosted'
import { allowedMedia, DEFAULT_INSTALLATION, pinnedAssociation, refusalOf, storedAssociation, usableStored } from './associationPin'

function file () {
  return new File(Paths.document, 'varanda-config.json')
}

export async function loadConfig () {
  try {
    const f = file()
    if (!f.exists) return null
    return revive(JSON.parse(await f.text()))
  } catch {
    return null
  }
}

export async function saveConfig (config) {
  const f = file()
  if (!f.exists) f.create()
  f.write(JSON.stringify(config))
}

// The installation the app talks to lives in its own file: src/node.js reads
// any saved core config as the person's explicit manual choice, so it must
// never be mixed into varanda-config.json.
const INSTALLATION_NAME = 'varanda-installation.json'

function installationFile (suffix = '') {
  return new File(Paths.document, INSTALLATION_NAME + suffix)
}

function removeQuietly (f) {
  try {
    if (f.exists) f.delete()
  } catch {}
}

// File.write truncates in place, so a failed write would leave a partial
// file. The new content is written whole to a temporary file first; the old
// file is set aside (.bak) and only dropped once the new one is in place.
// expo-file-system's move never overwrites, hence the three steps.
function replaceInstallationFile (text) {
  const tmp = installationFile('.tmp')
  removeQuietly(tmp)
  try {
    tmp.create()
    tmp.write(text)
  } catch (err) {
    removeQuietly(installationFile('.tmp'))
    throw err
  }
  // A set-aside file with no current one is the last choice: restore it
  // first, so a failure below still leaves it in place.
  if (!installationFile().exists && installationFile('.bak').exists) {
    try { installationFile('.bak').move(installationFile()) } catch {}
  }
  // A .bak that could not be put back is still the only good copy: keep it.
  if (installationFile().exists) removeQuietly(installationFile('.bak'))
  const current = installationFile()
  const hadCurrent = current.exists
  try {
    if (hadCurrent) current.move(installationFile('.bak'))
    installationFile('.tmp').move(installationFile())
  } catch (err) {
    if (hadCurrent && !installationFile().exists && installationFile('.bak').exists) {
      try { installationFile('.bak').move(installationFile()) } catch {}
    }
    removeQuietly(installationFile('.tmp'))
    throw err
  }
  removeQuietly(installationFile('.bak'))
}

async function savedInstallation () {
  try {
    let f = installationFile()
    // Interrupted between setting the old file aside and moving the new one
    // in: the old choice still counts.
    if (!f.exists) f = installationFile('.bak')
    if (!f.exists) return null
    const value = JSON.parse(await f.text())
    if (value === null || typeof value !== 'object' || value.v !== 1 || typeof value.origin !== 'string') return null
    return value.origin
  } catch {
    return null
  }
}

// The saved installation, else the build-time one (Metro inlines
// EXPO_PUBLIC_VARANDA_INSTALLATION into the bundle), else the default.
// Each is used only once setInstallation accepts it. -> the origin or null.
export async function loadInstallation () {
  const saved = await savedInstallation()
  const built = process.env.EXPO_PUBLIC_VARANDA_INSTALLATION
  for (const value of [saved, built, DEFAULT_INSTALLATION]) {
    if (typeof value === 'string' && value !== '' && setInstallation(value)) {
      setAppClient(true)
      return installationOrigin()
    }
  }
  return null
}

// null forgets the saved choice (the build-time one or the default applies
// again, as on the next launch). -> true, or false for an invalid origin,
// which changes nothing in memory or on disk.
export async function saveInstallation (origin) {
  if (origin === null) {
    const f = installationFile()
    if (f.exists) f.delete()
    removeQuietly(installationFile('.bak'))
    removeQuietly(installationFile('.tmp'))
    setInstallation(null)
    setAppClient(false)
    await loadInstallation()
    return true
  }
  const previous = installationOrigin()
  if (!setInstallation(origin)) return false
  // The remembered /varanda.json of the same installation stays, so
  // applying the same address again keeps the offline fallback.
  const current = await readInstallationValue()
  // A read that throws may hide the association pinned for this origin:
  // writing the origin alone would let the next answer pass as a first
  // contact. A corrupt file parses as absent, so it never stops a save.
  if (current === UNREADABLE) {
    setInstallation(previous)
    throw new Error('Não foi possível ler a instalação salva neste aparelho. Tente de novo.')
  }
  const next = { v: 1, origin: installationOrigin() }
  const discovered = current !== null ? current.discovered : undefined
  if (discovered !== null && typeof discovered === 'object' && discovered.origin === next.origin) next.discovered = discovered
  try {
    replaceInstallationFile(JSON.stringify(next))
  } catch (err) {
    setInstallation(previous)
    throw err
  }
  setAppClient(true)
  return true
}

export const canConfigure = true

// A file whose read throws: fail closed. Read as "nothing stored", it would
// let an unpinned origin take any association as a first contact, and a
// rewrite after it would drop the saved installation. A file read in full
// that does not parse counts as absent: nothing in it can be kept
// (savedInstallation cannot parse it either), and the next write repairs it.
const UNREADABLE = Object.freeze({ unreadable: true })

// -> the { v: 1 } value, null when there is none (or another shape, or it
// does not parse), or UNREADABLE.
async function readInstallationValue () {
  let text
  try {
    let f = installationFile()
    if (!f.exists) f = installationFile('.bak')
    if (!f.exists) return null
    text = await f.text()
  } catch {
    return UNREADABLE
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  return value !== null && typeof value === 'object' && value.v === 1 ? value : null
}

// The last valid /varanda.json of the current installation is kept inside
// varanda-installation.json under its own key, next to the saved choice. A
// build-time installation is not written as a saved one: without a saved
// origin the file carries only the remembered answer, which
// savedInstallation ignores. Never the core config file.
async function writeDiscovered (discovered, current) {
  const value = await readInstallationValue()
  // Rewriting a file that could not be read would drop the saved origin.
  if (value === UNREADABLE) throw new Error('installation file unreadable')
  // A detached revalidation reads before it writes: if another installation
  // was saved during the read, or a newer discovery already wrote, writing
  // would put an older answer back. saveInstallation switches the in-memory
  // origin before its own write, so this check, right before the synchronous
  // replace, sees it.
  if (typeof current === 'function' && !current()) return
  // After a failed savedInstallation the app runs on the build installation:
  // its record must not replace the sticky association of the saved origin.
  if (value !== null && typeof value.origin === 'string' && discovered.origin !== value.origin) {
    throw new Error('installation file holds another origin')
  }
  const next = { v: 1 }
  if (value !== null && typeof value.origin === 'string') next.origin = value.origin
  next.discovered = discovered
  replaceInstallationFile(JSON.stringify(next))
}

async function rememberDiscovered (origin, config, current) {
  try {
    await writeDiscovered({ v: 1, origin, association: config.association }, current)
    return true
  } catch {
    return false
  }
}

// The association this origin is pinned to, read per call. Both env reads
// stay literal: Metro inlines only process.env.EXPO_PUBLIC_X.
function pinOf (origin) {
  return pinnedAssociation(origin, {
    installation: process.env.EXPO_PUBLIC_VARANDA_INSTALLATION,
    association: process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION
  })
}

// -> the remembered record, undefined, or UNREADABLE (which storedAssociation
// and usableStored treat as no association and not usable).
async function readDiscovered () {
  const value = await readInstallationValue()
  if (value === UNREADABLE) return UNREADABLE
  return value === null ? undefined : value.discovered
}

function usableConfig (record, origin, pin) {
  return usableStored(record, { origin, pin }) ? rememberedHosted(record, { installation: origin }) : null
}

async function loadDiscovered (origin, pin) {
  return usableConfig(await readDiscovered(), origin, pin)
}

// The remembered /varanda.json of the current installation, from disk only
// (never a request), or null. The cold-start preview (App.js) binds A Rua's
// snapshot with its association before the node connects. Never throws.
export async function rememberedConfig () {
  try {
    const origin = installationOrigin()
    if (origin === null) return null
    const remembered = await loadDiscovered(origin, pinOf(origin))
    // Another installation chosen during the read: not its answer.
    return installationOrigin() === origin ? remembered : null
  } catch {
    return null
  }
}

// An invalid answer must not erase the association it would replace: an
// installation could otherwise swap it in two steps (break the file, then
// serve another key as a first contact). The record stays, flagged unusable,
// and still refuses a different key.
async function flagInvalid (origin, current) {
  const association = storedAssociation(await readDiscovered(), { origin })
  if (association === null) return
  try { await writeDiscovered({ v: 1, origin, association, invalid: true }, current) } catch {}
}

// The chosen installation's /varanda.json, with the rules of the hosted web
// page (configStore.web.js): null when no installation is set or on any
// failure, never throws. A live answer is remembered; the remembered one is
// used only when the installation does not answer (offline, network error,
// 408/429/5xx, redirect) and associationPin.js's usableStored allows it. A
// live answer whose association differs from the pin, or from the remembered
// one, is refused: nothing of it is used or written. An answer that is not a
// valid configuration flags the remembered one invalid (unusable, still
// refusing another key). A file that exists but cannot be read counts as
// holding an association: on an unpinned origin with none known from this
// call's earlier read, a live answer is then not used and the remembered
// path reports instead. options: { onStatus, onLine, preferRemembered,
// onRevalidated }; onStatus({ source, persisted?, reason?, error? }) is called
// at most once, source: 'live' | 'remembered' | 'none' | 'invalid' |
// 'refused' (with reason and error; the usable remembered answer, else null,
// is returned).
//
// preferRemembered (a returning member's start): when this origin has a
// usable remembered answer and onLine is not false, it is returned at once
// (status 'remembered') so the node starts without waiting up to 8 s for the
// installation; the live fetch then runs detached and, when it settles,
// onRevalidated is called exactly once with { verdict: 'same' } (the answer
// was accepted), { verdict: 'refused', reason, error } (another association;
// nothing applied), { verdict: 'invalid' } (a valid response with an invalid
// body; the remembered answer is flagged) or { verdict: 'transport' }. It is
// not called at all when another installation was chosen meanwhile. Without
// a usable remembered answer the live path below runs as usual and
// onRevalidated is never called.
// Each discovery is numbered: an older one that settles late writes nothing,
// so it can neither erase nor replace what a newer one remembered.
let discoveries = 0

// The media origin of a live answer of the installation still chosen is
// applied when it is newer than the last one applied, even if a newer
// discovery has started or ended in a transport failure meanwhile: a live
// answer without `media` is not lost to a later failure, and an older answer
// never undoes a newer one. An answer of another installation is never
// applied.
let appliedLive = 0
function applyMedia (seq, origin, value) {
  if (seq <= appliedLive || installationOrigin() !== origin) return
  appliedLive = seq
  setMediaOrigin(allowedMedia(origin, value))
}

export async function discoverConfig (options = {}) {
  const origin = installationOrigin()
  if (origin === null) return null
  const seq = ++discoveries
  const current = () => seq === discoveries && installationOrigin() === origin
  const pin = pinOf(origin)
  const { onStatus, onLine, preferRemembered = false, onRevalidated } = options || {}
  const report = (status) => {
    if (typeof onStatus !== 'function') return
    try { onStatus(status) } catch {}
  }
  const fromMemory = async () => {
    const remembered = await loadDiscovered(origin, pin)
    report({ source: remembered ? 'remembered' : 'none' })
    return remembered
  }
  if (onLine === false) return fromMemory()
  // A flagged record is not usable but still names the association to keep.
  let known = null
  if (preferRemembered === true) {
    const record = await readDiscovered()
    // Another installation was chosen during the read: not its answer.
    if (installationOrigin() !== origin) return null
    known = storedAssociation(record, { origin })
    const remembered = usableConfig(record, origin, pin)
    if (remembered !== null) {
      report({ source: 'remembered' })
      revalidate(seq, origin, pin, onRevalidated, current, remembered.association)
      return remembered
    }
  }
  const outcome = await liveOutcome(origin)
  // Another installation was chosen meanwhile: this answer is not its own.
  if (installationOrigin() !== origin) return null
  if (outcome.verdict === 'live') {
    const record = await readDiscovered()
    if (installationOrigin() !== origin) return null
    const unreadable = record === UNREADABLE
    // A record removed or rewritten during the fetch still had `known`.
    const stored = storedAssociation(record, { origin }) ?? known
    // The unreadable record may hold the association this answer would
    // replace: with no pin to decide, the answer is not taken as a first
    // contact.
    if (unreadable && stored === null && pin === null) return fromMemory()
    // Checked before applyMedia: a refused answer's media is not used either.
    const refusal = refusalOf(outcome.config.association, { pin, stored })
    if (refusal !== null) {
      report({ source: 'refused', reason: refusal.reason, error: refusal.error })
      return usableConfig(record, origin, pin)
    }
    applyMedia(seq, origin, outcome.config.media)
    report({ source: 'live', persisted: await rememberDiscovered(origin, outcome.config, current) })
    return outcome.config
  }
  if (outcome.verdict === 'transport') return fromMemory()
  applyMedia(seq, origin, null)
  await flagInvalid(origin, current)
  report({ source: 'invalid' })
  return null
}

async function liveOutcome (origin) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 8000)
  try {
    return hostedOutcome(await fetchDiscovery(origin, abort.signal), { installation: origin })
  } catch {
    return { verdict: 'transport' }
  } finally {
    clearTimeout(timer)
  }
}

// The detached live fetch of a preferRemembered start (see discoverConfig).
// An accepted answer can only carry the remembered association (pinned or
// stored) and the seeder derives from the origin, so it is always 'same'.
// known is the association the fast path returned: a re-read that yields no
// association (UNREADABLE included) must not let an unpinned origin take
// another key as a first contact. Nothing is written then, since a write
// after a failed read would drop the saved origin.
async function revalidate (seq, origin, pin, onRevalidated, current, known) {
  let result
  try {
    const outcome = await liveOutcome(origin)
    let refusal = null
    let readFailed = false
    if (outcome.verdict === 'live') {
      let stored = storedAssociation(await readDiscovered(), { origin })
      if (stored === null) {
        readFailed = true
        stored = typeof known === 'string' ? known : null
      }
      refusal = refusalOf(outcome.config.association, { pin, stored })
      if (refusal === null) applyMedia(seq, origin, outcome.config.media)
    } else if (outcome.verdict !== 'transport') {
      applyMedia(seq, origin, null)
    }
    if (!current()) return
    if (refusal !== null) {
      result = { verdict: 'refused', reason: refusal.reason, error: refusal.error }
    } else if (outcome.verdict === 'live') {
      if (!readFailed) await rememberDiscovered(origin, outcome.config, current)
      result = { verdict: 'same' }
    } else if (outcome.verdict === 'transport') {
      result = { verdict: 'transport' }
    } else {
      await flagInvalid(origin, current)
      result = { verdict: 'invalid' }
    }
  } catch {
    result = { verdict: 'transport' }
  }
  if (!current() || typeof onRevalidated !== 'function') return
  try { onRevalidated(result) } catch {}
}

// As configStore.web.js fetchDiscovery: the headers classify first and only a
// 2xx JSON body is read. React Native's fetch has no readable body stream and
// res.text() buffers the whole body, so only a canonical Content-Length within
// the cap is read; a missing, non-canonical or larger one is refused unread
// (the installation's Caddy always sends Content-Length for this static
// file). The text that is read is measured again by hostedOutcome.
function declaredWithin (length) {
  return typeof length === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(length) && Number(length) <= MAX_DISCOVERY_BYTES
}

async function fetchDiscovery (installation, signal) {
  const url = installation + '/varanda.json'
  let res
  try {
    // No cache option: React Native's fetch (whatwg-fetch) turns 'no-store' and
    // 'no-cache' into a ?_=<time> query, and redirectedAway refuses an answer
    // whose URL carries a query.
    res = await fetch(url, { credentials: 'omit', redirect: 'error', signal })
  } catch {
    return { kind: 'threw' }
  }
  const { status } = res
  let redirected = true
  try { redirected = redirectedAway({ redirected: res.redirected, url: res.url }, { installation }) } catch {}
  let contentType = ''
  let length = null
  try {
    contentType = res.headers.get('content-type') || ''
    length = res.headers.get('content-length')
  } catch {}
  const result = { kind: 'response', status, contentType, text: '', redirected }
  if (redirected === true || status === 408 || status === 429 || (status >= 500 && status <= 599)) return result
  if (!(status >= 200 && status <= 299) || !/application\/json/i.test(contentType)) return result
  if (!declaredWithin(length)) return { ...result, oversized: true }
  try {
    return { ...result, text: await res.text() }
  } catch {
    return { kind: 'threw' }
  }
}

// Drops the saved manual (core) configuration: the installation applies again.
export async function clearConfig () {
  removeQuietly(file())
}

// A web-only notion (a page served by the installation): on native the
// connected configuration's kind ('hosted') says it instead.
export const hostedPage = false

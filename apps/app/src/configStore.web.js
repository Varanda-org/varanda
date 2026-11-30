/* global localStorage, location, fetch, AbortController, TextDecoder */

// Web. With varanda-serve the node configuration is varanda-serve's: nothing
// is stored here. With the node in the browser, the configuration the person
// typed in Conectar (the association key and the seeder address, neither a
// secret) is kept in localStorage. The member's key is derived from the
// passkey and lives only in the node's memory: never here, never stored.
// On a hosted installation the association of the last valid /varanda.json is
// also remembered (apart, bound to this origin, not a secret) and used only
// when the installation does not answer or answers with an association this
// page refuses, so the installed app starts offline. Once remembered, it is
// never replaced by a later answer with another association (see
// associationPin).

import { hostedConfigOf, isHostedPage, reviveWeb } from './config'
import { webMode } from './client/mode'
import { setMediaOrigin } from './installation'
import { discoveryOutcome, rememberedHostedConfig, MAX_DISCOVERY_BYTES } from './discovery'
import { allowedMedia, pinnedAssociation, refusalOf, storedAssociation, usableStored } from './associationPin'

const KEY = 'varanda-web-config'

export async function loadConfig () {
  if (webMode !== 'browser') return null
  try {
    const text = localStorage.getItem(KEY)
    return text === null ? null : reviveWeb(JSON.parse(text))
  } catch {
    return null
  }
}

export async function saveConfig (config) {
  if (webMode !== 'browser') return
  localStorage.setItem(KEY, JSON.stringify(config))
}

export const canConfigure = webMode === 'browser'

// The cold-start preview that reads this (App.js) never runs on the web
// (previewCapable is false here): nothing is
// remembered for it here.
export async function rememberedConfig () {
  return null
}

export async function clearConfig () {
  if (webMode !== 'browser') return
  try { localStorage.removeItem(KEY) } catch {}
}

// True on a hosted installation (https, not loopback): see isHostedPage.
export const hostedPage = (() => {
  try {
    return isHostedPage({ mode: webMode, protocol: location.protocol, hostname: location.hostname })
  } catch {
    return false
  }
})()

const DISCOVERED_KEY = 'varanda-web-discovered'

const validate = (json) => hostedConfigOf(json, { host: location.host, secure: location.protocol === 'https:' })

// The association of the last valid /varanda.json, bound to this origin. It is
// not a secret. Stored apart from KEY (the manual configuration), never
// trusted for the seeder address.
function rememberDiscovered (origin, config) {
  try {
    localStorage.setItem(DISCOVERED_KEY, JSON.stringify({ v: 1, origin, association: config.association }))
    return true
  } catch {
    return false
  }
}

// A stored value whose read throws: fail closed. Read as nothing stored, it
// would let an unpinned origin take any association as a first contact. On
// such an origin, storage that keeps throwing (blocked) keeps the live answer
// unused. A value that does not parse counts as absent: nothing in it can be
// kept, and the next write repairs it.
const UNREADABLE = Object.freeze({ unreadable: true })

// -> the parsed record, null when none is stored or it does not parse, or
// UNREADABLE (which storedAssociation and usableStored treat as no
// association and not usable).
function readDiscovered () {
  let text
  try {
    text = localStorage.getItem(DISCOVERED_KEY)
  } catch {
    return UNREADABLE
  }
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function loadDiscovered (origin, pin, record = readDiscovered()) {
  if (!usableStored(record, { origin, pin })) return null
  try {
    return rememberedHostedConfig(record, { origin }, validate)
  } catch {
    return null
  }
}

// An invalid answer keeps the association it cannot replace: deleting it would
// let a second answer with another key pass as a first contact.
function flagDiscoveredInvalid (origin) {
  const association = storedAssociation(readDiscovered(), { origin })
  if (association === null) return
  try {
    localStorage.setItem(DISCOVERED_KEY, JSON.stringify({ v: 1, origin, association, invalid: true }))
  } catch {}
}

function refusalOfLive (config, origin, pin, stored) {
  return refusalOf(config.association, { pin, stored })
}

// The configuration of the installation that served this page: the same
// origin's /varanda.json ({ v: 1, association }). null on any failure, never
// throws. The SPA fallback and Expo's dev server answer index.html
// (text/html), which is refused by the content type. A live answer is
// remembered; the remembered association is used only when the installation
// does not answer (offline, network error, 408/429/5xx, redirect) or its
// answer is refused. A live answer whose association differs from this
// origin's pin, or, without a pin, from the remembered one, is refused: none
// of it is used (media included) and nothing is written. An answer that is not
// a valid configuration flags the remembered record invalid (no longer used,
// still blocking another association) and is never concealed by a stale one.
// A stored value that cannot be read counts as holding an association: on an
// unpinned origin with none known from this call's earlier read, a live
// answer is then not used and the remembered path reports instead.
// options: { onStatus, onLine, preferRemembered, onRevalidated };
// onStatus({ source, persisted?, reason?, error? }) is called at most once,
// source: 'live' | 'remembered' | 'none' | 'invalid' | 'refused' (with the
// refusal's reason and error; the usable remembered config, else null, is
// returned).
//
// preferRemembered (a returning member's start): when this origin has a
// usable remembered answer and onLine is not false, it is returned at once
// (status 'remembered') so the node starts without waiting up to 8 s for the
// installation; the live fetch then runs detached and, when it settles,
// onRevalidated is called exactly once with { verdict: 'same' } (accepted and
// remembered), { verdict: 'refused', reason, error } (nothing of it used),
// { verdict: 'invalid' } (a valid response with an invalid body; the
// remembered record is flagged invalid) or { verdict: 'transport' } (the
// remembered answer is kept). It is not called when a newer discovery started
// meanwhile. Without a usable remembered answer the live path runs as usual
// and onRevalidated is never called. The remembered record is only that of
// this origin (usableStored), and its association is revalidated.
// Each discovery is numbered: an older one that settles late writes nothing,
// so it can neither erase nor replace what a newer one remembered.
let discoveries = 0

// The media origin is the one thing a stale answer may still settle: every
// live answer (a media origin or its absence) is applied when it is newer than
// the last one applied, even if a newer discovery has started or ended in a
// transport failure meanwhile, so a live answer without `media` is not lost to
// a later failure and an older answer never undoes a newer one.
let appliedLive = 0
function applyMedia (seq, origin, value) {
  if (seq <= appliedLive) return
  appliedLive = seq
  setMediaOrigin(allowedMedia(origin, value))
}

export async function discoverConfig (options = {}) {
  if (webMode !== 'browser') return null
  const seq = ++discoveries
  const current = () => seq === discoveries
  const { onStatus, onLine, preferRemembered = false, onRevalidated } = options || {}
  const origin = location.origin
  const pin = pinnedAssociation(origin, {
    installation: process.env.EXPO_PUBLIC_VARANDA_INSTALLATION,
    association: process.env.EXPO_PUBLIC_VARANDA_ASSOCIATION
  })
  const report = (status) => {
    if (typeof onStatus !== 'function') return
    try { onStatus(status) } catch {}
  }
  const fromMemory = () => {
    const remembered = loadDiscovered(origin, pin)
    report({ source: remembered ? 'remembered' : 'none' })
    return remembered
  }
  if (onLine === false) return fromMemory()
  // A flagged record is not usable but still names the association to keep.
  let known = null
  if (preferRemembered === true) {
    const record = readDiscovered()
    known = storedAssociation(record, { origin })
    const remembered = loadDiscovered(origin, pin, record)
    if (remembered !== null) {
      report({ source: 'remembered' })
      revalidate(seq, origin, pin, onRevalidated, current, remembered.association)
      return remembered
    }
  }
  const outcome = await liveOutcome()
  if (outcome.verdict === 'live') {
    const record = readDiscovered()
    const unreadable = record === UNREADABLE
    // A record removed or rewritten during the fetch still had `known`.
    const stored = storedAssociation(record, { origin }) ?? known
    // The unreadable record may hold the association this answer would
    // replace: with no pin to decide, the answer is not taken as a first
    // contact.
    if (unreadable && stored === null && pin === null) return fromMemory()
    const refusal = refusalOfLive(outcome.config, origin, pin, stored)
    if (refusal !== null) {
      const remembered = loadDiscovered(origin, pin, record)
      report({ source: 'refused', reason: refusal.reason, error: refusal.error })
      return remembered
    }
    applyMedia(seq, origin, outcome.config.media)
    report({ source: 'live', persisted: current() ? rememberDiscovered(origin, outcome.config) : false })
    return outcome.config
  }
  if (outcome.verdict === 'transport') return fromMemory()
  applyMedia(seq, origin, null)
  if (current()) flagDiscoveredInvalid(origin)
  report({ source: 'invalid' })
  return null
}

async function liveOutcome () {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 8000)
  try {
    return discoveryOutcome(await fetchDiscovery(abort.signal), validate)
  } catch {
    return { verdict: 'transport' }
  } finally {
    clearTimeout(timer)
  }
}

// The detached live fetch of a preferRemembered start (see discoverConfig).
// known is the association the fast path returned: a re-read that yields no
// association (UNREADABLE included) must not let an unpinned origin take
// another key as a first contact. Nothing is written after such a read.
async function revalidate (seq, origin, pin, onRevalidated, current, known) {
  let result
  try {
    const outcome = await liveOutcome()
    let stored = storedAssociation(readDiscovered(), { origin })
    const readFailed = stored === null
    if (readFailed) stored = typeof known === 'string' ? known : null
    const refusal = outcome.verdict === 'live' ? refusalOfLive(outcome.config, origin, pin, stored) : null
    if (outcome.verdict === 'live') {
      if (refusal === null) applyMedia(seq, origin, outcome.config.media)
    } else if (outcome.verdict !== 'transport') {
      applyMedia(seq, origin, null)
    }
    if (!current()) return
    if (refusal !== null) {
      result = { verdict: 'refused', reason: refusal.reason, error: refusal.error }
    } else if (outcome.verdict === 'live') {
      if (!readFailed) rememberDiscovered(origin, outcome.config)
      result = { verdict: 'same' }
    } else if (outcome.verdict === 'transport') {
      result = { verdict: 'transport' }
    } else {
      flagDiscoveredInvalid(origin)
      result = { verdict: 'invalid' }
    }
  } catch {
    result = { verdict: 'transport' }
  }
  if (!current() || typeof onRevalidated !== 'function') return
  try { onRevalidated(result) } catch {}
}

// Classifies from the headers before reading any body: a transport status
// (408, 429, 5xx) or a redirect is returned unread; any other non-2xx or a
// content type that is not JSON has its body cancelled unread (it is an
// answer, and an invalid one, even if its body would never arrive). Only a
// 2xx JSON body is read, bounded by MAX_DISCOVERY_BYTES, inside the caller's
// abort window. A failed fetch, or a failed read of that body (abort,
// network), is { kind: 'threw' }: the installation did not answer in full.
async function fetchDiscovery (signal) {
  let res
  try {
    res = await fetch('/varanda.json', { cache: 'no-store', credentials: 'omit', redirect: 'error', signal })
  } catch {
    return { kind: 'threw' }
  }
  const { status, redirected } = res
  let contentType = ''
  try { contentType = res.headers.get('content-type') || '' } catch {}
  const result = { kind: 'response', status, contentType, text: '', redirected }
  if (redirected === true || status === 408 || status === 429 || (status >= 500 && status <= 599)) return result
  if (!(status >= 200 && status <= 299) || !/application\/json/i.test(contentType)) {
    try { if (res.body) res.body.cancel().catch(() => {}) } catch {}
    return result
  }
  try {
    return { ...result, ...(await readBounded(res)) }
  } catch {
    return { kind: 'threw' }
  }
}

// -> { text } | { oversized: true } | { invalidText: true }; throws when the
// read fails. Without a readable body (old engines) it falls back to
// res.text(), whose size discoveryOutcome still checks.
async function readBounded (res) {
  if (!res.body || typeof res.body.getReader !== 'function') return { text: await res.text() }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_DISCOVERY_BYTES) {
      try { reader.cancel().catch(() => {}) } catch {}
      return { oversized: true }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  } catch {
    return { invalidText: true }
  }
}

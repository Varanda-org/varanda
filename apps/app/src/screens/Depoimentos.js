// Depoimentos (docs/rpc.md 5.100): a profile's approved depoimentos, pushed
// above the tabs (App.js stack entry { screen: 'depoimentos', key: owner }).
// For the own key the screen also lists the ones waiting for approval
// (testimonial.pending), each with 'Mostrar no perfil' (testimonial.show)
// 'Guardar só para mim' and 'Recusar' (testimonial.decide, synced across the
// member's devices; the kept ones list under 'Guardados'), and 'Enviados',
// the own live testimonial blocks (sentRows) with 'Retirar'
// (testimonial.delete of that block).
//
// The shown rows come from the seeder index (pointers only) and are read
// with diary.peek: the node verifies every show against the live writer
// block and leaves failed ones out, and rowsFrom keeps only a show whose
// writer block is live and addressed to the owner. Everything here runs only
// on a hosted node (node.hosted === true): the core node has no diary.peek.
// No mutating request is ever resent automatically: after a failure (or an
// uncertain outcome) the state is read again and the person decides.
//
// The own shown list ('depoimentos' of the 'listas' snapshot, scope '') opens
// from its stored copy while the live read answers: the rows paint through
// cachedRowsShown (nothing before block.list is 'ok'), offer no 'Remover do
// perfil' until the node answered, and the live answer replaces them. Only a
// complete live read is saved. Pending, kept and sent ones are never stored.
// Another member's depoimentos are never read from or written to the copy.
//
// Also exported for Membro and Diario: the profile's Depoimentos tab
// (useTestimonialTab), the hook that loads it, the write sheet and the
// confirmation sheet.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { LOG_LIMIT_MAX, PEEK_SEQS_MAX, displayText } from '@varanda/rpc'
import { useNode } from '../node'
import { useBlocks } from '../blocksProvider'
import { cachedRowsShown } from '../cachedRows'
import { cacheGeneration } from '../localCaches'
import { buildScreenSnapshot } from '../screenSnapshot'
import { loadScreenSnapshot, saveScreenSnapshot } from '../screenSnapshotStore'
import { useNames } from '../names'
import { fetchTestimonials } from '../indexClient'
import { applyDecisions, keptRows, settleOverrides, pendingIncomplete, pendingRows, rowsFrom, sentMeta, sentRows } from '../testimonials'
import { migrateHidden } from '../testimonialHide'
import { clearTestimonialHidden, loadTestimonialHidden } from '../testimonialHideStore'
import { relativeTime } from '../format'
import { diaryPeekSlots } from '../engagement'
import { whoOf } from '../who'
import { refusalOf } from '../wordCheck'
import { ConfirmStack, ErrorText, Label, Soft, UNCERTAIN, errorText, useBottomPad, useVisibleNow } from '../ui'
import { Icon } from '../ui/Icon'
import { MoreButton } from '../ui/MoreButton'
import { Pill } from '../ui/Pill'
import { RefreshableList } from '../ui/RefreshableList'
import { Sheet, TEXT_CAP } from '../ui/Sheet'
import { EmptyState, ErrorState, Skeleton } from '../ui/States'
import { TestimonialRow } from '../ui/TestimonialRow'
import { TopBar } from '../ui/TopBar'
import { type } from '../ui/theme'
import { useStyles, useTheme } from '../ui/ThemeProvider'
import { KeyboardForm } from './Perfil'
import { useActing } from './Conversa'
import { bindingKeyOf, memberSnapshotBinding, sameSnapshotBinding } from './Comunidades'

export const TESTIMONIAL_TEXT_MAX = 400
// The field's maxLength counts UTF-16 units on the web: 400 code points take
// up to 800 of them (emoji). The counter and Enviar enforce the real limit.
export const TESTIMONIAL_FIELD_MAX = 2 * TESTIMONIAL_TEXT_MAX
export const APPROVAL_NOTE = 'Só aparece no perfil se a pessoa escolher mostrar. Você vê só que foi enviado.'
// Own log pages read for 'Enviados' (LOG_LIMIT_MAX blocks each) per read:
// the first load and each 'Ver mais'.
const SENT_PAGES = 8
// Retries of the scroll to a section whose title was not laid out yet.
const SECTION_TRIES = 5
const SECTION_RETRY_MS = 50
// Show pointers the seeder index carries per owner (docs/rpc.md 5.100).
const SHOWN_POINTERS_MAX = 64
// Wait after a complete live read before the copy is written, and how many
// shown rows it keeps.
const SAVE_DELAY_MS = 2000
const SAVE_ROWS_MAX = 30
// The own tab's way into the screen, where the sent ones are managed.
export const SENT_LABEL = 'Enviados'
// The profile tab, shown only on a hosted node (node.hosted === true).
export const TESTIMONIALS_TAB = { id: 'depoimentos', label: 'Depoimentos' }
export const EMPTY_TITLE = 'Nenhum depoimento ainda'
export const WRITE_HINT = 'Toque em ⋯ no perfil para escrever um depoimento.'
// Sheet titles stay short and fixed (a name would be cut on a phone); the
// person's name goes in the body.
export const WRITE_TITLE = 'Escrever depoimento'
export const RETRACT_TITLE = 'Retirar depoimento?'
export const REMOVE_TITLE = 'Remover do perfil?'
export const DECLINE_TITLE = 'Recusar depoimento?'
export const KEPT_NOTE = 'Só você vê. Quem escreveu não fica sabendo.'
// The write sheet's counter turns to the warning colour from here.
export const COUNTER_WARN = 380
const UNAVAILABLE = 'Depoimentos indisponíveis agora.'
// A short or empty list while the seeder was still indexing, or the pending
// read skipped a writer: never presented as everything.
export const INCOMPLETE_NOTE = 'Alguns depoimentos podem faltar.'
// A write that may have gone out: the sheet closes and the profile stops
// offering 'Escrever depoimento' for this visit, so a second tap cannot
// publish a duplicate (testimonial.write does not deduplicate).
export const WRITE_UNCERTAIN = 'Não sabemos se o depoimento foi enviado. Confira em Enviados, no seu Diário.'

const HEX64 = /^[0-9a-f]{64}$/
// The legacy hide list moves to node decisions once per app session.
let migrationStarted = false

// A failure text for a mutating request: an uncertain one may have been
// applied, so it says to check before trying again.
export function failureText (err) {
  return err && err.uncertain === true ? UNCERTAIN : errorText(err)
}

// The seeder index's own word that it may be short (docs/rpc.md 5.100).
export function indexIncomplete (index) {
  return !!index && (index.indexing === true || index.complete === false)
}

// The tab's footer: the hosted-only note, an incomplete note with its retry
// (never 'Fim' or the empty state while the index is short), the end of a
// list, a failure, the skeleton or the empty state. Saved rows are at most
// the first 30: never 'Fim' under them, a retry if the live read failed.
export function tabFooterKind ({ enabled, rowCount, failed, phase, incomplete, seeded }) {
  if (!enabled) return 'off'
  if (seeded === true && rowCount > 0) return failed || phase === 'error' ? 'error' : 'loading'
  if (phase === 'ready' && incomplete === true && !failed) return 'incomplete'
  if (rowCount > 0) return 'end'
  if (failed || phase === 'error') return 'error'
  if (phase !== 'ready') return 'loading'
  return 'empty'
}

export function pendingLabel (n) {
  return 'Depoimentos para aprovar (' + n + ')'
}

export function keptLabel (n) {
  return 'Depoimentos guardados (' + n + ')'
}

// Code points, as the node counts the 400 limit (not UTF-16 units).
export function textLength (text) {
  return typeof text === 'string' ? [...text].length : 0
}

// The write box: five 22 pt lines to start (as Field lines={5}), and it
// scrolls inside itself past about six.
export const WRITE_MIN_HEIGHT = 5 * 22 + 20
export const WRITE_MAX_HEIGHT = 6 * 22 + 20

export function counterLabel (n) {
  return n + '/' + TESTIMONIAL_TEXT_MAX
}

const named = (name) => typeof name === 'string' && name.length > 0

// The write field's label names the person.
export function writeLabel (name) {
  return named(name) ? 'Para ' + name : 'Depoimento'
}

export const RETRACT_BODY = 'O depoimento deixa de valer e some do perfil da pessoa, se estiver lá.'

export function retractBody (name) {
  return named(name) ? 'O depoimento para ' + name + ' deixa de valer e some do perfil da pessoa, se estiver lá.' : RETRACT_BODY
}

export function declineBody (name) {
  const who = named(name) ? 'de ' + name : ''
  return 'O depoimento ' + who + (who ? ' ' : '') + 'some da sua lista em todos os seus aparelhos. Quem escreveu não fica sabendo.'
}

export function removeBody (name) {
  return named(name) ? 'O depoimento de ' + name + ' deixa de aparecer no seu perfil.' : 'O depoimento deixa de aparecer no seu perfil.'
}

// The empty tab's line: only on someone else's profile, and only when the
// viewer can write one there.
export function emptyBody ({ own, canWrite }) {
  return !own && canWrite === true ? WRITE_HINT : undefined
}

// The tab's rows, in order: on the own profile the pinned approval row
// (N > 0) and 'Enviados'; a failed read that kept rows on screen, with its
// retry; then every shown depoimento, newest first (rowsFrom's order).
export function tabItems ({ rows, pendingCount = 0, keptCount = 0, sentCount = 0, sentFailed = false, own, failed = false, error = null, pendingError = null, canOpen = false }) {
  const items = []
  if (own && pendingCount > 0 && canOpen) items.push({ kind: 'link', key: 'l:pending', label: pendingLabel(pendingCount), icon: 'mensagem' })
  if (own && keptCount > 0 && canOpen) items.push({ kind: 'link', key: 'l:kept', label: keptLabel(keptCount), icon: 'olho' })
  // Only when something was sent, or the read failed (the screen says why
  // and retries); the tap opens the screen at that section.
  if (own && (sentCount > 0 || sentFailed) && canOpen) items.push({ kind: 'link', key: 'l:sent', label: SENT_LABEL, icon: 'encaminhar', section: 'sent' })
  // Without the messages key the approval read fails: say so, with a retry.
  if (own && typeof pendingError === 'string' && pendingError.length > 0) items.push({ kind: 'retry', key: 'e:pending', text: pendingError })
  const list = Array.isArray(rows) ? rows : []
  if (failed && list.length > 0) items.push({ kind: 'retry', key: 'e:shown', text: error })
  for (const row of list) items.push({ kind: 'row', key: 's:' + row.ref, row })
  return items
}

// The list index of a section's title, for the scroll the stack entry's
// `section` param asks for, or -1.
export function sectionIndex (items, section) {
  if (section !== 'sent' || !Array.isArray(items)) return -1
  return items.findIndex((i) => i && i.key === 't:sent')
}

// The own live block among the index pointers, as the ref to delete, or
// null. A hint from an untrusted seeder: every retract passes `about` (the
// person the depoimento is to), so the node refuses a ref to any other own
// block (a show, or a depoimento to someone else).
export function ownBlockRef (index, ownKey) {
  if (!index || typeof ownKey !== 'string' || !HEX64.test(ownKey)) return null
  // A duplicated depoimento leaves several own blocks: the newest one is the
  // live one, so a hostile seeder listing an older block first cannot make
  // 'Retirar' target it.
  let best = -1
  for (const [list, field] of [[index.shown, 'wseq'], [index.pending, 'seq']]) {
    if (!Array.isArray(list)) continue
    for (const r of list) {
      if (r && r.from === ownKey && Number.isSafeInteger(r[field]) && r[field] > best) best = r[field]
    }
  }
  return best < 0 ? null : ownKey + ':' + best
}

// Profile sections reload after a show, a removal or a write elsewhere.
const listeners = new Set()
export function testimonialsChanged () {
  for (const fn of [...listeners]) {
    try { fn() } catch {}
  }
}
function useChanged () {
  const [n, setN] = useState(0)
  useEffect(() => {
    const fn = () => setN((x) => x + 1)
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }, [])
  return n
}

// The node answers 'ocupado' beyond its peek limit (docs/rpc.md 5.27), so
// every peek of this module (and testimonial.pending, which peeks inside the
// node) goes through the app-wide diaryPeekSlots, one at a time, as Conversa
// and A Rua do.
// One diary.peek caps the seqs at PEEK_SEQS_MAX (docs/rpc.md 5.27): read
// them in serial chunks and merge the entries, `invalid` and `unverified`
// into the first answer (which carries the profile and username hints). A
// failed chunk throws.
const seqList = (v) => Array.isArray(v) ? v.filter((x) => Number.isSafeInteger(x) && x >= 1) : []
export function mergePeek (merged, page) {
  const entries = page && Array.isArray(page.entries) ? page.entries : []
  const invalid = seqList(page && page.invalid)
  const unverified = seqList(page && page.unverified)
  if (merged === null) return { ...page, entries: entries.slice(), invalid, unverified }
  return { ...merged, entries: merged.entries.concat(entries), invalid: merged.invalid.concat(invalid), unverified: merged.unverified.concat(unverified) }
}

async function peekAll (request, author, seqs) {
  const sorted = [...new Set(seqs)].sort((a, b) => a - b)
  let merged = null
  for (let i = 0; i < sorted.length; i += PEEK_SEQS_MAX) {
    const page = await diaryPeekSlots.run(() => request('diary.peek', { author, seqs: sorted.slice(i, i + PEEK_SEQS_MAX) }))
    merged = mergePeek(merged, page)
  }
  return merged
}

// A show whose writer's diary could not be read is `unverified` (docs/rpc.md
// 5.27): the list is not everything, never "no depoimento".
export function shownIncomplete (indexIncomplete, peek) {
  return indexIncomplete === true || (!!peek && Array.isArray(peek.unverified) && peek.unverified.length > 0)
}

// Two readers, each peek through diaryPeekSlots (one at a time), so the app
// stays within the node's limit (docs/rpc.md 5.27 answers 'ocupado' beyond); testimonial.pending
// waits for the shown reads. A failed writer read is never 'no testimonial': the
// queue stops, the reads in flight end and the first failure is thrown, so
// the tab shows the error with 'Tentar de novo'.
async function peekWriters (request, byWriter) {
  const out = new Map()
  const queue = [...byWriter]
  let failure = null
  const worker = async () => {
    while (queue.length > 0 && failure === null) {
      const [from, set] = queue.shift()
      try {
        out.set(from, await peekAll(request, from, [...set]))
      } catch (err) {
        if (failure === null) failure = err || new Error(UNAVAILABLE)
      }
    }
  }
  await Promise.all([worker(), worker()])
  if (failure !== null) throw failure
  return out
}

async function readShown (request, owner) {
  const res = await fetchTestimonials(owner)
  if (!res.ok) throw new Error(UNAVAILABLE)
  const index = res.value
  const incomplete = indexIncomplete(index)
  const shown = index.shown.slice().sort((a, b) => b.seq - a.seq).slice(0, SHOWN_POINTERS_MAX)
  if (shown.length === 0) return { index, rows: [], incomplete }
  const peek = await peekAll(request, owner, shown.map((s) => s.seq))
  const byWriter = new Map()
  for (const e of Array.isArray(peek && peek.entries) ? peek.entries : []) {
    const r = e && e.record
    if (!r || r.type !== 'testimonial-show' || typeof r.from !== 'string' || !HEX64.test(r.from) || r.from === owner) continue
    if (!Number.isSafeInteger(r.seq) || r.seq < 1) continue
    if (!byWriter.has(r.from)) byWriter.set(r.from, new Set())
    byWriter.get(r.from).add(r.seq)
  }
  const writers = await peekWriters(request, byWriter)
  return { index, rows: rowsFrom(peek, owner, writers), incomplete: shownIncomplete(incomplete, peek) }
}

// Up to SENT_PAGES own log pages from `start` (undefined: the newest).
// `before` is the cursor for 'Ver mais' while more of the log remains,
// null once it ended. `until(pages)` true stops early: the profile only
// asks whether anything was sent.
async function readSentPages (request, start, until = null) {
  const pages = []
  let before = start
  for (let i = 0; i < SENT_PAGES; i++) {
    const page = await request('log.read', before === undefined ? { limit: LOG_LIMIT_MAX } : { limit: LOG_LIMIT_MAX, before })
    pages.push(page)
    const seqs = [...(page.entries || []).map((e) => e.seq), ...(page.invalid || []).map((e) => e.seq)]
    if (!(page.entriesTruncated > 0) || seqs.length === 0) return { pages, before: null }
    before = Math.min(...seqs)
    if (until !== null && until(pages)) break
  }
  return { pages, before }
}

// The data behind the profile tab or the screen. `withPending` (own key)
// also reads testimonial.pending (the legacy device hide list is read only
// once, for the migration into node decisions); `withSent` the own
// sent blocks, and with `sentProbe` only until one is found (the profile's
// 'Enviados' row shows only when something was sent). Nothing runs unless
// the node is hosted.
export function useTestimonials (owner, { ownKey = null, withPending = false, withSent = false, sentProbe = false, tick = 0, active = true } = {}) {
  const node = useNode()
  const { request } = node
  // A ref: the names context changes whenever a profile resolves, and the
  // loads must not run again (and reset 'Ver mais') when one does.
  const names = useNames()
  const namesRef = useRef(names)
  namesRef.current = names
  const hosted = node.hosted === true
  const online = node.online !== false
  const changed = useChanged()
  const acting = useActing()
  const blocks = useBlocks()
  // The stored copy is only for the member's own list.
  const ownList = typeof ownKey === 'string' && owner === ownKey
  const binding = ownList ? memberSnapshotBinding({ node, acting, pageKey: acting.kind === 'page' ? acting.key : null }) : null
  const bindingOk = binding !== null && binding.owner === owner
  const [state, setState] = useState(() => {
    const base = { phase: 'idle', rows: [], index: null, error: null }
    if (!hosted || !bindingOk) return base
    const snapshot = loadScreenSnapshot('listas', binding)
    const entry = snapshot === null ? null : snapshot.body.lists.depoimentos
    if (!entry || entry.scope !== '' || !Array.isArray(entry.rows) || entry.rows.length === 0) return base
    return { phase: 'ready', rows: entry.rows, index: null, error: null, seeded: true, seedBinding: binding }
  })
  const bindingRef = useRef(null)
  bindingRef.current = bindingOk ? binding : null
  const blocksRef = useRef(blocks)
  blocksRef.current = blocks
  const saveRef = useRef(null)
  const cancelSave = useCallback(() => {
    const armed = saveRef.current
    saveRef.current = null
    if (armed !== null && armed.timer !== null) clearTimeout(armed.timer)
  }, [])
  // The write checks the purge generation and the identity read before the
  // request; a refused save is not retried.
  const flushSave = useCallback(() => {
    const armed = saveRef.current
    if (armed === null) return
    saveRef.current = null
    const b = blocksRef.current
    // Fail closed: a block list not loaded yet cannot filter the rows.
    if (b.loadState !== 'ok' || cacheGeneration() !== armed.gen || !sameSnapshotBinding(armed.binding, bindingRef.current)) return
    const stored = loadScreenSnapshot('listas', armed.binding)
    const rows = armed.rows.filter((r) => !b.keys.has(r.from)).slice(0, SAVE_ROWS_MAX)
    const snapshot = buildScreenSnapshot('listas', { ...armed.binding, previous: stored === null ? null : stored.body, name: 'depoimentos', scope: '', rows, blocked: b.keys })
    if (snapshot !== null) saveScreenSnapshot('listas', snapshot, armed.gen)
  }, [])
  const armSave = useCallback((gen, b, rows) => {
    if (b === null || cacheGeneration() !== gen) return
    cancelSave()
    const armed = { gen, binding: b, rows, timer: null }
    armed.timer = setTimeout(() => {
      armed.timer = null
      if (saveRef.current === armed) flushSave()
    }, SAVE_DELAY_MS)
    saveRef.current = armed
  }, [cancelSave, flushSave])
  const bindingKey = bindingKeyOf(bindingRef.current)
  const shownRows = useMemo(() => {
    if (state.seeded !== true) return state.rows
    const b = bindingRef.current
    if (b === null || !sameSnapshotBinding(state.seedBinding, b)) return []
    return cachedRowsShown(state.rows, { loadState: blocks.loadState, blocked: blocks.keys, owner: b.owner, authorsOf: (r) => [r.from] })
  }, [state, blocks.loadState, blocks.keys, bindingKey])
  const [pending, setPending] = useState({ rows: [], error: null, loaded: false })
  const [overrides, setOverrides] = useState(() => new Map())
  const [decideError, setDecideError] = useState(null)
  const [sent, setSent] = useState({ rows: [], error: null, loaded: false, more: false, loadingMore: false })
  // Every own log page read so far (a delete on a newer page hides a block
  // on an older one) and the cursor of the next 'Ver mais'.
  const sentLogRef = useRef({ pages: [], before: null })
  const runRef = useRef(0)
  const enabled = hosted && online && active && typeof owner === 'string' && HEX64.test(owner)

  const load = useCallback(async () => {
    if (!enabled) return
    const run = ++runRef.current
    const live = () => run === runRef.current
    // Generation and identity before the request: a purge or identity change
    // while it runs keeps its answer out of the copy.
    const gen = cacheGeneration()
    const saveBinding = bindingRef.current
    setState((s) => ({ ...s, phase: s.phase === 'ready' ? 'ready' : 'loading', error: null }))
    const resolve = (keys) => {
      const names = namesRef.current
      if (keys.length > 0 && names && typeof names.resolveMany === 'function') names.resolveMany(keys)
    }
    const shown = readShown(request, owner).then((v) => {
      if (!live()) return
      setState({ phase: 'ready', rows: v.rows, index: v.index, incomplete: v.incomplete === true, error: null })
      if (v.incomplete !== true && saveBinding !== null) armSave(gen, saveBinding, v.rows)
      resolve(v.rows.map((r) => r.from))
    }, (err) => {
      if (live()) setState((s) => ({ ...s, phase: s.phase === 'ready' ? 'ready' : 'error', error: errorText(err) }))
    })
    const tasks = [shown]
    if (withPending) {
      // After the shown reads (which settle either way): testimonial.pending
      // peeks the writers too, so it takes a diaryPeekSlots slot as well.
      tasks.push(shown.then(() => live() ? diaryPeekSlots.run(() => request('testimonial.pending', {})) : null).then((r) => {
        if (!live() || r === null) return
        const rows = pendingRows(r)
        const kept = keptRows(r)
        setOverrides((m) => m.size === 0 ? m : settleOverrides(m, { pending: rows, kept }))
        setPending({ rows, kept, incomplete: pendingIncomplete(r), error: null, loaded: true })
        resolve(rows.map((p) => p.from))
        resolve(kept.map((p) => p.from))
        // Once per app session, on a complete answer: the legacy per-device
        // hides of this account's undecided items become node decisions,
        // then every instance reads the lists again.
        if (!migrationStarted && !pendingIncomplete(r)) {
          migrationStarted = true
          const allowed = new Set(rows.map((p) => p.from + ':' + p.seq))
          let hadHidden = false
          const loadList = async () => {
            const list = await loadTestimonialHidden()
            hadHidden = Array.isArray(list) && list.length > 0
            return list
          }
          migrateHidden({ load: loadList, clear: clearTestimonialHidden, request, allowed }).then((n) => {
            if (hadHidden || n > 0) testimonialsChanged()
          }, () => {})
        }
      }, (err) => {
        if (live()) setPending((p) => ({ ...p, error: errorText(err), loaded: true }))
      }))
    }
    if (withSent && typeof ownKey === 'string') {
      const until = sentProbe ? (pages) => sentRows(pages, ownKey).length > 0 : null
      tasks.push(readSentPages(request, undefined, until).then((log) => {
        if (!live()) return
        sentLogRef.current = log
        const rows = sentRows(log.pages, ownKey)
        setSent({ rows, error: null, loaded: true, more: log.before !== null, loadingMore: false })
        if (!sentProbe) resolve(rows.map((r) => r.to))
      }, (err) => {
        if (live()) setSent((s) => ({ ...s, error: errorText(err), loaded: true, loadingMore: false }))
      }))
    }
    await Promise.all(tasks)
  }, [enabled, request, owner, ownKey, withPending, withSent, sentProbe, armSave])

  // 'Ver mais' at the end of 'Enviados': the next SENT_PAGES pages of the
  // own log, only on that press (never on scroll), until the log ends.
  const loadingMoreRef = useRef(false)
  const loadMoreSent = useCallback(async () => {
    if (!enabled || !withSent || typeof ownKey !== 'string' || loadingMoreRef.current) return
    const start = sentLogRef.current.before
    if (start === null) return
    const run = runRef.current
    loadingMoreRef.current = true
    setSent((s) => ({ ...s, error: null, loadingMore: true }))
    try {
      const log = await readSentPages(request, start)
      if (run !== runRef.current) return
      const pages = sentLogRef.current.pages.concat(log.pages)
      sentLogRef.current = { pages, before: log.before }
      const rows = sentRows(pages, ownKey)
      setSent({ rows, error: null, loaded: true, more: log.before !== null, loadingMore: false })
      const names = namesRef.current
      if (rows.length > 0 && names && typeof names.resolveMany === 'function') names.resolveMany(rows.map((r) => r.to))
    } catch (err) {
      if (run === runRef.current) setSent((s) => ({ ...s, error: errorText(err), loadingMore: false }))
    } finally {
      loadingMoreRef.current = false
    }
  }, [enabled, withSent, ownKey, request])

  useEffect(() => { load() }, [load, tick, changed, node.epoch])
  useEffect(() => () => { runRef.current++; cancelSave() }, [cancelSave])

  const setOverride = useCallback((ref, value) => {
    setOverrides((m) => {
      const next = new Map(m)
      if (value === null) next.delete(ref)
      else next.set(ref, value)
      return next
    })
  }, [])

  // 'Guardar só para mim' / 'Recusar': one testimonial.decide, shown at once
  // and dropped on failure. Never sent again by itself (an uncertain failure
  // says to check first); the lists are read again after any outcome.
  const decide = useCallback(async (row, decision, { rethrow = false } = {}) => {
    setOverride(row.ref, decision)
    setDecideError(null)
    try {
      await request('testimonial.decide', { from: row.from, seq: row.seq, state: decision })
    } catch (err) {
      setOverrides((m) => {
        if (m.get(row.ref) !== decision) return m
        const next = new Map(m)
        next.delete(row.ref)
        return next
      })
      if (rethrow) throw err
      setDecideError(failureText(err))
    } finally {
      // With rethrow the confirm sheet's mutation notifies once itself.
      if (!rethrow) testimonialsChanged()
    }
  }, [request])

  const decided = applyDecisions({ pending: pending.rows, kept: pending.kept || [] }, overrides)

  return {
    enabled,
    owner,
    // Cached rows the block gate holds back are not an empty list.
    phase: enabled ? (state.seeded === true && shownRows.length === 0 && state.phase === 'ready' && !state.error ? 'loading' : state.phase) : 'off',
    rows: shownRows,
    seeded: state.seeded === true,
    error: state.error,
    index: state.index,
    incomplete: state.incomplete === true,
    pending: decided.pending,
    kept: decided.kept,
    decideError,
    setOverride,
    pendingIncomplete: pending.incomplete === true,
    pendingError: pending.error,
    pendingLoaded: pending.loaded,
    sent: sent.rows,
    sentError: sent.error,
    sentLoaded: sent.loaded,
    sentMore: sent.more === true,
    sentLoadingMore: sent.loadingMore === true,
    loadMoreSent,
    reload: load,
    decide
  }
}

// A mutating action with its own pending flag and error text. Never retried:
// the state is read again after any outcome.
function useMutation (after) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)
  const run = useCallback(async (fn) => {
    if (pending) return false
    setPending(true)
    setError(null)
    try {
      await fn()
      return true
    } catch (err) {
      setError(failureText(err))
      return false
    } finally {
      setPending(false)
      testimonialsChanged()
      if (typeof after === 'function') after()
    }
  }, [pending, after])
  return { pending, error, setError, run }
}

// Confirmation before a removal or a revocation (ConfirmStack).
export function ConfirmTestimonialSheet ({ open, title, body, confirmLabel, onConfirm, onClose }) {
  const styles = useStyles(makeStyles)
  const action = useMutation(null)
  const { setError } = action
  useEffect(() => { if (open) setError(null) }, [open, setError])
  // The caller clears its target on close, which empties `body` while the
  // sheet still slides out: keep the last text so it never jumps.
  const lastBody = useRef(body)
  if (open && body) lastBody.current = body
  const shownBody = open ? body : lastBody.current
  const confirm = async () => {
    const ok = await action.run(onConfirm)
    if (ok) onClose()
  }
  return (
    <Sheet open={open} onClose={action.pending ? () => {} : onClose} title={title}>
      <View style={styles.sheetBody}>
        {shownBody ? <Soft>{shownBody}</Soft> : null}
        <ErrorText>{action.error}</ErrorText>
        <ConfirmStack
          confirm={{ label: confirmLabel, danger: true, pending: action.pending, onPress: confirm }}
          cancel={{ onPress: onClose, disabled: action.pending }}
        />
      </View>
    </Sheet>
  )
}

// 'Escrever depoimento': a sealed testimonial.write to `to`. The node's
// refusal text is shown as is; nothing is sent again by itself.
export function WriteTestimonialSheet ({ open, to, name, onClose, onSent, onUncertain }) {
  const styles = useStyles(makeStyles)
  const { colors } = useTheme()
  const { request } = useNode()
  const [text, setText] = useState('')
  const count = textLength(text)
  const action = useMutation(null)
  const { setError } = action
  useEffect(() => {
    if (open) { setText(''); setError(null) }
  }, [open, setError])
  const body = text.trim()
  const over = textLength(body) > TESTIMONIAL_TEXT_MAX
  const send = async () => {
    const refused = refusalOf(body)
    if (refused !== '') { setError(refused); return }
    let result = null
    let uncertain = false
    const ok = await action.run(async () => {
      try {
        result = await request('testimonial.write', { to, text: body })
      } catch (err) {
        uncertain = !!err && err.uncertain === true
        throw err
      }
    })
    if (ok) {
      if (typeof onSent === 'function') onSent(result)
      onClose()
    } else if (uncertain) {
      // Never left on screen with Enviar live: the write may be published.
      if (typeof onUncertain === 'function') onUncertain()
      onClose()
    }
  }
  const label = writeLabel(name)
  // Enviar sits in the header, as Publicar does: the iPhone keyboard has no
  // dismiss key, so a bottom button could stay behind it.
  return (
    <Sheet
      open={open}
      onClose={action.pending ? () => {} : onClose}
      title={WRITE_TITLE}
      right={<Pill label='Enviar' filled pending={action.pending} disabled={body.length === 0 || over} onPress={send} maxFontSizeMultiplier={TEXT_CAP} />}
    >
      <KeyboardForm>
        <ScrollView style={styles.flex} contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps='handled' keyboardDismissMode='interactive'>
          <View style={styles.writeField}>
            <Label>{label}</Label>
            {/* Its own TextInput because it starts five lines tall and is capped at
                six (WRITE_MIN_HEIGHT, WRITE_MAX_HEIGHT), so the counter and the
                note stay reachable. */}
            <TextInput
              style={[styles.writeInput, action.pending && styles.writeInputOff]}
              value={text}
              onChangeText={setText}
              multiline
              maxLength={TESTIMONIAL_FIELD_MAX}
              editable={!action.pending}
              placeholderTextColor={colors.placeholder}
              accessibilityLabel={label}
            />
          </View>
          <Text
            style={[styles.counter, count >= COUNTER_WARN && styles.counterWarn, count > TESTIMONIAL_TEXT_MAX && styles.counterOver]}
            accessibilityLabel={count + ' de ' + TESTIMONIAL_TEXT_MAX + ' caracteres'}
          >
            {counterLabel(count)}
          </Text>
          <Soft>{APPROVAL_NOTE}</Soft>
          <ErrorText>{action.error}</ErrorText>
        </ScrollView>
      </KeyboardForm>
    </Sheet>
  )
}

// The profile's Depoimentos tab, for the one RefreshableList of Diario and
// Membro: its items, renderItem and footer (the empty, loading and error
// states, as the Mural tab does), and the confirmation sheets to render
// beside the list. `own`: the owner's Diário, which starts with the pinned
// approval row (N > 0) and 'Enviados', both opening the screen (onOpenAll),
// and offers 'Remover do perfil' on each row. On someone else's profile
// `ownKey` is the viewer's key: the viewer's own depoimento offers 'Retirar
// depoimento' (the writer block, ownBlockRef) instead of a report;
// `ownerName` names the person in that confirmation and `canWrite` adds the
// empty tab's hint.
export function useTestimonialTab ({ data, own, ownKey, ownerName, canWrite, onOpenAll, onOpenMember, onReport, onRemoved, onRetracted }) {
  const styles = useStyles(makeStyles)
  const { colors } = useTheme()
  const names = useNames()
  const { request } = useNode()
  const now = useVisibleNow(60000)
  const [removing, setRemoving] = useState(null)
  const [retracting, setRetracting] = useState(null)
  const enabled = !!data && data.enabled === true
  const rows = enabled ? data.rows : []
  // A failed read (index or a writer's diary) says so with a retry, never an
  // empty or shorter list read as everything.
  const failed = enabled && typeof data.error === 'string' && data.error.length > 0
  const items = enabled
    ? tabItems({ rows, pendingCount: own ? data.pending.length : 0, keptCount: own && Array.isArray(data.kept) ? data.kept.length : 0, sentCount: own && Array.isArray(data.sent) ? data.sent.length : 0, sentFailed: own && typeof data.sentError === 'string' && data.sentError.length > 0, own, failed, error: data.error, pendingError: own ? data.pendingError : null, canOpen: typeof onOpenAll === 'function' })
    : []
  const retractRef = own || !enabled ? null : ownBlockRef(data.index, typeof ownKey === 'string' ? ownKey.toLowerCase() : null)
  const handleRetry = enabled ? data.reload : undefined
  const profileOf = names ? names.profileOf : null
  const writerName = (row) => displayText(whoOf((profileOf ? profileOf(row.from) : null) || { name: row.name, username: row.username }).title)

  const renderItem = ({ item }) => {
    if (item.kind === 'link') {
      return (
        <Pressable
          accessibilityRole='link'
          accessibilityLabel={item.label}
          onPress={() => onOpenAll(item.section)}
          style={({ pressed }) => [styles.linkRow, pressed && styles.pressed]}
        >
          {item.icon ? <Icon name={item.icon} size={20} color={colors.accent} /> : null}
          <Text style={styles.linkText}>{item.label}</Text>
          <Icon name='seta' size={20} color={colors.soft} />
        </Pressable>
      )
    }
    if (item.kind === 'retry') {
      return <View style={styles.more}><ErrorText>{item.text}</ErrorText><Pill label='Tentar de novo' onPress={handleRetry} /></View>
    }
    return (
      <TestimonialRow
        row={item.row}
        profile={profileOf ? profileOf(item.row.from) : null}
        now={now}
        ownKey={ownKey}
        onOpenMember={onOpenMember}
        onRemove={own && data.seeded !== true ? setRemoving : undefined}
        onReport={data.seeded !== true ? onReport : undefined}
        onRetract={retractRef !== null ? () => setRetracting(retractRef) : undefined}
      />
    )
  }

  const footerKind = tabFooterKind({ enabled, rowCount: rows.length, failed, phase: enabled ? data.phase : 'off', incomplete: enabled && data.incomplete === true, seeded: data.seeded === true })
  let footer
  if (footerKind === 'off') footer = <View style={styles.note}><Soft>{UNAVAILABLE}</Soft></View>
  else if (footerKind === 'incomplete') footer = <View style={styles.more}><Soft>{INCOMPLETE_NOTE}</Soft><Pill label='Tentar de novo' onPress={handleRetry} /></View>
  else if (footerKind === 'end') footer = <View style={styles.foot}><Soft>Fim dos depoimentos</Soft></View>
  else if (footerKind === 'error') footer = <ErrorState message={data.error || UNAVAILABLE} onRetry={handleRetry} />
  else if (footerKind === 'loading') footer = <Skeleton rows={3} />
  else footer = <EmptyState icon='mensagem' title={EMPTY_TITLE} body={emptyBody({ own, canWrite })} />

  const sheets = (
    <>
      <ConfirmTestimonialSheet
        open={removing !== null}
        title={REMOVE_TITLE}
        body={removing !== null ? removeBody(writerName(removing)) : null}
        confirmLabel='Remover'
        onConfirm={() => request('testimonial.delete', { to: removing.ref })}
        onClose={() => { setRemoving(null); if (typeof onRemoved === 'function') onRemoved() }}
      />
      <ConfirmTestimonialSheet
        open={retracting !== null}
        title={RETRACT_TITLE}
        body={retractBody(ownerName)}
        confirmLabel='Retirar'
        onConfirm={async () => {
          const ref = retracting
          await request('testimonial.delete', { to: ref, about: data.owner })
          if (typeof onRetracted === 'function') onRetracted(ref)
        }}
        onClose={() => setRetracting(null)}
      />
    </>
  )

  return { items, keyExtractor: tabKey, renderItem, footer, sheets, extraData: { now, profileOf, retractRef, own } }
}

const tabKey = (item) => item.key

function SentRow ({ row, profile, now, onOpenMember, onRetract }) {
  const styles = useStyles(makeStyles)
  const who = whoOf(profile || {})
  const title = displayText(who.title)
  const time = relativeTime(row.at, now) ?? displayText(row.at)
  return (
    <View style={styles.sentRow}>
      <Pressable
        accessibilityRole='link'
        accessibilityLabel={'ver o perfil de ' + title}
        onPress={typeof onOpenMember === 'function' ? () => onOpenMember(row.to, profile ? { name: profile.name, username: profile.username } : undefined) : undefined}
        style={({ pressed }) => [styles.sentWho, pressed && styles.pressed]}
      >
        <Text style={styles.name} numberOfLines={2}>{'Para ' + title}</Text>
        <Text style={styles.meta} numberOfLines={1}>{sentMeta(time)}</Text>
      </Pressable>
      <MoreButton label={'retirar depoimento para ' + title} actions={[{ icon: 'lixeira', label: 'Retirar', danger: true, onPress: () => onRetract({ ref: row.ref, name: title, about: row.to }) }]} />
    </View>
  )
}

export default function Depoimentos ({ entry, ownKey, onBack, onOpenMember, onReport }) {
  const styles = useStyles(makeStyles)
  const node = useNode()
  const { request } = node
  const names = useNames()
  const now = useVisibleNow(60000)
  const bottomPad = useBottomPad()
  const owner = entry.key
  const own = typeof ownKey === 'string' && ownKey.toLowerCase() === owner
  const data = useTestimonials(owner, { ownKey: own ? owner : null, withPending: own, withSent: own })
  const { setOverride } = data
  const [refreshing, setRefreshing] = useState(false)
  const [removing, setRemoving] = useState(null)
  const [retracting, setRetracting] = useState(null)
  const [showing, setShowing] = useState(null)
  const [showError, setShowError] = useState(null)
  const [declining, setDeclining] = useState(null)
  const listRef = useRef(null)
  const itemsRef = useRef([])
  const userScrolled = useRef(false)
  const tries = useRef(0)
  const wantSection = entry.params && typeof entry.params.section === 'string' ? entry.params.section : null
  // 'Enviados' on the profile opens here: the list scrolls to that section
  // once the sent rows loaded, and again while rows above it still arrive,
  // until the person scrolls.
  const scrollToSection = useCallback(() => {
    if (userScrolled.current) return
    const index = sectionIndex(itemsRef.current, wantSection)
    const list = listRef.current
    if (index < 0 || !list || typeof list.scrollToIndex !== 'function') return
    try { list.scrollToIndex({ index, animated: false, viewPosition: 0 }) } catch {}
  }, [wantSection])
  // The title is past the rendered rows: jump near it by the average row
  // height, then try again once those rows are laid out.
  const handleIndexFailed = useCallback(({ index, averageItemLength }) => {
    const list = listRef.current
    if (!list || userScrolled.current || tries.current >= SECTION_TRIES) return
    tries.current++
    try { list.scrollToOffset({ offset: Math.max(0, averageItemLength * index), animated: false }) } catch {}
    setTimeout(scrollToSection, SECTION_RETRY_MS)
  }, [scrollToSection])
  // On the web the rows are measured after the retries above can run out:
  // a new content size means more rows are laid out, so try again.
  const handleContentSize = useCallback(() => {
    if (wantSection === null || userScrolled.current) return
    tries.current = 0
    scrollToSection()
  }, [wantSection, scrollToSection])
  const handleUserScroll = useCallback(() => { userScrolled.current = true }, [])
  const rowsAbove = data.rows.length + data.pending.length + (Array.isArray(data.kept) ? data.kept.length : 0)
  useEffect(() => {
    if (wantSection === null || !data.sentLoaded || data.sent.length === 0) return
    tries.current = 0
    const id = setTimeout(scrollToSection, 0)
    return () => clearTimeout(id)
  }, [wantSection, data.sentLoaded, data.sent.length, rowsAbove, scrollToSection])

  useEffect(() => {
    if (data.rows.length > 0 && names) names.resolveMany(data.rows.map((r) => r.from))
  }, [data.rows, names])
  // The viewer's own depoimento on someone else's profile: 'Retirar' the
  // writer block, never a report against themself.
  const ownRef = own ? null : ownBlockRef(data.index, typeof ownKey === 'string' ? ownKey.toLowerCase() : null)
  const ownerName = displayText(whoOf((names ? names.profileOf(owner) : null) || {}).title)
  const writerName = (row) => displayText(whoOf((names ? names.profileOf(row.from) : null) || { name: row.name, username: row.username }).title)

  // 'Mostrar no perfil': one testimonial.show, never repeated by itself.
  const show = useCallback(async (row) => {
    if (showing !== null) return
    const refused = refusalOf(row.text)
    if (refused !== '') { setShowError(refused); return }
    setShowing(row.ref)
    setShowError(null)
    try {
      await request('testimonial.show', { from: row.from, seq: row.seq })
      setOverride(row.ref, 'shown')
    } catch (err) {
      setShowError(failureText(err))
    } finally {
      setShowing(null)
      testimonialsChanged()
    }
  }, [request, showing, setOverride])

  const bar = <TopBar title='Depoimentos' onBack={onBack} />
  if (node.hosted !== true) {
    return (
      <View style={styles.root}>
        {bar}
        <View style={styles.note}><Soft>Depoimentos disponíveis na versão web, com internet.</Soft></View>
      </View>
    )
  }

  const items = []
  // A failed approved-list read always shows with its retry, also on a first
  // load when other sections have rows (the empty state would not render).
  const shownFailed = !!data.error && (data.phase === 'ready' || data.phase === 'error')
  if (shownFailed) items.push({ kind: 'retry', key: 'e:shown', text: data.error })
  if (own && (showError || data.decideError)) items.push({ kind: 'error', key: 'e:show', text: showError || data.decideError })
  if (own && data.pending.length > 0) {
    items.push({ kind: 'title', key: 't:pending', label: 'Para aprovar' })
    for (const row of data.pending) items.push({ kind: 'pending', key: 'p:' + row.ref, row })
  }
  if (own && data.kept.length > 0) {
    items.push({ kind: 'title', key: 't:kept', label: 'Guardados' })
    items.push({ kind: 'note', key: 'n:kept', text: KEPT_NOTE })
    for (const row of data.kept) items.push({ kind: 'kept', key: 'k:' + row.ref, row })
  }
  // The seeder was still indexing, or a writer's diary could not be read:
  // say so (with a retry) instead of letting a short or empty list read as
  // everything; the item also keeps the empty state away.
  if (data.incomplete || (own && data.pendingIncomplete)) items.push({ kind: 'incomplete', key: 'n:incomplete', text: INCOMPLETE_NOTE })
  if (own && data.pendingError) items.push({ kind: 'error', key: 'e:pending', text: data.pendingError })
  if (data.rows.length > 0) {
    if (own) items.push({ kind: 'title', key: 't:shown', label: 'No seu perfil' })
    for (const row of data.rows) items.push({ kind: 'shown', key: 's:' + row.ref, row })
  }
  if (own && (data.sent.length > 0 || data.sentMore)) {
    items.push({ kind: 'title', key: 't:sent', label: 'Enviados' })
    for (const row of data.sent) items.push({ kind: 'sent', key: 'w:' + row.ref, row })
    if (data.sentMore) items.push({ kind: 'more', key: 'm:sent' })
  }
  if (own && data.sentError) items.push({ kind: 'error', key: 'e:sent', text: data.sentError })

  itemsRef.current = items
  const handleMoreSent = data.loadMoreSent
  const handleRetry = data.reload
  const renderItem = ({ item }) => {
    if (item.kind === 'title') return <Text style={styles.title}>{item.label}</Text>
    if (item.kind === 'error') return <View style={styles.note}><ErrorText>{item.text}</ErrorText></View>
    if (item.kind === 'note') return <View style={styles.note}><Soft>{item.text}</Soft></View>
    if (item.kind === 'incomplete') return <View style={styles.more}><Soft>{item.text}</Soft><Pill label='Tentar de novo' onPress={handleRetry} /></View>
    if (item.kind === 'retry') return <View style={styles.more}><ErrorText>{item.text}</ErrorText><Pill label='Tentar de novo' onPress={handleRetry} /></View>
    if (item.kind === 'more') return <View style={styles.more}><Pill label='Ver mais' pending={data.sentLoadingMore} onPress={handleMoreSent} /></View>
    if (item.kind === 'sent') {
      return <SentRow row={item.row} profile={names ? names.profileOf(item.row.to) : null} now={now} onOpenMember={onOpenMember} onRetract={setRetracting} />
    }
    if (item.kind === 'pending') {
      const row = item.row
      return (
        <TestimonialRow row={row} profile={names ? names.profileOf(row.from) : null} now={now} ownKey={ownKey} onOpenMember={onOpenMember} onReport={onReport}>
          <Pill small label='Mostrar no perfil' filled pending={showing === row.ref} disabled={showing !== null && showing !== row.ref} onPress={() => show(row)} />
          <Pill small label='Guardar só para mim' onPress={() => data.decide(row, 'kept')} />
          <Pill small label='Recusar' onPress={() => setDeclining(row)} />
        </TestimonialRow>
      )
    }
    if (item.kind === 'kept') {
      const row = item.row
      return (
        <TestimonialRow row={row} profile={names ? names.profileOf(row.from) : null} now={now} ownKey={ownKey} onOpenMember={onOpenMember} onReport={onReport}>
          <Pill small label='Mostrar no perfil' filled pending={showing === row.ref} disabled={showing !== null && showing !== row.ref} onPress={() => show(row)} />
          <Pill small label='Recusar' onPress={() => setDeclining(row)} />
        </TestimonialRow>
      )
    }
    return (
      <TestimonialRow
        row={item.row}
        profile={names ? names.profileOf(item.row.from) : null}
        now={now}
        ownKey={ownKey}
        onOpenMember={onOpenMember}
        onRemove={own && data.seeded !== true ? setRemoving : undefined}
        onReport={data.seeded !== true ? onReport : undefined}
        onRetract={ownRef !== null ? () => setRetracting({ ref: ownRef, name: ownerName, about: owner }) : undefined}
      />
    )
  }

  const empty = data.phase === 'loading' || data.phase === 'idle'
    ? <Skeleton rows={3} />
    : data.phase === 'error'
      ? <ErrorState message={data.error || UNAVAILABLE} onRetry={handleRetry} />
      : <EmptyState icon='mensagem' title={EMPTY_TITLE} body={own ? 'Quando alguém escrever um depoimento para você, ele aparece aqui para você decidir.' : 'Os depoimentos que esta pessoa aprovar aparecem aqui.'} />

  return (
    <View style={styles.root}>
      {bar}
      <RefreshableList
        perfId='depoimentos'
        listRef={listRef}
        onScrollToIndexFailed={handleIndexFailed}
        onContentSizeChange={handleContentSize}
        onUserScroll={handleUserScroll}
        data={items}
        keyExtractor={(item) => item.key}
        renderItem={renderItem}
        extraData={{ now, showing, declining, profileOf: names ? names.profileOf : null, sentLoadingMore: data.sentLoadingMore }}
        ListEmptyComponent={empty}
        contentContainerStyle={{ paddingBottom: bottomPad }}
        onRefresh={async () => {
          setRefreshing(true)
          try { await data.reload() } finally { setRefreshing(false) }
        }}
        refreshing={refreshing}
        atEnd
      />
      <ConfirmTestimonialSheet
        open={declining !== null}
        title={DECLINE_TITLE}
        body={declining !== null ? declineBody(writerName(declining)) : null}
        confirmLabel='Recusar'
        onConfirm={() => data.decide(declining, 'declined', { rethrow: true })}
        onClose={() => setDeclining(null)}
      />
      <ConfirmTestimonialSheet
        open={removing !== null}
        title={REMOVE_TITLE}
        body={removing !== null ? removeBody(writerName(removing)) : null}
        confirmLabel='Remover'
        onConfirm={() => request('testimonial.delete', { to: removing.ref })}
        onClose={() => setRemoving(null)}
      />
      <ConfirmTestimonialSheet
        open={retracting !== null}
        title={RETRACT_TITLE}
        body={retractBody(retracting !== null ? retracting.name : null)}
        confirmLabel='Retirar'
        onConfirm={() => request('testimonial.delete', { to: retracting.ref, about: retracting.about })}
        onClose={() => setRetracting(null)}
      />
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  note: { paddingHorizontal: 16, paddingVertical: 12 },
  foot: { alignItems: 'center', paddingVertical: 24 },
  title: { ...type.postName, color: colors.ink, paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4 },
  // A full-width 44 pt row link: the label wraps, never cut nor a pill.
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 44,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.line
  },
  linkText: { ...type.postName, color: colors.ink, flex: 1 },
  pressed: { opacity: 0.6 },
  more: { paddingHorizontal: 16, paddingVertical: 10, alignItems: 'flex-start' },
  counter: { ...type.postMeta, color: colors.soft, textAlign: 'right', marginTop: -4 },
  counterWarn: { color: colors.warn },
  counterOver: { color: colors.danger },
  sheetBody: { gap: 12, paddingHorizontal: 16, paddingBottom: 16 },
  flex: { flex: 1 },
  writeField: { gap: 4 },
  writeInput: {
    minHeight: WRITE_MIN_HEIGHT,
    maxHeight: WRITE_MAX_HEIGHT,
    textAlignVertical: 'top',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    color: colors.ink
  },
  writeInputOff: { backgroundColor: colors.inputOff, color: colors.soft },
  sentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.line
  },
  sentWho: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center' },
  name: { ...type.postName, color: colors.ink },
  meta: { ...type.postMeta, color: colors.soft }
})

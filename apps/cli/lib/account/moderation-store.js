'use strict'

// The moderation desk of the account service: the reports members send from
// the app, the moderators' decisions, the pending changes the operator still
// has to sign into the blocklist (packages/core/lib/blocklist.js) and a
// verified mirror of the last snapshot the operator published. ONE file,
// <dataDir>/moderation.json (mode 0o600, data dir 0o700), always replaced
// whole through writeJsonAtomic (packages/core/lib/store.js: O_EXCL temp,
// fsync, rename, dir fsync), so a crash before the rename leaves the previous
// file. The audit trail (`events`) lives inside the same file: a second file
// could never be written atomically with the first, and assoc.js exports no
// append helper. Every mutation runs in one in-process queue against a copy
// of the state; the copy replaces the in-memory state only after the write
// returned, and a write that throws reloads the file (as account/store.js).
//
// A missing file is created empty. A malformed one is never replaced: every
// method then throws { code: 'indisponivel' } until an operator repairs it.
//
// Excluir conta (./delete-routes.js) appends a block change with by
// OWNER_ACTOR ('titular'): the member asked to delete their own account.
// Such a change cannot be cancelled from the panel ('conta-excluida'); the
// panel's unblock of a deleted key is refused in ./mod-routes.js. Only the
// operator's own `mod unblock`, at a terminal, can undo it.
//
// Pending changes are an ordered intent log (plan D6): each change is
// { id, op: 'block'|'unblock', member, by, at, reportIds, claimedAt }, kept in
// insertion order. A member's "net state" is its membership in the published
// snapshot after applying that member's pending changes in order. The
// operator's `mod apply` pulls (claims) them, signs a snapshot and acks the
// ids it applied; a claimed change is never deleted before its ack, so a
// decision cancelled after the operator pulled it is undone by appending the
// inverse change ('compensado').
//
// Hiding a post (issue #225, the panel's "Ocultar"): a person decides
// 'ocultar' on a report of a diary post, and the store queues a pending hide
// in its own log, `hides`, beside `pending`: { id, op: 'hide'|'unhide',
// member, seq, by, at, reportIds, claimedAt }, in insertion order, with the
// same claim, compensate and ack rules per post (member, seq). The operator
// signs the hidden-posts list (packages/core/lib/blocklist.js) through
// `mod apply`; the store keeps no copy of that list, so the published mirror
// stays the block snapshot alone. A hide row never enters `pending`, never
// touches a block, and never names the author in an event: humanReversed
// reads a human 'cancelado' or 'compensado' naming a diary as a cleared
// block. The AI never hides, and neither does Excluir conta. The key is
// written only when it holds a row, so an older binary fails closed
// ('indisponivel' at load) on a file with `hides`, an 'ocultar' row or an
// 'ocultar' event, and never rewrites such a file.
//
// Appeals (issue #22): a blocked member's signed request for review
// (packages/core/lib/appeal.js), kept in their own collection beside the
// reports. Accepting one appends an 'unblock' change like the panel's
// "Desbloquear" (nothing leaves the list before the operator's `mod apply`
// confirms it); denying one only closes the case.
//
// Events never hold a signature, a reporter, an e-mail other than the
// moderator's own `by`, a note or a secret. Errors carry only a token in
// `code`.
//
// A report with an anexo (an image the reporter attached; report statements
// 'varanda-dm-report-v2' and 'varanda-report-v3') keeps its bytes in
// <dataDir>/report-media/<report id> (mode 0o600, dir 0o700), written
// before the row and re-hashed on every read; the row gains `anexo`:
// { sha256, mime, size }. Rows without an anexo have no such key, so a file
// written before it existed reads unchanged. The bytes are the reporter's
// word, like the quote: nothing here fetches or checks them elsewhere.
//
// A core node's report (a post or account report, no anexo) also keeps
// `signer`: its diary key is a manifest hash, so without the signer's public
// key the signature could never be checked again from the row. Rows without
// it have no such key, so older files read unchanged.
//
// Six months (180 days) after an account's deletion, forgetDeleted(member)
// removes the reports about it, its appeals, the events naming it and the
// anexos of removed rows. Of the reports it filed, an open one is removed
// (unless a pending change names it); a block whose key is still blocked
// keeps its row, decision, quote and anexo but loses `reporter`, `text`,
// `nonce`, `signature` and `signer` (the row gains `stripped`, a month); any other
// decided one becomes a record with no quote and no anexo, which stays
// until its target is due too. A stripped block becomes a record once its
// key is no longer blocked. A row about the member that blocked a group key
// stays while that group is blocked. The published snapshot, the pending
// changes and the pending hides are never touched; a row a pending change or
// hide names waits for its ack.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { writeJsonAtomic } = require('@varanda/core/lib/store')
const { isLowerHex, isHex, isPlainObject, isCanonicalIso, refuseSymlinkDir, verifyModeratorCert } = require('@varanda/core/lib/cert')
const { verifySnapshot, acceptSnapshot, blockedSet, verifyHiddenList, hiddenRef, MAX_BLOCKED } = require('@varanda/core/lib/blocklist')
const { isUnsafe } = require('@varanda/core/lib/safe')
const { MAX_TEXT, MAX_LOG_BLOCKS } = require('@varanda/core/lib/records')
const { isDiaryOfSigner } = require('@varanda/core/lib/diary-signer')

// Makes a just-renamed entry durable, as @varanda/core lib/store.js does:
// platforms that cannot fsync a directory fail with EISDIR, EPERM or EINVAL.
const FSYNC_DIR_IGNORED = new Set(['EISDIR', 'EPERM', 'EINVAL'])
function fsyncDir (dir) {
  let fd
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY)
    fs.fsyncSync(fd)
  } catch (err) {
    if (!FSYNC_DIR_IGNORED.has(err.code)) throw err
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

const FILE = 'moderation.json'
const MEDIA_DIR = 'report-media'
// An anexo: one image of at most 1 MiB, in the formats a DM carries minus
// PNG and AVIF (packages/rpc limits.js MEDIA_MIMES).
const ANEXO_MAX_BYTES = 1048576
// A voice note report carries its audio (mod-routes.js decodeAnexo accepts it
// only when audioBounds finds a sound-only MPEG-4 container).
const ANEXO_MIMES = Object.freeze(['image/jpeg', 'image/webp', 'image/gif', 'audio/mp4'])
// Disk bound for stored anexos (decided reports keep theirs, as evidence):
// at most this many, so at most ~2 GiB.
const MAX_STORED_ANEXOS = 2000
// v2 rows add `writer` and `group` (a report of a group message,
// packages/core/lib/report.js 'varanda-report-v2'); a v1 file is read with
// both null and rewritten as v2 by the next mutation. v3 adds `appeals`; a
// v1 or v2 file is read with none and rewritten as v3 the same way.
// A Feira listing report (kind 'listing') rides on the report rows unchanged,
// so it adds no version: an older binary fails closed on the first file
// holding one ('indisponivel' at load) and never rewrites it. A stripped
// row (forgetDeleted) works the same way, and so does a row with `signer`.
const VERSION = 3
// Open reports waiting for a moderator. Decided ones stay (retention of a
// live account is issue #38; a deleted account's rows go with forgetDeleted)
// and do not count here, so deciding junk frees intake; they are bounded by
// MAX_STORED_REPORTS instead.
const MAX_REPORTS = 20000
const MAX_STORED_REPORTS = 100000
const MAX_PER_REPORTER_DAY = 20
const MAX_APPEALS = 2000
const MAX_STORED_APPEALS = 20000
const MAX_PENDING = 1000
// Pending hides and unhides, as many as one hidden-posts list holds.
const MAX_PENDING_HIDES = 512
const MAX_EVENTS = 10000
const NOTE_MAX = 280
const BY_MAX = 254
const LIST_DEFAULT = 100
// The `by` the AI triage worker decides with, and the two `actor` values the
// operator's pull projection carries instead of `by` (never an e-mail).
const AI_ACTOR = 'ia'
const HUMAN_ACTOR = 'pessoa'
const OWNER_ACTOR = 'titular'
const DAY_MS = 86400000
// One appeal per block, and a denied member waits this long for the next: an
// accepted or closed appeal ended its block, so a new block starts afresh. A
// retry of the open one answers the same row.
const APPEAL_WINDOW_MS = 30 * DAY_MS
// The report rules of packages/core/lib/report.js (T22): same constants and
// the same character rule, re-checked here because the store is the last
// line before evidence lands on disk.
const REASONS = ['spam', 'assedio', 'ilegal', 'outro']
const TEXT_MAX = 280
const QUOTE_MAX = MAX_TEXT
const SEQ_MAX = MAX_LOG_BLOCKS - 1
const NONCE_RE = /^[A-Za-z0-9_-]{43,128}$/
const STATUSES = ['aberta', 'bloquear', 'descartar', 'ocultar']
// The decisions the AI may take too, and so the ones a reopened marker can
// record. 'ocultar' is a person's only.
const DECISIONS = ['bloquear', 'descartar']
const DECIDE_DECISIONS = [...DECISIONS, 'ocultar']
// 'encerrado': the key stopped being blocked while the appeal was open.
const APPEAL_STATUSES = ['aberta', 'aceito', 'negado', 'encerrado']
const APPEAL_DECISIONS = { aceitar: 'aceito', negar: 'negado' }
const APPEAL_TEXT_MAX = MAX_TEXT
// What a 'bloquear' decision blocks: the author's diary, or (group reports
// only) the group root key.
const BLOCK_TARGETS = ['diario', 'grupo']

function fail (code) {
  const err = new Error(code)
  err.code = code
  return err
}

// 16 random bytes, base64url without padding: 22 characters that are never
// mistaken for key material (packages/rpc/lib/errors.js:33-39 rejects 16+
// hex runs in wire messages).
function newId () {
  return crypto.randomBytes(16).toString('base64url')
}

function has (map, key) {
  return Object.prototype.hasOwnProperty.call(map, key)
}

function dict (src) {
  const out = Object.create(null)
  if (src !== null && typeof src === 'object') {
    for (const [k, v] of Object.entries(src)) out[k] = v
  }
  return out
}

function codePoints (s) {
  return Array.from(s).length
}

// No code point that safe.js would escape, except LF when allowLf (the rule
// of records.js isForbiddenChar and report.js isCleanText). Lone surrogates
// are refused (plan D5): they encode to the same UTF-8 bytes as U+FFFD.
function isCleanText (s, allowLf) {
  if (typeof s !== 'string' || !s.isWellFormed()) return false
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (cp === 0x0a && allowLf) continue
    if (isUnsafe(cp)) return false
  }
  return true
}

function boundedText (s, max, allowLf) {
  return typeof s === 'string' && isCleanText(s, allowLf) && codePoints(s) <= max
}

function validBy (by) {
  return typeof by === 'string' && by.length >= 1 && by.length <= BY_MAX && isCleanText(by, false)
}

function copyReport (r) {
  const out = { ...r }
  if (has(r, 'anexo')) out.anexo = { ...r.anexo }
  if (has(r, 'reopened')) out.reopened = { ...r.reopened }
  return out
}

function copyChange (c) {
  return { ...c, reportIds: [...c.reportIds] }
}

function copyHide (h) {
  return { ...h, reportIds: [...h.reportIds] }
}

function copySnapshot (s) {
  if (s === null) return null
  return { ...s, blocked: [...s.blocked], revokedIssuers: [...s.revokedIssuers] }
}

function emptyState () {
  return {
    v: VERSION,
    reports: dict(),
    appeals: dict(),
    pending: [],
    hides: [],
    published: { snapshot: null, at: null, moderatorDate: '' },
    events: []
  }
}

// What goes to disk: `hides` only when it holds a row, so a file with no
// hide still reads in a binary that predates them.
function toJson (s) {
  if (s.hides.length > 0) return s
  const out = { ...s }
  delete out.hides
  return out
}

const ID_RE = /^[A-Za-z0-9_-]{22}$/
const EVENT_ACTIONS = ['bloquear', 'descartar', 'ocultar', 'pedido', 'compensado', 'cancelado', 'ja-bloqueada', 'ja-desbloqueada', 'enviado', 'aplicado', 'exclusao', 'recurso-aceito', 'recurso-negado', 'recurso-encerrado', 'reaberto']
const EVENT_KEYS = ['at', 'by', 'action', 'member', 'reportId', 'appealId', 'changeId', 'seq']
const APPEAL_KEYS = ['id', 'at', 'member', 'text', 'nonce', 'signature', 'status', 'decidedBy', 'decidedAt', 'note']
const REPORT_KEYS_V1 = ['id', 'at', 'kind', 'target', 'seq', 'quote', 'reporter', 'reason', 'text', 'nonce', 'signature', 'status', 'decidedBy', 'decidedAt', 'note']
const REPORT_KEYS_V2_EARLY = [...REPORT_KEYS_V1, 'writer', 'group']
// `blocked`: which key a 'bloquear' decision blocked ('diario' | 'grupo'),
// null otherwise and for rows written before the field existed (those only
// ever blocked the diary).
const REPORT_KEYS = [...REPORT_KEYS_V2_EARLY, 'blocked']
// A private message (kind 'dm'): it sits on no diary, so there is no seq,
// writer or group. `target` is the sender the reporter names; the quote is
// the reporter's word only.
const REPORT_KEYS_DM = ['id', 'at', 'kind', 'reporter', 'target', 'reason', 'text', 'quote', 'nonce', 'signature', 'status', 'decidedBy', 'decidedAt', 'note', 'blocked']
const CHANGE_KEYS = ['id', 'op', 'member', 'by', 'at', 'reportIds', 'claimedAt']
const HIDE_KEYS = ['id', 'op', 'member', 'seq', 'by', 'at', 'reportIds', 'claimedAt']
const ANEXO_KEYS = ['sha256', 'mime', 'size']
// `reopened`, on a row a person sent back with "Reabrir" (absent otherwise,
// and never removed): when, and the AI decision it undid (`action`, the
// former `decidedAt`). It keeps the AI off the row for good, whatever ages
// out of `events` or of the triage ledger.
const REOPENED_KEYS = ['at', 'action', 'decidedAt']

function validReopened (o) {
  return isPlainObject(o) &&
    exactKeys(o, REOPENED_KEYS) &&
    isCanonicalIso(o.at) &&
    DECISIONS.includes(o.action) &&
    isCanonicalIso(o.decidedAt)
}

function validAnexo (a) {
  return isPlainObject(a) &&
    exactKeys(a, ANEXO_KEYS) &&
    isLowerHex(a.sha256, 32) &&
    ANEXO_MIMES.includes(a.mime) &&
    Number.isInteger(a.size) && a.size >= 1 && a.size <= ANEXO_MAX_BYTES
}

// { bytes, mime, sha256 } from the route -> the row's { sha256, mime, size }
// plus the bytes, after hashing them here again: the digest stored is the
// digest of the bytes stored, whatever the caller claimed. null = invalid.
function anexoInput (anexo) {
  if (!isPlainObject(anexo) || !(anexo.bytes instanceof Uint8Array)) return null
  const bytes = Buffer.from(anexo.bytes)
  if (bytes.length < 1 || bytes.length > ANEXO_MAX_BYTES || !ANEXO_MIMES.includes(anexo.mime)) return null
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  if (anexo.sha256 !== sha256) return null
  return { row: { sha256, mime: anexo.mime, size: bytes.length }, bytes }
}

function exactKeys (obj, keys) {
  return Object.keys(obj).length === keys.length && keys.every((k) => has(obj, k))
}

function validId (id) {
  return typeof id === 'string' && ID_RE.test(id)
}

// Every field add() and decide() write, with the shapes they enforce: a row
// missing any piece of evidence (signature, nonce, seq, reason...) is not a
// row this module wrote and must never be carried into a rewrite.
function validReportRow (id, row) {
  if (!isPlainObject(row)) return false
  // An anexo rides on a private or a group message only.
  let r = row
  let withAnexo = false
  if (has(row, 'anexo')) {
    if (!validAnexo(row.anexo)) return false
    if (row.kind !== 'dm' && (row.writer === null || row.writer === undefined)) return false
    r = { ...row }
    delete r.anexo
    withAnexo = true
  }
  if (has(row, 'reopened')) {
    // The AI never decides a reopened row again.
    if (!validReopened(row.reopened) || row.decidedBy === AI_ACTOR) return false
    if (r === row) r = { ...row }
    delete r.reopened
  }
  // A row a deleted account filed (forgetDeleted): the reporter's key,
  // comment, nonce and signature went, so it is never open evidence again.
  // Only a block still standing keeps its quote and anexo; any other decided
  // row is a record with neither.
  let stripped = false
  if (has(row, 'stripped')) {
    if (!isCanonicalIso(row.stripped) || row.reporter !== null || row.text !== '' || row.nonce !== null || row.signature !== null) return false
    if (row.status !== 'bloquear' && ((row.status !== 'descartar' && row.status !== 'ocultar') || row.quote !== '' || withAnexo)) return false
    if (r === row) r = { ...row }
    delete r.stripped
    stripped = true
  }
  // A core diary's signer, kept so the row's signature stays checkable: only
  // on a diary post or account report, with no anexo, owning `reporter`.
  if (has(row, 'signer')) {
    if (!isLowerHex(row.signer, 32) || (row.kind !== 'post' && row.kind !== 'account')) return false
    if (row.writer !== null || withAnexo || stripped || !isDiaryOfSigner(row.reporter, row.signer)) return false
    if (r === row) r = { ...row }
    delete r.signer
  }
  if (r.kind === 'dm') {
    // A media-only message quotes nothing: the anexo is the evidence.
    if (!exactKeys(r, REPORT_KEYS_DM) || (r.quote === '' && !withAnexo && !stripped)) return false
  } else {
    if (!exactKeys(r, REPORT_KEYS)) return false
    if (r.writer === null) {
      if (r.group !== null) return false
    } else if (!isLowerHex(r.writer, 32) || !isLowerHex(r.group, 32) || r.seq === null) {
      return false
    }
    if (r.seq === null) {
      if (r.kind !== 'account' || r.quote !== '') return false
    } else if ((r.kind !== 'post' && r.kind !== 'listing') || !Number.isInteger(r.seq) || r.seq < 1 || r.seq > SEQ_MAX) {
      return false
    }
    // A listing sits on the diary, never in a group, and carries no anexo.
    if (r.kind === 'listing' && (r.writer !== null || withAnexo)) return false
  }
  if (r.id !== id || !validId(id) || !isCanonicalIso(r.at)) return false
  if (!isLowerHex(r.target, 32)) return false
  if (!stripped && (!isLowerHex(r.reporter, 32) || r.reporter === r.target)) return false
  if (r.blocked !== null) {
    if (r.status !== 'bloquear' || !BLOCK_TARGETS.includes(r.blocked)) return false
    if (r.blocked === 'grupo' && (r.kind === 'dm' || r.group === null)) return false
  }
  if (!REASONS.includes(r.reason)) return false
  if (!boundedText(r.text, TEXT_MAX, false) || !boundedText(r.quote, QUOTE_MAX, true)) return false
  if (!stripped && (!isLowerHex(r.signature, 64) || typeof r.nonce !== 'string' || !NONCE_RE.test(r.nonce))) return false
  if (!STATUSES.includes(r.status)) return false
  // Only a post on the author's own diary can be hidden, and only a person
  // decides it (decide() refuses 'ocultar' for the AI and the owner).
  if (r.status === 'ocultar' && (r.kind !== 'post' || r.writer !== null || r.group !== null || !Number.isInteger(r.seq) || r.decidedBy === AI_ACTOR || r.decidedBy === OWNER_ACTOR)) return false
  if (r.status === 'aberta') return r.decidedBy === null && r.decidedAt === null && r.note === ''
  return validBy(r.decidedBy) && isCanonicalIso(r.decidedAt) && boundedText(r.note, NOTE_MAX, true)
}

function validAppealRow (id, a) {
  if (!isPlainObject(a) || !exactKeys(a, APPEAL_KEYS)) return false
  if (a.id !== id || !validId(id) || !isCanonicalIso(a.at) || !isLowerHex(a.member, 32)) return false
  if (!boundedText(a.text, APPEAL_TEXT_MAX, true)) return false
  if (!isLowerHex(a.signature, 64) || typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return false
  if (!APPEAL_STATUSES.includes(a.status)) return false
  if (a.status === 'aberta') return a.decidedBy === null && a.decidedAt === null && a.note === ''
  return validBy(a.decidedBy) && isCanonicalIso(a.decidedAt) && boundedText(a.note, NOTE_MAX, true)
}

function validChangeRow (c, reports) {
  return isPlainObject(c) &&
    exactKeys(c, CHANGE_KEYS) &&
    validId(c.id) &&
    (c.op === 'block' || c.op === 'unblock') &&
    isLowerHex(c.member, 32) &&
    validBy(c.by) &&
    isCanonicalIso(c.at) &&
    Array.isArray(c.reportIds) &&
    c.reportIds.every((id) => validId(id) && has(reports, id)) &&
    new Set(c.reportIds).size === c.reportIds.length &&
    (c.claimedAt === null || isCanonicalIso(c.claimedAt))
}

// A pending hide or unhide of post `seq` on diary `member`. Only a person
// hides: never the AI, never Excluir conta.
function validHideRow (h, reports) {
  return isPlainObject(h) &&
    exactKeys(h, HIDE_KEYS) &&
    validId(h.id) &&
    (h.op === 'hide' || h.op === 'unhide') &&
    isLowerHex(h.member, 32) &&
    Number.isInteger(h.seq) && h.seq >= 1 && h.seq <= SEQ_MAX &&
    validBy(h.by) && h.by !== AI_ACTOR && h.by !== OWNER_ACTOR &&
    isCanonicalIso(h.at) &&
    Array.isArray(h.reportIds) &&
    h.reportIds.every((id) => validId(id) && has(reports, id)) &&
    new Set(h.reportIds).size === h.reportIds.length &&
    (h.claimedAt === null || isCanonicalIso(h.claimedAt))
}

function validEvent (e) {
  if (!isPlainObject(e) || !Object.keys(e).every((k) => EVENT_KEYS.includes(k))) return false
  if (!isCanonicalIso(e.at) || !validBy(e.by) || !EVENT_ACTIONS.includes(e.action)) return false
  if (has(e, 'member') && !isLowerHex(e.member, 32)) return false
  if (has(e, 'reportId') && !validId(e.reportId)) return false
  if (has(e, 'appealId') && !validId(e.appealId)) return false
  if (has(e, 'changeId') && !validId(e.changeId)) return false
  if (has(e, 'seq') && !(Number.isInteger(e.seq) && e.seq >= 0)) return false
  return true
}

// Throws on anything that is not a file this module wrote; the published
// snapshot must still verify for the association. Validation is total and
// never filters: one malformed row, change or event makes the whole store
// 'indisponivel', so no later mutation can rewrite the file without it.
function fromJson (obj, association) {
  const bad = () => new Error('moderação inválida')
  if (!isPlainObject(obj) || (obj.v !== 1 && obj.v !== 2 && obj.v !== VERSION)) throw bad()
  const keys = obj.v === VERSION ? ['v', 'reports', 'appeals', 'pending', 'published', 'events'] : ['v', 'reports', 'pending', 'published', 'events']
  const optional = obj.v === VERSION ? ['forgetMedia', 'hides'] : []
  if (!keys.every((k) => has(obj, k)) || !Object.keys(obj).every((k) => keys.includes(k) || optional.includes(k))) throw bad()
  if (has(obj, 'forgetMedia') && !validForgetMedia(obj.forgetMedia)) throw bad()
  if (!isPlainObject(obj.reports) || !Array.isArray(obj.pending) || !Array.isArray(obj.events)) throw bad()
  if (obj.v === VERSION && !isPlainObject(obj.appeals)) throw bad()
  if (obj.pending.length > MAX_PENDING || obj.events.length > MAX_EVENTS) throw bad()
  const p = obj.published
  if (!isPlainObject(p) || !exactKeys(p, ['snapshot', 'at', 'moderatorDate'])) throw bad()
  if (p.snapshot === null) {
    if (p.at !== null || p.moderatorDate !== '') throw bad()
  } else {
    if (!verifySnapshot(p.snapshot, association).ok) throw bad()
    if (!isCanonicalIso(p.at) || p.moderatorDate !== p.snapshot.moderatorDate) throw bad()
  }
  const reports = dict()
  for (const [id, r] of Object.entries(obj.reports)) {
    let row = r
    if (obj.v === 1) {
      if (!isPlainObject(r) || !exactKeys(r, REPORT_KEYS_V1)) throw bad()
      row = { ...r, writer: null, group: null, blocked: null }
    } else if (isPlainObject(r) && exactKeys(r, REPORT_KEYS_V2_EARLY)) {
      row = { ...r, blocked: null }
    }
    if (!validReportRow(id, row)) throw bad()
    reports[id] = copyReport(row)
  }
  const appeals = dict()
  if (obj.v === VERSION) {
    for (const [id, a] of Object.entries(obj.appeals)) {
      if (!validAppealRow(id, a)) throw bad()
      appeals[id] = { ...a }
    }
  }
  const ids = new Set()
  for (const c of obj.pending) {
    if (!validChangeRow(c, reports) || ids.has(c.id)) throw bad()
    ids.add(c.id)
  }
  const hides = has(obj, 'hides') ? obj.hides : []
  if (!Array.isArray(hides) || hides.length > MAX_PENDING_HIDES) throw bad()
  for (const h of hides) {
    if (!validHideRow(h, reports) || ids.has(h.id)) throw bad()
    ids.add(h.id)
  }
  for (const e of obj.events) {
    if (!validEvent(e)) throw bad()
  }
  const out = {
    v: VERSION,
    reports,
    appeals,
    pending: obj.pending.map(copyChange),
    hides: hides.map(copyHide),
    published: { snapshot: copySnapshot(p.snapshot), at: p.at, moderatorDate: p.moderatorDate },
    events: obj.events.map((e) => ({ ...e }))
  }
  if (has(obj, 'forgetMedia')) out.forgetMedia = [...obj.forgetMedia]
  return out
}

// The anexo files forgetDeleted still has to unlink: unique report ids.
function validForgetMedia (list) {
  return Array.isArray(list) && list.length <= MAX_REPORTS && list.every(validId) && new Set(list).size === list.length
}

function readState (file, association) {
  const st = fs.lstatSync(file)
  if (!st.isFile()) throw new Error('moderação inválida')
  return fromJson(JSON.parse(fs.readFileSync(file, 'utf8')), association)
}

// Shallow copy for a mutation: rows and changes are replaced, never edited
// in place, so the current state stays intact until the write returned.
function cloneState (s) {
  const out = {
    v: VERSION,
    reports: dict(s.reports),
    appeals: dict(s.appeals),
    pending: [...s.pending],
    hides: [...s.hides],
    published: s.published,
    events: [...s.events]
  }
  if (has(s, 'forgetMedia')) out.forgetMedia = [...s.forgetMedia]
  return out
}

// Membership after applying `member`'s changes of `changes` in order.
function netState (published, changes, member) {
  let blocked = blockedSet(published.snapshot).has(member)
  for (const c of changes) {
    if (c.member === member) blocked = c.op === 'block'
  }
  return blocked
}

function netSet (s) {
  const set = blockedSet(s.published.snapshot)
  for (const c of s.pending) {
    if (c.op === 'block') set.add(c.member)
    else set.delete(c.member)
  }
  return set
}

function netBlockedCount (s) {
  return netSet(s).size
}

// The key a 'bloquear' row blocked.
function blockedKey (r) {
  return r.blocked === 'grupo' ? r.group : r.target
}

function lastIndexFor (changes, member) {
  for (let i = changes.length - 1; i >= 0; i--) {
    if (changes[i].member === member) return i
  }
  return -1
}

// What forgetDeleted(members) does to `s`, for every due member at once from
// one scan, so holdsDeleted answers from the same rules. A row is about a
// member through its `target` only: a group `writer` is a core key its
// author holds and could link as a second account. A key counts as blocked
// while the published list holds it or any pending change blocks it, so a
// pending unblock (even behind a claimed block) never takes evidence a
// cancel would need.
//   - About a due member: removed (`remove`), unless it was decided
//     'bloquear' and still backs a block of another key (a group): then it
//     is `kept`, stripped too when its reporter is due.
//   - Filed by a due member about a live target: an open row is removed; a
//     'bloquear' row backing a blocked key is stripped (`strip`: quote and
//     anexo stay); any other decided row becomes a `record` (stripped, with
//     no quote and no anexo), so decidedBefore and humanReversed still see
//     the decision. A decided row a pending change names that backs no
//     block is stripped if it is a block, else left as it is (a stripped
//     row keeps content only as a block). A stripped row whose key is no
//     longer blocked becomes a record too, whoever filed it, unless a
//     pending change names it. Records leave with their target.
//   - A row filed less than DAY_MS ago waits: the per-reporter daily budget
//     (checkBudget) counts stored rows. It waits alone, with the events that
//     name it: anyone can file a report about any key every day, so a recent
//     row holding the member would keep the older rows past the retention.
// `deferred`: rows to remove that a pending change or hide still names
// (validChangeRow and validHideRow need them until the ack); while one about a member
// waits, the other rows and the events about that member stay too, as
// humanReversed reads them in order. That hold ends at the operator's ack.
// -> { remove, strip, records, appeals, dropsEvent, events, deferred, kept }.
function deletedPlan (s, members, t) {
  const due = new Set(members)
  const named = new Set()
  for (const c of s.pending) for (const id of c.reportIds) named.add(id)
  for (const h of s.hides) for (const id of h.reportIds) named.add(id)
  const published = blockedSet(s.published.snapshot)
  const pendingBlocks = new Set(s.pending.filter((c) => c.op === 'block').map((c) => c.member))
  const isBlocked = (k) => published.has(k) || pendingBlocks.has(k)
  const recent = t - DAY_MS
  const remove = []
  const strip = []
  const records = []
  const waiting = new Set()
  const aboutOf = new Map()
  const candidates = []
  let deferred = 0
  let kept = 0
  for (const r of Object.values(s.reports)) {
    const about = due.has(r.target) ? r.target : null
    if (Date.parse(r.at) >= recent) continue
    const key = r.status === 'bloquear' ? blockedKey(r) : null
    const backs = key !== null && isBlocked(key)
    const content = r.quote !== '' || has(r, 'anexo')
    if (about !== null) {
      if (backs && key !== about) {
        kept++
        if (due.has(r.reporter)) strip.push(r.id)
        continue
      }
    } else if (due.has(r.reporter)) {
      if (r.status !== 'aberta') {
        if (backs || (named.has(r.id) && r.status === 'bloquear')) strip.push(r.id)
        else if (named.has(r.id)) deferred++
        else records.push(r.id)
        continue
      }
    } else {
      if (has(r, 'stripped') && !backs && content && !named.has(r.id)) records.push(r.id)
      continue
    }
    if (named.has(r.id)) {
      deferred++
      if (about !== null) waiting.add(about)
      continue
    }
    candidates.push([r.id, about])
  }
  // A member a named row waits for keeps every row about it this pass, so
  // its events never outlive the rows they name.
  for (const [id, about] of candidates) {
    if (about !== null && waiting.has(about)) {
      deferred++
      continue
    }
    remove.push(id)
    aboutOf.set(id, about)
  }
  const appealOf = new Map()
  for (const a of Object.values(s.appeals)) if (due.has(a.member)) appealOf.set(a.id, a.member)
  const dropsEvent = (e) => {
    if (has(e, 'member') && due.has(e.member)) return !waiting.has(e.member)
    if (has(e, 'reportId') && aboutOf.has(e.reportId)) return !waiting.has(aboutOf.get(e.reportId))
    if (has(e, 'appealId') && appealOf.has(e.appealId)) return !waiting.has(appealOf.get(e.appealId))
    return false
  }
  let events = 0
  for (const e of s.events) if (dropsEvent(e)) events++
  return { remove, strip, records, appeals: [...appealOf.keys()], dropsEvent, events, deferred, kept }
}

function planChanges (plan) {
  return plan.remove.length + plan.strip.length + plan.records.length + plan.appeals.length + plan.events > 0
}

// The first instant of the UTC month of `ms`: a stripped row's date, coarse
// so that with the directory's deletion date it does not point at the
// reporter.
function monthOf (ms) {
  const d = new Date(ms)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString()
}

// The fields a deleted reporter leaves on a row it filed (forgetDeleted).
function strippedRow (row, at) {
  const out = { ...row, reporter: null, text: '', nonce: null, signature: null, stripped: has(row, 'stripped') ? row.stripped : at }
  delete out.signer
  return out
}

// A decision record: what was decided about which target, with no content.
function recordRow (row, at) {
  const out = { ...strippedRow(row, at), quote: '' }
  delete out.anexo
  return out
}

function openModerationStore (dataDir, { now = Date.now, association } = {}) {
  if (!isHex(association, 32)) throw new TypeError('association must be 64 hex characters')
  association = association.toLowerCase()
  refuseSymlinkDir(dataDir)
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dataDir, 0o700)
  const file = path.join(dataDir, FILE)
  let state = null
  // Bumped by every write attempt (forgetDeleted's stale check).
  let revision = 0
  let failed = false
  let missing = false
  try {
    state = readState(file, association)
  } catch (err) {
    if (err.code === 'ENOENT') missing = true
    else failed = true
  }
  if (missing) {
    state = emptyState()
    writeJsonAtomic(file, toJson(state), 0o600)
  }
  const mediaDir = path.join(dataDir, MEDIA_DIR)
  let tail = Promise.resolve()

  // One in-process queue for every disk mutation, so two decisions never
  // read the same state and both write.
  function enqueue (fn) {
    const p = tail.then(fn)
    tail = p.catch(() => {})
    return p
  }

  function iso (ms) {
    return new Date(ms).toISOString()
  }

  function usable () {
    if (failed) throw fail('indisponivel')
  }

  function persist (next) {
    revision++
    try {
      writeJsonAtomic(file, toJson(next), 0o600)
    } catch (err) {
      resync()
      throw err
    }
    state = next
  }

  // After a failed write the file holds the previous state or `next`: reload
  // it; an unreadable file marks the store unavailable.
  function resync () {
    try {
      state = readState(file, association)
    } catch {
      failed = true
    }
  }

  function event (next, fields) {
    next.events.push({ at: iso(now()), ...fields })
    if (next.events.length > MAX_EVENTS) next.events.splice(0, next.events.length - MAX_EVENTS)
  }

  // One snapshot holds at most MAX_BLOCKED keys. Every mutation that can
  // raise the NET blocked count (appending a block, deleting an unclaimed
  // unblock, compensating a claimed unblock) runs this on `next` before
  // persist, so a refusal changes nothing and the operator is never handed a
  // list it cannot sign. A count already above the cap (the operator's own
  // `mod block` edits) does not refuse mutations that do not raise it.
  function checkCapacity (before, next) {
    const after = netBlockedCount(next)
    if (after > MAX_BLOCKED && after > before) throw fail('lotado')
  }

  // Moves `member` towards `blocked` in `next.pending` (plan D6). Equal to the
  // net state: nothing to do. Otherwise, when the member's last change is
  // unclaimed and dropping it reaches the wanted state, it is deleted (net
  // zero); else a change is appended. -> { change, kind } where kind is
  // 'igual', 'cancelado' or 'novo'.
  function setIntent (next, member, blocked, by, reportIds, appendedAction) {
    const op = blocked ? 'block' : 'unblock'
    if (netState(next.published, next.pending, member) === blocked) {
      event(next, { by, action: blocked ? 'ja-bloqueada' : 'ja-desbloqueada', member })
      return { change: null, kind: 'igual' }
    }
    const i = lastIndexFor(next.pending, member)
    if (i !== -1 && next.pending[i].claimedAt === null && next.pending[i].op !== op) {
      const without = next.pending.slice(0, i).concat(next.pending.slice(i + 1))
      if (netState(next.published, without, member) === blocked) {
        const dropped = next.pending[i]
        next.pending = without
        event(next, { by, action: 'cancelado', member, changeId: dropped.id })
        return { change: null, kind: 'cancelado' }
      }
    }
    if (next.pending.length >= MAX_PENDING) throw fail('lotado')
    const change = { id: newId(), op, member, by, at: iso(now()), reportIds: [...reportIds], claimedAt: null }
    next.pending.push(change)
    event(next, { by, action: appendedAction, member, changeId: change.id })
    return { change, kind: 'novo' }
  }

  // Queues post `seq` of diary `member` to be hidden for report `id` in
  // `next.hides`, reading only that post's rows in order: a hide already
  // last takes the report while unclaimed; an unclaimed unhide last is
  // dropped (net zero) and the report joins the unclaimed hide before it;
  // otherwise a hide is appended. Its events carry no member (see the
  // header). -> the row holding the report, or null.
  function queueHide (next, id, member, seq, by) {
    const rows = []
    for (let i = 0; i < next.hides.length; i++) {
      if (next.hides[i].member === member && next.hides[i].seq === seq) rows.push(i)
    }
    const last = rows.length > 0 ? rows[rows.length - 1] : -1
    if (last !== -1 && next.hides[last].op === 'hide') return joinHide(next, last, id)
    if (last !== -1 && next.hides[last].claimedAt === null) {
      const dropped = next.hides[last]
      next.hides = next.hides.slice(0, last).concat(next.hides.slice(last + 1))
      event(next, { by, action: 'cancelado', changeId: dropped.id })
      const before = rows.length > 1 ? rows[rows.length - 2] : -1
      return before !== -1 && next.hides[before].op === 'hide' ? joinHide(next, before, id) : null
    }
    if (next.hides.length >= MAX_PENDING_HIDES) throw fail('lotado')
    const row = { id: newId(), op: 'hide', member, seq, by, at: iso(now()), reportIds: [id], claimedAt: null }
    next.hides.push(row)
    event(next, { by, action: 'pedido', reportId: id, changeId: row.id })
    return row
  }

  // A claimed row may already be signed: the report no longer joins it.
  function joinHide (next, i, id) {
    const h = next.hides[i]
    if (h.claimedAt !== null) return null
    if (!h.reportIds.includes(id)) next.hides[i] = { ...h, reportIds: [...h.reportIds, id] }
    return next.hides[i]
  }

  // Writes the anexo bytes for report `id` (O_EXCL temp, fsync, rename, so a
  // crash leaves either no file or the whole one), before its row lands.
  function writeAnexo (id, bytes) {
    refuseSymlinkDir(mediaDir)
    const created = !fs.existsSync(mediaDir)
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(mediaDir, 0o700)
    if (created) fsyncDir(path.dirname(mediaDir))
    const dest = path.join(mediaDir, id)
    const tmp = dest + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      // writeSync may write less than asked: loop until every byte landed.
      let off = 0
      while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off)
      fs.fsyncSync(fd)
    } catch (err) {
      fs.closeSync(fd)
      try { fs.unlinkSync(tmp) } catch {}
      throw err
    }
    fs.closeSync(fd)
    fs.renameSync(tmp, dest)
    // The rename is durable only once the directory is: the row that lands
    // next must never point at a file a power cut took back. A failed sync
    // takes the file back, so no orphan escapes the cap.
    try {
      fsyncDir(mediaDir)
    } catch (err) {
      try { fs.unlinkSync(dest) } catch {}
      throw err
    }
  }

  // Persists `next` holding `report`; when the write failed and the reloaded
  // file does not hold the row, the anexo written for it goes too.
  function persistWithAnexo (next, report) {
    try {
      persist(next)
    } catch (err) {
      // Only a reload that worked can say the row is not on disk; when it
      // failed, keep the file (a stray file is better than lost evidence).
      if (!failed && !has(state.reports, report.id)) {
        try { fs.unlinkSync(path.join(mediaDir, report.id)) } catch {}
      }
      throw err
    }
  }

  function anexoCount (rows) {
    let n = 0
    for (const r of rows) if (has(r, 'anexo')) n++
    return n
  }

  // `anexo` (a group message only): { bytes, mime, sha256 }. `kind`
  // 'listing' (a Feira listing at `seq` on the target's diary) needs a seq
  // and takes no writer, group or anexo; left out, it is 'account' or 'post'.
  // `signer` (a core diary's signer, hex): only on a diary post or account
  // report with no anexo; the caller verified the signature under it.
  function add ({ reporter, target, seq = null, writer = null, group = null, reason, text = '', quote = '', signature, nonce, anexo = null, kind, signer = null } = {}) {
    return enqueue(() => {
      usable()
      if (kind !== undefined && kind !== 'listing') throw fail('pedido-invalido')
      if (kind === 'listing' && (seq === null || writer !== null || group !== null || anexo !== null)) throw fail('pedido-invalido')
      if (!isLowerHex(reporter, 32) || !isLowerHex(target, 32) || reporter === target) throw fail('pedido-invalido')
      if (seq !== null && !(Number.isInteger(seq) && seq >= 1 && seq <= SEQ_MAX)) throw fail('pedido-invalido')
      if (writer === null) {
        if (group !== null) throw fail('pedido-invalido')
      } else if (!isLowerHex(writer, 32) || !isLowerHex(group, 32) || seq === null) {
        throw fail('pedido-invalido')
      }
      if (!REASONS.includes(reason)) throw fail('pedido-invalido')
      if (!boundedText(text, TEXT_MAX, false)) throw fail('pedido-invalido')
      if (!boundedText(quote, QUOTE_MAX, true)) throw fail('pedido-invalido')
      if (seq === null && quote !== '') throw fail('pedido-invalido')
      if (!isLowerHex(signature, 64)) throw fail('pedido-invalido')
      if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw fail('pedido-invalido')
      const media = anexo === null ? null : anexoInput(anexo)
      if (anexo !== null && (media === null || writer === null)) throw fail('pedido-invalido')
      // A signer that does not own `reporter` would write a row the next load
      // refuses (validReportRow), taking the whole desk down.
      if (signer !== null && (!isLowerHex(signer, 32) || kind !== undefined || writer !== null || group !== null || anexo !== null || !isDiaryOfSigner(reporter, signer))) throw fail('pedido-invalido')

      // A retry of an add that already landed answers the same row, even
      // when the store is full or the reporter is at its daily cap. The
      // writer is part of the key: a diary post and a group message share
      // seq numbers, and so do two writer cores.
      // The anexo digest is part of the key, as for a dm: the same message
      // reported again with an image (the only evidence of a media-only
      // message) is a new report, not a duplicate of one without it.
      // The kind is part of it too: a post and a listing share seq numbers.
      const rowKind = kind === 'listing' ? 'listing' : seq === null ? 'account' : 'post'
      const rows = Object.values(state.reports)
      const sha = media === null ? null : media.row.sha256
      for (const r of rows) {
        if (r.status === 'aberta' && r.kind === rowKind && r.reporter === reporter && r.target === target && r.writer === writer && r.seq === seq &&
          (has(r, 'anexo') ? r.anexo.sha256 : null) === sha) {
          return { report: copyReport(r), duplicate: true }
        }
      }
      const t = checkBudget(rows, reporter)
      if (media !== null && anexoCount(rows) >= MAX_STORED_ANEXOS) throw fail('limite')

      const report = {
        id: newId(),
        at: iso(t),
        kind: rowKind,
        target,
        seq,
        quote,
        reporter,
        reason,
        text,
        nonce,
        signature,
        status: 'aberta',
        decidedBy: null,
        decidedAt: null,
        note: '',
        writer,
        group,
        blocked: null
      }
      if (signer !== null) report.signer = signer
      if (media !== null) {
        report.anexo = media.row
        writeAnexo(report.id, media.bytes)
      }
      const next = cloneState(state)
      next.reports[report.id] = report
      persistWithAnexo(next, report)
      return { report: copyReport(report), duplicate: false }
    })
  }

  // Evidence is never evicted for room: retention belongs to issue #38 and,
  // for a deleted account, to forgetDeleted. One daily budget per reporter
  // covers every kind of report (a stripped row has no reporter). -> now
  function checkBudget (rows, reporter) {
    let open = 0
    for (const r of rows) if (r.status === 'aberta') open++
    if (open >= MAX_REPORTS || rows.length >= MAX_STORED_REPORTS) throw fail('limite')
    const t = now()
    let today = 0
    for (const r of rows) {
      if (r.reporter === reporter && Date.parse(r.at) >= t - DAY_MS) today++
    }
    if (today >= MAX_PER_REPORTER_DAY) throw fail('limite-denuncias')
    return t
  }

  // A private message report (kind 'dm'). The quote is required unless an
  // anexo ({ bytes, mime, sha256 }) is: one of them is the only evidence,
  // since the message is on no diary.
  function addDm ({ reporter, target, reason, text = '', quote, signature, nonce, anexo = null } = {}) {
    return enqueue(() => {
      usable()
      if (!isLowerHex(reporter, 32) || !isLowerHex(target, 32) || reporter === target) throw fail('pedido-invalido')
      if (!REASONS.includes(reason)) throw fail('pedido-invalido')
      if (!boundedText(text, TEXT_MAX, false)) throw fail('pedido-invalido')
      const media = anexo === null ? null : anexoInput(anexo)
      if (anexo !== null && media === null) throw fail('pedido-invalido')
      if (!boundedText(quote, QUOTE_MAX, true) || (quote === '' && media === null)) throw fail('pedido-invalido')
      if (!isLowerHex(signature, 64)) throw fail('pedido-invalido')
      if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw fail('pedido-invalido')
      const rows = Object.values(state.reports)
      const sha = media === null ? null : media.row.sha256
      for (const r of rows) {
        if (r.status === 'aberta' && r.kind === 'dm' && r.reporter === reporter && r.target === target && r.quote === quote &&
          (has(r, 'anexo') ? r.anexo.sha256 : null) === sha) {
          return { report: copyReport(r), duplicate: true }
        }
      }
      const t = checkBudget(rows, reporter)
      if (media !== null && anexoCount(rows) >= MAX_STORED_ANEXOS) throw fail('limite')
      const report = {
        id: newId(),
        at: iso(t),
        kind: 'dm',
        reporter,
        target,
        reason,
        text,
        quote,
        nonce,
        signature,
        status: 'aberta',
        decidedBy: null,
        decidedAt: null,
        note: '',
        blocked: null
      }
      if (media !== null) {
        report.anexo = media.row
        writeAnexo(report.id, media.bytes)
      }
      const next = cloneState(state)
      next.reports[report.id] = report
      persistWithAnexo(next, report)
      return { report: copyReport(report), duplicate: false }
    })
  }

  // The anexo of report `id` as stored -> { bytes, mime }, or null when the
  // row has none or the file is missing, not a plain file, or no longer
  // hashes to the digest the reporter signed. Local disk only.
  function anexoOf (id) {
    usable()
    if (typeof id !== 'string' || !validId(id) || !has(state.reports, id)) return null
    const r = state.reports[id]
    if (!has(r, 'anexo')) return null
    try {
      const file = path.join(mediaDir, id)
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.size !== r.anexo.size) return null
      const bytes = fs.readFileSync(file)
      if (bytes.length !== r.anexo.size) return null
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== r.anexo.sha256) return null
      return { bytes, mime: r.anexo.mime }
    } catch {
      return null
    }
  }

  // 'aberta': oldest first (legal deadlines run from the oldest report,
  // docs/design.md "Moderação e obrigações legais"); 'decidida': newest
  // decision first. `exclude` (a member key) leaves out the cases about that
  // member or filed from it BEFORE the cut at
  // `limit`, so `truncated` counts only what the caller may see.
  function list ({ status = 'aberta', limit = LIST_DEFAULT, exclude = null } = {}) {
    usable()
    if (status !== 'aberta' && status !== 'decidida') throw fail('pedido-invalido')
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REPORTS) throw fail('pedido-invalido')
    if (exclude !== null && typeof exclude !== 'string') throw fail('pedido-invalido')
    const rows = Object.values(state.reports).filter((r) => exclude === null || (r.target !== exclude && r.reporter !== exclude))
    let out
    if (status === 'aberta') {
      out = rows.filter((r) => r.status === 'aberta')
      out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    } else {
      out = rows.filter((r) => r.status !== 'aberta')
      out.sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt))
    }
    return { reports: out.slice(0, limit).map(copyReport), truncated: out.length > limit }
  }

  function get (id) {
    usable()
    if (typeof id !== 'string' || !has(state.reports, id)) return null
    return copyReport(state.reports[id])
  }

  // The e-mails (`decidedBy`) of the humans who decided a 'bloquear' report
  // that blocked `member`'s diary or group root. A moderator in this set does
  // not review the member's appeal. The AI is not a person and is left out.
  function blockerMap () {
    const out = new Map()
    for (const r of Object.values(state.reports)) {
      if (r.status !== 'bloquear' || r.decidedBy === AI_ACTOR) continue
      const key = blockedKey(r)
      if (!out.has(key)) out.set(key, new Set())
      out.get(key).add(r.decidedBy)
    }
    return out
  }

  // An Excluir conta block still waiting for the operator.
  function ownerPending (member) {
    return state.pending.some((c) => c.member === member && c.by === OWNER_ACTOR)
  }

  // An appeal still open for a key that is no longer blocked (unblocked,
  // cancelled, or dropped by the operator's list) has nothing left to
  // decide: closed, so a new block starts without it.
  function closeEnded (next, by) {
    let blocked = null
    for (const a of Object.values(next.appeals)) {
      if (a.status !== 'aberta') continue
      if (blocked === null) blocked = netSet(next)
      if (blocked.has(a.member)) continue
      next.appeals[a.id] = { ...a, status: 'encerrado', decidedBy: by, decidedAt: iso(now()), note: '' }
      event(next, { by, action: 'recurso-encerrado', member: a.member, appealId: a.id })
    }
  }

  // A member's appeal. Only a blocked member (published, or with a pending
  // block) may appeal, once per block and not again within APPEAL_WINDOW_MS
  // of a denial. A retry of the open one answers the same row ('duplicate'),
  // even when the desk is full.
  function addAppeal ({ member, text = '', signature, nonce } = {}) {
    return enqueue(() => {
      usable()
      if (!isLowerHex(member, 32) || !boundedText(text, APPEAL_TEXT_MAX, true)) throw fail('pedido-invalido')
      if (!isLowerHex(signature, 64)) throw fail('pedido-invalido')
      if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw fail('pedido-invalido')
      const rows = Object.values(state.appeals)
      const mine = rows.filter((a) => a.member === member)
      // The block is the member's own Excluir conta request: no appeal undoes it.
      if (ownerPending(member)) throw fail('conta-excluida')
      if (!netState(state.published, state.pending, member)) throw fail('nao-bloqueado')
      const open = mine.find((a) => a.status === 'aberta')
      if (open) return { appeal: { ...open }, duplicate: true }
      const t = now()
      if (mine.some((a) => a.status === 'negado' && Date.parse(a.decidedAt) >= t - APPEAL_WINDOW_MS)) throw fail('limite-recursos')
      let waiting = 0
      for (const a of rows) if (a.status === 'aberta') waiting++
      if (waiting >= MAX_APPEALS || rows.length >= MAX_STORED_APPEALS) throw fail('limite')
      const appeal = {
        id: newId(),
        at: iso(t),
        member,
        text,
        nonce,
        signature,
        status: 'aberta',
        decidedBy: null,
        decidedAt: null,
        note: ''
      }
      const next = cloneState(state)
      next.appeals[appeal.id] = appeal
      persist(next)
      return { appeal: { ...appeal }, duplicate: false }
    })
  }

  // Same order as list(): open ones oldest first, decided ones newest first.
  // `exclude` (a member key) hides the appeal of that member; `excludeBy` (a
  // moderator's e-mail) hides the appeals of members that moderator blocked.
  // Both cut BEFORE `limit`, so `truncated` counts only what the caller may
  // see.
  function listAppeals ({ status = 'aberta', limit = LIST_DEFAULT, exclude = null, excludeBy = null } = {}) {
    usable()
    if (status !== 'aberta' && status !== 'decidida') throw fail('pedido-invalido')
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_APPEALS) throw fail('pedido-invalido')
    if (exclude !== null && typeof exclude !== 'string') throw fail('pedido-invalido')
    if (excludeBy !== null && typeof excludeBy !== 'string') throw fail('pedido-invalido')
    let out = Object.values(state.appeals).filter((a) => (status === 'aberta') === (a.status === 'aberta') && (exclude === null || a.member !== exclude))
    if (excludeBy !== null) {
      const by = blockerMap()
      out = out.filter((a) => !(by.has(a.member) && by.get(a.member).has(excludeBy)))
    }
    if (status === 'aberta') out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    else out.sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt))
    return { appeals: out.slice(0, limit).map((a) => ({ ...a })), truncated: out.length > limit }
  }

  function getAppeal (id) {
    usable()
    if (typeof id !== 'string' || !has(state.appeals, id)) return null
    return { ...state.appeals[id] }
  }

  // The deciding moderators of the member's block, for the panel's rule.
  function blockedBy (member) {
    usable()
    return [...(blockerMap().get(member) || [])]
  }

  // -> { appeal, change | null }. 'aceitar' appends an 'unblock' change as
  // the panel's "Desbloquear" does (or reports the member as already
  // unblocked); 'negar' touches no pending change.
  function decideAppeal (id, { decision, by, note = '' } = {}) {
    return enqueue(() => {
      usable()
      if (typeof id !== 'string' || !has(state.appeals, id) || state.appeals[id].status !== 'aberta') throw fail('nao-encontrado')
      if (!has(APPEAL_DECISIONS, decision) || !validBy(by)) throw fail('pedido-invalido')
      if (!boundedText(note, NOTE_MAX, true)) throw fail('pedido-invalido')
      const current = state.appeals[id]
      if (decision === 'aceitar' && ownerPending(current.member)) throw fail('conta-excluida')
      const before = netBlockedCount(state)
      const next = cloneState(state)
      const appeal = { ...current, status: APPEAL_DECISIONS[decision], decidedBy: by, decidedAt: iso(now()), note }
      next.appeals[id] = appeal
      event(next, { by, action: decision === 'aceitar' ? 'recurso-aceito' : 'recurso-negado', member: current.member, appealId: id })
      let change = null
      if (decision === 'aceitar') change = setIntent(next, current.member, false, by, [], 'pedido').change
      checkCapacity(before, next)
      persist(next)
      return { appeal: { ...appeal }, change: change === null ? null : copyChange(change) }
    })
  }

  // -> { report, change | null }. 'descartar' never touches pending changes.
  // `block` 'grupo' (a group report only) blocks the group root key instead
  // of the author's diary. 'ocultar' (a person, on a report of a post on the
  // author's diary) queues a hide instead and touches no block:
  // -> { report, change: null, hide | null }.
  function decide (id, { decision, by, note = '', block = 'diario' } = {}) {
    return enqueue(() => {
      usable()
      if (typeof id !== 'string' || !has(state.reports, id) || state.reports[id].status !== 'aberta') {
        throw fail('nao-encontrado')
      }
      if (decision === 'ocultar') {
        const r = state.reports[id]
        if (by === AI_ACTOR || by === OWNER_ACTOR || block !== 'diario') throw fail('pedido-invalido')
        if (r.kind !== 'post' || r.writer !== null || r.group !== null || !Number.isInteger(r.seq)) throw fail('pedido-invalido')
      }
      // A report a person reopened is theirs: the AI never decides it again,
      // whatever the worker thinks (answered as if a person decided first).
      if (by === AI_ACTOR && (has(state.reports[id], 'reopened') || wasReopened(id))) throw fail('nao-encontrado')
      if (!DECIDE_DECISIONS.includes(decision) || !validBy(by)) throw fail('pedido-invalido')
      if (!boundedText(note, NOTE_MAX, true)) throw fail('pedido-invalido')
      if (!BLOCK_TARGETS.includes(block)) throw fail('pedido-invalido')
      if (block === 'grupo' && (state.reports[id].kind === 'dm' || state.reports[id].group === null)) throw fail('pedido-invalido')
      const blockKey = block === 'grupo' ? state.reports[id].group : state.reports[id].target
      const before = netBlockedCount(state)
      const next = cloneState(state)
      const report = { ...state.reports[id], status: decision, decidedBy: by, decidedAt: iso(now()), note, blocked: decision === 'bloquear' ? block : null }
      next.reports[id] = report
      event(next, { by, action: decision, reportId: id })
      if (decision === 'ocultar') {
        const hide = queueHide(next, id, report.target, report.seq, by)
        persist(next)
        return { report: copyReport(report), change: null, hide: hide === null ? null : copyHide(hide) }
      }
      let change = null
      if (decision === 'bloquear') {
        const r = setIntent(next, blockKey, true, by, [id], 'pedido')
        change = r.change
        if (r.kind === 'igual') {
          // Already blocked (or about to be): the report still joins the
          // member's last block change while the operator has not pulled it.
          // A reopened report may already be in it (the AI's own block): a
          // repeated id would make the file unreadable on the next load.
          const i = lastIndexFor(next.pending, blockKey)
          if (i !== -1 && next.pending[i].op === 'block' && next.pending[i].claimedAt === null) {
            const c = next.pending[i]
            if (!c.reportIds.includes(id)) next.pending[i] = { ...c, reportIds: [...c.reportIds, id] }
            change = next.pending[i]
          }
        }
      }
      checkCapacity(before, next)
      persist(next)
      return { report: copyReport(report), change: change === null ? null : copyChange(change) }
    })
  }

  // The panel's "Reabrir": a person sends a report the AI decided back to
  // the open queue. Only the row changes. A block the AI asked for stays
  // (pending or published) until a person uses Desbloquear or cancels the
  // change: reopening never unblocks, cancels or publishes anything, and
  // the AI can never call it. The row's `reopened` marker (never removed)
  // keeps the AI off the row, with the 'reaberto' event as a second signal
  // (decide() above, reopenedIds() for the worker). -> { report }.
  function reopen (id, { by } = {}) {
    return enqueue(() => {
      usable()
      if (!validBy(by) || by === AI_ACTOR || by === OWNER_ACTOR) throw fail('pedido-invalido')
      if (typeof id !== 'string' || !has(state.reports, id)) throw fail('nao-encontrado')
      const current = state.reports[id]
      // Already open: another moderator reopened it first.
      if (current.status === 'aberta') throw fail('ja-revertido')
      if (current.decidedBy !== AI_ACTOR) throw fail('sem-permissao')
      // A stripped row lost the reporter's signature: it can never be open
      // evidence again (validReportRow), so it stays decided.
      if (has(current, 'stripped')) throw fail('sem-permissao')
      const next = cloneState(state)
      const reopened = { at: iso(now()), action: current.status, decidedAt: current.decidedAt }
      const report = { ...current, status: 'aberta', decidedBy: null, decidedAt: null, note: '', blocked: null, reopened }
      next.reports[id] = report
      event(next, { by, action: 'reaberto', reportId: id })
      persist(next)
      return { report: copyReport(report) }
    })
  }

  function wasReopened (id) {
    return state.events.some((e) => e.action === 'reaberto' && e.reportId === id)
  }

  // Read-only: the ids of the reports a person reopened: every row with a
  // `reopened` marker, plus any retained 'reaberto' event (MAX_EVENTS). The
  // triage worker leaves them to a person.
  function reopenedIds () {
    usable()
    const out = new Set()
    for (const r of Object.values(state.reports)) if (has(r, 'reopened')) out.add(r.id)
    for (const e of state.events) if (e.action === 'reaberto') out.add(e.reportId)
    return [...out]
  }

  // The panel's "Desbloquear". The member must be in the published list or
  // have a pending change. -> { change | null }.
  function unblock (member, { by } = {}) {
    return enqueue(() => {
      usable()
      if (!validBy(by)) throw fail('pedido-invalido')
      if (!isLowerHex(member, 32)) throw fail('nao-encontrado')
      const listed = blockedSet(state.published.snapshot).has(member)
      if (!listed && lastIndexFor(state.pending, member) === -1) throw fail('nao-encontrado')
      // An Excluir conta block waiting for the operator: only the operator's
      // own `mod unblock`, at a terminal, may undo a deletion.
      if (ownerPending(member)) throw fail('conta-excluida')
      const before = netBlockedCount(state)
      const next = cloneState(state)
      const { change } = setIntent(next, member, false, by, [], 'pedido')
      closeEnded(next, by)
      checkCapacity(before, next)
      persist(next)
      return { change: change === null ? null : copyChange(change) }
    })
  }

  // Excluir conta: a block of the member's own diary, asked by the member
  // (by OWNER_ACTOR, no report). Already in the published list, or an owner
  // block already pending: nothing new ('igual'). Blocked only through
  // someone else's pending change (a moderator's or the AI's), the owner's
  // block is appended anyway: the panel can then never drop the deletion
  // (cancel refuses an owner change) and `mod apply --yes` signs it (an
  // AI-only block would wait for a terminal). -> { change | null, kind }.
  function requestDeletion (member) {
    return enqueue(() => {
      usable()
      if (!isLowerHex(member, 32)) throw fail('pedido-invalido')
      if (state.pending.some((c) => c.member === member && c.op === 'block' && c.by === OWNER_ACTOR)) return { change: null, kind: 'igual' }
      const before = netBlockedCount(state)
      const next = cloneState(state)
      let { change, kind } = setIntent(next, member, true, OWNER_ACTOR, [], 'exclusao')
      if (change === null && !blockedSet(next.published.snapshot).has(member)) {
        if (next.pending.length >= MAX_PENDING) throw fail('lotado')
        change = { id: newId(), op: 'block', member, by: OWNER_ACTOR, at: iso(now()), reportIds: [], claimedAt: null }
        next.pending.push(change)
        event(next, { by: OWNER_ACTOR, action: 'exclusao', member, changeId: change.id })
        kind = 'novo'
      }
      checkCapacity(before, next)
      persist(next)
      return { change: change === null ? null : copyChange(change), kind }
    })
  }

  // An unclaimed change is deleted. A claimed one is never deleted (the
  // operator may already have signed it): the change that brings the member
  // back to the state it would have without this one is appended instead
  // ('compensado'), and the next apply undoes the decision. A hide row
  // (`hides`) follows the same rules per post: -> { change: null, hide }.
  function cancel (changeId, { by } = {}) {
    return enqueue(() => {
      usable()
      if (!validBy(by)) throw fail('pedido-invalido')
      const i = typeof changeId === 'string' ? state.pending.findIndex((c) => c.id === changeId) : -1
      if (i === -1) return cancelHide(changeId, by)
      const c = state.pending[i]
      if (c.by === OWNER_ACTOR) throw fail('conta-excluida')
      const before = netBlockedCount(state)
      const next = cloneState(state)
      let change = null
      if (c.claimedAt === null) {
        next.pending.splice(i, 1)
        event(next, { by, action: 'cancelado', member: c.member, changeId: c.id })
      } else {
        const without = state.pending.slice(0, i).concat(state.pending.slice(i + 1))
        const wanted = netState(state.published, without, c.member)
        // A later change already reverses this one: "cancelling" it would
        // record nothing, and a later cancel of that change would bring this
        // cancelled decision back. Refused instead of a silent success.
        if (netState(state.published, state.pending, c.member) === wanted) throw fail('ja-revertido')
        change = setIntent(next, c.member, wanted, by, [], 'compensado').change
      }
      closeEnded(next, by)
      checkCapacity(before, next)
      persist(next)
      return { change: change === null ? null : copyChange(change) }
    })
  }

  // Runs inside cancel()'s queue turn. The report rows stay as decided.
  function cancelHide (id, by) {
    const j = typeof id === 'string' ? state.hides.findIndex((h) => h.id === id) : -1
    if (j === -1) throw fail('nao-encontrado')
    if (by === AI_ACTOR || by === OWNER_ACTOR) throw fail('pedido-invalido')
    const h = state.hides[j]
    const next = cloneState(state)
    let hide = null
    if (h.claimedAt === null) {
      next.hides.splice(j, 1)
      event(next, { by, action: 'cancelado', changeId: h.id })
    } else {
      let last = -1
      for (let k = 0; k < state.hides.length; k++) {
        if (state.hides[k].member === h.member && state.hides[k].seq === h.seq) last = k
      }
      // A later row of the post already reverses this one.
      if (last !== j) throw fail('ja-revertido')
      if (next.hides.length >= MAX_PENDING_HIDES) throw fail('lotado')
      hide = { id: newId(), op: h.op === 'hide' ? 'unhide' : 'hide', member: h.member, seq: h.seq, by, at: iso(now()), reportIds: [], claimedAt: null }
      next.hides.push(hide)
      event(next, { by, action: 'compensado', changeId: hide.id })
    }
    persist(next)
    return { change: null, hide: hide === null ? null : copyHide(hide) }
  }

  // For the panel: every change and every hide in insertion order, claimed
  // or not.
  function pending () {
    usable()
    return {
      changes: state.pending.map(copyChange),
      hides: state.hides.map(copyHide),
      published: { snapshot: copySnapshot(state.published.snapshot), at: state.published.at }
    }
  }

  // For the operator's `mod apply` (plan D1): every pending change (at most
  // MAX_PENDING, oldest first) projected to { id, op, member, at, actor },
  // each marked claimed (persisted) so a later cancel compensates instead of
  // deleting. A claimed change that is never acked is returned again.
  // `actor` is AI_ACTOR ('ia') when the triage worker created the change and
  // OWNER_ACTOR ('titular') for an Excluir conta request, and
  // 'pessoa' otherwise; the moderator's `by` (an e-mail) never leaves the
  // store. A human report that later joins an AI-created block change (see
  // decide()) keeps by 'ia', so the operator still reads it as an AI block
  // (conservative: they look twice); the reverse keeps 'pessoa'.
  // With `hides: true` (an operator binary that signs the hidden-posts list)
  // every hide row is claimed in the same write and returned as { id, op,
  // post: '<member>:<seq>', at, actor: 'pessoa' }; without it no hide row is
  // claimed, so an older operator binary never strands one.
  function pull ({ hides = false } = {}) {
    return enqueue(() => {
      usable()
      const changes = state.pending.slice(0, MAX_PENDING)
      const hideRows = hides === true ? state.hides : []
      if (changes.length > 0 || hideRows.length > 0) {
        const t = iso(now())
        const next = cloneState(state)
        next.pending = state.pending.map((c, i) => i < MAX_PENDING ? { ...c, claimedAt: t } : c)
        if (hideRows.length > 0) next.hides = state.hides.map((h) => ({ ...h, claimedAt: t }))
        event(next, { by: 'operador', action: 'enviado' })
        persist(next)
      }
      const out = {
        changes: changes.map(({ id, op, member, at, by }) => ({ id, op, member, at, actor: by === AI_ACTOR || by === OWNER_ACTOR ? by : HUMAN_ACTOR })),
        published: { snapshot: copySnapshot(state.published.snapshot) }
      }
      if (hides === true) out.hides = hideRows.map(({ id, op, member, seq, at }) => ({ id, op, post: hiddenRef(member, seq), at, actor: HUMAN_ACTOR }))
      return out
    })
  }

  // The operator applied `changeIds` in `snapshot` and published it. Rules
  // (the operator's list is authoritative, it may also hold blocks made with
  // `mod block` outside the panel):
  //   - the snapshot verifies for the association, its moderator is the
  //     certificate's, and it is not older than the mirror ('defasado');
  //   - every id is pending and, per member, the listed ids are the oldest of
  //     that member's changes (a prefix), so no later intent is skipped;
  //   - per member, the state after its LAST listed change matches the
  //     snapshot (a claimed block followed by its compensation means "not
  //     blocked");
  //   - keys the snapshot adds or drops that are in no listed change are the
  //     operator's own edits and are accepted as they are;
  //   - listed hide rows need `hiddenList`, the hidden-posts list the same
  //     moderator signed, and follow the same prefix and agreement rules per
  //     post; posts it holds that no listed row names are the operator's own
  //     edits. A list with no hide id listed is refused.
  // Nothing is written unless every check passes.
  function ack ({ changeIds, snapshot, moderatorCert, hiddenList } = {}) {
    return enqueue(() => {
      usable()
      if (!verifySnapshot(snapshot, association).ok) throw fail('assinatura-invalida')
      if (!verifyModeratorCert(moderatorCert, association).ok) throw fail('assinatura-invalida')
      if (snapshot.moderator !== moderatorCert.moderator) throw fail('pedido-invalido')
      const verdict = acceptSnapshot(state.published.snapshot, snapshot, association)
      const same = !verdict.ok && verdict.reason === 'same'
      if (!verdict.ok && !same) {
        if (verdict.reason === 'stale') throw fail('defasado')
        throw fail('assinatura-invalida')
      }
      if (!Array.isArray(changeIds) || changeIds.length > MAX_PENDING + MAX_PENDING_HIDES) throw fail('pedido-invalido')
      const listed = new Set()
      for (const id of changeIds) {
        if (typeof id !== 'string' || listed.has(id)) throw fail('pedido-invalido')
        listed.add(id)
      }
      const hideIds = new Set()
      for (const h of state.hides) {
        if (listed.has(h.id)) {
          hideIds.add(h.id)
          listed.delete(h.id)
        }
      }
      const withList = hiddenList !== undefined && hiddenList !== null
      if (hideIds.size > 0) {
        if (!withList) throw fail('pedido-invalido')
        if (!verifyHiddenList(hiddenList, association).ok) throw fail('assinatura-invalida')
        if (hiddenList.moderator !== moderatorCert.moderator) throw fail('pedido-invalido')
        const finalHide = new Map()
        const skippedHide = new Set()
        for (const h of state.hides) {
          const ref = hiddenRef(h.member, h.seq)
          if (hideIds.has(h.id)) {
            if (skippedHide.has(ref)) throw fail('pedido-invalido')
            finalHide.set(ref, h.op === 'hide')
          } else {
            skippedHide.add(ref)
          }
        }
        const inHidden = new Set(hiddenList.hiddenPosts)
        for (const [ref, hidden] of finalHide) {
          if (inHidden.has(ref) !== hidden) throw fail('pedido-invalido')
        }
      } else if (withList) {
        throw fail('pedido-invalido')
      }
      const final = new Map()
      const skipped = new Set()
      for (const c of state.pending) {
        if (listed.has(c.id)) {
          if (skipped.has(c.member)) throw fail('pedido-invalido')
          final.set(c.member, c.op === 'block')
          listed.delete(c.id)
        } else {
          skipped.add(c.member)
        }
      }
      if (listed.size > 0) throw fail('pedido-invalido')
      const inList = blockedSet(snapshot)
      for (const [member, blocked] of final) {
        if (inList.has(member) !== blocked) throw fail('pedido-invalido')
      }
      if (same && changeIds.length === 0) return { ok: true, seq: snapshot.seq }
      const ids = new Set(changeIds)
      const next = cloneState(state)
      next.pending = state.pending.filter((c) => !ids.has(c.id))
      next.hides = state.hides.filter((h) => !ids.has(h.id))
      const copy = copySnapshot(snapshot)
      next.published = { snapshot: copy, at: iso(now()), moderatorDate: copy.moderatorDate }
      event(next, { by: 'operador', action: 'aplicado', seq: copy.seq })
      closeEnded(next, 'operador')
      persist(next)
      return { ok: true, seq: copy.seq }
    })
  }

  // The moderatorDate of the last acked snapshot ('' when none): T26 refuses
  // a moderator certificate older than this (plan D3).
  function newestModeratorDate () {
    usable()
    return state.published.moderatorDate
  }

  // Every key a 'bloquear' row blocked as a group root, over all stored
  // rows (not a listing window), so the panel labels an old group block
  // 'grupo' too.
  function groupKeys () {
    usable()
    const groups = new Set()
    for (const r of Object.values(state.reports)) {
      if (r.status === 'bloquear' && r.blocked === 'grupo') groups.add(r.group)
    }
    return groups
  }

  // The published list, sorted, each member with its 'bloquear' report ids
  // and `kind`: 'grupo' when a report blocked it as a group root, else
  // 'conta' (a key blocked outside the panel included).
  function blocked () {
    usable()
    const byMember = new Map()
    for (const r of Object.values(state.reports)) {
      if (r.status !== 'bloquear') continue
      const member = blockedKey(r)
      if (!byMember.has(member)) byMember.set(member, [])
      byMember.get(member).push(r.id)
    }
    const groups = groupKeys()
    return [...blockedSet(state.published.snapshot)].sort().map((member) => ({
      member,
      reportIds: byMember.get(member) || [],
      kind: groups.has(member) ? 'grupo' : 'conta'
    }))
  }

  // Read-only, for the phone rule: is `member` in the published list, or
  // does any change for it still wait for the operator? Excluir conta's own
  // block (by OWNER_ACTOR) counts too: a 'bloquear' decided while it waits
  // joins it. An unblock still waiting does not let go of a number, even
  // next to the claimed block it lifts: it may be cancelled, and the burn
  // itself is only lifted by the published list. An invalid member is false.
  function held (member) {
    usable()
    if (!isLowerHex(member, 32)) return false
    if (blockedSet(state.published.snapshot).has(member)) return true
    return state.pending.some((c) => c.member === member)
  }

  // Read-only: how many 'bloquear' reports blocked `member` with a decision
  // at or after `since` (canonical ISO, so strings compare in time order),
  // or all of them when `since` is null. An invalid member is 0.
  function blockReportsAfter (member, since) {
    usable()
    if (since !== null && !isCanonicalIso(since)) throw new TypeError('since must be null or a canonical ISO date')
    if (!isLowerHex(member, 32)) return 0
    let n = 0
    for (const r of Object.values(state.reports)) {
      if (r.status === 'bloquear' && blockedKey(r) === member && (since === null || r.decidedAt >= since)) n++
    }
    return n
  }

  function stats () {
    usable()
    let open = 0
    for (const r of Object.values(state.reports)) if (r.status === 'aberta') open++
    let appeals = 0
    for (const a of Object.values(state.appeals)) if (a.status === 'aberta') appeals++
    const s = state.published.snapshot
    return {
      open,
      appeals,
      pending: state.pending.length + state.hides.length,
      blocked: blockedSet(s).size,
      publishedSeq: s === null ? null : s.seq
    }
  }

  // Asked per key on every page fold and deletion pass, so each answer is
  // built once per state: a mutation replaces `state.published` and
  // `state.reports` (cloneState), never edits them, so their identity is the
  // revision.
  let blockedMemo = { snapshot: undefined, set: null }
  let targetsMemo = { reports: null, ids: null }

  // Same answer as blocked().some((b) => b.member === member).
  function isBlocked (member) {
    usable()
    const snapshot = state.published.snapshot
    if (blockedMemo.snapshot !== snapshot) blockedMemo = { snapshot, set: blockedSet(snapshot) }
    return blockedMemo.set.has(member)
  }

  // The ids of the reports whose target is `member` (exportRows({ member })
  // ids), for Excluir conta.
  function reportIdsAbout (member) {
    usable()
    if (targetsMemo.reports !== state.reports) {
      const ids = new Map()
      for (const r of Object.values(state.reports)) {
        if (!ids.has(r.target)) ids.set(r.target, [])
        ids.get(r.target).push(r.id)
      }
      targetsMemo = { reports: state.reports, ids }
    }
    const got = targetsMemo.ids.get(member)
    return got === undefined ? [] : got.slice()
  }

  // For the operator (LGPD access requests, legal orders): report rows with
  // their decision fields, optionally only those about `member`.
  function exportRows ({ member } = {}) {
    usable()
    const rows = Object.values(state.reports)
    return (member === undefined ? rows : rows.filter((r) => r.target === member)).map(copyReport)
  }

  // Read-only: has a human already reversed a block of `member`? The triage
  // worker asks this before blocking, so the AI never re-blocks a person a
  // human has already cleared or whose block a human cancelled. True when
  //   (a) a retained event records a human (by !== 'ia') 'cancelado' or
  //       'compensado' for the member;
  //   (b) the member has a pending unblock (a human asked for it: the AI
  //       never unblocks);
  //   (c) a report about the member was decided 'bloquear', yet the member
  //       is neither in the published list nor has a pending block: that
  //       block was decided and later undone. Report rows outlive the
  //       truncation of `events` at MAX_EVENTS, so this does too, until
  //       forgetDeleted removes the rows of a deleted member. A row a person
  //       reopened from an AI 'bloquear' counts too, whatever it says now:
  //       the AI blocked its `target` (the AI never blocks a group key).
  //   (d) a retained event records a human unblock request: a 'pedido' that
  //       decide() did not write (decide always writes its 'bloquear' event
  //       right before its 'pedido'; unblock() writes the 'pedido' alone), or
  //       a human 'ja-desbloqueada'. This covers a member blocked outside the
  //       panel (`mod block`, no report) whose panel unblock was already
  //       acked, when (b) and (c) no longer see anything. A 'pedido' whose
  //       preceding event was truncated away counts too (conservative).
  // Known limits, both accepted for the pilot: (1) events are capped at
  // MAX_EVENTS, so a panel unblock of a key blocked outside the panel (no
  // report, rule (c) cannot see it) is forgotten once its 'pedido' ages out;
  // (2) events carry no op, so a human cancel of an UNBLOCK (or a re-block
  // that drops a pending unblock) also reads as a reversal. (2) only makes
  // the AI abstain and leave the case to a human, the safe direction.
  // An invalid member is false.
  function humanReversed (member) {
    usable()
    if (!isLowerHex(member, 32)) return false
    const events = state.events
    for (let i = 0; i < events.length; i++) {
      const e = events[i]
      if (e.member !== member || e.by === AI_ACTOR) continue
      if (e.action === 'cancelado' || e.action === 'compensado' || e.action === 'ja-desbloqueada') return true
      if (e.action === 'pedido') {
        const prev = i > 0 ? events[i - 1] : null
        if (!(prev && prev.action === 'bloquear' && prev.by === e.by)) return true
      }
    }
    let pendingBlock = false
    for (const c of state.pending) {
      if (c.member !== member) continue
      if (c.op === 'unblock') return true
      pendingBlock = true
    }
    if (pendingBlock || blockedSet(state.published.snapshot).has(member)) return false
    for (const r of Object.values(state.reports)) {
      if (r.status === 'bloquear' && blockedKey(r) === member) return true
      if (has(r, 'reopened') && r.reopened.action === 'bloquear' && r.target === member) return true
    }
    return false
  }

  // Read-only, for the deletion sweep: would forgetDeleted(member) change
  // anything? A row left alone or waiting for an ack does not count, so the
  // sweep does not call it every hour for nothing.
  // `members`: one key or the list of keys a pass handles; an empty list or
  // an invalid key is refused, as in forgetDeleted.
  function holdsDeleted (members) {
    usable()
    const list = memberList(members)
    return planChanges(deletedPlan(state, list, now())) || mediaToForget().length > 0
  }

  function memberList (members) {
    const list = Array.isArray(members) ? members : [members]
    if (list.length === 0 || !list.every((m) => isLowerHex(m, 32))) throw fail('pedido-invalido')
    return list
  }

  function mediaToForget () {
    return has(state, 'forgetMedia') ? state.forgetMedia : []
  }

  // Unlinks the files `forgetMedia` lists, skipping an id whose row holds an
  // anexo again; a missing file counts as done (a crash after the unlink).
  // The directory is synced before the write that shortens the list, so a
  // power cut never brings back a file the list no longer names; a failed
  // sync keeps the whole list. Then one write keeps only the ids whose
  // unlink failed; a failed write leaves the list for the next call.
  // -> the number of files removed.
  function unlinkForgotten () {
    const list = mediaToForget()
    if (list.length === 0) return 0
    let files = 0
    let left = []
    try {
      refuseSymlinkDir(mediaDir)
      for (const id of list) {
        if (has(state.reports, id) && has(state.reports[id], 'anexo')) continue
        try {
          fs.unlinkSync(path.join(mediaDir, id))
          files++
        } catch (err) {
          if (err.code !== 'ENOENT') left.push(id)
        }
      }
      if (left.length < list.length) fsyncDir(mediaDir)
    } catch {
      left = [...list]
    }
    if (left.length === list.length) return files
    const next = cloneState(state)
    if (left.length > 0) next.forgetMedia = left
    else delete next.forgetMedia
    try {
      persist(next)
    } catch {}
    return files
  }

  // Six months after each account of `members` (one key or a list) was
  // deleted (./deletion.js decides when): one write applying deletedPlan
  // that also lists, in `forgetMedia`, the anexo files of the rows it
  // removed or made records; the files go after the write landed, and the
  // list with them (a crash or a failed unlink in between leaves the list,
  // which the next call finishes). Files are never inferred from absence: a
  // missing or older moderation.json deletes nothing. A second call
  // writes nothing. `revision`: revision() as the caller read it before its
  // phone sweep; any write since (an ack, a decision) may have changed what
  // a block rests on after the sweep looked, so the call then writes nothing
  // and answers `stale`.
  // -> { stale, reports, stripped, records, appeals, events, deferred, kept,
  // files, filesLeft }: `filesLeft` counts the ids still listed after this
  // call (an unlink that keeps failing), so the caller can log it.
  function forgetDeleted (members, { revision: seen } = {}) {
    return enqueue(() => {
      usable()
      const list = memberList(members)
      if (seen !== undefined && seen !== revision) return { stale: true, reports: 0, stripped: 0, records: 0, appeals: 0, events: 0, deferred: 0, kept: 0, files: 0, filesLeft: mediaToForget().length }
      const plan = deletedPlan(state, list, now())
      if (planChanges(plan)) {
        const next = cloneState(state)
        const at = monthOf(now())
        const media = [...mediaToForget()]
        for (const id of [...plan.remove, ...plan.records]) {
          if (has(state.reports[id], 'anexo') && !media.includes(id)) media.push(id)
        }
        if (media.length > 0) next.forgetMedia = media
        for (const id of plan.remove) delete next.reports[id]
        for (const id of plan.strip) next.reports[id] = strippedRow(state.reports[id], at)
        for (const id of plan.records) next.reports[id] = recordRow(state.reports[id], at)
        for (const id of plan.appeals) delete next.appeals[id]
        next.events = state.events.filter((e) => !plan.dropsEvent(e))
        persist(next)
      }
      const files = unlinkForgotten()
      return { stale: false, reports: plan.remove.length, stripped: plan.strip.length, records: plan.records.length, appeals: plan.appeals.length, events: plan.events, deferred: plan.deferred, kept: plan.kept, files, filesLeft: mediaToForget().length }
    })
  }

  function currentRevision () {
    return revision
  }

  return { revision: currentRevision, add, addDm, anexoOf, list, get, addAppeal, listAppeals, getAppeal, blockedBy, decideAppeal, decide, reopen, reopenedIds, unblock, requestDeletion, cancel, pending, pull, ack, newestModeratorDate, blocked, isBlocked, held, blockReportsAfter, groupKeys, stats, exportRows, reportIdsAbout, humanReversed, holdsDeleted, forgetDeleted }
}

module.exports = {
  FILE,
  MAX_REPORTS,
  MAX_PER_REPORTER_DAY,
  MAX_PENDING,
  MAX_PENDING_HIDES,
  MAX_APPEALS,
  APPEAL_WINDOW_MS,
  MAX_EVENTS,
  MAX_BLOCKED,
  NOTE_MAX,
  AI_ACTOR,
  OWNER_ACTOR,
  ANEXO_MAX_BYTES,
  ANEXO_MIMES,
  MAX_STORED_ANEXOS,
  isCleanText,
  openModerationStore
}

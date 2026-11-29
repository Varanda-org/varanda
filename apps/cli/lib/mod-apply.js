'use strict'

// `mod apply --server <origin>`: signs, on the operator's machine, the
// decisions moderators took in the account service's panel (README
// "Aplicar as decisões do painel"). The moderator secret never leaves this
// machine; the server only ever sees two signed requests and the public
// snapshot:
//
// 1. pull: GET api/challenge (op 'pull') for a single-use nonce, then POST
//    api/pull { cert, nonce, signature, hides: true } where the signature
//    binds the public origin, the association, the moderator, the nonce, the
//    op and the body bytes (packages/core/lib/mod-request.js; the signed
//    bytes stay canonicalBody('pull'), `hides` only asks for the hide queue).
//    The answer is exactly { changes: [{ id, op, member, at, actor }],
//    published: { snapshot } } (a server from before hides) or the same with
//    `hides: [{ id, op: 'hide'|'unhide', post, at, actor }]` beside
//    `changes`, change actor 'ia' (the AI triage decided), 'titular' (the
//    member asked to delete their own account, Excluir conta) or 'pessoa',
//    hide actor 'pessoa' only: the AI never hides, so any other actor makes
//    the whole answer invalid and nothing is signed.
// 2. reconcile: the local blocklist.json must not be behind the published
//    snapshot (a restored old backup would otherwise sign a seq peers ignore
//    as stale, or undo newer blocks); the changes are walked in `at` order
//    on the local blocked set.
// 2b. review: nothing the server returns is signed unseen. The net change of
//    each member is printed ('bloquear <k>' / 'desbloquear <k>', an unblock
//    of a key whose block was not made in the panel marked ' (bloqueada pela
//    operação)', a block every block change of which the AI made marked
//    ' (ia)', a block the member asked for marked ' (exclusão pedida pela
//    pessoa)', which is a human block that --yes signs; the AI never queues
//    an unblock). At a terminal the operator
//    confirms (and confirms those marked unblocks a second time); without
//    one only --yes runs, and it applies human blocks only (at most
//    MAX_UNATTENDED_BLOCKS of them): every member whose net effect is an
//    unblock, and every block no person made (all its block changes 'ia'),
//    is held, none of its change ids signed or acknowledged, so they stay
//    pending on the server for the next run at a terminal. A phished panel
//    session or a compromised server can thus queue unblocks, but no cron
//    run publishes them; and a cron run never publishes a block nobody read:
//    the AI learns from human blocks as if they judged the post, so sybil
//    accounts can poison its precedents into queueing a whole-account block
//    of an innocent member. A block with at least one human block change is
//    a human block and goes through --yes as before.
//    Then the net change of each post ('ocultar <ref>', 'desocultar <ref>',
//    an unhide of a post whose last hide was not the panel's marked ' (oculta
//    pela operação)' and confirmed a second time at a terminal). --yes never
//    changes a post's state: every post whose net effect is a hide or an
//    unhide is held, none of its ids signed or acknowledged. Only the account
//    server says that a ref '<diary>:<seq>' holds a post, and a node never
//    fetches a listed seq it does not hold, so a compromised server could
//    list a tombstone or a future seq of the author; a person signs every
//    hide and unhide at a terminal. --yes still acknowledges the rows that
//    change nothing (a hide and its compensating unhide) when the stored
//    lists can carry the ack; when they cannot (no hidden-posts.json, even
//    with --new-list, or no blocklist and no --new-list), every post is
//    held. Either way the block side runs as if there were no hides: the
//    hourly run is what signs human blocks and account deletions in time,
//    and a hide must never stall it.
// 2c. hides: when a hide id is acknowledged, ONE hidden-posts list (commands/
//    mod.js applyHidden, seq + 1) is signed first if the set changes, the
//    stored list is another moderator's (a rotation), there is none yet, or
//    either stored list predates the current certificate (a renewal; the
//    other one is re-signed with it): the ack carries the list and the
//    server takes only this moderator's.
// 3. one snapshot (commands/mod.js applySet, seq + 1), published to the
//    seeder by its Noise key (mod-publish.js), then the stored hidden-posts
//    list on channel 2. Only a delivered publish (both channels) is
//    acknowledged: the panel's queue empties only for lists the seeder
//    holds. An undelivered publish leaves the new lists written; the next run
//    finds the sets unchanged and republishes the same bytes before the ack.
// 4. ack: challenge (op 'ack'), then POST api/ack { cert, nonce, signature,
//    changeIds, snapshot }, plus hiddenList when changeIds names a hide (an
//    ack without one keeps the exact bytes it had before hides).
//
// Every request: 10 s, no redirect, JSON only, bounded body. The caller
// (commands/mod.js) holds the data-dir lock through all of it, so two
// operator commands never sign two snapshots with one seq.
const b4a = require('b4a')
const { UsageError } = require('@varanda/core/lib/errors')
const { verifySnapshot, validateSnapshotShape, compareSnapshots, blockedSet, parseHiddenRef, hiddenRef } = require('@varanda/core/lib/blocklist')
const { signModRequest, canonicalBody, canonicalSnapshot, canonicalHiddenList, isOrigin, NONCE_RE, CHANGE_ID_RE } = require('@varanda/core/lib/mod-request')
const { jsonLine } = require('@varanda/core/lib/safe')
const mod = require('./commands/mod')

const REQUEST_TIMEOUT_MS = 10000
// pull answers and ack bodies carry a whole snapshot (up to about 1.5 MiB):
// the service gives an ack body up to about 14.6 s to arrive
// (account/mod-routes.js ACK_READ_MAX_MS), so the whole request gets that
// plus room for the answer and the store write.
const TRANSFER_TIMEOUT_MS = 30000
const BODY_CAP = 524288
// D1: at most MAX_PENDING (1000) changes of at most ~220 bytes (64-character
// ids), MAX_HIDES hides of at most ~230 bytes and one snapshot of up to
// MAX_SNAPSHOT_BYTES (1179648) bytes: 220000 + 117760 + 1179648 bytes, so
// 1.5 MiB leaves about 55 KB of room.
const PULL_BODY_CAP = 1572864
const MAX_CHANGES = 1000
// account/moderation-store.js MAX_PENDING_HIDES: as many as one list holds.
const MAX_HIDES = 512
// --yes (cron) signs at most this many new (human) blocks per run.
const MAX_UNATTENDED_BLOCKS = 100
const HEX64_RE = /^[0-9a-f]{64}$/
const ISO_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/
const ERROR_TOKEN_RE = /^[a-z-]{1,40}$/
const INVALID = 'resposta inválida do servidor'
const UNAVAILABLE = 'servidor indisponível'
const NOT_INTERACTIVE = 'rode num terminal para revisar, ou use --yes para aplicar só os bloqueios'
const TOO_MANY_BLOCKS = 'muitos bloqueios de uma vez; rode no terminal para revisar'
const REFUSED = 'nada assinado'
const OPERATOR_MARK = ' (bloqueada pela operação)'
// A block whose every change the AI triage made (actor 'ia').
const AI_MARK = ' (ia)'
// Appended under --yes to an AI block it holds for a terminal.
const AI_HELD = ' — aguarda revisão no terminal'
// A block with a change the member asked for (actor 'titular').
const OWNER_MARK = ' (exclusão pedida pela pessoa)'
const CONFIRM = 'Assinar e publicar estas mudanças? [s/N] '
const CONFIRM_OPERATOR = 'Desbloquear também as chaves bloqueadas pela operação? [s/N] '
const CONFIRM_HIDE_OPERATOR = 'Desocultar também as publicações ocultas pela operação? [s/N] '
const HIDE_OPERATOR_MARK = ' (oculta pela operação)'
const NO_LIST_NET = 'há decisões pendentes que se anulam e este diretório não tem lista; rode mod apply uma vez com --new-list para assinar a primeira lista e confirmá-las'

// An origin exactly as the server signs against it: https, or plain http
// on 127.0.0.1 (the loopback tests). No path, no trailing slash.
function checkServer (value) {
  if (value === null || value === undefined) throw new UsageError('informe --server <origem>')
  let url = null
  try {
    url = new URL(value)
  } catch {}
  if (url === null || url.origin !== value || !isOrigin(value)) throw new UsageError('server inválido')
  if (url.protocol === 'https:') return value
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return value
  throw new UsageError('server inválido')
}

// Without a terminal to review the changes, only --yes may run (blocks only).
function checkMode ({ yes = false, interactive = false } = {}) {
  if (!yes && !interactive) throw new Error(NOT_INTERACTIVE)
}

function accepted (answer) {
  const a = typeof answer === 'string' ? answer.trim().toLowerCase() : ''
  return a === 's' || a === 'sim'
}

// One question on the terminal; resolves the typed line ('' on end of input).
function askTerminal (question) {
  const readline = require('node:readline')
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let answered = false
    rl.on('close', () => { if (!answered) resolve('') })
    rl.question(question, (line) => {
      answered = true
      rl.close()
      resolve(line)
    })
  })
}

function isPlainObject (o) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return false
  const proto = Object.getPrototypeOf(o)
  return proto === Object.prototype || proto === null
}

function exactKeys (o, keys) {
  if (!isPlainObject(o)) return false
  const own = Object.keys(o).sort()
  const want = keys.slice().sort()
  return own.length === want.length && own.every((k, i) => k === want[i])
}

async function readCapped (res, cap) {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      reader.cancel().catch(() => {})
      throw new Error(INVALID)
    }
    chunks.push(value)
  }
  return b4a.toString(b4a.concat(chunks), 'utf8')
}

// -> { status, value } with value the parsed JSON; throws UNAVAILABLE when
// the server cannot be reached in time, INVALID for anything but bounded JSON.
async function request (fetch, url, { body = null, cap = BODY_CAP, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let res
    try {
      res = await fetch(url, {
        method: body === null ? 'GET' : 'POST',
        headers: body === null ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === null ? undefined : body,
        redirect: 'error',
        signal: controller.signal
      })
    } catch {
      throw new Error(UNAVAILABLE)
    }
    const type = res.headers.get('content-type') || ''
    let text
    try {
      text = await readCapped(res, cap)
    } catch {
      throw new Error(controller.signal.aborted ? UNAVAILABLE : INVALID)
    }
    if (!/^application\/json(\s*;|$)/i.test(type)) throw new Error(INVALID)
    let value
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error(INVALID)
    }
    return { status: res.status, value }
  } finally {
    clearTimeout(timer)
  }
}

// A refusal carries { error: token } (T9 rule); anything else is malformed.
function refused (value) {
  if (exactKeys(value, ['error']) && typeof value.error === 'string' && ERROR_TOKEN_RE.test(value.error)) {
    return new Error('o servidor recusou o pedido (' + value.error + ')')
  }
  return new Error(INVALID)
}

async function challenge (ctx, op) {
  const url = ctx.server + '/account/mod/api/challenge?moderator=' + ctx.moderator + '&op=' + op
  const { status, value } = await request(ctx.fetch, url)
  if (status !== 200) throw refused(value)
  if (!exactKeys(value, ['nonce']) || typeof value.nonce !== 'string' || !NONCE_RE.test(value.nonce)) throw new Error(INVALID)
  return value.nonce
}

function sign (ctx, nonce, op, body) {
  return signModRequest({
    origin: ctx.server,
    association: ctx.association,
    moderator: ctx.moderator,
    nonce,
    op,
    body
  }, ctx.keyPair)
}

function validChange (c) {
  return exactKeys(c, ['id', 'op', 'member', 'at', 'actor']) &&
    (c.actor === 'ia' || c.actor === 'pessoa' || c.actor === 'titular') &&
    typeof c.id === 'string' && CHANGE_ID_RE.test(c.id) &&
    (c.op === 'block' || c.op === 'unblock') &&
    typeof c.member === 'string' && HEX64_RE.test(c.member) &&
    typeof c.at === 'string' && ISO_RE.test(c.at) && new Date(c.at).toISOString() === c.at
}

function validAt (at) {
  return typeof at === 'string' && ISO_RE.test(at) && new Date(at).toISOString() === at
}

// Only a person hides: an 'ia' or 'titular' hide means a server that broke
// that rule, so nothing of its answer is signed. Only the canonical ref: two
// spellings of one post would be two rows for the same post.
function validHide (h) {
  if (!exactKeys(h, ['id', 'op', 'post', 'at', 'actor']) || h.actor !== 'pessoa') return false
  if (typeof h.id !== 'string' || !CHANGE_ID_RE.test(h.id)) return false
  if (h.op !== 'hide' && h.op !== 'unhide') return false
  const ref = parseHiddenRef(h.post)
  return ref !== null && hiddenRef(ref.author, ref.seq) === h.post && validAt(h.at)
}

// D1: exactly { changes, published: { snapshot } } or { changes, hides,
// published: { snapshot } }, every change exactly { id, op, member, at,
// actor }, every hide exactly { id, op, post, at, actor }, ids unique across
// both, a snapshot that is null or verifies for this association.
function checkPull (value, association) {
  const withHides = exactKeys(value, ['changes', 'hides', 'published'])
  if ((!withHides && !exactKeys(value, ['changes', 'published'])) || !exactKeys(value.published, ['snapshot'])) return null
  const { changes } = value
  const hides = withHides ? value.hides : []
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES) return null
  if (!Array.isArray(hides) || hides.length > MAX_HIDES) return null
  const ids = new Set()
  for (const c of changes) {
    if (!validChange(c) || ids.has(c.id)) return null
    ids.add(c.id)
  }
  for (const h of hides) {
    if (!validHide(h) || ids.has(h.id)) return null
    ids.add(h.id)
  }
  const snapshot = value.published.snapshot
  if (snapshot !== null) {
    if (validateSnapshotShape(snapshot) !== null || !verifySnapshot(snapshot, association).ok) return null
  }
  return { changes, hides, published: snapshot === null ? null : canonicalSnapshot(snapshot) }
}

async function pull (ctx) {
  const nonce = await challenge(ctx, 'pull')
  const signature = sign(ctx, nonce, 'pull', canonicalBody('pull'))
  const body = JSON.stringify({ cert: ctx.certificate, nonce, signature, hides: true })
  const { status, value } = await request(ctx.fetch, ctx.server + '/account/mod/api/pull', { body, cap: PULL_BODY_CAP, timeoutMs: TRANSFER_TIMEOUT_MS })
  if (status !== 200) throw refused(value)
  const result = checkPull(value, ctx.association)
  if (result === null) throw new Error(INVALID)
  return result
}

// `hiddenList` (the stored list) only when changeIds names a hide: without
// it the signed bytes and the body are exactly those of an ack before hides.
async function ack (ctx, changeIds, snapshot, hiddenList = null) {
  const nonce = await challenge(ctx, 'ack')
  const data = hiddenList === null ? { changeIds, snapshot } : { changeIds, snapshot, hiddenList }
  const signature = sign(ctx, nonce, 'ack', canonicalBody('ack', data))
  const fields = { cert: ctx.certificate, nonce, signature, changeIds, snapshot: canonicalSnapshot(snapshot) }
  if (hiddenList !== null) fields.hiddenList = canonicalHiddenList(hiddenList)
  const body = JSON.stringify(fields)
  const { status, value } = await request(ctx.fetch, ctx.server + '/account/mod/api/ack', { body, timeoutMs: TRANSFER_TIMEOUT_MS })
  if (status === 409 && isPlainObject(value) && value.error === 'defasado') {
    throw new Error('o servidor tem uma lista mais nova; restaure o backup')
  }
  if (status !== 200) throw refused(value)
  if (!isPlainObject(value) || value.ok !== true) throw new Error(INVALID)
  if ('seq' in value && value.seq !== snapshot.seq) throw new Error(INVALID)
}

// With the hidden-posts list stored beside it when the same moderator
// signed it (a re-signed one after a rotation whose channel 2 publish
// failed): a node holding this snapshot refuses an older list.
async function publishOrFail (publish, snapshot, dir, association) {
  const hidden = dir === undefined ? null : mod.loadHiddenList(dir, association)
  const companion = hidden !== null && hidden.moderator === snapshot.moderator ? hidden : null
  const { published, result, failed } = await mod.publishBoth(publish, snapshot, companion)
  if (!published) throw new Error(mod.publishFailedMessage(result, failed))
}

function sameSet (a, b) {
  if (a.size !== b.size) return false
  for (const k of a) if (!b.has(k)) return false
  return true
}

// -> 0 (or throws: Error -> exit 1, UsageError -> exit 2). `publish` is
// (snapshot) -> mod-publish.js { delivered, conflict, peers }. `print`
// receives each output line (stdout by default). `yes`: unattended (blocks
// only); `interactive`: a terminal is there to review (stdin and stdout are
// TTYs by default); `ask(question)` resolves the typed answer.
async function apply ({
  dir,
  association,
  server,
  fetch = globalThis.fetch,
  publish,
  newList = false,
  json = false,
  yes = false,
  interactive = !!(process.stdin.isTTY && process.stdout.isTTY),
  ask = askTerminal,
  print = (line) => process.stdout.write(line + '\n'),
  now = () => new Date()
} = {}) {
  checkServer(server)
  if (typeof publish !== 'function') throw new TypeError('publish must be a function')
  checkMode({ yes, interactive })
  const reviewing = !yes
  const { keyPair, publicKey, certificate } = mod.loadModerator(dir, association)
  let local = mod.loadSnapshot(dir, association)
  const hidden = mod.loadHiddenList(dir, association)
  // With both lists here --new-list has no first list to sign. Never refused
  // after the pull: the pull claims every row it returns and nothing
  // unclaims them, so a refusal then would strand them with nothing signed.
  if (local !== null && hidden !== null && newList) throw new Error('este diretório já tem uma lista')
  const ctx = { fetch, server, association, moderator: publicKey, keyPair, certificate }
  // At a terminal the review is always shown, also with --json (whose JSON
  // stays the last line).
  const say = (line) => { if (!json || reviewing) print(line) }
  let held = []
  let heldRefs = []
  // `hiddenList`: the list the ack carried, only when it named a hide.
  const done = (outcome, changeIds, snapshot, line, hiddenList = null) => {
    if (json) {
      const out = { op: 'apply', outcome, changeIds, snapshot, held: held.length + heldRefs.length }
      if (hiddenList !== null) out.hiddenSeq = hiddenList.seq
      print(jsonLine(out))
    } else if (hiddenList === null) print(line)
    else print(line + ', ' + hiddenList.hiddenPosts.length + ' publicações ocultas (lista seq ' + hiddenList.seq + ')')
    return 0
  }

  const { changes, hides, published } = await pull(ctx)

  // Reconcile before writing anything: a local list behind the published
  // one (an old backup) would sign a seq the nodes reject, or drop blocks.
  if (published !== null) {
    const order = local === null ? -1 : compareSnapshots(local, published)
    if (order < 0) throw new Error('lista local atrás da publicada; restaure o backup da moderação')
    if (order === 0 && local.signature !== published.signature) {
      throw new Error('lista local diferente da publicada com o mesmo número; restaure o backup da moderação')
    }
  }
  const base = blockedSet(local)

  // The net effect of each member's changes, walked in the SERVER's order
  // (the store's insertion order, which its ack checks): never re-sorted by
  // `at`, since a wall clock that steps back would reverse a block and its
  // cancellation. member -> { blocked (final state), ids, ai (no block
  // change made by a person: every block is the AI triage's) }, in the
  // order members first appear. A person's unblock between two AI blocks
  // endorses no block, so it leaves `ai` set.
  const ordered = changes
  const members = new Map()
  for (const c of ordered) {
    let entry = members.get(c.member)
    if (!entry) {
      entry = { blocked: base.has(c.member), ids: [], ai: true, owner: false }
      members.set(c.member, entry)
    }
    entry.blocked = c.op === 'block'
    if (c.op === 'block' && c.actor !== 'ia') entry.ai = false
    if (c.op === 'block' && c.actor === 'titular') entry.owner = true
    entry.ids.push(c.id)
  }
  const blocks = []
  const unblocks = []
  for (const [member, entry] of members) {
    if (entry.blocked && !base.has(member)) blocks.push(member)
    else if (!entry.blocked && base.has(member)) unblocks.push(member)
  }
  const sources = unblocks.length > 0 ? mod.blockSources(dir, unblocks) : new Map()
  const byOperator = unblocks.filter((k) => sources.get(k) !== mod.SOURCE_PANEL)
  // Unattended, the AI's blocks wait for a terminal (header 2b).
  const aiBlocks = yes ? blocks.filter((k) => members.get(k).ai) : []

  // The same walk for the posts, in the server's order: ref -> { hidden
  // (final state), ids }.
  const hiddenBase = new Set(hidden === null ? [] : hidden.hiddenPosts)
  const posts = new Map()
  for (const h of hides) {
    let entry = posts.get(h.post)
    if (!entry) {
      entry = { hidden: hiddenBase.has(h.post), ids: [] }
      posts.set(h.post, entry)
    }
    entry.hidden = h.op === 'hide'
    entry.ids.push(h.id)
  }
  const netHides = []
  const netUnhides = []
  for (const [ref, entry] of posts) {
    if (entry.hidden && !hiddenBase.has(ref)) netHides.push(ref)
    else if (!entry.hidden && hiddenBase.has(ref)) netUnhides.push(ref)
  }
  const postSources = netUnhides.length > 0 ? mod.hideSources(dir, netUnhides) : new Map()
  const hiddenByOperator = netUnhides.filter((r) => postSources.get(r) !== mod.SOURCE_PANEL)

  // The review: one line per member.
  for (const [member, entry] of members) {
    if (entry.blocked) {
      if (base.has(member)) say('já estava bloqueada ' + member)
      else say('bloquear ' + member + (entry.owner ? OWNER_MARK : '') + (entry.ai ? AI_MARK : '') + (aiBlocks.includes(member) ? AI_HELD : ''))
    } else if (base.has(member)) say('desbloquear ' + member + (byOperator.includes(member) ? OPERATOR_MARK : ''))
    else say('não estava bloqueada ' + member)
  }
  // Refs are checked canonical (validHide): hex and digits only.
  for (const [ref, entry] of posts) {
    if (entry.hidden) say((hiddenBase.has(ref) ? 'já estava oculta ' : 'ocultar ') + ref)
    else if (hiddenBase.has(ref)) say('desocultar ' + ref + (hiddenByOperator.includes(ref) ? HIDE_OPERATOR_MARK : ''))
    else say('não estava oculta ' + ref)
  }

  let holdAllPosts = false
  if (yes) {
    // Unattended: human blocks only, a bounded number of them; every unblock
    // and every AI block waits for a terminal.
    if (blocks.length - aiBlocks.length > MAX_UNATTENDED_BLOCKS) throw new Error(TOO_MANY_BLOCKS)
    held = [...unblocks, ...aiBlocks]
    // Every net hide and net unhide waits for a terminal: only the account
    // server says a ref holds a post, and a listed seq that holds none is
    // never fetched, so a person signs each one (header 2b). Rows that net
    // to nothing are acknowledged when the stored lists can carry the ack;
    // otherwise every post waits and the block side runs as if there were
    // none. Not even --new-list starts a hidden-posts list here: a first
    // list signed from empty would undo every post a rotated dir lost.
    heldRefs = [...netHides, ...netUnhides]
    if (posts.size > heldRefs.length && (hidden === null || (local === null && !newList))) {
      holdAllPosts = true
      heldRefs = [...posts.keys()]
    }
  } else if (blocks.length + unblocks.length + netHides.length + netUnhides.length > 0) {
    // A post other than an operator unhide is acknowledged whatever the
    // answers, so NO_LIST and NO_HIDDEN_LIST, which depend only on local
    // state, come before the question; the 'lista cheia' of applyHidden
    // still comes after a 's'.
    if (posts.size > hiddenByOperator.length && !newList) {
      if (local === null) throw new Error(mod.NO_LIST)
      if (hidden === null) throw new Error(mod.NO_HIDDEN_LIST)
    }
    if (!accepted(await ask(CONFIRM))) throw new Error(REFUSED)
    if (byOperator.length > 0 && !accepted(await ask(CONFIRM_OPERATOR))) held = byOperator
    if (hiddenByOperator.length > 0 && !accepted(await ask(CONFIRM_HIDE_OPERATOR))) heldRefs = hiddenByOperator
  }
  const heldUnblocks = held.length - aiBlocks.length
  if (heldUnblocks > 0) say('desbloqueios aguardando revisão no terminal: ' + heldUnblocks)
  const heldHides = holdAllPosts ? heldRefs.length : heldRefs.filter((r) => posts.get(r).hidden).length
  const heldUnhides = holdAllPosts ? 0 : heldRefs.length - heldHides
  if (heldHides > 0) say('ocultações aguardando revisão no terminal: ' + heldHides)
  if (heldUnhides > 0) say('desocultações aguardando revisão no terminal: ' + heldUnhides)
  const holding = new Set(held)

  const next = new Set(base)
  const changeIds = []
  for (const [member, entry] of members) {
    if (holding.has(member)) continue
    if (entry.blocked) next.add(member)
    else next.delete(member)
    changeIds.push(...entry.ids)
  }

  const holdingRefs = new Set(heldRefs)
  const hide = []
  const unhide = []
  const hideIds = []
  for (const [ref, entry] of posts) {
    if (holdingRefs.has(ref)) continue
    if (entry.hidden && !hiddenBase.has(ref)) hide.push(ref)
    else if (!entry.hidden && hiddenBase.has(ref)) unhide.push(ref)
    hideIds.push(...entry.ids)
  }

  // Header 2c, before any block-side write: an ack naming a hide carries a
  // hidden-posts list this moderator signed.
  if (hideIds.length > 0) {
    // That ack needs a snapshot too, and the first one of a dir only comes
    // with --new-list: refused now, before the hidden-posts list is written.
    if (local === null && !newList) throw new Error(mod.NO_LIST)
    // Same key, renewed certificate: a list still under the older
    // certificate date beside one under the newer is refused by a node that
    // adopted the newer (blocklist.js, one certificate floor), so both are
    // re-signed under the current one before they are acknowledged.
    const older = (doc) => doc !== null && Date.parse(doc.moderatorDate) < Date.parse(certificate.date)
    if (hide.length + unhide.length > 0 || hidden === null || hidden.moderator !== ctx.moderator || older(hidden) || older(local)) {
      if (hidden === null && !newList) throw new Error(mod.NO_HIDDEN_LIST)
      mod.applyHidden(dir, { hide, unhide }, { association, newList: hidden === null && newList, now })
      // After a rotation applyHidden re-signs the stored snapshot too.
      local = mod.loadSnapshot(dir, association)
    }
  }
  const withHidden = hideIds.length > 0
  const ids = [...changeIds, ...hideIds]
  const storedHidden = () => withHidden ? mod.loadHiddenList(dir, association) : null
  // applySet starts a first snapshot only in a dir without one: with a
  // blocklist here, --new-list was meant for the hidden-posts list.
  const opts = { association, newList: local === null && newList, publish, now }

  if (sameSet(next, base)) {
    if (local === null) {
      if (ids.length === 0) return done('nada', [], null, 'nada a aplicar')
      // Pending changes that cancel out (a claimed block and its
      // compensating unblock, D6) in a dir with no list: they stay pending
      // until a list is acknowledged, and the first list of a dir is signed
      // only with --new-list (signNext: never from empty sets by accident).
      if (!newList) throw new Error(NO_LIST_NET)
      return signPublishAck(ctx, dir, ids, opts, done, {}, withHidden)
    }
    // After a moderator rotation (README: blocklist.json copied into the new
    // dir) the stored list is signed by the OLD moderator; the server refuses
    // an ack whose snapshot names another moderator than the certificate, so
    // the same sets are signed again here (seq + 1, this dir's certificate,
    // whose newer moderatorDate wins on every node).
    if (local.moderator !== ctx.moderator) {
      return signPublishAck(ctx, dir, ids, opts, done, {}, withHidden)
    }
    if (published === null || compareSnapshots(local, published) > 0) {
      // A list signed here that the panel has not acknowledged yet (a B2
      // list from before the panel, or a run whose publish failed): send
      // the same bytes again, then acknowledge it.
      await publishOrFail(publish, local, dir, association)
      const list = storedHidden()
      await ack(ctx, ids, local, list)
      return done('confirmado', ids, local, 'confirmado: seq ' + local.seq, list)
    }
    if (ids.length === 0) return done('nada', [], local, 'nada a aplicar')
    // The hidden-posts list may be new (or one whose channel 2 publish
    // failed last run): the seeder gets it, after the snapshot it follows,
    // before the panel's queue empties.
    if (withHidden) await publishOrFail(publish, local, dir, association)
    const list = storedHidden()
    await ack(ctx, ids, local, list)
    return done('aplicado', ids, local, 'aplicado: seq ' + local.seq + ', ' + local.blocked.length + ' chaves bloqueadas', list)
  }

  const block = [...next].filter((k) => !base.has(k))
  const unblock = [...base].filter((k) => !next.has(k))
  return signPublishAck(ctx, dir, ids, opts, done, { block, unblock }, withHidden)
}

// ONE new snapshot (commands/mod.js applySet, seq + 1, or seq 1 with
// --new-list), published with the stored hidden-posts list, then
// acknowledged only once both are delivered.
async function signPublishAck (ctx, dir, changeIds, opts, done, edits = {}, withHidden = false) {
  const { snapshot, published: delivered, result, failed } = await mod.applySet(dir, edits, opts)
  if (!delivered) throw new Error(mod.publishFailedMessage(result, failed))
  const list = withHidden ? mod.loadHiddenList(dir, opts.association) : null
  await ack(ctx, changeIds, snapshot, list)
  return done('aplicado', changeIds, snapshot, 'aplicado: seq ' + snapshot.seq + ', ' + snapshot.blocked.length + ' chaves bloqueadas', list)
}

module.exports = { apply, checkServer, checkMode, REQUEST_TIMEOUT_MS, TRANSFER_TIMEOUT_MS, BODY_CAP, PULL_BODY_CAP, MAX_CHANGES, MAX_HIDES, MAX_UNATTENDED_BLOCKS }

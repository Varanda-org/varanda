// Pure group logic for the "Comunidades" screens: page merging,
// message rows, roles and permissions, pt-BR labels, join links, the
// reconciliation of an UNCERTAIN mutation and the invalidation of read
// pages. No React, react-native or Node built-ins: the Node tests import it.

import rpc from '@varanda/rpc'
import { shortKey } from './format.js'
import { plainPreview } from './chatPreview.js'
import { carriesPrivateItems } from './pageGroupMedia.js'

const { displayText } = rpc

export const ROLES = Object.freeze(['creator', 'admin', 'member', 'requested', 'banned', 'left', 'pending'])

export const ROLE_LABELS = Object.freeze({
  creator: 'criador',
  admin: 'administrador',
  member: 'membro',
  requested: 'pedido enviado',
  banned: 'banido',
  left: 'saiu',
  pending: 'aguardando sincronização'
})

export const STATE_LABELS = Object.freeze({
  ok: '',
  'rekey-pending': 'aguardando nova chave',
  locked: 'bloqueado: entre com a passkey'
})

export const PRIVATE_LABEL = 'grupo privado'
export const PUBLIC_LABEL = 'grupo público'
export const GENERAL_LABEL = 'Geral'
export const ORPHAN_LABEL = 'grupo sem comunidade'
export const COMMUNITY_JOIN_LABELS = Object.freeze({ open: 'aberta a todos', approval: 'entrada com aprovação' })
export const HIDDEN_LABEL = 'mensagem escondida'
export const JOIN_LABELS = Object.freeze({ open: 'aberto a todos', approval: 'entrada com aprovação' })
export const REKEY_PENDING_LABEL = STATE_LABELS['rekey-pending']
export const DEVICE_JOIN_LABEL = 'Participar neste aparelho'
export const DEVICE_JOIN_TEXT = 'Sua conta já participa. Este aparelho costuma entrar sozinho depois da sincronização; se ainda não entrou, toque para participar por ele.'
export const DEVICE_RESERVE_TEXT = 'Sua conta já usa quase todos os aparelhos permitidos aqui. Entrar por este aparelho gasta uma das últimas vagas, que não voltam.'
export const DEVICE_RESERVE_JOIN_TEXT = 'Este aparelho ainda não participa desta comunidade, e a conta já usa quase todos os aparelhos permitidos aqui. Para participar por ele, toque em Participar neste aparelho na lista de grupos; a vaga não volta.'
export const DEVICE_PENDING_JOIN_TEXT = 'Este aparelho ainda não participa desta comunidade. Ele entra sozinho depois da sincronização; se não entrar, toque em Participar neste aparelho na lista de grupos.'
export const DEVICE_WAIT_TEXT = 'Este aparelho ainda não pode escrever aqui. Aguarde a sincronização.'
export const DEVICE_STAFF_TEXT = 'Este aparelho ainda não pode usar o cargo aqui. Aguarde a sincronização. Se continuar, peça um novo cargo.'
export const DEVICE_ROOT_TEXT = 'Novo grupo e Ajustes só funcionam no aparelho que criou a comunidade.'
export const DEVICE_CHARTER_WAIT_TEXT = 'Este aparelho ainda não pode mudar os ajustes aqui. Aguarde a sincronização.'
export const DEVICE_CHARTER_ENDED_TEXT = 'Os ajustes não mudam mais depois que quem criou saiu.'
export const DEVICE_APPROVAL_TEXT = 'Este aparelho precisa da aprovação de um administrador para escrever.'

const HEX64 = /^[0-9a-f]{64}$/

// The unread count the node reports caps at 99, meaning 99 or more.
export function unreadLabel (n) {
  if (!Number.isInteger(n) || n < 1) return ''
  return n >= 99 ? '99+' : String(n)
}

export const OWN_LABEL = 'Você'

// One line for a group row: who said it and what. A hidden message shows
// only the fixed label, never its preview or its author. The own message
// carries no author here: the screen draws OWN_LABEL apart (lastIsOwn), so
// a peer whose display name is "Você" can never look like it.
export function lastLine (last) {
  if (!last || typeof last !== 'object') return ''
  if (last.hidden === true) return HIDDEN_LABEL
  // A line break would show as U+FFFD.
  const text = displayText(plainPreview(last.preview).replace(/\r?\n/g, ' '))
  if (last.mine === true) return text
  let who = ''
  if (typeof last.name === 'string' && displayText(last.name).trim() !== '') who = displayText(last.name)
  else if (typeof last.username === 'string' && displayText(last.username).trim() !== '') who = '@' + displayText(last.username)
  return who === '' ? text : who + ': ' + text
}

export function lastIsOwn (last) {
  return !!last && typeof last === 'object' && last.mine === true && last.hidden !== true
}

const ACTIONS = Object.freeze(['post', 'hide', 'ban', 'admit', 'admin', 'meta', 'rekey', 'leave', 'create', 'invite', 'invitePolicy'])

// --- merging ---

function keyOf (item) {
  if (!item || typeof item !== 'object') return null
  if (typeof item.key === 'string') return item.key
  if (typeof item.member === 'string') return item.member
  if (typeof item.group === 'string' && !('text' in item)) return item.group
  if (typeof item.writer === 'string' && Number.isSafeInteger(item.seq)) return item.writer + ':' + item.seq
  return null
}

// Pages (arrays of rows, or objects with `items`, `writers` or `members`) in
// the order given; a row seen twice (by key, member or writer:seq) keeps its
// first place and its first value. Rows with no key are dropped.
export function mergePages (pages) {
  const seen = new Set()
  const out = []
  if (!Array.isArray(pages)) return out
  for (const page of pages) {
    const rows = Array.isArray(page) ? page : page && (page.items || page.writers || page.members)
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      const k = keyOf(row)
      if (k === null || seen.has(k)) continue
      seen.add(k)
      out.push(row)
    }
  }
  return out
}

// --- message rows ---

function authorOf (item, names) {
  const own = typeof item.name === 'string' ? displayText(item.name).trim() : ''
  if (own) return own
  const user = typeof item.username === 'string' ? displayText(item.username).trim() : ''
  if (user) return '@' + user
  const known = names && typeof item.diary === 'string' && typeof names[item.diary] === 'string' ? displayText(names[item.diary]).trim() : ''
  if (known) return known
  return shortKey(typeof item.diary === 'string' ? item.diary : '')
}

// `items` as group.read answers (newest first, hidden ones included with
// empty text). Rows come oldest first, so the newest sits at the bottom of
// the conversation. `names` maps a diary key to a name already verified.
// `text` is escaped with its line breaks. `rawText` goes to MentionText, which
// escapes each piece itself: a word holding a control or direction mark is
// only kept unlinked while it still holds the mark, not its U+FFFD.
export function rowsOf (items, names = {}) {
  const rows = []
  for (const item of mergePages([items])) {
    if (typeof item.writer !== 'string' || !Number.isSafeInteger(item.seq)) continue
    const hidden = item.hidden === true
    const raw = hidden || typeof item.text !== 'string' ? '' : item.text
    const reply = item.replyTo && typeof item.replyTo.writer === 'string' && Number.isSafeInteger(item.replyTo.seq)
    rows.push({
      id: item.writer + ':' + item.seq,
      writer: item.writer,
      diary: typeof item.diary === 'string' ? item.diary : null,
      seq: item.seq,
      at: typeof item.at === 'string' ? item.at : null,
      author: authorOf(item, names),
      hidden,
      text: hidden ? HIDDEN_LABEL : displayText(raw, { multiline: true }),
      rawText: raw,
      replyTo: reply ? item.replyTo.writer + ':' + item.replyTo.seq : null
    })
  }
  return rows.reverse()
}

// --- roles and permissions ---

export function isRole (role) {
  return ROLES.includes(role)
}

// The caller's role in a group: from group.info / group.list when it names
// one, else from an index page (creator, or a live or departed writer of the
// caller's diary). null when the caller has no relation to the group.
export function roleOf (info, ownKey) {
  if (!info || typeof info !== 'object') return null
  if (isRole(info.role)) return info.role
  if (info.state === 'pending') return 'pending'
  if (typeof ownKey !== 'string' || !HEX64.test(ownKey)) return null
  if (info.creator === ownKey) return 'creator'
  if (Array.isArray(info.writers)) {
    const mine = info.writers.filter((w) => w && w.diary === ownKey)
    if (mine.length > 0) return mine.some((w) => w.left === false) ? 'member' : 'left'
  }
  return null
}

// What a role may do. `opts.own`: the message is the caller's (its author may
// hide it, even after leaving). `opts.communityAdmin`: the caller holds power
// in the group through its community (the fold decides; the node still
// refuses what it does not allow).
export function can (action, role, opts = {}) {
  if (!ACTIONS.includes(action) || !isRole(role)) return false
  const staff = role === 'creator' || role === 'admin'
  const delegated = opts.communityAdmin === true && role !== 'banned' && role !== 'pending'
  switch (action) {
    case 'post': return staff || role === 'member'
    case 'hide': return staff || delegated || (opts.own === true && role === 'member')
    case 'ban':
    case 'admit':
    case 'rekey': return staff || delegated
    case 'admin':
    case 'meta': return role === 'creator'
    case 'create': return role === 'creator'
    case 'invitePolicy': return staff
    // Members invite only while the community or group allows it.
    case 'invite': return staff || (role === 'member' && opts.memberInvite === true)
    case 'leave': return role !== 'banned' && role !== 'left'
  }
  return false
}

// An older node omits writerHere, canWrite and rootHere. Only an explicit
// false changes the screen, so today's mocks keep the buttons they have.
const MEMBER_ROLES = Object.freeze(['creator', 'admin', 'member'])

export function needsDeviceJoin (info) {
  if (!info || typeof info !== 'object') return false
  return MEMBER_ROLES.includes(info.role) && info.writerHere === false
}

// Each account has 8 live device slots per root (writersBound). A slot comes
// back only when a device is disconnected, and only while the root's frozen
// reserve lasts (#350); an older node never gives one back. The app stops
// entering by itself at 6 and leaves the last two to the person.
export function reserveReachedAny (counts) {
  if (!Array.isArray(counts)) return false
  return counts.some((n) => Number.isSafeInteger(n) && n >= 6)
}

// At the reserve the first tap only shows the warning; the person confirms
// with a second tap, because the slot comes back at best by disconnecting a
// device.
export function needsReserveConfirm (counts, confirmed) {
  return confirmed !== true && reserveReachedAny(counts)
}

export function deviceReserveReached (info) {
  if (!info || typeof info !== 'object') return false
  return reserveReachedAny([info.writersBound])
}

// community.join spends a slot in the community and in Geral, so either count
// can be the one that hits the reserve.
export function communityReserveReached (info) {
  if (!info || typeof info !== 'object') return false
  return reserveReachedAny([info.writersBound, info.generalWritersBound])
}

const ACCOUNT_SLOTS = 8

// The roots a join spends a slot in, as { bound, room } (writersBound and
// frozenRoom): group.join in the group, community.join in the community and
// in Geral.
export function groupSlots (info) {
  if (!info || typeof info !== 'object') return []
  return [{ bound: info.writersBound, room: info.frozenRoom }]
}

export function communitySlots (info) {
  if (!info || typeof info !== 'object') return []
  return [{ bound: info.writersBound, room: info.frozenRoom }, { bound: info.generalWritersBound, room: info.generalFrozenRoom }]
}

// What disconnecting a device does in those roots, decided by the field the
// node reports, never by the platform: 'returns' while every root has frozen
// reserve left, 'final' once one has none, 'legacy' when the node omits
// frozenRoom (an older node, where a slot never comes back).
export function slotReturn (slots) {
  const rooms = (Array.isArray(slots) ? slots : []).map((s) => s && s.room).filter((n) => Number.isSafeInteger(n) && n >= 0)
  if (rooms.length === 0) return 'legacy'
  return rooms.some((n) => n === 0) ? 'final' : 'returns'
}

// The way to the screen, as Ajustes lists it (DEVICES_TITLE in devices.js;
// the test holds the two together).
const DEVICES_PATH = 'Ajustes, Aparelhos conectados'
const SLOT_RETURNS_TEXT = 'Desconectar um aparelho antigo em ' + DEVICES_PATH + ', devolve a vaga.'
// With no frozen reserve a disconnect's mark of 1 or more frees no slot; a
// mark at 0 still releases one while the diary has releases left.
const SLOT_FINAL_TEXT = 'desconectar um aparelho pode não devolver a vaga.'

function slotPlace (where) {
  return where === 'comunidade' ? 'nesta comunidade' : 'neste grupo'
}

// The warning at the reserve. `where` is 'grupo' or 'comunidade'.
export function reserveText (slots, where = 'grupo') {
  const r = slotReturn(slots)
  if (r === 'legacy') return DEVICE_RESERVE_TEXT
  return 'Cada aparelho usa uma das 8 vagas da conta ' + slotPlace(where) + '. ' + (r === 'final' ? 'Aqui, ' + SLOT_FINAL_TEXT : SLOT_RETURNS_TEXT)
}

// The community info note for a device not in the community yet, at the
// reserve.
export function reserveJoinText (slots) {
  if (slotReturn(slots) === 'legacy') return DEVICE_RESERVE_JOIN_TEXT
  return 'Este aparelho ainda não participa desta comunidade. Para participar por ele, toque em Participar neste aparelho na lista de grupos. ' + reserveText(slots, 'comunidade')
}

// The node refuses a full group and an account at its 8 live devices there
// with the same words: the counts tell them apart. -> the text for the
// person, or null to keep the node's message (a full group, an older node).
export function slotFullText (slots, where = 'grupo') {
  const full = (Array.isArray(slots) ? slots : []).filter((s) => s && Number.isSafeInteger(s.bound) && s.bound >= ACCOUNT_SLOTS)
  const r = slotReturn(full)
  if (full.length === 0 || r === 'legacy') return null
  const head = 'Sua conta já usa as 8 vagas de aparelho ' + slotPlace(where)
  return r === 'final' ? head + ', e aqui ' + SLOT_FINAL_TEXT : head + '. Para liberar a vaga, desconecte um aparelho antigo em ' + DEVICES_PATH + '.'
}

const FULL_REFUSALS = Object.freeze(['limite do grupo atingido', 'limite da comunidade atingido'])

// After a full-root refusal the counts are read again (`read`, which may
// throw): the rendered ones may predate a device that just enrolled.
// `slotsOf` is groupSlots or communitySlots. -> the error to show: a new one
// with the slot text, else `err` itself (an uncertain answer always is).
export async function slotRefusal (err, read, slotsOf, where = 'grupo') {
  if (!err || err.uncertain === true || !FULL_REFUSALS.includes(err.message)) return err
  let info = null
  try {
    info = await read()
  } catch {}
  const text = slotFullText(slotsOf(info), where)
  return text === null ? err : new Error(text)
}

export function writerOnDevice (info) {
  if (!info || typeof info !== 'object') return true
  return info.writerHere !== false
}

export function canWriteHere (info) {
  if (!info || typeof info !== 'object') return true
  return info.canWrite !== false
}

// Absent on an older or core node: callers then keep the root rule. A boolean
// is the node's answer and is not filled in from rootHere.
export function charterHere (info) {
  return typeof info?.charterHere === 'boolean' ? info.charterHere : null
}

// Charter writes (rename, Entrada, Administradores) follow charterHere when
// the node sends it. Repair writes meta and invitePolicy through the
// creator's live community writer, so those controls stay open in repair:
// charterHere does not include repair.
export function rootAdminHere (info) {
  if (!info || typeof info !== 'object') return true
  const charter = charterHere(info)
  if (charter === null) return info.rootHere !== false || info.repair === true
  return charter || info.repair === true
}

// Which note explains hidden controls. 'join' when this device does not
// participate yet. For the creator without charter here: 'root' on an older
// node (the field is absent), 'ended' once root authority is gone, otherwise
// 'wait'. The old root note names only Novo grupo and Ajustes, so a second
// device that already has a writer but no charter credential hid Quem pode
// convidar with no explanation. 'staff' is a device without authority. One
// reason at a time: join, then this note, then staff.
export function deviceStaffNote (info, { owner, staff }) {
  if (!staff || !info || typeof info !== 'object') return null
  if (needsDeviceJoin(info)) return 'join'
  if (owner && !rootAdminHere(info) && info.repair !== true) {
    if (charterHere(info) === null) return 'root'
    return info.rootAuthority === false ? 'ended' : 'wait'
  }
  if (info.authorityHere === false) return 'staff'
  return null
}

export function authorityHere (info) {
  if (!info || typeof info !== 'object') return true
  return info.authorityHere !== false
}

// The creator sets the invite policy where this device can write the charter,
// else on its live community writer while that writer carries authority
// (rpc.md 5.72). Anyone else needs authority on this device.
export function invitePolicyHere (info, owner) {
  if (!info || typeof info !== 'object') return true
  return owner ? (rootAdminHere(info) || info.authorityHere === true) : authorityHere(info)
}

export function showNewGroup (info) {
  if (!info || typeof info !== 'object') return false
  return info.role === 'creator' && (charterHere(info) === null ? info.rootHere !== false : charterHere(info) === true)
}

// --- labels ---

export function roleLabel (role) {
  return isRole(role) ? ROLE_LABELS[role] : ''
}

// The visibility of the group being written in, or null while it is not known.
// A page's service read says `private: true` (pagePrivate); otherwise it can
// only write in a private group with an epoch key (rpc 5.40), so no epoch
// means public or nothing to send.
export function knownVisibility ({ page, info, epoch, pagePrivate = false }) {
  if (page) return epoch || pagePrivate === true ? 'private' : 'public'
  return info && typeof info.visibility === 'string' ? info.visibility : null
}

// Topic marks on the open read: a hosted member of a public group. A page
// read never asks, its rows already carry the mark. This is forumOn && !page
// once group.info is known, which the screen learns a turn after the render
// that started the load.
export function readMarks ({ hosted, page, info }) {
  return !!(hosted && !page && info !== null && info.visibility === 'public')
}

export function visibilityLabel (visibility) {
  return visibility === 'private' ? PRIVATE_LABEL : PUBLIC_LABEL
}

export function joinLabel (join) {
  return JOIN_LABELS[join] || ''
}

export function sealedLabel (n) {
  if (!Number.isSafeInteger(n) || n <= 0) return ''
  return n === 1 ? '1 mensagem cifrada' : n + ' mensagens cifradas'
}

export function stateLabel (state) {
  return STATE_LABELS[state] || ''
}

export function membersLabel (n) {
  if (!Number.isSafeInteger(n) || n < 0) return ''
  return n === 1 ? '1\u00a0membro' : n + '\u00a0membros'
}

// --- join links ---

export function joinLink (group) {
  if (typeof group !== 'string') return null
  const g = group.toLowerCase()
  return HEX64.test(g) ? '/g/' + g : null
}

// A group without community the person holds (rpc 5.42 info): an orphan or a
// pending root does not count.
export function isStandaloneInfo (info) {
  if (!info || typeof info !== 'object') return false
  return info.community === null && info.orphan !== true && info.state !== 'pending' && info.role !== 'pending'
}

const STANDALONE_PAGES = 20
const STANDALONE_ROLES = new Set(MEMBER_ROLES)

// Every 'group.standalone' page (rpc 5.176) as { groups, complete }: rows
// the person is a member of, with community null, at most STANDALONE_PAGES
// pages. An older node answers USAGE 'método desconhecido': it holds no group
// without community, so that is a complete empty read, not a partial one. A
// thrown error, a malformed answer or an empty page short of the total is
// partial.
export async function readStandalone (request) {
  const groups = []
  let offset = 0
  for (let page = 0; page < STANDALONE_PAGES; page++) {
    let read
    try {
      read = await request('group.standalone', offset === 0 ? {} : { offset })
    } catch (err) {
      if (err && err.code === rpc.USAGE && err.message === 'método desconhecido') return { groups, complete: true }
      return { groups, complete: false }
    }
    if (!read || !Array.isArray(read.groups) || !Number.isInteger(read.total)) return { groups, complete: false }
    for (const g of read.groups) {
      if (g && typeof g.group === 'string' && HEX64.test(g.group) && STANDALONE_ROLES.has(g.role)) groups.push({ ...g, community: null })
    }
    offset += read.groups.length
    if (offset >= read.total) return { groups, complete: true }
    if (read.groups.length === 0) return { groups, complete: false }
  }
  return { groups, complete: false }
}

// --- reconciliation of an uncertain mutation ---

// After a mutation answered `uncertain: true`, the screen re-reads and asks
// this before offering a retry. `change` names what was attempted:
//   { action: 'join' | 'leave', ... }                      view.state
//   { action: 'post', diary, text, sentAt }                view.items, next, state
//   { action: 'hide', writer, seq, on }                    view.items
//   { action: 'admit' | 'ban' | 'admin', member, on }      view.members
//     (admit on also needs `writer`, and view.requests and view.writers)
//   { action: 'meta', name?, join? }                       view.info
//   { action: 'rekey', epoch }  (the epoch seen before)    view.epoch
//   { action: 'community-join' }                          view.role
//   { action: 'create', community, name }                  view.community, groups
//   { action: 'create', community: null, name }            view.groups, before, complete
//     ('group.standalone' pages read after; before = keys held before)
// -> 'landed' (do not retry), 'not-landed' (offer a retry) or 'unknown' (the
// re-read is missing or incomplete: offer another read, never a blind retry).
export function reconcile (change, view) {
  if (!change || typeof change !== 'object' || !view || typeof view !== 'object' || view.incomplete === true) return 'unknown'
  switch (change.action) {
    case 'join': {
      if (typeof view.state !== 'string') return 'unknown'
      return ['member', 'requested', 'pending'].includes(view.state) ? 'landed' : 'not-landed'
    }
    case 'community-join': {
      if (typeof view.role !== 'string') return 'unknown'
      return ['member', 'requested', 'pending'].includes(view.role) ? 'landed' : 'not-landed'
    }
    case 'leave': {
      if (typeof view.state !== 'string') return 'unknown'
      return view.state === 'left' ? 'landed' : 'not-landed'
    }
    case 'post': {
      if (!Array.isArray(view.items)) return 'unknown'
      if (typeof change.diary !== 'string' || !Number.isFinite(change.sentAt)) return 'unknown'
      // The caller's own writer key is not exposed to the screens: match the
      // diary, the text and a stamp not older than the send (this device's
      // clock stamps `at`; 2 s of slack).
      // A reply must also point at the same message (change.replyKey,
      // 'writer:seq'), and a plain post (replyKey null) must point at none, so
      // the same text sent as another reply never confirms this one.
      const floor = change.sentAt - 2000
      const sameReply = (i) => {
        if (change.replyKey === undefined) return true
        const key = i.replyTo && typeof i.replyTo === 'object' ? i.replyTo.writer + ':' + i.replyTo.seq : null
        return key === change.replyKey
      }
      if (view.items.some((i) => i && i.diary === change.diary && i.text === change.text && i.hidden !== true && Date.parse(i.at) >= floor && sameReply(i))) return 'landed'
      // Absence proves nothing unless the read covered every message.
      return view.next === null && view.state === 'ok' ? 'not-landed' : 'unknown'
    }
    case 'hide': {
      if (!Array.isArray(view.items)) return 'unknown'
      const item = view.items.find((i) => i && i.writer === change.writer && i.seq === change.seq)
      if (!item) return 'unknown'
      return (item.hidden === true) === (change.on === true) ? 'landed' : 'not-landed'
    }
    case 'admit':
    case 'ban':
    case 'admin': {
      if (!Array.isArray(view.members)) return 'unknown'
      const row = view.members.find((m) => m && m.member === change.member)
      const on = change.on === true
      if (change.action === 'admit' && on) {
        // A members row does not prove a new device: decide from the
        // request list and the specific writer.
        if (!Array.isArray(view.requests) || !Array.isArray(view.writers) || typeof change.writer !== 'string') return 'unknown'
        if (view.requests.some((r) => r && r.member === change.member)) return 'not-landed'
        return view.writers.some((w) => w && w.key === change.writer && w.left === false) ? 'landed' : 'unknown'
      }
      if (change.action === 'admit') {
        // A withdrawn admission drops the diary from the list.
        const listed = !!row && row.banned !== true
        return listed === on ? 'landed' : 'not-landed'
      }
      if (!row) return change.action === 'ban' && !on ? 'unknown' : (on ? 'not-landed' : 'landed')
      return (change.action === 'ban' ? row.banned === true : row.admin === true) === on ? 'landed' : 'not-landed'
    }
    case 'meta': {
      const info = view.info
      if (!info || typeof info !== 'object') return 'unknown'
      const nameOk = change.name === undefined || info.name === change.name
      const joinOk = change.join === undefined || info.join === change.join
      return nameOk && joinOk ? 'landed' : 'not-landed'
    }
    case 'about': {
      const info = view.info
      if (!info || typeof info !== 'object' || info.about === undefined) return 'unknown'
      return info.about === change.about ? 'landed' : 'not-landed'
    }
    case 'invite-policy': {
      const info = view.info
      if (!info || typeof info !== 'object' || typeof info.memberInvite !== 'boolean') return 'unknown'
      return info.memberInvite === change.members ? 'landed' : 'not-landed'
    }
    case 'rekey': {
      const epoch = view.epoch
      // A locked node reads no epoch at all: that proves nothing.
      if (!epoch || view.state !== 'ok') return 'unknown'
      const before = change.epoch
      // No epoch seen before (the pre-read failed): nothing to compare with.
      if (!before) return 'unknown'
      const same = epoch.writer === before.writer && epoch.seq === before.seq
      return same ? 'not-landed' : 'landed'
    }
    case 'create': {
      if (change.community === null) {
        // A group without community is confirmed from the 'group.standalone'
        // pages: a new key is the only proof that this create made it, since
        // the same name may already be held.
        if (typeof change.name !== 'string' || view.complete !== true || !Array.isArray(view.groups) || !Array.isArray(view.before)) return 'unknown'
        const before = new Set(view.before)
        // A new creator row whose name does not read as the sent one (a
        // private group read before its keys open: name null) may be this
        // create: never 'not-landed', or a resend could make a second group.
        if (view.groups.some((g) => g && g.role === 'creator' && !before.has(g.group) && g.name !== change.name)) return 'unknown'
        const named = view.groups.filter((g) => g && g.name === change.name)
        const fresh = named.filter((g) => g.role === 'creator' && typeof g.group === 'string' && !before.has(g.group))
        if (fresh.length === 1 && named.filter((g) => !before.has(g.group)).length === 1) return 'landed'
        return fresh.length === 0 && named.every((g) => before.has(g.group)) ? 'not-landed' : 'unknown'
      }
      if (typeof change.community !== 'string' || typeof change.name !== 'string') return 'unknown'
      if (view.community !== change.community || !Array.isArray(view.groups)) return 'unknown'
      return view.groups.some((g) => g && g.name === change.name && g.role === 'creator') ? 'landed' : 'not-landed'
    }
  }
  return 'unknown'
}

// --- read pages and their invalidation ---

// What the decryptable history depends on: a new epoch, a state change or a
// different number of messages this device cannot open all change it.
export function versionOf (read) {
  if (!read || typeof read !== 'object') return ''
  const e = read.epoch && typeof read.epoch === 'object' ? read.epoch.writer + ':' + read.epoch.seq : '-'
  return [e, typeof read.state === 'string' ? read.state : 'ok', Number.isSafeInteger(read.sealed) ? read.sealed : 0].join('|')
}

export function cursorKey (next) {
  return next && typeof next === 'object' && typeof next.writer === 'string' ? next.at + '|' + next.writer + '|' + next.seq : null
}

export const EMPTY_PAGES = Object.freeze({ version: '', pages: Object.freeze([]), next: null, stale: false })

// Adds one group.read answer. `before` is the cursor the request used (null
// for the newest page). The newest page replaces everything; an older page
// is kept only when it continues the cursor the store ended on and the read
// version has not changed. Otherwise it is dropped and `stale` is set: the
// screen reloads from the newest page, then re-reads older pages back to
// where the person had scrolled (reloadTarget, reloadDone).
export function applyPage (store, read, before = null) {
  const base = store && Array.isArray(store.pages) ? store : EMPTY_PAGES
  if (!read || typeof read !== 'object' || !Array.isArray(read.items)) return base
  const version = versionOf(read)
  const page = { items: read.items.slice(), next: read.next || null }
  if (before === null) {
    return Object.freeze({ version, pages: Object.freeze([page]), next: page.next, stale: false })
  }
  const expected = cursorKey(base.next)
  if (version !== base.version || expected === null || expected !== cursorKey(before)) {
    return Object.freeze({ version: base.version, pages: Object.freeze([]), next: null, stale: true })
  }
  return Object.freeze({ version, pages: Object.freeze(base.pages.concat([page])), next: page.next, stale: false })
}

export function itemsOf (store) {
  return store && Array.isArray(store.pages) ? mergePages(store.pages) : []
}

// What a reload has to get back to: the oldest loaded message, and a page
// budget of one more than was loaded (new messages push it one page deeper).
// null when only the newest page was loaded.
export function reloadTarget (store) {
  if (!store || !Array.isArray(store.pages) || store.pages.length < 2) return null
  const items = store.pages[store.pages.length - 1].items
  const oldest = items.length > 0 ? items[items.length - 1] : null
  if (!oldest || typeof oldest.writer !== 'string') return null
  return { key: oldest.writer + ':' + oldest.seq, pages: store.pages.length + 1 }
}

// The reload has got back when the store holds the target message again, has
// no older page, is stale, or has used the budget (the message may be gone:
// a blocked author's posts are left out).
export function reloadDone (store, target) {
  if (!target || !store || !Array.isArray(store.pages) || store.stale || !store.next) return true
  if (store.pages.length >= target.pages) return true
  return store.pages.some((page) => page.items.some((i) => i && i.writer + ':' + i.seq === target.key))
}

// The fresh newest page over the loaded pages, at once: the older pages stay
// shown until the reload walk replaces them, so the list never shrinks to one
// page on the way. New messages push rows out of the newest page; those rows
// (the old newest page's rows after the last one the fresh page still holds)
// stay in it, since no cursor of the store reaches them any more. The page
// count stays, so the walk depth does not grow. An unusable read keeps the
// store.
export function mergeNewest (store, read) {
  const base = store && Array.isArray(store.pages) ? store : EMPTY_PAGES
  const fresh = applyPage(EMPTY_PAGES, read, null)
  if (fresh.pages.length === 0) return base
  if (base.pages.length < 2) return fresh
  const held = new Set(fresh.pages[0].items.map(keyOf))
  const old = base.pages[0]
  let last = -1
  old.items.forEach((item, i) => { if (held.has(keyOf(item))) last = i })
  const first = Object.freeze({ items: fresh.pages[0].items.concat(old.items.slice(last + 1)), next: old.next })
  return Object.freeze({ version: fresh.version, pages: Object.freeze([first, ...base.pages.slice(1)]), next: base.next, stale: false })
}

function deeperTarget (fromStore, pending) {
  if (!fromStore) return pending || null
  if (!pending) return fromStore
  return pending.pages >= fromStore.pages ? pending : fromStore
}

// Reloads overlap (a version change, a send, a reaction). Each begin()
// supersedes the walk before it, which then ends without committing, and the
// new walk goes at least as deep as the deepest one still pending: the store
// it starts from may not hold that position again yet. deepen() takes the
// store after an older page the person loaded during a walk, so the walk
// reads that far too and its final commit keeps those rows. reset() ends
// every walk and forgets the position (another identity, no longer a reader).
export function reloadWalks () {
  let token = 0
  let pending = null
  let active = false
  return {
    begin (store) {
      pending = deeperTarget(reloadTarget(store), pending)
      token += 1
      active = true
      return { token, target: pending }
    },
    current: (t) => t === token,
    target: () => pending,
    deepen (store) {
      if (active) pending = deeperTarget(reloadTarget(store), pending)
    },
    end (t) {
      if (t !== token) return false
      pending = null
      active = false
      return true
    },
    reset () {
      token += 1
      pending = null
      active = false
    }
  }
}

// --- acting as a page (Páginas) ---

export const PAGE_JOIN_LABEL = 'Entrar como a página'
export const PAGE_LEAVE_LABEL = 'Sair como a página'
export const PAGE_REQUESTED_LABEL = 'pedido enviado'
export const PAGE_SOON_TEXT = 'Comunidades como página em breve'
export const AS_PAGE_LABEL = 'como página'
export const PAGE_EMPTY_TEXT = 'A página ainda não está em nenhuma comunidade.'

// The service answers these until its group routes exist; they are no error.
const PAGE_SOON_CODES = ['pedido-invalido', 'nao-encontrado']

// A page never creates, admits, bans, appoints, rekeys or edits; it may hide
// its own message, as any author may.
const PAGE_ACTIONS = Object.freeze(['post', 'hide', 'leave'])

// A stale page identity with the gate off acts as the member, so page mode
// needs both the acting state and the pagesOn gate.
export function pageMode ({ acting, on } = {}) {
  const page = !!acting && acting.kind === 'page' && typeof acting.key === 'string' && HEX64.test(acting.key)
  return page && on === true ? { page: true, key: acting.key } : { page: false, key: null }
}

export function canAsPage (action) {
  return PAGE_ACTIONS.includes(action)
}

// What a page may do in a group, by its own standing and never a staff role.
export function pageCan (action, role, opts = {}) {
  if (!canAsPage(action)) return false
  if (action === 'post') return role === 'member'
  if (action === 'hide') return !!opts && opts.own === true && role === 'member'
  return role === 'member' || role === 'requested'
}

// The ops a page sends to the service's group actions (docs/rpc.md, the page
// group-post, group-react, group-hide and group-choice). Absent optional keys
// are dropped, never sent as null. A post of private items is refused before
// anything is signed: it goes only sealed (pageGroupMedia.js).
export const PAGE_PRIVATE_AS_PLAIN_TEXT = 'Esta mídia é de um grupo privado e não vai como publicação aberta'
export function pageGroupPostOp (params = {}) {
  if (carriesPrivateItems(params)) throw new TypeError(PAGE_PRIVATE_AS_PLAIN_TEXT)
  const { group, text, replyTo, fwd, media, card, topic, poll, event } = params
  const op = { group, text }
  if (replyTo) op.replyTo = replyTo
  if (fwd === 1) op.fwd = 1
  if (Array.isArray(media) && media.length > 0) op.media = media
  if (card) op.card = card
  if (topic === true) op.topic = true
  if (Array.isArray(poll) && poll.length > 0) op.poll = poll
  if (event) op.event = event
  return op
}

export function pageGroupReactOp ({ group, target, emoji } = {}) {
  return { group, target, emoji: typeof emoji === 'string' ? emoji : '' }
}

export function pageGroupHideOp ({ group, target, on } = {}) {
  return { group, target, on: on === true }
}

export function pageGroupChoiceOp ({ group, target, pick } = {}) {
  return { group, target, pick: Number.isInteger(pick) && pick >= 0 ? pick : null }
}

// The page's standing from a join, leave or read answer: 'member',
// 'requested', 'left', or null when the answer says nothing usable.
export function pageRoleOf (answer) {
  if (!answer || typeof answer !== 'object') return null
  const v = typeof answer.role === 'string' ? answer.role : answer.state
  if (v === 'requested') return 'requested'
  if (v === 'member' || v === 'creator' || v === 'admin') return 'member'
  if (v === 'left' || v === 'none') return 'left'
  return null
}

export function pageRoleLabel (role) {
  if (role === 'requested') return PAGE_REQUESTED_LABEL
  return role === 'member' ? 'membro' : ''
}

export function isPageSoon (err) {
  return !!err && PAGE_SOON_CODES.includes(err.code) && err.uncertain !== true
}

// An uncertain outcome never invites a resend: the screen keeps err.retry.
export function pageErrorText (err) {
  if (isPageSoon(err)) return PAGE_SOON_TEXT
  return err && typeof err.message === 'string' && err.message !== '' ? err.message : 'Serviço indisponível'
}

// The node's words for a page's private group (group.read and group.seal
// with `page`, docs/rpc.md 5.114), and what the screen says for each.
export const PAGE_NO_KEY_TEXT = 'Peça ao dono da página para enviar a chave'
export const PAGE_GROUP_LOADING_TEXT = 'Carregando o grupo neste aparelho. Puxe para atualizar.'
export const PAGE_SEAL_AGAIN_LABEL = 'Enviar de novo'
export const PAGE_REKEYING_TEXT = 'A chave deste grupo está sendo trocada'
const PAGE_NODE_TEXTS = Object.freeze({
  'sem chave da página': PAGE_NO_KEY_TEXT,
  'grupo não encontrado': PAGE_GROUP_LOADING_TEXT,
  'aguardando nova chave': PAGE_REKEYING_TEXT
})

// pageErrorText, with the node's refusals of a page's private group put in
// plain words. A service refusal keeps its own text (pages.js TEXTS).
export function pageGroupErrorText (err) {
  const m = err && typeof err.message === 'string' ? err.message : ''
  if (Object.hasOwn(PAGE_NODE_TEXTS, m) && !(err && err.uncertain === true)) return PAGE_NODE_TEXTS[m]
  if (err && err.code === 'aguardando-chave' && err.uncertain !== true) return PAGE_REKEYING_TEXT
  return pageErrorText(err)
}

// The service refuses a page's group join with 'fora-da-comunidade' until
// the page has a writer in the group's community (docs/protocol.md,
// "Comunidades como página"). The page then enters the community first, as a
// person does. -> the community to open, or null when there is nothing to
// offer: another error, an uncertain answer (the join may have landed) or a
// community the screen does not know yet.
export function pageCommunityToEnter ({ error, communityKey }) {
  if (!error || error.code !== 'fora-da-comunidade' || error.uncertain === true) return null
  return typeof communityKey === 'string' && communityKey !== '' ? communityKey : null
}

// Index hints are only labels. In page mode the private fallback depends on
// the node's verified header read.
export function groupNameText ({ info, page, visibility, hint }) {
  if (info && typeof info.name === 'string' && info.name !== '') return info.name
  if (hint && typeof hint.name === 'string' && hint.name !== '') return hint.name
  if (info === null && page === true) return visibility === 'private' ? PRIVATE_LABEL : 'grupo'
  return (info === null ? hint?.visibility : info.visibility) === 'private' ? PRIVATE_LABEL : 'grupo'
}

export function outsideAbout (options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return ''
  const { group, info, lookup, indexAbout } = options
  if (typeof group !== 'string' || group === '') return ''
  if (info !== null) {
    return info?.visibility === 'public' && typeof info.about === 'string' ? info.about : ''
  }
  return lookup?.status === 'done' && lookup.visibility === 'public' && indexAbout?.group === group && typeof indexAbout.about === 'string'
    ? indexAbout.about
    : ''
}

export function outsideNote ({ hosted, infoError, lookup }) {
  if (hosted === false) return infoError
  return lookup === 'failed' ? 'Não foi possível carregar este grupo agora.' : ''
}

export function nextLookup (prev, event) {
  switch (event.type) {
    case 'start':
      if (prev.status !== 'idle' && !event.retry) return prev
      return { status: 'loading', name: null, visibility: null }
    case 'ok':
      return { status: 'done', name: event.name, visibility: event.visibility }
    case 'fail':
      if (prev.status === 'done') return prev
      return { status: 'failed', name: null, visibility: null }
    case 'reset':
      return { status: 'idle', name: null, visibility: null }
    default:
      return prev
  }
}

// A page's read of a group (Grupo.js). The visibility is the node's alone,
// read from the verified header with the page's key: the service's answer
// never decides it, so a lying service cannot get a private post sent in
// the clear. nodeRead() is node group.read { group, page }; serviceRead()
// the service's 'group-read'. -> { read, visibility, noKey, nodeError },
// visibility 'public' | 'private', or null while the node has not answered.
// noKey: the device holds none of the page's secrets (state 'no-key'); a
// public group still posts through the service, a private one cannot.
export async function readAsPage ({ nodeRead, serviceRead }) {
  let fromNode = null
  let nodeError = null
  try {
    fromNode = await nodeRead()
  } catch (err) {
    nodeError = err
  }
  const v = fromNode && (fromNode.visibility === 'private' || fromNode.visibility === 'public') ? fromNode.visibility : null
  const noKey = !!fromNode && fromNode.state === 'no-key'
  if (v === 'private' && !noKey) return { read: fromNode, visibility: v, noKey, nodeError: null }
  return { read: await serviceRead(), visibility: v, noKey, nodeError }
}

// The visibility a page may post under: null (composer closed) while the
// node has not answered, or in a private group with no page secrets here.
export function pagePostVisibility ({ visibility, noKey }) {
  if (visibility === 'public') return 'public'
  return visibility === 'private' && noKey !== true ? 'private' : null
}

// A page's post: sealed on the device in a private group (seal(text) is node
// group.seal, writing nothing; its envelope goes as 'group-seal'), plaintext
// 'group-post' only where the node read a public header, nothing while the
// visibility is unknown (null). send(action, op) is the service statement;
// plain() sends the 'group-post'.
export function postAsPage ({ visibility, group, text, seal, send, plain }) {
  if (visibility === 'private') {
    return seal(text).then((s) => send('group-seal', { group, kid: { writer: s.kid.writer, seq: s.kid.seq }, nonce: s.nonce, box: s.box, at: s.at, writer: s.writer, seq: s.seq }))
  }
  if (visibility === 'public') return plain()
  return null
}

// A 'group-seal' the service refused because another post took the writer's
// next seq first: only the person's tap seals it again.
export function sealRaced (err) {
  return !!err && err.code === 'sequencia' && err.uncertain !== true
}

// The rows of a group-read answer; the author of each is the page key.
export function pageReadItems (read) {
  const items = read && Array.isArray(read.items) ? read.items : []
  return items.filter((i) => i && typeof i === 'object' && typeof i.writer === 'string' && Number.isSafeInteger(i.seq))
}

// The communities of a page from its signed status read.
export function pageCommunities (status) {
  const list = status && Array.isArray(status.communities) ? status.communities : []
  return list.filter((c) => c && typeof c.community === 'string' && HEX64.test(c.community))
}

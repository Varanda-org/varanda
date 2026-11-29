// Flows over the pure group logic (groups.js, groupLink.js, report.js): the
// sequences the Comunidades screens run, with the states the node can answer.
'use strict'

const test = require('brittle')
const groups = () => import('../src/groups.js')
const links = () => import('../src/groupLink.js')
const report = () => import('../src/report.js')

const G = 'ab'.repeat(32)
const ME = 'cd'.repeat(32)
const OTHER = 'ef'.repeat(32)

const msg = (writer, seq, text, extra = {}) => ({ writer, diary: writer, seq, at: '2026-10-31T10:00:' + String(seq % 60).padStart(2, '0') + '.000Z', text, hidden: false, replyTo: null, ...extra })
const read = (items, extra = {}) => ({ items, next: null, sealed: 0, epoch: null, state: 'ok', ...extra })
const cursor = (m) => ({ at: m.at, writer: m.writer, seq: m.seq })

test('late arrival: an older page that comes after a newer read is dropped', async (t) => {
  const { applyPage, itemsOf, EMPTY_PAGES } = await groups()
  const m4 = msg(OTHER, 4, 'quatro')
  const m3 = msg(OTHER, 3, 'três')
  const m2 = msg(OTHER, 2, 'dois')
  const m1 = msg(OTHER, 1, 'um')
  let store = applyPage(EMPTY_PAGES, read([m3], { next: cursor(m3) }))
  const before = store.next
  // A reload lands the newest page again (now with one more message).
  store = applyPage(store, read([m4, m3], { next: cursor(m2) }))
  t.alike(itemsOf(store).map((i) => i.seq), [4, 3], 'the reload replaced the pages')
  // The older page asked with the first cursor arrives late.
  const late = applyPage(store, read([m2, m1]), before)
  t.is(late.stale, true, 'stale')
  t.alike(itemsOf(late), [], 'the late rows are not shown')
  t.is(late.version, store.version, 'the version is kept')
  // The screen reloads from the newest page and recovers.
  const again = applyPage(late, read([m4, m3], { next: cursor(m2) }))
  t.is(again.stale, false)
  t.alike(itemsOf(again).map((i) => i.seq), [4, 3])
})

test('expired cursor: a changed epoch, sealed count or state drops older pages', async (t) => {
  const { applyPage, itemsOf, EMPTY_PAGES } = await groups()
  const m2 = msg(OTHER, 2, 'dois')
  const m1 = msg(OTHER, 1, 'um')
  const epoch = { writer: G, seq: 1 }
  const first = applyPage(EMPTY_PAGES, read([m2], { next: cursor(m2), epoch, sealed: 1 }))
  const ok = applyPage(first, read([m1], { epoch, sealed: 1 }), first.next)
  t.is(ok.stale, false, 'same version: the page is kept')
  t.alike(itemsOf(ok).map((i) => i.seq), [2, 1])
  t.is(applyPage(first, read([m1], { epoch: { writer: G, seq: 9 }, sealed: 1 }), first.next).stale, true, 'new epoch')
  t.is(applyPage(first, read([m1], { epoch, sealed: 0 }), first.next).stale, true, 'sealed count changed')
  t.is(applyPage(first, read([m1], { epoch, sealed: 1, state: 'locked' }), first.next).stale, true, 'state changed')
  t.is(applyPage(first, read([m1], { epoch, sealed: 1 }), { at: m1.at, writer: OTHER, seq: 77 }).stale, true, 'a cursor the store did not end on')
})

test('lost response: an UNCERTAIN post is reconciled by re-reading, never retried blind', async (t) => {
  const { reconcile } = await groups()
  const change = { action: 'post', diary: ME, text: 'oi', sentAt: Date.parse('2026-10-31T10:00:10.000Z') }
  const full = (items, extra = {}) => ({ items, next: null, state: 'ok', ...extra })
  t.is(reconcile(change, full([msg(ME, 11, 'oi')])), 'landed', 'it landed: no retry')
  t.is(reconcile(change, full([msg(ME, 3, 'oi')])), 'not-landed', 'an older identical text is not this post')
  t.is(reconcile(change, full([msg(OTHER, 9, 'oi')])), 'not-landed', 'another author does not count')
  t.is(reconcile(change, full([msg(ME, 11, 'oi', { hidden: true })])), 'not-landed', 'hidden does not count')
  t.is(reconcile(change, full([], { next: cursor(msg(OTHER, 1, 'x')) })), 'unknown', 'a partial read proves nothing')
  t.is(reconcile(change, full([], { state: 'rekey-pending' })), 'unknown', 'a state other than ok proves nothing')
  t.is(reconcile(change, { ...full([]), incomplete: true }), 'unknown', 'an incomplete read proves nothing')
  t.is(reconcile(change, null), 'unknown', 'no re-read: offer another read')
  t.is(reconcile({ ...change, diary: undefined }, full([])), 'unknown')
})

test('lost response: admit and rekey are reconciled before any retry', async (t) => {
  const { reconcile } = await groups()
  const W = '12'.repeat(32)
  const admit = { action: 'admit', member: OTHER, on: true, writer: W }
  const writer = (left) => ({ key: W, left })
  t.is(reconcile(admit, { members: [], requests: [{ member: OTHER }], writers: [writer(false)] }), 'not-landed', 'still requested')
  t.is(reconcile(admit, { members: [], requests: [], writers: [writer(false)] }), 'landed')
  t.is(reconcile(admit, { members: [], requests: [], writers: [] }), 'unknown', 'writer not seen yet')
  t.is(reconcile(admit, { members: [], requests: [] }), 'unknown', 'missing lists')
  const rekey = { action: 'rekey', epoch: { writer: G, seq: 1 } }
  t.is(reconcile(rekey, { epoch: { writer: G, seq: 1 }, state: 'ok' }), 'not-landed', 'same epoch')
  t.is(reconcile(rekey, { epoch: { writer: G, seq: 8 }, state: 'ok' }), 'landed', 'new epoch')
  t.is(reconcile(rekey, { epoch: { writer: G, seq: 8 }, state: 'locked' }), 'unknown', 'locked reads no epoch')
  t.is(reconcile(rekey, { epoch: null, state: 'ok' }), 'unknown')
})

test('hide: the row turns into the placeholder, reconciled on both sides', async (t) => {
  const { rowsOf, reconcile, HIDDEN_LABEL, can } = await groups()
  const rows = rowsOf([msg(OTHER, 2, '', { hidden: true }), msg(ME, 1, 'meu')])
  t.is(rows[1].hidden, true)
  t.is(rows[1].text, HIDDEN_LABEL)
  t.is(reconcile({ action: 'hide', writer: OTHER, seq: 2, on: true }, { items: [msg(OTHER, 2, '', { hidden: true })] }), 'landed')
  t.is(reconcile({ action: 'hide', writer: ME, seq: 1, on: true }, { items: [msg(ME, 1, 'meu')] }), 'not-landed')
  t.is(reconcile({ action: 'hide', writer: ME, seq: 1, on: false }, { items: [msg(ME, 1, 'meu')] }), 'landed', 'unhide')
  t.is(reconcile({ action: 'hide', writer: ME, seq: 7, on: true }, { items: [msg(ME, 1, 'meu')] }), 'unknown', 'row not in the read')
  t.ok(can('hide', 'member', { own: true }), 'authors hide their own')
  t.absent(can('hide', 'member', { own: false }), 'but not others')
  t.ok(can('hide', 'admin'))
})

test('ban: only staff or a community admin, reconciled by the member row', async (t) => {
  const { can, reconcile } = await groups()
  t.ok(can('ban', 'creator') && can('ban', 'admin'))
  t.absent(can('ban', 'member') || can('ban', 'requested') || can('ban', 'banned'))
  t.ok(can('ban', 'member', { communityAdmin: true }), 'delegated by the community')
  t.absent(can('ban', 'banned', { communityAdmin: true }), 'a banned caller gets nothing')
  const ban = { action: 'ban', member: OTHER, on: true }
  t.is(reconcile(ban, { members: [{ member: OTHER, banned: true }] }), 'landed')
  t.is(reconcile(ban, { members: [{ member: OTHER, banned: false }] }), 'not-landed')
  t.is(reconcile(ban, { members: [] }), 'not-landed', 'no row at all is not a ban')
  t.is(reconcile(ban, null), 'unknown')
  t.absent(can('post', 'banned'), 'a banned member cannot post')
})

test('locked: no rows, the locked label, and the version moves', async (t) => {
  const { rowsOf, stateLabel, STATE_LABELS, versionOf } = await groups()
  t.is(stateLabel('locked'), STATE_LABELS.locked)
  t.ok(/passkey/.test(stateLabel('locked')))
  t.is(stateLabel('ok'), '', 'no label when fine')
  t.alike(rowsOf(read([], { state: 'locked' }).items), [], 'a locked read has no rows')
  t.not(versionOf(read([], { state: 'locked' })), versionOf(read([])), 'locking is a version change')
})

test('rekey-pending: posting refused with the label, rekey offered only to roles that can', async (t) => {
  const { stateLabel, REKEY_PENDING_LABEL, can, roleLabel } = await groups()
  t.is(stateLabel('rekey-pending'), 'aguardando nova chave')
  t.is(REKEY_PENDING_LABEL, stateLabel('rekey-pending'))
  for (const role of ['creator', 'admin']) t.ok(can('rekey', role), role + ' can rekey')
  for (const role of ['member', 'requested', 'banned', 'left', 'pending']) t.absent(can('rekey', role), role + ' cannot')
  t.ok(can('rekey', 'member', { communityAdmin: true }), 'a community admin can')
  t.absent(can('rekey', 'pending', { communityAdmin: true }))
  t.is(roleLabel('creator'), 'criador')
  t.absent(can('nope', 'creator'), 'unknown action')
})

test('group links: parse and build round trip, and the address-bar cleanup', async (t) => {
  const { joinLink } = await groups()
  const { parseGroupPath, isGroupPath, captureGroupLink } = await links()
  t.is(joinLink(G.toUpperCase()), '/g/' + G, 'built lowercase')
  t.is(parseGroupPath(joinLink(G)), G, 'round trip')
  t.is(parseGroupPath('/g/' + G.toUpperCase()), null, 'the path form is lowercase only')
  for (const bad of ['/g/' + G.slice(1), '/g/' + G + 'a', '/g/zz', '/x/' + G, '/g/' + G + '/extra', '', null, 5]) {
    t.is(parseGroupPath(bad), null)
  }
  t.ok(isGroupPath('/g/anything'))
  t.absent(isGroupPath('/'))
  const calls = []
  const history = { state: { s: 1 }, replaceState: (...a) => calls.push(a) }
  t.is(captureGroupLink({ location: { pathname: '/g/' + G, search: '?conta=1', hash: '#token=abc' }, history }), G)
  t.alike(calls, [[{ s: 1 }, '', '/?conta=1#token=abc']], 'search and hash kept byte for byte')
  t.is(captureGroupLink({ location: { pathname: '/g/bad', search: '', hash: '' }, history }), null, 'a bad key is cleaned and opens nothing')
  t.is(calls.length, 2)
  t.is(captureGroupLink({ location: { pathname: '/', search: '', hash: '' }, history }), null)
  t.is(calls.length, 2, 'other paths touch nothing')
})

test('report params of a private group message: writer, group, seq and the decrypted quote', async (t) => {
  const { reportParams, buildReportSend } = await report()
  const params = reportParams({ nonce: 'n1', target: OTHER, seq: 5, writer: ME, group: G, reason: 'spam', text: 'nota', quote: 'texto aberto neste aparelho\ud800' })
  t.is(params.writer, ME)
  t.is(params.group, G)
  t.is(params.seq, 5)
  t.is(params.target, OTHER)
  t.is(params.quote, 'texto aberto neste aparelho�', 'the quote is the local text, well formed')
  const diary = reportParams({ nonce: 'n1', target: OTHER, seq: 5, reason: 'spam', text: '', quote: 'q' })
  t.absent('writer' in diary || 'group' in diary, 'a diary post carries neither')
  t.absent('seq' in reportParams({ nonce: 'n1', target: OTHER, reason: 'spam', text: '' }), 'an account report has no seq')
  const sent = JSON.parse(buildReportSend({ member: ME, nonce: 'n1', target: OTHER, seq: 5, writer: ME, group: G, reason: 'spam', text: '', quote: params.quote, signature: 's' }).init.body)
  t.is(sent.writer, ME)
  t.is(sent.group, G)
  const plain = JSON.parse(buildReportSend({ member: ME, nonce: 'n1', target: OTHER, seq: 5, reason: 'spam', text: '', quote: 'q', signature: 's' }).init.body)
  t.absent('writer' in plain || 'group' in plain)
})

const C = '12'.repeat(32)
const fs = require('fs')
const path = require('path')
const screen = (name) => fs.readFileSync(path.join(__dirname, '../src/screens', name), 'utf8')
const ui = (name) => fs.readFileSync(path.join(__dirname, '../src/ui', name), 'utf8')
const appSrc = (name) => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')

test('create community: Geral is listed first and the creator may add groups', async (t) => {
  const { can, GENERAL_LABEL, reconcile } = await groups()
  t.is(GENERAL_LABEL, 'Geral')
  const info = { community: C, groups: [{ group: G, name: 'Geral', role: 'creator', general: true }], incomplete: false }
  t.is(reconcile({ action: 'create', community: C, name: 'Geral' }, info), 'landed')
  t.ok(can('create', 'creator'))
})

test('join through /c/: the community link parses and a joined role counts as landed', async (t) => {
  const { reconcile, COMMUNITY_JOIN_LABELS } = await groups()
  const { parseCommunityPath, communityLink } = await links()
  t.is(parseCommunityPath(communityLink(C)), C)
  t.is(parseCommunityPath('/g/' + C), null, 'a group link is not a community link')
  t.is(reconcile({ action: 'community-join' }, { role: 'member' }), 'landed')
  t.is(reconcile({ action: 'community-join' }, { role: 'left' }), 'not-landed')
  t.is(reconcile({ action: 'community-join' }, {}), 'unknown')
  t.is(COMMUNITY_JOIN_LABELS.approval, 'entrada com aprovação')
})

test('Novo grupo is offered to the community creator only', async (t) => {
  const { can } = await groups()
  t.ok(can('create', 'creator'), 'creator')
  t.absent(can('create', 'admin'), 'admins moderate but do not create')
  for (const role of ['member', 'requested', 'banned', 'left', 'pending']) t.absent(can('create', role), role)
  t.absent(can('admin', 'admin'), 'only the creator manages admins')
})

test('orphan: the label exists and the screen disables the composer', async (t) => {
  const { ORPHAN_LABEL } = await groups()
  t.is(ORPHAN_LABEL, 'grupo sem comunidade')
  const src = screen('Grupo.js')
  t.ok(src.includes('Este grupo não pertence a nenhuma comunidade.'))
  t.ok(src.includes('&& !orphan'), 'canPost needs a community')
})

test('/g/ for a group this node lacks: the index names the community first', async (t) => {
  const { validGroup } = await import('../src/indexClient.js')
  const body = { kind: 'group', visibility: 'public', join: 'open', name: 'x', creator: ME, rootServed: true, community: C, attached: true, writers: [], next: null, indexing: false, complete: true }
  t.is(validGroup(body).community, C)
  const src = screen('Grupo.js')
  t.ok(src.includes('fetchGroup(group)') && src.includes('onOpenCommunity(key, { group })') && src.includes('shouldRedirectToCommunity'))
  t.ok(src.includes("'entre na comunidade primeiro'") && src.includes('Entrar na comunidade'))
})

test('admin by @nome refuses a non-member before any request', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes('Essa pessoa ainda não é membro da comunidade.'))
  t.ok(src.indexOf('isCommunityMember(member)') < src.indexOf("'community.admin'"), 'membership is checked first')
  t.absent(src.includes('community.link'))
})

test('share never renders the URL as text', async (t) => {
  for (const f of ['ComunidadeInfo.js', 'GrupoAjustes.js']) {
    const src = screen(f)
    t.absent(/<Soft>\{(url|link0|path)\}/.test(src), f + ' does not print the link')
    t.ok((f === 'ComunidadeInfo.js' ? appSrc('communityShare.js') : src).includes('Link copiado.'), f)
  }
})

test('uncertain create: reconcile asks the community, never a blind retry', async (t) => {
  const { reconcile } = await groups()
  const change = { action: 'create', community: C, name: 'Novo' }
  t.is(reconcile(change, { community: C, groups: [{ name: 'Novo', role: 'creator' }] }), 'landed')
  t.is(reconcile(change, { community: C, groups: [] }), 'not-landed')
  t.is(reconcile(change, { community: C, groups: [], incomplete: true }), 'unknown')
  t.is(reconcile(change, { community: OTHER, groups: [] }), 'unknown')
})

test('leaving a community asks for the confirm text', async (t) => {
  t.ok(screen('ComunidadeInfo.js').includes('Sair da comunidade encerra sua participação em todos os grupos dela.'))
})

test('a creator leave that waits for group roots asks to leave anyway, skipping only that wait', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes("const GROUPS_WAIT = 'aguarde a sincronização dos grupos da comunidade para sair'"))
  t.ok(src.includes('Alguns grupos desta comunidade ainda não chegaram a este aparelho. Sair mesmo assim?'))
  t.ok(src.includes('groups: [GROUPS_WAIT, FORCE_LEAVE_TEXT]'), 'the groups wait has its own text')
  t.ok(src.includes("label: 'Sair mesmo assim'"))
  t.absent(src.includes('force: true'), 'the app never skips every wait at once')
  t.ok(src.includes("label: isMember ? 'Sair' : 'Desistir', run: leave })"), 'the leave button goes through the wait check')
  t.ok(src.includes("label: 'Concluir saída', run: () => mutate('community.leave', { community }) })"), 'finishing a noted leave never forces')
})

test('a creator leave that waits for the community data asks to leave anyway, skipping only that wait', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes("const ROOT_WAIT = 'este aparelho ainda não baixou tudo da comunidade: aguarde para sair'"))
  t.absent(src.includes("'aguarde a sincronização da comunidade para sair'"), 'the pending-path refusal is no wait: forcing it would fail the same way')
  t.ok(src.includes("const ROOT_FORCE_LEAVE_TEXT = 'Este aparelho ainda não baixou tudo desta comunidade. Sair mesmo assim? O que ainda não chegou aqui não vai contar.'"))
  t.ok(src.includes('root: [ROOT_WAIT, ROOT_FORCE_LEAVE_TEXT]'), 'the root wait has its own text')
})

test('a creator leave that waits for its other devices asks to leave anyway, skipping only that wait', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes("const DEVICES_WAIT = 'aguarde a sincronização dos seus aparelhos nesta comunidade para sair'"))
  t.ok(src.includes("const DEVICES_FORCE_LEAVE_TEXT = 'Outro aparelho seu ainda não terminou de sincronizar esta comunidade. Sair mesmo assim? O que ele fez e ainda não chegou aqui pode deixar de valer.'"))
  t.ok(src.includes('devices: [DEVICES_WAIT, DEVICES_FORCE_LEAVE_TEXT]'), 'the devices wait has its own text')
})

test('each Sair mesmo assim adds its wait to force and a wait already accepted never prompts again', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes("if (!err || err.code !== 'USAGE' || err.uncertain === true) return null"), 'only a sure refusal is a wait')
  t.ok(src.includes('return Object.keys(LEAVE_WAITS).find((name) => LEAVE_WAITS[name][0] === err.message) || null'))
  t.ok(src.includes('if (wait === null || (Array.isArray(params.force) && params.force.includes(wait))) throw err'), 'an accepted wait answered again is an error, never a loop')
  t.ok(src.includes("const leaveWith = (accepted) => mutate('community.leave', accepted.length > 0 ? { community, force: accepted } : { community }, () => { setInviting(false); setSection(null); setPanel(null) }, (wait) => setConfirm({"), 'force carries the waits accepted so far; a left member loses the invite form and panels')
  t.ok(screen('Comunidade.js').includes("if (inside(lastRole.current) && role !== null && !inside(role)) setJoinNote('')"), 'the list drops an old join note once the person left')
  t.ok(src.includes('run: () => leaveWith([...accepted, wait])'), 'plus the one just accepted')
  t.ok(src.includes('const leave = () => leaveWith([])'), 'the first try forces nothing')
})

test('a member whose group root has not arrived never loops between Grupo and Comunidade', async (t) => {
  const { shouldRedirectToCommunity, shouldOpenQueued } = await import('../src/groupRedirect.js')
  for (const role of ['creator', 'admin', 'member']) {
    t.absent(shouldRedirectToCommunity({ communityRole: role, refused: false }), role + ' stays on the group')
    // Comunidade seen as a member from the start: the queued group is never pushed back.
    t.absent(shouldOpenQueued({ queued: G, firstRole: role, role }), role + ' arrives as a member')
  }
  t.ok(shouldRedirectToCommunity({ communityRole: 'none', refused: false }), 'a stranger is sent to the community')
  t.ok(shouldRedirectToCommunity({ communityRole: 'member', refused: true }), 'a refused join opens the community')
  t.absent(shouldRedirectToCommunity({ communityRole: undefined, refused: false }), 'unknown role: wait')
  t.ok(shouldOpenQueued({ queued: G, firstRole: 'left', role: 'member' }), 'opens after a join that changed the role')
  t.absent(shouldOpenQueued({ queued: G, firstRole: 'left', role: 'requested' }), 'not before membership')
  t.absent(shouldOpenQueued({ queued: null, firstRole: 'left', role: 'member' }), 'nothing queued')
  t.absent(shouldOpenQueued({ queued: G, firstRole: null, role: 'member' }), 'first answer not seen yet')
})

test('a refused join redirects whatever role the node reports', async (t) => {
  const { shouldRedirectToCommunity } = await import('../src/groupRedirect.js')
  for (const communityRole of ['left', 'none', 'requested', undefined]) {
    t.ok(shouldRedirectToCommunity({ communityRole, refused: true, groupRole: 'left' }), 'refused with ' + communityRole)
  }
  t.absent(shouldRedirectToCommunity({ communityRole: 'none', refused: false, groupRole: 'left' }), 'a left group is not chased')
  t.absent(shouldRedirectToCommunity({ communityRole: 'member', refused: false }), 'a member still stays')
  t.ok(screen('Grupo.js').includes('groupRole: role'))
})

test('an uncertain post stays as a faded own bubble, frees the composer and blocks a second send until the person asks again', async (t) => {
  const src = screen('Grupo.js')
  t.is(src.split('setPostHold({ text, at: Date.now() })').length - 1, 2, 'held with its time when uncertain, as a page or not')
  t.ok(src.includes("<Bubble item={heldBubble(postHold)} mine status='uncertain' shape='single' />"), 'the held text is an own faded bubble')
  t.ok(src.includes("r.uncertain) {\n      setDraft((d) => (d === text ? '' : d))"), 'the composer is cleared when the send is uncertain')
  t.ok(src.includes("if (check.change.action === 'post') setPostHold(null)"), 'Dispensar removes the bubble')
  t.ok(src.includes('left < 0 || postHold !== null'), 'Enviar is disabled while held')
  t.absent(src.includes('setDraft(t); setPostHold(null)'), 'typing no longer drops the held bubble')
  t.ok(src.includes('Confira se a mensagem já apareceu antes de enviar de novo.'))
  const { reconcile } = await groups()
  const change = { action: 'post', diary: ME, text: 'oi', sentAt: Date.parse('2026-10-31T10:00:10.000Z') }
  t.is(reconcile(change, { items: [], next: cursor(msg(OTHER, 1, 'x')), state: 'ok' }), 'unknown', 'unknown keeps the hold')
})

test('Grupo: bubbles with Responder, Copiar, Esconder, Banir and Denunciar under can(), and a real reply', async (t) => {
  const src = screen('Grupo.js')
  t.ok(src.includes('groupRows(chatItems, selfKey, now)') && src.includes('[chatItems, selfKey, today]'), 'rows come from groupRows and follow the day')
  t.ok(src.includes('<Bubble') && !src.includes('GroupMessageRow'), 'messages are bubbles')
  t.ok(src.includes("label: 'Responder'") && src.includes('setReplyKey(row.key)'), 'Responder sets the reply target')
  t.ok(src.includes("label: 'Copiar'"))
  t.ok(src.includes("label: row.hidden ? 'Mostrar' : 'Esconder'") && src.includes("can('hide', role, { own: mine })"), 'Esconder under can hide')
  t.ok(src.includes("label: 'Banir'") && src.includes("can('ban', role) && !!row.diary && !mine"), 'Banir under can ban, never oneself')
  t.ok(src.includes("label: 'Denunciar'") && src.includes("typeof onReport === 'function' && !!row.diary && !mine && !row.hidden"), 'Denunciar for others only, never a hidden message')
  t.ok(src.includes('replyTo: { writer: replyTo.writer, seq: replyTo.seq }'), 'group.post carries replyTo with exactly writer and seq')
  t.ok(src.includes("request('group.post', built.op)"))
  t.ok(src.includes("pageStatement('group-post', await build())"), 'a page statement keeps its shape')
  t.ok(src.includes('() => sendPost(text, replyTo, card)'), 'an uncertain retry resends the same reply and card, only when asked')
  t.ok(src.includes('replyPreview({ replyTo: key }, rawById)'), 'the quote reads only loaded raw items')
  t.ok(src.includes('quote={quote ?'), 'the quote reaches the bubble')
  t.ok(src.includes('reply={replyBar ?') && src.includes('onCancelReply={() => setReplyKey(null)}'), 'the composer shows the reply bar with Cancelar')
  t.ok(src.includes("icon: 'engrenagem', label: 'ajustes do grupo'"), 'one settings icon')
  t.ok(src.includes('<ChatHeader') && src.includes('membersLabel(info.members) || visibilityLabel(info.visibility)'), 'header subtitle is the member count')
  t.absent(/lida|entregue|digitando/i.test(src), 'no read, delivered or typing state')
  const { replyPreview } = await import('../src/group-screen.js')
  const byRef = new Map([[OTHER + ':2', msg(OTHER, 2, 'oi', { name: 'Bia' })], [OTHER + ':3', msg(OTHER, 3, '', { hidden: true })]])
  t.alike(replyPreview({ replyTo: OTHER + ':2' }, byRef), { name: 'Bia', text: 'oi' })
  t.is(replyPreview({ replyTo: OTHER + ':3' }, byRef).name, '', 'a hidden target reveals no name')
  t.is(replyPreview({ replyTo: OTHER + ':9' }, byRef), null, 'an unloaded target shows no quote')
})

test('the open Pedidos and Membros panel reloads with the community version and on refresh', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes('loadPeopleRef.current(panelRef.current)'))
  t.ok(src.includes('if (panel) loadPeople(panel) }}'))
  const grupo = screen('Grupo.js')
  t.ok(grupo.includes('lookedUp.current = true') && grupo.indexOf('lookedUp.current = true') > grupo.indexOf('fetchGroup(group)'), 'lookup done only after an answer')
})

test('Comunidade offers Tirar da lista only on repair, never for Geral, behind a plain confirm', async (t) => {
  const src = screen('Comunidade.js')
  t.ok(src.includes('if (info.repair !== true || g.general === true) return <GroupRow'), 'only on repair and never for Geral')
  t.ok(src.includes("mutate('community.removeGroup', { community, group: g.group })"))
  t.ok(src.includes('Tirar este grupo da lista da comunidade? Ele deixa de aparecer aqui e ninguém mais escreve nele.'))
})

test('Comunidade offers Devolver à lista for each dropped group on repair, by name or a neutral label, behind a confirm', async (t) => {
  const src = screen('Comunidade.js')
  t.ok(src.includes('info.repair === true && Array.isArray(info.dropped)'), 'only on repair, from community.info dropped')
  t.ok(src.includes('<SectionHeader>Tirados da lista</SectionHeader>'))
  t.ok(src.includes("requestRef.current('group.info', { group: g })"), 'the name comes from group.info')
  t.ok(src.includes('displayText(droppedNames[g]) : DROPPED_LABEL'), 'a neutral label, never the key')
  t.ok(src.includes("const DROPPED_LABEL = 'Grupo tirado da lista'"))
  t.ok(src.includes("'Devolver este grupo à lista da comunidade?'"))
  t.ok(src.includes("mutate('community.removeGroup', { community, group: g, undo: true })"))
})

test('no em dash in the group screens and modules', async (t) => {
  const bad = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(js|json)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('\u2014')) bad.push(p)
    }
  }
  walk(path.join(__dirname, '../src/screens'))
  for (const f of ['groups.js', 'groupLink.js', 'indexClient.js', 'nav.js', 'tabs.js']) if (fs.readFileSync(path.join(__dirname, '../src', f), 'utf8').includes('\u2014')) bad.push(f)
  t.alike(bad, [])
})

test('the Comunidades tab has no paste field and the link parsers are gone', async (t) => {
  const src = screen('Comunidades.js')
  for (const gone of ['Entrar por link', 'parseEntry', 'parseJoinLink', 'parseCommunityJoinLink']) t.absent(src.includes(gone), gone)
  t.ok(src.includes('Crie uma comunidade, busque uma comunidade ou um grupo público, ou abra o link de convite que alguém mandou.'))
  const g = await groups()
  t.is(g.parseJoinLink, undefined)
  t.is(g.parseCommunityJoinLink, undefined)
})

test('a non-member sees an invite card with one join button, from the index too', async (t) => {
  const src = screen('Comunidade.js')
  t.ok(src.includes("const JOIN_PUBLIC_TEXT = 'Participar é público: sua entrada fica registrada no seu diário.'"))
  t.ok(src.includes("v.state === 'pending'") && src.includes('setJoinNote(JOIN_PENDING_TEXT)'))
  const a = src.indexOf('if (fromIndex) {')
  const fromIndex = src.slice(a, src.indexOf('} else if (info === null', a))
  t.ok(fromIndex.includes('<JoinCard') && fromIndex.includes('note={joinNote}') && fromIndex.includes('{checkBox}'))
  t.ok(src.includes("{ icon: 'compartilhar', label: 'Compartilhar', onPress: share, disabled: loadedName === '' }"), 'Compartilhar stays for everyone, as a header icon')
  t.absent(fromIndex.includes("label='Compartilhar'"), 'no second share button in the body')
  const settings = screen('GrupoAjustes.js')
  const header = settings.slice(settings.indexOf('<View style={styles.header}>'), settings.indexOf('<SectionHeader>Membros</SectionHeader>'))
  t.ok(header.includes("label='Compartilhar'") && header.includes("label='Sair do grupo'"), 'the group header carries Compartilhar and Sair do grupo')
  t.ok(settings.includes("{m.admin === true && can('admin', role) && m.member !== creator ? <Pill label='Tirar admin' onPress={() => admin(m.member, false)}"), 'Tirar admin is a Membros row pill that never shows for the creator')
  t.ok(settings.includes("label: 'Tornar admin'") && settings.includes('admin(m.member, true)'), 'the Tornar admin action is the non-admin branch only')
  t.absent(fromIndex.includes("label='Entrar'"), 'the only join button is in the card')
  const held = src.slice(src.indexOf('const joinable ='))
  t.ok(held.includes('<JoinCard'), 'the held path keeps the invite card')
  const info = screen('ComunidadeInfo.js')
  t.ok(info.includes("accessibilityLabel='Compartilhar'") && !info.includes('<JoinCard'), 'Compartilhar moved to the info screen, which never joins')
  t.absent(held.includes('joinWord') || held.includes("label='Entrar'") || held.includes("'Pedir entrada'"), 'no second join button beside the card')
})

test('invite by @nome: lookup before send, inviteText, the can gate, and no send from an effect', async (t) => {
  const com = screen('ComunidadeInfo.js')
  const inv = ui('InviteByName.js')
  const set = screen('GrupoAjustes.js')
  t.ok(inv.indexOf("'dm.lookup'") !== -1 && inv.indexOf("'dm.lookup'") < inv.indexOf("'dm.send'"), 'lookup comes before send')
  t.ok(inv.includes('INVITE_NO_DM') && inv.includes('INVITE_UNSURE') && inv.includes('INVITE_SENT'))
  t.ok(com.includes('inviteText({') && com.includes('<SectionHeader>Convidar</SectionHeader>'))
  t.ok(com.includes("can('invite', role, { memberInvite: info.memberInvite === true })"))
  t.ok(set.includes('inviteText({') && set.includes('<InviteByName') && set.includes("<OpenRow label='Convidar para o grupo'"))
  t.ok(set.includes("can('invite', role, { memberInvite: info.memberInvite === true })"))
  t.ok(set.includes("request('community.info'"))
  t.ok(inv.includes("label='Tentar de novo'") && inv.includes('deliver(held.to, held.text, false, held.label)'), 'retry resends the same text, once, on a tap')
  for (const [name, src] of [['Comunidade.js', screen('Comunidade.js')], ['ComunidadeInfo.js', com], ['GrupoAjustes.js', set], ['ui/InviteByName.js', inv]]) {
    let at = src.indexOf('useEffect(')
    while (at !== -1) {
      const end = src.indexOf('\n  }, [', at)
      t.absent(src.slice(at, end === -1 ? at + 400 : end).includes("'dm.send'"), name + ': dm.send never runs in an effect')
      at = src.indexOf('useEffect(', at + 1)
    }
  }
})

test('invite by @nome: membership asked of the node, and a send cancels pending lookups', async (t) => {
  const com = screen('ComunidadeInfo.js')
  const set = screen('GrupoAjustes.js')
  const byName = ui('InviteByName.js')
  const inv = byName.slice(byName.indexOf('export function InviteByName'), byName.indexOf('return (', byName.indexOf('const invite = (member')))
  t.ok(inv.includes('isMember') && inv.indexOf('await isMember(to)') !== -1 && inv.indexOf('await isMember(to)') < inv.indexOf("'dm.lookup'"), 'isMember is awaited before dm.lookup')
  t.absent(inv.includes('isKnownMember'), 'no panel-bound member check')
  t.ok(com.includes('isMember={(m) => isCommunityMember(m)}'), 'Comunidade reuses isCommunityMember')
  t.ok(set.includes('isMember={isGroupMember}') && set.includes("request('group.members', { group, offset: page * PAGE, limit: PAGE })") && set.includes('page < 20'), 'GrupoAjustes pages group.members')
  const deliver = inv.slice(inv.indexOf('const deliver ='), inv.indexOf('const invite ='))
  t.ok(deliver.indexOf('resolveGen.current++') !== -1 && deliver.indexOf('resolveGen.current++') < deliver.indexOf('send.run('), 'a send starts by invalidating lookups')
  const sent = deliver.indexOf('setResult(INVITE_SENT)')
  t.ok(deliver.lastIndexOf('resolveGen.current++', sent) > deliver.indexOf('send.run('), 'success invalidates lookups too')
  const typing = inv.slice(inv.indexOf('const typeInput ='), inv.indexOf('const find ='))
  t.ok(typing.includes('editGen.current++'), 'typing bumps editGen')
  t.ok(deliver.indexOf('const edit = editGen.current') !== -1 && deliver.indexOf('const edit = editGen.current') < deliver.indexOf('send.run('), 'the tap reads editGen')
  const guard = deliver.indexOf('if (editGen.current === edit) {')
  const after = deliver.slice(deliver.indexOf('send.run('))
  const unguarded = after.slice(0, after.indexOf('if (editGen.current === edit) {')) + after.slice(after.indexOf('}', after.indexOf('search.clear()')))
  t.ok(guard > deliver.indexOf('send.run(') && guard < sent, 'success checks the edit generation')
  for (const clear of ["setInput('')", 'setCandidate(null)', 'search.clear()', 'setResolving(false)', 'resolveGen.current++']) t.absent(unguarded.includes(clear), clear + ' only when nothing was typed during the send')
  t.ok(deliver.slice(guard).includes('setResult(INVITE_SENT)'), 'the sent note always shows')
  t.ok(unguarded.includes('sentTo(who)'), 'after an edit the note names who got the invite')
  t.ok(deliver.includes("const who = editGen.current !== edit && typeof label === 'string' && label !== '' ? label : null"), 'a name only when the draft changed during the send')
  for (const note of ["who + ' ainda não usa as Conversas.", "who + ' já é membro.'", "'Não deu para confirmar se o convite para ' + who"]) t.ok(deliver.includes(note), 'named after an edit: ' + note)
  t.ok(byName.includes("const sentTo = (label) => 'Convite enviado para ' + label + ' pelas Conversas.'"), 'the named note')
  t.ok(deliver.includes('setHeld({ to, text, label })') && byName.includes('deliver(held.to, held.text, false, held.label)'), 'Tentar de novo keeps the name')
  t.ok(byName.includes('invite(candidate.member, candidate.label)') && byName.includes('invite(hit.author, label)'), 'every invite carries the name shown')
})

test('the community list opens the info screen and shows the newest line and unread count', async (t) => {
  const src = screen('Comunidade.js')
  t.ok(src.includes('onOpenInfo(community)'), 'the top bar opens Informações')
  t.ok(src.includes('lastLine(last)'), 'the newest message line')
  t.ok(src.includes("const own = line !== '' && lastIsOwn(last)") && src.includes('own={own}'), 'the own marker only on the last-message line')
  t.ok(src.includes("<Text style={styles.own}>{OWN_LABEL + ': '}</Text>"), 'the own marker is drawn apart from the line text')
  t.ok(src.includes("own: { color: colors.accent, fontWeight: '600' }"), 'styles.own')
  t.ok(src.includes("title={pending ? (indexName || 'Comunidade ainda chegando') : title}"), 'a pending community shows the index name when known')
  t.ok(src.includes("const indexName = idx.status === 'done' && needIndex && typeof idx.name === 'string' && idx.name !== ''"), 'the index name only from a finished index read, never a null name')
  t.ok(src.includes('unreadLabel(g.unread)'), 'the unread count')
  t.ok(src.includes("' mensagens novas'"), 'the row reads the count aloud, worded as in Conversas')
  t.absent(src.includes('Sair mesmo assim'), 'leaving lives on the info screen')
  for (const gone of ['<InviteByName', "'community.admin'", "'community.leave'", "'community.invitePolicy'", "'community.members'"]) t.absent(src.includes(gone), gone)
  t.ok(src.includes('const lastSeen = useRef(seenTick)') && src.includes('was === false && isTop === true'), 'returning from a group re-reads the counts')
})

test('the info screen holds the leave path and never joins', async (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes('Sair mesmo assim'))
  t.ok(src.includes('Concluir saída'))
  t.absent(src.includes('<JoinCard'))
  t.absent(src.includes("'community.join'"))
  t.ok(src.includes("import { InviteByName } from '../ui/InviteByName'"))
  t.ok(screen('GrupoAjustes.js').includes("import { InviteByName } from '../ui/InviteByName'"))
})

test('Grupo marks the group seen from one place, never from load, loadOlder or readNewest', async (t) => {
  const src = screen('Grupo.js')
  const first = src.indexOf("'group.seen'")
  t.ok(first !== -1 && src.indexOf("'group.seen'", first + 1) === -1, 'exactly once')
  const mark = src.slice(src.indexOf('const markSeen = useCallback('), src.indexOf('const load = useCallback('))
  t.ok(mark.includes("'group.seen'"), 'only markSeen calls it')
  const load = src.slice(src.indexOf('const load = useCallback('), src.indexOf('const loadRef = useRef(load)'))
  t.absent(load.includes('markSeen') || load.includes('group.seen'), 'a reload never marks by itself')
  t.ok(load.indexOf('paintedRef.current = mine') > load.indexOf('await readNewest()'), 'load records the read that painted')
  const olderAt = src.indexOf('const loadOlder = useCallback(')
  const older = src.slice(olderAt, src.indexOf('}, [readGroup, loadingMore, readNewest, commitRead])', olderAt))
  t.ok(older.length > 0, 'loadOlder found')
  t.absent(older.includes('group.seen') || older.includes('markSeen'), 'not from loadOlder')
  const newestAt = src.indexOf('const readNewest = useCallback(')
  const newest = src.slice(newestAt, src.indexOf('}, [readGroup, noteRead, walkOlder, asPage.page])', newestAt))
  t.ok(newest.length > 0, 'readNewest found')
  t.absent(newest.includes('group.seen') || newest.includes('markSeen'), 'not from readNewest')
})

test('Grupo marks up to the newest message of the read, never past it', async (t) => {
  const src = screen('Grupo.js')
  const mark = src.slice(src.indexOf('const markSeen = useCallback('), src.indexOf('const load = useCallback('))
  t.ok(mark.includes("request('group.seen', { group, upTo })"), 'sends the cut-off')
  const call = mark.indexOf("'group.seen'")
  t.ok(mark.indexOf('const upTo = cutRef.current') !== -1 && mark.indexOf('const upTo = cutRef.current') < call, 'reads the cut-off first')
  t.ok(mark.indexOf('if (upTo === null) return') !== -1 && mark.indexOf('if (upTo === null) return') < call, 'no cut-off: no request')
  t.absent(mark.includes('{ group })'), 'never a bare mark')
  const cut = src.slice(src.indexOf('const last = '), src.indexOf('const visible = node.visible !== false'))
  t.ok(cut.includes('const seenAt = seenCut(rawItems)'), 'newest raw item: a topic reply the chat hides still counts')
  t.ok(cut.includes('cutRef.current = seenAt'), 'assigned every render')
  t.absent(cut.includes('{ at: last.at, writer: last.writer, seq: last.seq }'), 'not the last painted row')
})

test('Grupo marks only what shows: visible, on top, a reader, the latest read painted', async (t) => {
  const src = screen('Grupo.js')
  t.ok(src.includes('const visible = node.visible !== false'), 'follows the app visibility, as Mensagem')
  const effect = src.slice(src.indexOf('const visible = node.visible !== false'), src.indexOf('}, [asPage.page, visible, isTop, reader, seenKey, loadedAt, loadError, placed, endShown, markSeen])'))
  t.ok(effect.length > 0, 'mark effect found, keyed on the cursor and the landing')
  t.ok(effect.includes('if (asPage.page) return'), 'reading as a page never marks')
  t.ok(effect.includes('visible,\n      top: isTop,\n      reader,\n      hasKey: seenKey !== null') && effect.includes('loaded: loadedAt !== null') && effect.includes("error: loadError !== ''"), 'hidden, buried, non-reader, empty, unloaded, failed or not landed: no new mark')
  t.ok(effect.includes('setTimeout(() => flushSeen.current(), Math.min(400, SEEN_MAX_WAIT_MS - waited))'), 'a scroll sends one trailing mark, never past the cap')
  const cut = src.slice(src.indexOf('const seenAt = seenCut(rawItems)'), src.indexOf('const seenKey = '))
  t.ok(cut.includes('if (!placed) cutRef.current = null'), 'before the landing markSeen has no cut-off')
  t.ok(cut.includes('else if (endShown) cutRef.current = seenAt'), 'the end on screen marks the newest raw item')
  t.ok(src.indexOf('const seenKey = ') < src.indexOf('const visible = node.visible !== false'), 'keyed on the newest message of the read, so any new one marks')
  t.ok(effect.includes('painted: paintedRef.current === seqRef.current'), 'a read in flight: no mark')
  t.ok(effect.indexOf("if (step === 'hold') return") < effect.indexOf('seenPending.current = true'), 'marks after both gates')
  t.ok(effect.indexOf('markSeen()') < effect.indexOf('useEffect('), 'only the flush calls markSeen')
  t.absent(effect.includes('loadRef.current()'), 'no reload on uncover: the older pages stay')
  const app = fs.readFileSync(path.join(__dirname, '../App.js'), 'utf8')
  t.ok(/<Grupo group=\{entry\.key\} isTop=\{i === stack\.length - 1\}/.test(app), 'App passes isTop to Grupo')
})

// Runs the seen effect from Grupo.js. The screen stays mounted after it stops
// being top, until the pop animation ends, so the mark has to leave on that
// change. The sandbox clock stands in for Date.now. at() only moves it, so a
// cursor that keeps moving clears the debounce first; tick() also fires the
// timers that came due.
function mountGroupSeen (src, seenStep, SEEN_MAX_WAIT_MS) {
  const { createContext, runInContext } = require('node:vm')
  const start = src.indexOf('  const visible = node.visible !== false')
  const end = src.indexOf('  olderLive.current = {')
  if (start < 0 || end <= start) throw new Error('seen slice not found')
  let cursor = 0
  const slots = []
  let effects = []
  let marks = 0
  const clock = { now: 0 }
  const timers = new Map()
  let timerId = 0
  const sandbox = createContext({
    seenStep,
    SEEN_MAX_WAIT_MS,
    node: { visible: true },
    asPage: { page: false },
    isTop: true,
    reader: true,
    seenKey: 'w:1',
    loadedAt: 1,
    loadError: '',
    placed: true,
    endShown: false,
    paintedRef: { current: 1 },
    seqRef: { current: 1 },
    markSeen () { marks++ },
    setTimeout (fn, ms) {
      timerId++
      timers.set(timerId, { fn, due: clock.now + ms })
      return timerId
    },
    clearTimeout (id) { timers.delete(id) },
    Date: { now () { return clock.now } },
    useRef (value) {
      const i = cursor++
      if (!slots[i]) slots[i] = { current: value }
      return slots[i]
    },
    useEffect (fn, deps) {
      const i = cursor++
      const prev = slots[i]
      if (!prev || deps.some((value, j) => !Object.is(value, prev.deps[j]))) {
        slots[i] = { deps, cleanup: prev && prev.cleanup }
        effects.push(() => {
          if (typeof slots[i].cleanup === 'function') slots[i].cleanup()
          slots[i].cleanup = fn()
        })
      }
    }
  })
  const invoke = runInContext('(function () {\n' + src.slice(start, end) + '\n})', sandbox)
  return {
    render (patch) {
      if (patch) Object.assign(sandbox, patch)
      cursor = 0
      const queued = []
      effects = queued
      invoke()
      for (const effect of queued) effect()
    },
    unmount () {
      for (const slot of slots) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
    },
    at (now) { clock.now = now },
    tick (now) {
      for (;;) {
        let next = null
        for (const [id, timer] of timers) {
          if (timer.due <= now && (next === null || timer.due < timers.get(next).due)) next = id
        }
        if (next === null) break
        const { fn, due } = timers.get(next)
        timers.delete(next)
        clock.now = due
        fn()
      }
      clock.now = now
    },
    get marks () { return marks }
  }
}

test('Grupo sends a pending seen mark when it stops being the top screen, once', async (t) => {
  const { seenStep, SEEN_MAX_WAIT_MS } = await import('../src/readPosition.js')
  const h = mountGroupSeen(screen('Grupo.js'), seenStep, SEEN_MAX_WAIT_MS)
  h.render()
  t.is(h.marks, 0, 'the mark is armed, not sent')
  h.render({ isTop: false })
  t.is(h.marks, 1, 'leaving the top flushes it')
  h.render({ seenKey: 'w:9' })
  h.unmount()
  t.is(h.marks, 1, 'the later unmount does not send it again')
})

test('Grupo sends a seen mark by 1500 ms when the cursor changes every 300 ms', async (t) => {
  const { seenStep, SEEN_MAX_WAIT_MS } = await import('../src/readPosition.js')
  t.is(SEEN_MAX_WAIT_MS, 1500)
  const h = mountGroupSeen(screen('Grupo.js'), seenStep, SEEN_MAX_WAIT_MS)
  h.render()
  t.is(h.marks, 0, 'the first arm waits')
  for (let at = 300; at < SEEN_MAX_WAIT_MS; at += 300) {
    h.at(at)
    h.render({ seenKey: 'w:' + at, loadedAt: at })
    t.is(h.marks, 0, at + ' ms, loadedAt moved, still under the cap')
  }
  h.at(SEEN_MAX_WAIT_MS)
  h.render({ seenKey: 'w:cap', loadedAt: SEEN_MAX_WAIT_MS })
  t.is(h.marks, 1, 'a flush by 1500 ms')
  h.unmount()
  t.is(h.marks, 1, 'the later unmount does not send it again')
})

test('Grupo sends a seen mark by 1500 ms when the cursor changes every 350 ms', async (t) => {
  const { seenStep, SEEN_MAX_WAIT_MS } = await import('../src/readPosition.js')
  const h = mountGroupSeen(screen('Grupo.js'), seenStep, SEEN_MAX_WAIT_MS)
  h.render()
  for (let at = 350; at < SEEN_MAX_WAIT_MS; at += 350) {
    h.tick(at)
    t.is(h.marks, 0, at + ' ms: the cursor moved before the wait ended')
    h.render({ seenKey: 'w:' + at, loadedAt: at })
  }
  h.tick(SEEN_MAX_WAIT_MS)
  t.is(h.marks, 1, 'the last wait ends at 1500 ms, before the next change at 1750 ms')
  h.unmount()
  t.is(h.marks, 1, 'the later unmount does not send it again')
})

test('Grupo tells the caller after every group.seen attempt, failed ones too', async (t) => {
  const src = screen('Grupo.js')
  const mark = src.slice(src.indexOf('const markSeen = useCallback('), src.indexOf('const load = useCallback('))
  const seen = mark.slice(mark.indexOf("'group.seen'"))
  const fin = seen.indexOf('} finally {')
  t.ok(fin !== -1 && seen.indexOf('onSeenRef.current(group)') > fin, 'onSeen runs in finally')
  t.absent(seen.slice(0, fin).includes('onSeenRef.current(group)'), 'not only on success')
})

test('Comunidade re-reads on any group version change, even when the list changed too', async (t) => {
  const src = screen('Comunidade.js')
  t.ok(src.includes("g.group + ':' + node.getGroupVersion(g.group)"), 'key:version pairs')
  t.ok(src.includes('if (lastGroupVersions.current === groupVersions) return'), 'returns only when nothing moved')
  t.absent(src.includes('was.keys !== groupKeys'), 'no early return on a key-set change')
})

test('a pending community still opens Informações, which shares it without member actions', async (t) => {
  const src = screen('Comunidade.js')
  const line = src.split('\n').find((l) => l.includes('const canInfo ='))
  t.ok(line && !line.includes("'pending'"), 'onOpenInfo is not gated on state')
  const info = screen('ComunidadeInfo.js')
  t.ok(info.includes("const header = pending ? '' :"), 'no meta for a pending answer')
  t.ok(info.includes('Aguardando a sincronização desta comunidade.'))
  t.ok(info.includes("|| 'Comunidade'"), 'title fallback')
  const { can } = await groups()
  for (const action of ['invite', 'invitePolicy', 'admin', 'meta']) t.absent(can(action, 'pending', { memberInvite: true }), action + ' not for pending')
  t.ok(info.includes("const isMember = role === 'creator' || role === 'admin' || role === 'member'"), 'leave only for members')
})

test('Grupo: a reply survives a refresh and a confirmed uncertain send clears it', (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/screens/Grupo.js'), 'utf8')
  t.ok(src.includes('/^([0-9a-f]{64}):([1-9][0-9]*)$/.exec(replyKey)'), 'the target comes from the key, not the loaded pages')
  t.ok(src.includes('(quoteOf(replyKey) || replyQuote)'), 'the reply bar keeps the quote taken at Responder')
  t.ok(src.includes("if (typeof change.replyKey === 'string') setReplyKey((k) => (k === change.replyKey ? null : k))"), 'a landed reply leaves reply mode')
})

test('Grupo: an own quote reads Você and a peer named Você never does', (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/screens/Grupo.js'), 'utf8')
  t.ok(src.includes('name: mine && target.hidden !== true ? OWN_LABEL : peerQuoted'))
  t.ok(src.includes("const peerQuoted = readsAs(peerName, OWN_LABEL) ? (peerHandle || 'Pessoa') : peerName"))
  t.ok(src.includes('handle: mine || !target || target.hidden === true ? undefined : (peerHandle || undefined)'), 'a peer quote carries the verified @nome')
  t.ok(src.includes("const who = known.title === UNNAMED ? { ...known, title: 'Pessoa' } : known"), 'nothing known reads Pessoa, not sem nome')
})

test('Grupo: the verified handle rides beside the name and Copiar copies what is shown', (t) => {
  const fs = require('fs')
  const path = require('path')
  const src = fs.readFileSync(path.join(__dirname, '../src/screens/Grupo.js'), 'utf8')
  const bubble = fs.readFileSync(path.join(__dirname, '../src/ui/Bubble.js'), 'utf8')
  const dm = fs.readFileSync(path.join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(src.includes('handle={mine ? undefined : who.subtitle}'))
  t.ok(bubble.includes("{' ' + displayText(handle)}"), 'the bubble draws the @nome')
  t.ok(src.includes('copyText(shareNav(), displayText(row.rawText, { multiline: true }))'))
  t.ok(dm.includes('copyText(shareNav(), displayText(item.rawText, { multiline: true }))'))
})

test('Grupo: mentions are tappable and the composer suggests pages with a chip', (t) => {
  const fs = require('fs')
  const path = require('path')
  const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')
  t.ok(read('../src/screens/Grupo.js').includes("onOpenMention={typeof onOpenMention === 'function' ? onOpenMention : undefined}"))
  t.ok(read('../App.js').includes('onOpenMember={openMember} onOpenMention={mentionHandler} onReport={setReport} onSeen={bumpSeen}'))
  t.ok(read('../src/ui/ChatComposer.js').includes('mergeSuggestions(search.hits, [], mentionQuery'))
  t.ok(read('../src/screens/Publicar.js').includes('mergeSuggestions(search.hits, [], mentionQuery'))
  t.ok(read('../src/ui/MentionSuggest.js').includes("hit.chipLabel || 'Página'"))
})

test('Grupo sends photos through the composer flow and renders them with ChatMedia', (t) => {
  const src = screen('Grupo.js')
  t.ok(src.includes("import { ChatMedia } from '../ui/ChatMedia'"))
  t.ok(src.includes("chatMediaRefs('group', { diary: rawRow.diary, media: rawRow.media })"), 'refs from the raw group.read item')
  t.ok(src.includes('...(sealed ? { sealed: true } : {})'), 'a private group seals its uploads')
  t.ok(src.includes('retryChatSend({ op: held.op, request: send, onPhase: setMediaSend })') && src.includes("send = how === 'retry' ? async () => held.retry() : how === 'sealed' ? pageSealedRequest : pageGroupRequest"), 'the retry resends the held op')
  t.ok(src.includes('...(isPrivate && Array.isArray(raw.media) ? { media: raw.media } : {})'), 'report media only for a private group')
  t.absent(/https?:\/\//.test(ui('ChatMedia.js')), 'no http(s) source in ChatMedia')
  t.absent(/https?:\/\//.test(ui('AttachSheet.js')), 'no http(s) source in AttachSheet')
  t.ok(ui('AttachSheet.js').includes("{ key: 'gif', label: 'GIF', icon: 'imagem', planned: true }"), 'GIF slot kept, not shown')
  t.ok(ui('ChatComposer.js').includes("accessibilityLabel='Anexar'"))
  t.ok(ui('ChatComposer.js').includes("accessibilityLabel='Remover foto'"))
  for (const f of ['Grupo.js']) for (const w of ['lida', 'entregue', 'digitando']) t.absent(screen(f).includes(w), f + ': ' + w)
  const app = fs.readFileSync(path.join(__dirname, '../App.js'), 'utf8')
  t.ok(/useEffect\(\(\) => \{[^}]*clearChatMedia\(\)[^}]*\}, \[generation, locked\]\)/.test(app), 'cleared on lock and sign-out')
})

test('chatSend layout of 1 to 4 photos stays within 240 pt', async (t) => {
  const { chatMediaLayout } = await import('../src/chatSend.js')
  for (let n = 1; n <= 4; n++) {
    const l = chatMediaLayout(Array.from({ length: n }, () => ({ w: 800, h: 600 })))
    t.is(l.cells.length, n)
    t.ok(l.width <= 240)
  }
})

test('mediaPostLanded confirms an uncertain photo post only by text, reply and media identity', async (t) => {
  const { mediaPostLanded } = await import('../src/chatSend.js')
  const me = 'a'.repeat(64)
  const core = 'c'.repeat(64)
  const sentAt = Date.parse('2026-11-06T10:00:00.000Z')
  const pub = [{ core, start: 5, mime: 'image/jpeg' }]
  const sealed = [{ core, start: 9, key: 'k', sha256: 'f'.repeat(64) }]
  const at = '2026-11-06T10:00:01.000Z'
  const view = (items, next = null) => ({ items, next, state: 'ok' })
  const change = { diary: me, text: 'oi', sentAt, replyKey: null, media: pub }
  t.is(mediaPostLanded(change, view([{ diary: me, text: 'oi', at, media: [{ core, start: 5 }] }])), 'landed')
  t.is(mediaPostLanded(change, view([{ diary: me, text: 'oi', at, media: [{ core, start: 6 }] }])), 'not-landed', 'other photos')
  t.is(mediaPostLanded(change, view([{ diary: me, text: 'oi', at: '2026-11-06T09:00:00.000Z', media: [{ core, start: 5 }] }])), 'not-landed', 'older post')
  t.is(mediaPostLanded(change, view([{ diary: 'b'.repeat(64), text: 'oi', at, media: [{ core, start: 5 }] }])), 'not-landed', 'someone else')
  t.is(mediaPostLanded(change, view([], 'cursor')), 'unknown', 'a partial read proves nothing')
  const sc = { ...change, media: sealed }
  t.is(mediaPostLanded(sc, view([{ diary: me, text: 'oi', at, media: [{ core, start: 1, key: 'x', sha256: 'f'.repeat(64) }] }])), 'landed', 'sealed by sha256')
  t.is(mediaPostLanded({ ...change, replyKey: me + ':3' }, view([{ diary: me, text: 'oi', at, media: [{ core, start: 5 }] }])), 'not-landed', 'reply must match')
})

test('Grupo reconciles an uncertain photo post and binds its retry to the acting identity', (t) => {
  const src = screen('Grupo.js')
  t.ok(src.includes('mediaPostLanded({ diary: selfKey, text: held.text, sentAt: held.sentAt, replyKey: held.replyKey, media: held.op.params.media }, read)'))
  t.ok(src.includes("if (await mediaLanded(held) === 'landed')"), 'the retry checks first')
  t.ok(src.includes('if (held.acting !== actingIdRef.current)'), 'a retry as another identity is refused')
  t.ok(/useEffect\(\(\) => \{\n {4}if \(sendTokenRef\.current\) sendTokenRef\.current\.live = false[\s\S]{0,200}setMediaHold\(null\)[\s\S]{0,200}\}, \[actingId\]\)/.test(src), 'switching identity drops the held post')
  t.ok(src.includes("{mediaHold.checking ? null : <Pill label='Tentar de novo'"), 'no retry while checking')
})

test('a stale pick is dropped and a long press on a photo opens the bubble actions', (t) => {
  const sheet = ui('AttachSheet.js')
  const gen = sheet.indexOf('const gen = genRef.current')
  const pick = sheet.indexOf('const plan = pickPlan(MAX_MEDIA_PER_MESSAGE, limit)')
  t.ok(gen > 0 && gen < pick, 'the generation is taken before the picker opens')
  t.ok(sheet.includes('if (gen !== genRef.current) return false\n    if (!Array.isArray(picked)'), 'a stale result is dropped')
  t.ok(sheet.includes('revokeUrl(thumb)\n        continue'), 'a thumbnail made for a stale item is released')
  const media = ui('ChatMedia.js')
  t.is(media.split('onLongPress={onLongPress}').length - 1, 6, 'cells forward the long press (shown, tap to load, retry, and the voice cell twice)')
  t.ok(ui('Bubble.js').includes('cloneElement(media, { onLongPress: () => setOpen(true) })'))
})

test('Grupo sends a voice note through the composer flow and the bubble plays only local sources', (t) => {
  const src = screen('Grupo.js')
  t.ok(src.includes("import { BAD_VOICE, VOICE_MIME, composePlan, stagedVoice, voiceUploadError } from '../attach-plan'"))
  t.ok(src.includes('attachments: [stagedVoice(recording)]'), 'one voice item through composePlan')
  t.ok(src.includes("width: 0, height: 0, ms: f.ms, kind: 'voice', ...(sealed ? { sealed: true } : {})"), 'the group media path, sealed when private')
  t.ok(src.includes('onVoice={isTop && mediaApi !== null && canPost'), 'the microphone only where media can be posted, and only on top')
  const composer = ui('ChatComposer.js')
  t.ok(composer.includes("typeof onVoice === 'function' && online && editable && !sending && canRecordMp4()"), 'mic hidden without the capability')
  t.absent(/s[óo] na (vers[ãa]o )?web/i.test(composer), 'no web-only note')
  t.absent(composer.includes('Platform.OS === \'web\''), 'capability, not platform')
  for (const label of ["'Gravar mensagem de voz'", "'Parar'", "'Cancelar'", 'deslize para cancelar']) t.ok(composer.includes(label), label)
  t.ok(composer.includes('cancelRecording()'), 'a recording is dropped on leave, lock and background')
  t.ok(composer.includes("AppState.addEventListener('change'"))
  const bubble = ui('VoiceBubble.js')
  t.absent(/https?:\/\//.test(bubble), 'no http(s) literal in VoiceBubble')
  t.ok(bubble.includes("import { claimPlayback } from '../media/chatMedia'"), 'one active player at a time')
  t.ok(bubble.includes('createPlayer(uri)'))
  for (const label of ["'Reproduzir'", "'Pausar'", "'Mensagem de voz'", "'Mídia indisponível'"]) t.ok(bubble.includes(label), label)
  t.absent(/expo-av|react-native-sound|react-native-track-player|howler/.test(bubble), 'no third-party player')
  t.absent(/setTotal|p\.durationMs/.test(bubble), 'the total never comes from the player')
  t.ok(bubble.includes('const total = checkedMs(durationMs)'), 'the total is the checked item ms')
  t.ok(bubble.includes('Math.min(Math.round(ms), rpc.MAX_AUDIO_MS)'), 'no total above MAX_AUDIO_MS')
  t.ok(bubble.includes('stopAt.current = (total > 0 ? total : rpc.MAX_AUDIO_MS) + rpc.AUDIO_MS_TOLERANCE'), 'playback bound by the checked ms')
  t.ok(bubble.includes('const over = Number.isFinite(p.ms) ? p.ms > stopAt.current : deadline.current > 0 && Date.now() >= deadline.current\n      if (over && p.ended !== true) player.pause()'), 'the player pauses past the bound, by the wall clock when it reports no position')
  // The wall-clock backstop: armed by play() for the time left to the bound,
  // it pauses, rewinds and releases the claim even if no progress event comes.
  const toggle = bubble.slice(bubble.indexOf('const toggle = () =>'), bubble.indexOf('const seek = (event) =>'))
  t.ok(toggle.indexOf('startBackstop()') > 0 && toggle.indexOf('startBackstop()') < toggle.indexOf('player.play()'), 'play() arms the backstop')
  t.ok(toggle.includes('clearBackstop()\n      player.pause()'), 'a pause clears it')
  t.ok(bubble.includes('const left = Math.max(0, stopAt.current - posRef.current)\n    deadline.current = Date.now() + left\n    backstop.current = setTimeout(() => stopRef.current(), left)'), 'the timer runs for the time left to the bound')
  t.ok(bubble.includes('stopRef.current = () => {\n      player.pause()\n      finish()'), 'when it fires the note pauses')
  const finish = bubble.slice(bubble.indexOf('const finish = () =>'), bubble.indexOf('stopRef.current = () => {'))
  for (const step of ['clearBackstop()', 'setPos(0)', 'player.seek(0)', 'releaseClaim.current()']) t.ok(finish.includes(step), 'finish: ' + step)
  t.ok(bubble.includes('if (p.ended === true || over) {\n        finish()'), 'ended or over clears the backstop')
  t.ok(bubble.includes('claimRef.current = { pause: () => { clearBackstop(); player.pause() } }') && bubble.includes('claimPlayback(claimRef.current)'), 'a pause by another note clears it')
  const cleanup = bubble.slice(bubble.indexOf('return () => {\n      off()'), bubble.indexOf('}, [state, uri])'))
  t.ok(cleanup.includes('clearBackstop()') && cleanup.includes('player.release()'), 'release and unmount clear it')
  t.ok(bubble.includes('if (backstop.current !== null) startBackstop()'), 'a seek while playing re-arms it from the new position')
  t.ok(bubble.includes('durationLabel(shown)') && bubble.includes('const shown = Math.min(pos, '), 'the elapsed time never passes the total')
  t.ok(ui('ChatMedia.js').includes('<VoiceBubble'), 'ChatMedia renders a voice item as a VoiceBubble')
  for (const f of ['ChatComposer.js', 'VoiceBubble.js']) t.absent(ui(f).includes('\u2014'), f)
})

test('voice: one recording object per gesture, a move only updates the slide offset', (t) => {
  const composer = ui('ChatComposer.js')
  const setDx = composer.slice(composer.indexOf('const setDx = (next) =>'), composer.indexOf('return { rec, dx, elapsed'))
  t.ok(setDx.length > 0, 'setDx found')
  t.absent(setDx.includes('update('), 'a move never replaces the recording object')
  t.ok(setDx.includes('setDxValue(next)'), 'the offset lives apart')
  t.absent(/\bdx: 0\b/.test(composer), 'no dx in the recording object')
  t.ok(composer.includes('if (recRef.current !== r || !alive.current)'), 'begin still reads a replaced object as a cancel')
  t.ok(composer.includes('translateX: Math.min(0, voice.dx) / 2'))
})

test('voice: lock and background stop playback; lock sweeps the recorder cache', (t) => {
  const app = fs.readFileSync(path.join(__dirname, '../App.js'), 'utf8')
  t.ok(app.includes("import { clearChatMedia, onAppStateChange, screenWatcher, stopBoundPlayback, stopPlayback } from './src/media/chatMedia'"))
  t.ok(app.includes("import { sweepVoiceCache } from './src/media/audio'"))
  t.ok(/useEffect\(\(\) => \{\n {4}stopPlayback\(\)\n {4}clearChatMedia\(\)\n {4}sweepVoiceCache\(\)\n {2}\}, \[generation, locked\]\)/.test(app), 'the lock effect')
  t.ok(app.includes("if (state === 'background') stopPlayback()\n      onAppStateChange(state, { canClear: true })"), 'background')
})

test('Grupo offers Encaminhar as the person and shows Encaminhada for fwd 1', (t) => {
  const { readFileSync } = require('node:fs')
  const { join } = require('node:path')
  const src = readFileSync(join(__dirname, '../src/screens/Grupo.js'), 'utf8')
  t.ok(src.includes("label: 'Encaminhar'"), 'the long press action')
  t.ok(src.includes('if (!asPage.page && !row.hidden && info !== null && rawRow)'), 'never as a page, never a hidden message')
  t.ok(src.includes("visibility: isPrivate ? 'private' : 'public'"), 'the source carries the group visibility')
  t.ok(src.includes('<ForwardSheet'), 'the sheet')
  t.ok(src.includes('forwarded={!row.hidden && !!rawRow && rawRow.fwd === 1}'), 'fwd 1 from group.read shows the line')
})

test('round 6: community info panels, labels and sheet icons', (t) => {
  const fs = require('fs')
  const path = require('path')
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'screens', f), 'utf8')
  const info = src('ComunidadeInfo.js')
  t.ok(info.indexOf("<PanelRow label='Membros'") < info.indexOf("{panel === 'members'\n") && info.indexOf("{panel === 'members'\n") < info.indexOf("<PanelRow label='Pedidos'"), 'members list sits right after its row')
  t.ok(info.indexOf("<PanelRow label='Pedidos'") < info.indexOf("{panel === 'requests'\n"), 'requests sit after the Pedidos row')
  t.ok(info.includes("accessibilityLabel={'Aprovar ' + personName(r)}") && info.includes("accessibilityLabel={'Recusar ' + personName(r)}"), 'icon-only approve and decline name the person')
  t.ok(info.includes("label='Mais membros'") && info.includes("label='Mais pedidos'"), 'pagination pills are capitalised')
  t.ok(info.indexOf("label='Mais membros'") < info.indexOf("<PanelRow label='Pedidos'"), 'Mais membros and its rule stay inside the Membros panel')
  t.ok(info.includes('\\u00a0administradores'), 'no break between number and noun')
  t.ok(src('GrupoAjustes.js').includes('<SectionHeader>Convite</SectionHeader>'), 'Convite is a section header')
  t.ok(src('Membro.js').includes("{ icon: 'bandeira', label: 'Denunciar a conta'"), 'report row has the flag icon')
})

test('ComunidadeInfo closes an open panel with a hairline', (t) => {
  const src = screen('ComunidadeInfo.js')
  t.ok(src.includes('panelEnd: { borderBottomWidth: 1, borderBottomColor: colors.line }'))
  t.ok(src.includes("{panel === 'members' ? <View style={styles.panelEnd} /> : null}") && src.includes("{panel === 'requests' ? <View style={styles.panelEnd} /> : null}"), 'members and requests each close with their own rule')
  t.ok(src.includes("{section === 'policy' ? <View style={styles.panelEnd} /> : null}"), 'invite policy')
})

test('round 8: unread label singular, accent date, one list open, no 0 respostas header', (t) => {
  const { readFileSync } = require('fs')
  const { join } = require('path')
  const read = (f) => readFileSync(join(__dirname, '../src/screens', f), 'utf8')
  const comunidade = read('Comunidade.js')
  t.ok(comunidade.includes("unread === '1' ? '1 mensagem nova'"), 'singular label')
  t.ok(comunidade.includes('[styles.time, unread && styles.timeUnread]'), 'unread date takes the accent')
  const info = read('ComunidadeInfo.js')
  const openPanel = info.slice(info.indexOf('const openPanel'), info.indexOf('const openSection'))
  t.ok(openPanel.includes('setSection(null)'), 'a panel closes the section')
  const openSection = info.slice(info.indexOf('const openSection'), info.indexOf('const openSection') + 200)
  t.ok(openSection.includes('setPanel(null)'), 'a section closes the panel')
  const conversa = read('Conversa.js')
  t.ok(conversa.includes("phase === 'ready' && notes.length > 0"), 'notes only, no count header')
})

test('a banned or departed person still sees their state on the community info', (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'screens', 'ComunidadeInfo.js'), 'utf8')
  t.ok(src.includes("(role === 'banned' || role === 'left') && roleLabel(role)"))
})

test('GrupoAjustes keeps an opened field mounted and counts active members', (t) => {
  const set = screen('GrupoAjustes.js')
  t.ok(set.includes('{opened.invite && (') && set.includes("<View style={openField !== 'invite' && styles.hidden}>"), 'invite field is hidden by style once opened, never unmounted')
  t.ok(set.includes('{opened.name') && set.includes("<View style={[styles.box, openField !== 'name' && styles.hidden]}>"), 'rename field is hidden by style once opened')
  t.absent(/\{openField === '(invite|name)'(\s*&&|\s*\?)/.test(set), 'no conditional mount on the open row')
  t.ok(set.includes("hidden: { display: 'none' }"), 'hidden is display none')
  t.ok(set.includes('Number.isSafeInteger(info.members) ? info.members') && set.includes("activeCount + '\\u00a0membros'"), 'header counts group.info members, not the paged total')
  t.absent(set.includes("members.total + '\\u00a0membros'"), 'banned entries do not inflate the count')
})

// Render the real settings component, replacing only hooks and platform I/O.
async function imageSettings (kind = 'group', options = {}) {
  const { transformSync } = require('@babel/core')
  const { runInNewContext } = require('node:vm')
  const avatar = await import('../src/media/avatar.js')
  const imageHelpers = await import('../src/groupImage.js')
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 2, 0, 2, 0, 3,
    1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0, 1, 2, 3, 0xff, 0xd9
  ])
  const publicImage = { core: OTHER, start: 1, blocks: 1, bytes: bytes.length, sha256: ME, mime: 'image/jpeg', width: 512, height: 512 }
  const image = options.info?.visibility === 'private'
    ? { core: OTHER, start: 1, blocks: 1, bytes: 32768, sha256: ME, mime: 'application/octet-stream', key: G, nonce: 'a'.repeat(48), plainMime: 'image/jpeg', plainSha256: OTHER, w: 512, h: 512, ms: 0 }
    : publicImage
  let info = { [kind]: G, role: 'creator', image: null, rootHere: true, ...(kind === 'group' ? { visibility: 'public' } : { rootAuthority: true }), ...options.info }
  const calls = []
  let released = 0
  const handle = {
    uri: 'file:chosen',
    width: 900,
    height: 700,
    release () { released++ },
    async encode (...args) {
      calls.push(['encode', ...args.map((arg) => typeof arg === 'object' ? { ...arg } : arg)])
      if (options.encode) return options.encode()
      return { bytes, mime: 'image/jpeg' }
    }
  }
  const node = {
    hosted: true,
    online: true,
    media: {
      async upload (input) {
        calls.push(['upload', { ...input }])
        if (options.upload) return options.upload(image)
        return { ...(input.sealed ? image : publicImage), start: calls.filter(([m]) => m === 'upload').length }
      }
    },
    async request (method, params) {
      calls.push([method, { ...params }])
      if (method.endsWith('.image')) {
        if (options.writeError) throw options.writeError
        info = { ...info, image: params.image, imageAuthor: params.image ? ME : null }
        return { ok: true }
      }
      if (options.readError) throw new Error('leitura falhou')
      return options.read ? options.read(image, info) : info
    },
    ...options.node
  }
  let cursor = 0
  let slots = []
  let effects = []
  let child = null
  const cleanup = () => { for (const slot of slots) slot.cleanup?.(); slots = [] }
  const hooks = {
    useRef (value) {
      const i = cursor++
      if (!slots[i]) slots[i] = { current: value }
      return slots[i]
    },
    useState (value) {
      const i = cursor++
      if (!slots[i]) slots[i] = { value }
      return [slots[i].value, (next) => { slots[i].value = next }]
    },
    useEffect (fn, deps) {
      const i = cursor++
      if (!slots[i] || deps.some((v, j) => !Object.is(v, slots[i].deps[j]))) {
        const prev = slots[i]
        slots[i] = { deps }
        effects.push(() => { prev?.cleanup?.(); slots[i].cleanup = fn() })
      }
    }
  }
  const element = (type, props) => ({ type, props })
  const modules = {
    react: hooks,
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' },
    'react-native': { View: 'View', Text: 'Text', Pressable: 'Pressable', StyleSheet: { create: (s) => s } },
    '../groupImage': imageHelpers,
    '../groups': await groups(),
    '../media/avatar': avatar,
    '../media/attach': { pickImage: async () => { calls.push(['pick']); return {} } },
    '../media/avatarEncode': { openImage: async () => handle },
    '../ui/Avatar': { Avatar: 'Avatar' },
    '../ui/AvatarEditor': { AvatarEditor: 'AvatarEditor' },
    '../ui': { Soft: 'Soft', ErrorText: 'ErrorText', errorText: (err) => err.message === 'aguardando nova chave' ? 'Aguarde a atualização de acesso deste grupo.' : err.message },
    '../ui/ThemeProvider': { useStyles: (fn) => fn({ accent: 'blue' }) },
    '../ui/theme': { type: { postName: {} } }
  }
  const { code } = transformSync(screen('GrupoAjustes.js'), {
    babelrc: false,
    configFile: false,
    plugins: [[require.resolve('@babel/plugin-transform-react-jsx'), { runtime: 'automatic' }], require.resolve('@babel/plugin-transform-modules-commonjs')]
  })
  const exported = {}
  // Imports used only by the enclosing administration screen stay unused.
  runInNewContext(code, { exports: exported, require: (name) => modules[name] || {} })
  const render = (next) => {
    if (next) info = { ...info, ...next }
    cursor = 0
    const root = exported.GroupImageSettings({ info, node, name: 'Foto', size: 72, visible: options.visible !== false, onInfo: (value) => { info = value } })
    if (typeof root.type !== 'function') {
      cleanup()
      child = null
      return root
    }
    if (child !== root.type) { cleanup(); child = root.type }
    const tree = child(root.props)
    for (const effect of effects) effect()
    effects = []
    return tree
  }
  const find = (type, label) => imageNodes(render()).find((n) => n.type === type && (!label || n.props.accessibilityLabel === label))
  const choose = async () => { await find('Pressable', info.image ? 'Trocar imagem' : 'Adicionar imagem').props.onPress(); render() }
  return { calls, image, bytes, node, render, find, choose, unmount: cleanup, get released () { return released } }
}

function imageNodes (tree) {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(imageNodes)
  return [tree, ...imageNodes(tree.props?.children)]
}

for (const variant of ['group', 'community', 'private group']) {
  const sealed = variant === 'private group'
  const kind = sealed ? 'group' : variant
  const settings = (options = {}) => imageSettings(kind, { ...options, info: { ...(sealed ? { visibility: 'private' } : {}), ...options.info } })
  test(variant + ' settings choose, replace and remove an image', async (t) => {
    const h = await settings()
    t.ok(h.find('Pressable', 'Adicionar imagem'))
    for (let i = 0; i < 2; i++) {
      await h.choose()
      await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
      const picture = h.find('Avatar').props
      t.alike(sealed ? picture.privateItem : picture.picture, { ...h.image, start: i + 1 }, 'confirmed replacement is displayed')
      t.is(picture.mediaAuthor, ME, 'media belongs to the creator diary')
      t.ok(h.find('Pressable', 'Trocar imagem'))
    }
    await h.find('Pressable', 'Remover imagem').props.onPress()
    t.is(h.find('Avatar').props.picture, null)
    t.ok(h.find('Pressable', 'Adicionar imagem'))
    t.alike(h.calls.filter(([m]) => m === kind + '.image').map(([, p]) => p), [
      { [kind]: G, image: h.image }, { [kind]: G, image: { ...h.image, start: 2 } }, { [kind]: G, image: null }
    ], 'each user action makes exactly one mutation; removal sends null')
    t.is(h.calls.filter(([m]) => m === 'upload').length, 2, 'removal does not upload')
    t.is(h.calls.filter(([m]) => m === kind + '.info').length, 3)
    t.alike(h.calls.find(([m]) => m === 'encode').slice(2), [262144, { format: 'jpeg' }])
    t.alike(h.calls.find(([m]) => m === 'upload')[1], { bytes: h.bytes, mime: 'image/jpeg', width: 512, height: 512, ...(sealed ? { sealed: true } : {}) })
    t.is(h.released, 2, 'both image handles released')
    for (const n of imageNodes(h.render()).filter((n) => n.type === 'Pressable')) t.ok(n.props.style.minHeight >= 44 && n.props.style.minWidth >= 44)
    const consent = imageNodes(h.render()).filter((n) => n.type === 'Soft').map((n) => n.props.children)
    t.alike(consent, [sealed ? 'Só quem participa do grupo vê a foto.' : kind === 'group' ? 'A foto do grupo é pública, como o nome.' : 'A foto da comunidade é pública, como o nome.', sealed ? 'Tirar a foto deixa de mostrá-la, mas os dados cifrados já enviados continuam na rede.' : 'Tirar a foto deixa de mostrá-la, mas a cópia já enviada continua na rede.'])
  })

  test(variant + ' settings failures before the write never mutate', async (t) => {
    for (const options of [
      { encode: async () => { throw new Error('recorte falhou') } },
      { encode: async () => ({ bytes: new Uint8Array([1]), mime: 'image/jpeg' }) },
      { upload: async () => { throw new Error('envio falhou') } },
      { upload: async () => ({ mime: 'image/webp' }) }
    ]) {
      const h = await settings(options)
      await h.choose()
      await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
      t.is(h.calls.filter(([m]) => m === kind + '.image').length, 0)
      t.ok(h.find('AvatarEditor').props.error, 'failure is visible in the editor')
      h.unmount()
      t.is(h.released, 1)
    }
  })

  test(variant + ' uncertain image answer reads once and never resends', async (t) => {
    for (const landed of [true, false]) {
      const h = await settings({
        writeError: { uncertain: true },
        read: (image, info) => ({ ...info, image: landed ? image : null, imageAuthor: landed ? ME : null })
      })
      await h.choose()
      await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
      t.alike(h.calls.map(([m]) => m), ['pick', 'encode', 'upload', kind + '.image', kind + '.info'])
      t.is(!!h.find('ErrorText').props.children, !landed, 'only a matching read confirms the image')
    }
    const h = await settings({ writeError: { uncertain: true }, readError: true })
    await h.choose()
    await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
    t.ok(h.find('ErrorText').props.children, 'failed read remains uncertain')
    t.is(h.calls.filter(([m]) => m === kind + '.image').length, 1)
    t.is(h.calls.filter(([m]) => m === kind + '.info').length, 1)
  })

  test(variant + ' settings hide editing after loss of creator role and without upload', async (t) => {
    const h = await settings()
    await h.choose()
    const confirm = h.find('AvatarEditor').props.onConfirm
    h.render({ role: 'admin' })
    t.absent(h.find('Pressable'))
    t.absent(h.find('AvatarEditor'))
    t.is(h.released, 1)
    await confirm({ sx: 0, sy: 0, size: 700 })
    t.is(h.calls.filter(([m]) => m === kind + '.image').length, 0, 'stale callback cannot write')
    for (const options of [{ node: { hosted: false } }, { node: { media: null } }, { info: { role: 'member' } }, { visible: false }]) {
      const other = await settings(options)
      t.absent(other.find('Pressable'))
      t.ok(other.find('Avatar'))
    }
  })
}

test('image upload finishing after creator role loss never writes', async (t) => {
  let finish
  const h = await imageSettings('community', { upload: (image) => new Promise((resolve) => { finish = () => resolve(image) }) })
  await h.choose()
  const confirm = h.find('AvatarEditor').props.onConfirm
  const first = confirm({ sx: 0, sy: 0, size: 700 })
  await Promise.resolve()
  await confirm({ sx: 0, sy: 0, size: 700 })
  t.is(h.calls.filter(([m]) => m === 'upload').length, 1, 'double tap is locked')
  h.render({ role: 'member' })
  finish()
  await first
  t.is(h.calls.filter(([m]) => m === 'community.image').length, 0)
  t.is(h.released, 1)
})

for (const kind of ['group', 'community']) {
  test(kind + ' uncertain removal requires an explicit null in the single reread', async (t) => {
    for (const explicit of [true, false]) {
      const h = await imageSettings(kind, {
        writeError: { uncertain: true },
        read: (image, info) => {
          const next = { ...info, imageAuthor: null }
          if (explicit) next.image = null
          else delete next.image
          return next
        }
      })
      h.render({ image: h.image, imageAuthor: ME })
      await h.find('Pressable', 'Remover imagem').props.onPress()
      t.alike(h.calls, [[kind + '.image', { [kind]: G, image: null }], [kind + '.info', { [kind]: G }]])
      t.is(!!h.find('ErrorText').props.children, !explicit, 'an older node omitting image cannot confirm removal')
    }
  })

  test(kind + ' rejected write keeps the crop and never reads or retries', async (t) => {
    const h = await imageSettings(kind, { writeError: new Error('alteração recusada') })
    await h.choose()
    await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
    t.is(h.find('AvatarEditor').props.error, 'alteração recusada')
    t.alike(h.calls.map(([m]) => m), ['pick', 'encode', 'upload', kind + '.image'])
    h.find('AvatarEditor').props.onCancel()
    t.is(h.released, 1)
  })
}

test('both settings mount the shared image control and update their current info', (t) => {
  t.ok(screen('GrupoAjustes.js').includes('<GroupImageSettings info={info} node={node} name={groupName} size={72} visible={visible} onInfo={setInfo} />'))
  t.ok(screen('ComunidadeInfo.js').includes('<GroupImageSettings info={info} node={node} name={title} size={96} onInfo={setInfo} />'))
})

test('private image settings refuse a public upload result before the setter', async (t) => {
  const h = await imageSettings('group', {
    info: { visibility: 'private' },
    upload: () => ({ core: OTHER, start: 1, blocks: 1, bytes: 100, sha256: ME, mime: 'image/jpeg', width: 512, height: 512 })
  })
  await h.choose()
  await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
  t.is(h.calls.find(([m]) => m === 'upload')[1].sealed, true)
  t.absent(h.calls.some(([m]) => m === 'group.image'))
  t.ok(h.find('AvatarEditor').props.error)
})

test('private image rekey refusal shows the node label without another request', async (t) => {
  for (const remove of [false, true]) {
    const h = await imageSettings('group', { info: { visibility: 'private' }, writeError: new Error('aguardando nova chave') })
    if (remove) {
      h.render({ image: h.image, imageAuthor: ME })
      await h.find('Pressable', 'Remover imagem').props.onPress()
    } else {
      await h.choose()
      await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
    }
    t.is(remove ? h.find('ErrorText').props.children : h.find('AvatarEditor').props.error, 'aguardando nova chave')
    t.alike(h.calls.map(([m]) => m), remove ? ['group.image'] : ['pick', 'encode', 'upload', 'group.image'])
  }
})

test('private image reconciliation compares the private fields and never resends', async (t) => {
  for (const field of ['key', 'nonce', 'plainSha256', 'w']) {
    const h = await imageSettings('group', {
      info: { visibility: 'private' },
      writeError: { uncertain: true },
      read: (image, info) => ({ ...info, image: { ...image, [field]: field === 'w' ? 511 : '0'.repeat(image[field].length) }, imageAuthor: ME })
    })
    await h.choose()
    await h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
    t.ok(h.find('ErrorText').props.children, field + ' differs')
    t.alike(h.calls.map(([m]) => m), ['pick', 'encode', 'upload', 'group.image', 'group.info'])
  }
  const h = await imageSettings('group', {
    info: { visibility: 'private' },
    writeError: { uncertain: true },
    read: (image, info) => ({ ...info, image: null, imageAuthor: null })
  })
  h.render({ image: h.image, imageAuthor: ME })
  await h.find('Pressable', 'Remover imagem').props.onPress()
  t.alike(h.calls.map(([m]) => m), ['group.image', 'group.info'])
  t.absent(h.find('ErrorText').props.children)
})

async function newGroupSheet (options = {}) {
  const { transformSync } = require('@babel/core')
  const { runInNewContext } = require('node:vm')
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 2, 0, 2, 0, 3,
    1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0, 1, 2, 3, 0xff, 0xd9
  ])
  const publicImage = { core: OTHER, start: 1, blocks: 1, bytes: bytes.length, sha256: ME, mime: 'image/jpeg', width: 512, height: 512 }
  const privateImage = { core: OTHER, start: 1, blocks: 1, bytes: 32768, sha256: ME, mime: 'application/octet-stream', key: G, nonce: 'a'.repeat(48), plainMime: 'image/jpeg', plainSha256: OTHER, w: 512, h: 512, ms: 0 }
  const calls = []
  const created = []
  let released = 0
  let closed = 0
  const handle = {
    uri: 'file:chosen',
    width: 900,
    height: 700,
    release () { released++ },
    async encode (...args) {
      calls.push(['encode', ...args.map((arg) => typeof arg === 'object' ? { ...arg } : arg)])
      return options.encode ? options.encode() : { bytes, mime: 'image/jpeg' }
    }
  }
  const node = {
    hosted: true,
    online: true,
    media: {
      async upload (input) {
        calls.push(['upload', input])
        const image = input.sealed ? privateImage : publicImage
        return options.upload ? options.upload(image) : image
      }
    },
    async request (method, params) {
      calls.push([method, { ...params }])
      if (method === 'group.create') {
        if (options.createError) throw options.createError
        return options.create ? options.create() : { group: G }
      }
      if (method === 'group.image') {
        if (options.imageError) throw options.imageError
        return { ok: true }
      }
      if (method === 'community.info') return { community: C, groups: [{ name: 'Novo', role: 'creator' }], incomplete: false }
      throw new Error('unexpected method: ' + method)
    },
    ...options.node
  }
  let cursor = 0
  const slots = []
  let effects = []
  const hooks = {
    useCallback: (fn) => fn,
    useRef (value) {
      const i = cursor++
      if (!slots[i]) slots[i] = { current: value }
      return slots[i]
    },
    useState (value) {
      const i = cursor++
      if (!slots[i]) slots[i] = { value: typeof value === 'function' ? value() : value }
      return [slots[i].value, (next) => { slots[i].value = typeof next === 'function' ? next(slots[i].value) : next }]
    },
    useEffect (fn, deps) {
      const i = cursor++
      if (!slots[i] || deps.some((v, j) => !Object.is(v, slots[i].deps[j]))) {
        const prev = slots[i]
        slots[i] = { deps }
        effects.push(() => { prev?.cleanup?.(); slots[i].cleanup = fn() })
      }
    }
  }
  const actionSource = ui('index.js').split('export function useAction () {')[1].split('// Runs the latest')[0]
  const useAction = require('node:vm').runInNewContext('(function useAction () {' + actionSource + ')', { ...hooks, errorText: (err) => err.message || 'incerto' })
  const element = (type, props) => ({ type, props })
  const modules = {
    react: hooks,
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' },
    'react-native': { View: 'View', Text: 'Text', Pressable: 'Pressable', StyleSheet: { create: (s) => s } },
    '@varanda/rpc': require('@varanda/rpc'),
    '../node': { useNode: () => node },
    '../groups': await groups(),
    '../wordCheck': await import('../src/wordCheck.js'),
    '../groupImageCreate': await import('../src/groupImageCreate.js'),
    '../media/avatar': await import('../src/media/avatar.js'),
    '../media/attach': { pickImage: async () => { calls.push(['pick']); return options.pick ? options.pick() : {} } },
    '../media/avatarEncode': { openImage: async () => options.open ? options.open(handle) : handle },
    '../ui/Avatar': { Avatar: 'Avatar' },
    '../ui/AvatarEditor': { AvatarEditor: 'AvatarEditor' },
    '../ui/Sheet': { Sheet: 'Sheet' },
    '../ui/escapeLayer': { useEscapeLayer () {} },
    '../ui': { Btn: 'Btn', Field: 'Field', Label: 'Label', Soft: 'Soft', ErrorText: 'ErrorText', UNCERTAIN: 'incerto', useAction, errorText: (err) => err.message },
    '../ui/ThemeProvider': { useStyles: (fn) => fn({ accent: 'blue' }) },
    '../ui/theme': { type: { postMeta: {} } }
  }
  const { code } = transformSync(screen('NovoGrupo.js'), {
    babelrc: false,
    configFile: false,
    plugins: [[require.resolve('@babel/plugin-transform-react-jsx'), { runtime: 'automatic' }], require.resolve('@babel/plugin-transform-modules-commonjs')]
  })
  const exported = {}
  runInNewContext(code, { exports: exported, require: (name) => modules[name] || {} })
  let props = { community: C, visible: true, onClose: () => { closed++ }, onCreated: (...args) => created.push(args) }
  const render = (next) => {
    props = { ...props, ...next }
    let tree
    do {
      cursor = 0
      tree = exported.NovoGrupo(props)
      const pending = effects
      effects = []
      for (const effect of pending) effect()
      if (!pending.length) break
    } while (true)
    return tree
  }
  const find = (type, label) => imageNodes(render()).find((n) => (n.type === type || n.type?.name === type) && (!label || n.props.label === label || n.props.accessibilityLabel === label))
  const choose = async () => {
    await find('Pressable', 'Escolher foto').props.onPress()
    await find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
  }
  find('Field', 'Nome').props.onChangeText('Novo')
  return { node, calls, created, bytes, render, find, choose, unmount: () => { for (const slot of slots) slot.cleanup?.() }, get released () { return released }, get closed () { return closed } }
}

for (const visibility of ['public', 'private']) {
  test('new ' + visibility + ' group sends create, upload and image once, using the submitted visibility', async (t) => {
    let finishCreate
    const h = await newGroupSheet({ create: () => new Promise((resolve) => { finishCreate = () => resolve({ group: G }) }) })
    h.find('Choice', 'Visibilidade').props.onChange(visibility === 'public' ? 'private' : 'public')
    await h.choose()
    h.find('Choice', 'Visibilidade').props.onChange(visibility)
    const consent = imageNodes(h.render()).filter((n) => n.type === 'Soft').map((n) => n.props.children)
    t.ok(consent.includes(visibility === 'private' ? 'Só quem participa do grupo vê a foto.' : 'A foto do grupo é pública, como o nome.'))
    const create = h.find('Btn', 'Criar grupo').props.onPress
    const first = create()
    await create()
    h.find('Choice', 'Visibilidade').props.onChange(visibility === 'public' ? 'private' : 'public')
    finishCreate()
    await first
    await create()
    t.alike(h.calls.map(([method]) => method), ['pick', 'encode', 'group.create', 'upload', 'group.image'])
    t.alike(h.calls.find(([method]) => method === 'group.create')[1], { name: 'Novo', join: visibility === 'private' ? 'approval' : 'open', visibility, community: C })
    t.alike(h.calls.find(([method]) => method === 'upload')?.[1], { bytes: h.bytes, mime: 'image/jpeg', width: 512, height: 512, ...(visibility === 'private' ? { sealed: true } : {}) })
    t.alike(h.calls.find(([method]) => method === 'encode').slice(2), [262144, { format: 'jpeg' }])
    t.is(h.calls.find(([method]) => method === 'group.image')?.[1].group, G)
    t.alike(h.created, [[G, '']])
    t.is(h.released, 1)
  })
}

test('new group creation failures and uncertain reconciliation never send the photo', async (t) => {
  for (const uncertain of [false, true]) {
    const h = await newGroupSheet({ createError: { message: 'criação falhou', uncertain } })
    await h.choose()
    await h.find('Btn', 'Criar grupo').props.onPress()
    t.alike(h.calls.map(([method]) => method), ['pick', 'encode', 'group.create'])
    t.alike(h.created, [])
    if (uncertain) {
      await h.find('Btn', 'Criar grupo').props.onPress()
      await h.find('Btn', 'Conferir').props.onPress()
      t.alike(h.created, [[null]], 'a name match gives no key for the photo')
      t.alike(h.calls.map(([method]) => method), ['pick', 'encode', 'group.create', 'community.info'])
    }
  }
  const h = await newGroupSheet({ create: () => ({}) })
  await h.choose()
  await h.find('Btn', 'Criar grupo').props.onPress()
  t.alike(h.calls.map(([method]) => method), ['pick', 'encode', 'group.create'], 'a missing key never starts the upload')
})

test('new group image failure keeps the group and the parent notice after closing', async (t) => {
  const { words } = await import('../src/groupImageCreate.js')
  for (const options of [
    { upload: () => { throw new Error('envio falhou') } },
    { imageError: new Error('foto recusada') },
    { imageError: { uncertain: true } }
  ]) {
    const h = await newGroupSheet(options)
    await h.choose()
    const create = h.find('Btn', 'Criar grupo').props.onPress
    await create()
    await create()
    t.alike(h.created, [[G, words.groupFailed]])
    t.is(h.calls.filter(([method]) => method === 'group.create').length, 1)
    t.is(h.calls.filter(([method]) => method === 'upload').length, 1)
    t.is(h.calls.filter(([method]) => method === 'group.image').length, options.upload ? 0 : 1)
    const src = screen('Comunidade.js')
    const callback = /onCreated=\{(\(group, notice = ''\) => \{[\s\S]*?\n {8}\})\}/.exec(src)
    const events = []
    const parent = require('node:vm').runInNewContext('(' + callback[1] + ')', {
      setCreateNote: (note) => events.push(['notice', { ...note }]),
      setNewGroup: (open) => events.push(['sheet', open]),
      load: () => events.push(['load']),
      openGroup: (key) => events.push(['open', key])
    })
    parent(...h.created[0])
    t.alike(events, [['notice', { group: G, notice: words.groupFailed }], ['sheet', false], ['load']], 'failure stays visible on the community instead of navigating away')
    t.ok(src.includes('<Soft>{createNote.notice}</Soft>'))
  }
})

test('new group keeps submission locked throughout the image upload', async (t) => {
  let finish
  const h = await newGroupSheet({ upload: (image) => new Promise((resolve) => { finish = () => resolve(image) }) })
  await h.choose()
  const first = h.find('Btn', 'Criar grupo').props.onPress()
  for (let i = 0; i < 10; i++) {
    if (finish) break
    await Promise.resolve()
  }
  t.ok(finish)
  t.ok(h.find('Btn', 'Criar grupo').props.pending)
  t.is(h.find('Sheet').props.dismissable, false)
  h.find('Sheet').props.onClose()
  t.is(h.closed, 0, 'image upload blocks closing')
  await h.find('Btn', 'Criar grupo').props.onPress()
  if (finish) finish()
  await first
  t.is(h.calls.filter(([method]) => method === 'group.create').length, 1)
  t.is(h.calls.filter(([method]) => method === 'group.image').length, 1)
  t.is(h.find('Sheet').props.dismissable, true)
  h.find('Sheet').props.onClose()
  t.is(h.closed, 1, 'completed work releases the close lock')
})

test('new group photo capability, target size, cancel and closing discard the draft', async (t) => {
  for (const node of [{ hosted: false }, { media: null }]) {
    const h = await newGroupSheet({ node })
    t.absent(h.find('Pressable', 'Escolher foto'))
    await h.find('Btn', 'Criar grupo').props.onPress()
    t.alike(h.calls.map(([method]) => method), ['group.create'])
  }
  for (const discard of ['cancel', 'remove', 'close', 'hide', 'unmount']) {
    const h = await newGroupSheet()
    const target = h.find('Pressable', 'Escolher foto')
    t.ok(target.props.style.minHeight >= 44 && target.props.style.minWidth >= 44)
    if (discard === 'cancel') {
      await target.props.onPress()
      h.find('AvatarEditor').props.onCancel()
    } else {
      await h.choose()
      if (discard === 'remove') h.find('Btn', 'Remover foto').props.onPress()
      if (discard === 'close') h.find('Sheet').props.onClose()
      if (discard === 'hide') h.render({ visible: false })
      if (discard === 'unmount') h.unmount()
    }
    t.is(h.released, 1)
    if (discard === 'close' || discard === 'hide') {
      h.render({ visible: false })
      h.render({ visible: true })
      h.find('Field', 'Nome').props.onChangeText('Novo')
    }
    await h.find('Btn', 'Criar grupo').props.onPress()
    t.absent(h.calls.some(([method]) => method === 'upload' || method === 'group.image'), discard)
  }
})

test('new group ignores a picker or crop finishing after being hidden', async (t) => {
  for (const stage of ['pick', 'open', 'encode']) {
    let finish
    const h = await newGroupSheet({
      ...(stage === 'pick' ? { pick: () => new Promise((resolve) => { finish = () => resolve({}) }) } : {}),
      ...(stage === 'open' ? { open: (handle) => new Promise((resolve) => { finish = () => resolve(handle) }) } : {}),
      ...(stage === 'encode' ? { encode: () => new Promise((resolve) => { finish = () => resolve({ bytes: h.bytes, mime: 'image/jpeg' }) }) } : {})
    })
    let work = h.find('Pressable', 'Escolher foto').props.onPress()
    if (stage === 'encode') {
      await work
      work = h.find('AvatarEditor').props.onConfirm({ sx: 0, sy: 0, size: 700 })
    }
    for (let i = 0; i < 10; i++) {
      if (finish) break
      await Promise.resolve()
    }
    t.ok(finish, stage)
    h.find('Sheet').props.onClose()
    t.is(h.closed, 0, 'busy sheet cannot close')
    t.is(h.find('Sheet').props.dismissable, false)
    h.render({ visible: false })
    finish()
    await work
    h.render({ visible: false })
    h.render({ visible: true })
    h.find('Field', 'Nome').props.onChangeText('Novo')
    await h.find('Btn', 'Criar grupo').props.onPress()
    t.absent(h.calls.some(([method]) => method === 'upload' || method === 'group.image'), stage)
    t.is(h.released, stage === 'pick' ? 0 : 1)
  }
})

test('new group refuses malformed or non-JPEG crops before creating', async (t) => {
  for (const mime of ['image/jpeg', 'image/webp']) {
    const h = await newGroupSheet({ encode: () => ({ bytes: new Uint8Array([1]), mime }) })
    await h.choose()
    t.ok(h.find('AvatarEditor').props.error)
    t.absent(h.find('Btn', 'Criar grupo'), 'only the crop editor is shown')
    t.absent(h.calls.some(([method]) => method === 'group.create' || method === 'upload'))
    h.unmount()
    t.is(h.released, 1)
  }
})

test('new group hidden before the create answer never starts the image upload', async (t) => {
  let finish
  const h = await newGroupSheet({ create: () => new Promise((resolve) => { finish = () => resolve({ group: G }) }) })
  await h.choose()
  const work = h.find('Btn', 'Criar grupo').props.onPress()
  h.find('Sheet').props.onClose()
  t.is(h.closed, 0, 'busy sheet cannot close')
  t.is(h.find('Sheet').props.dismissable, false)
  h.render({ visible: false })
  finish()
  await work
  t.alike(h.calls.map(([method]) => method), ['pick', 'encode', 'group.create'])
  t.alike(h.created, [])
  t.is(h.closed, 0)
})

test('new group crop editor replaces the entire form at the top of the sheet', (t) => {
  const src = screen('NovoGrupo.js')
  const fields = src.match(/const fields = editor !== null\s*\? (<AvatarEditor[^]*?\/>)\s*:\s*\(\s*<>([^]*?)<\/>\s*\)/)
  t.ok(fields, 'editor and form are exclusive branches')
  t.absent(/<Field\b|<Choice\b|<Btn\b/.test(fields?.[1] || ''), 'editor branch has no form controls')
  for (const label of ['Nome', 'Visibilidade', 'Entrada', 'Criar grupo']) {
    t.ok(fields?.[2].includes("label='" + label + "'"), label + ' is in the form branch')
  }
  t.ok(/<Sheet\b[^>]*>\s*(?:\{\/\*[^]*?\*\/\}\s*)?<ScrollView keyboardShouldPersistTaps='handled' contentContainerStyle=\{styles.body\}>\s*\{fields\}\s*<\/ScrollView>\s*<\/Sheet>/.test(src), 'sheet body scrolls and contains only the selected branch')
})

test('new group sheet disables dismissal throughout pending work', (t) => {
  const src = screen('NovoGrupo.js')
  t.ok(/<Sheet\b[^>]*dismissable=\{!pending\}/.test(src), 'native swipe and drag follow pending work')
  t.ok(src.includes('if (sessionRef.current?.busy) return'), 'close callback also checks the execution lock')
})

test('new group upload finishing after hiding or unmounting never sets the image', async (t) => {
  for (const end of ['hide', 'reopen', 'unmount']) {
    let finish
    const h = await newGroupSheet({ upload: (image) => new Promise((resolve) => { finish = () => resolve(image) }) })
    await h.choose()
    const work = h.find('Btn', 'Criar grupo').props.onPress()
    await new Promise((resolve) => setImmediate(resolve))
    t.ok(finish, end + ' reached the upload')
    if (end === 'unmount') h.unmount()
    else h.render({ visible: false })
    if (end === 'reopen') h.render({ visible: true })
    finish()
    await work
    t.alike(h.calls.map(([method]) => method), ['pick', 'encode', 'group.create', 'upload'], end + ' never writes the image or retries')
    t.alike(h.created, [], 'ended session never notifies the caller')
    t.is(h.released, 1, 'photo handle released once')
    h.unmount()
  }
})

const redirectMod = () => import('../src/groupRedirect.js')

test('joinOffer: a community group is joined only by a community member', async (t) => {
  const { joinOffer } = await redirectMod()
  t.is(joinOffer({ standalone: true }), 'group')
  t.is(joinOffer({ standalone: true, communityRole: 'left' }), 'group')
  for (const role of ['creator', 'admin', 'member']) t.is(joinOffer({ standalone: false, communityRole: role }), 'group', role)
  for (const role of ['left', 'requested', 'pending', 'banned', 'none']) t.is(joinOffer({ standalone: false, communityRole: role }), 'community', role)
  t.is(joinOffer({ standalone: false }), 'wait')
  t.is(joinOffer({ standalone: false, communityRole: null }), 'wait')
  t.is(joinOffer({ communityRole: undefined }), 'wait', 'standalone unknown counts as a community group')
  t.is(joinOffer(), 'wait')
})

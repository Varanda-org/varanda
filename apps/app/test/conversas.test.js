'use strict'

const test = require('brittle')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

const load = () => import('../src/dm-open.js')

test('dm-open notifies every subscriber and stops after unsubscribe', async (t) => {
  const { onDmOpen, requestDmOpen } = await load()
  let a = 0
  let b = 0
  const offA = onDmOpen(() => { a++ })
  const offB = onDmOpen(() => { b++ })
  requestDmOpen()
  t.is(a, 1)
  t.is(b, 1)
  offA()
  requestDmOpen()
  t.is(a, 1)
  t.is(b, 2)
  offB()
  requestDmOpen()
  t.is(b, 2)
})

test('dm-open lets a listener unsubscribe while being notified', async (t) => {
  const { onDmOpen, requestDmOpen } = await load()
  let calls = 0
  const off = onDmOpen(() => { calls++; off() })
  requestDmOpen()
  requestDmOpen()
  t.is(calls, 1)
})

// Built from parts so this file does not carry the words it forbids.
const STATE_WORDS = new RegExp(['\\bl' + 'ida\\b', 'entre' + 'gue', 'digi' + 'tando'].join('|'), 'i')

test('Conversas is one list with three chips, a pinned Pedidos dot and nav pushes', async (t) => {
  const { FILTERS, FILTER_LABELS, requestsRow, communitiesRow } = await import('../src/conversas.js')
  t.alike(FILTERS.map((id) => FILTER_LABELS[id]), ['Todas', 'Não lidas', 'Grupos'])
  t.is(requestsRow({ requests: true }).unread, true)
  t.is(requestsRow({ requests: false }).unread, false)
  t.is(communitiesRow().kind, 'communities')
  const src = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(src.includes('<FilterChips options={FILTERS.map((id) => ({ id, label: FILTER_LABELS[id] }))} selected={filter} onSelect={setFilter} />'), 'the three chips')
  t.ok(src.includes('applyFilter([requestsRow({ requests: inbox.requests }), ...oldKeys.map(oldKeyRow), communitiesRow()], filter)'), 'Pedidos and Comunidades follow the chip on their own')
  t.ok(src.includes('return applyFilter(rows, filter)') && !src.includes('communitiesRow(), ...rows'), 'the pinned rows left the list data')
  t.ok(src.includes("<StripPart kind='requests' title={item.title} dot={item.unread === true} onPress={() => { if (typeof onOpenRequests === 'function') onOpenRequests() }} />"), 'Pedidos shows a dot and pushes the request folder')
  t.ok(src.includes("<StripPart kind='communities' title={item.title} dot={item.unread === true} onPress={() => { if (typeof onOpenCommunities === 'function') onOpenCommunities() }} />"), 'Comunidades is its own part with its own push')
  t.ok(src.includes('{dot ? <Badge /> : null}'), 'a dot, never a count')
  t.ok(src.includes("requests: { label: 'Pedidos', news: ', há pedidos novos' }") && src.includes("communities: { label: 'Comunidades', news: ', há novidades' }"), 'the strip reads Pedidos · Comunidades')
  t.ok(src.includes('accessibilityLabel={title + (dot ? part.news : \'\')}'), 'each part speaks its full title and its own news')
  t.absent(src.includes('<Mensagens') || src.includes('setView('), 'the request folder is a stacked screen, not an inline view')
  t.ok(src.includes('onOpenCommunities()'), 'the Comunidades row pushes the browse screen')
  t.ok(src.includes('onOpenThread(item.peer, item.unread === true ? { unread: true } : undefined)') && src.includes('onOpenGroup(item.group, item.unread > 0 ? { unread: true } : undefined)'), 'rows open their chat, with the unread hint only when there is unread')
  t.ok(src.includes('<NovaConversa') && src.includes('open={composing === true}'), 'the "+" opens the NovaConversa sheet')
  t.ok(src.includes('<NovaComunidade'), 'Nova comunidade still creates from the sheet')
  t.ok(src.includes('eachLimited(wanted, INFO_AT_ONCE,') && src.includes('export const INFO_AT_ONCE = 4'), 'bounded community.info reads')
  t.ok(src.includes("export const PARTIAL_TEXT = 'Algumas conversas ainda não carregaram.'"))
  t.ok(src.includes("export const EMPTY_TEXT = 'Nenhuma conversa ainda'"))
  t.absent(src.includes('selectorItems') || src.includes("accessibilityRole='tablist'"), 'no segmented selector')
  t.absent(src.includes("'group.seen'"), 'the list never marks a group seen')
  t.ok(src.includes("const SEARCH_PLACEHOLDER = 'Buscar conversas'") && src.includes('placeholder={SEARCH_PLACEHOLDER}'), 'a persistent search field')
  t.ok(src.indexOf('<SearchField') !== -1 && src.indexOf('<SearchField') < src.indexOf('<FilterChips'), 'the search field sits above the chips')
  const field = readFileSync(join(__dirname, '../src/ui/SearchField.js'), 'utf8')
  t.ok(src.includes('onChangeText={setQuery}') && field.includes('clearLabel = SEARCH_CLEAR') && field.includes('accessibilityLabel={clearLabel}') && field.includes("onPress={() => onChangeText('')}"), 'a clear X empties the search')
  t.ok(src.includes("clearLabel='limpar busca'"), 'the Conversas clear X keeps its spoken label')
  t.absent(src.includes('searching') || src.includes('onSearching'), 'no header search toggle')
  t.ok(src.includes('recent={recent}') && src.includes('RECENT_MAX') && readFileSync(join(__dirname, '../src/conversas.js'), 'utf8').includes('export const RECENT_MAX = 8'), 'recent partners go to the sheet')
  const wake = src.slice(src.indexOf('const lastShow = useRef(showInbox)'), src.indexOf('}, [showInbox])'))
  t.ok(wake.includes("setFilter('todas')") && wake.includes("setQuery('')"), 'a notification open clears the chip and the search')
  const footer = src.slice(src.indexOf('let footer = null'), src.indexOf('const renderItem'))
  t.ok(footer.indexOf('inbox.pageError') < footer.indexOf('items.length === 0'), 'a failed older page wins over the empty filter text')
  t.ok(footer.includes('<Soft>{PARTIAL_TEXT}</Soft>') && footer.includes('<Pill label={RETRY_LABEL} onPress={() => inbox.loadMore()} />'), 'the failed page shows the note and the retry')
  t.ok(src.includes("const RETRY_LABEL = 'Tentar de novo'") && !src.includes("'tentar de novo'"), 'the retry is capitalised on this screen')
  const mensagens = readFileSync(join(__dirname, '../src/screens/Mensagens.js'), 'utf8')
  t.absent(mensagens.includes('LABELS.newMessage') || mensagens.includes("folder: 'inbox'"), 'no Nova mensagem footer and no inbox in the request folder')
  t.ok(mensagens.includes("dm('dm.list', { folder: old !== null ? 'inbox' : 'request' })"), 'the normal folder is still the requests')
  t.ok(mensagens.includes('<TopBar title={old !== null ? OLD_KEY_TITLE : requestsRow(null).title} onBack={onBack} />'), 'the folder has its own top bar and back')
  t.ok(mensagens.includes('<ConversationRow') && mensagens.includes('(old !== null ? onOpenThread(item.peer, { oldPage: old }) : onOpenThread(item.peer))'), 'compact rows open the thread')
  t.ok(mensagens.includes('<Soft>{LABELS.requestNote}</Soft>'), 'one short note on top')
  t.absent(mensagens.includes('LABELS.accept') || mensagens.includes("'dm.set'") || mensagens.includes('lupa'), 'no inline decisions and no search in the folder')
  const sheet = readFileSync(join(__dirname, '../src/screens/NovaConversa.js'), 'utf8')
  t.ok(sheet.includes("from '../ui/SearchField'") && sheet.includes('<SearchField'), 'Nova conversa uses the shared search field')
  t.ok(sheet.indexOf("label='Novo grupo'") > 0 && sheet.indexOf("label='Novo grupo'") < sheet.indexOf("label='Nova comunidade'"), 'Novo grupo comes first')
  t.ok(sheet.includes('color={colors.accentInk}') && sheet.includes('backgroundColor: colors.accent'), 'filled accent circles')
  t.ok(sheet.includes('Conversas recentes') && sheet.includes("who.title === UNNAMED ? 'Pessoa'"), 'recent partners never read sem nome')
  for (const file of ['Conversas.js', 'Mensagens.js', 'Comunidades.js', 'NovaConversa.js']) {
    const text = readFileSync(join(__dirname, '../src/screens', file), 'utf8')
    t.absent(text.includes(String.fromCharCode(0x2014)), file + ' has no em dash')
    t.absent(STATE_WORDS.test(text), file + ' names no read, delivered or typing state')
  }
})

test('dm-open has no imports', async (t) => {
  const source = readFileSync(join(__dirname, '../src/dm-open.js'), 'utf8')
  t.absent(source.split('\n').some((line) => line.startsWith('import ')))
  t.absent(source.includes('initialSegment') || source.includes('DEFAULT_SEGMENT'), 'no segment helpers left')
  t.absent(source.includes(String.fromCharCode(0x2014)))
})

const screen = () => import('../src/dm-screen.js')
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const ID = '1'.repeat(32)

test('thread rows keep two senders that share an id apart', async (t) => {
  const { threadRows } = await screen()
  const at = '2026-11-01T10:00:00.000Z'
  const rows = threadRows([
    { id: ID, from: B, text: 'deles', at, mine: false, replyTo: null },
    { id: ID, from: A, text: 'minha', at, mine: true, replyTo: null }
  ])
  t.is(rows.length, 2)
  t.alike(rows.map((r) => r.key), [A + ':' + ID, B + ':' + ID])
  t.alike(rows.map((r) => r.mine), [true, false])
  t.alike(rows.map((r) => r.rawText), ['minha', 'deles'])
  t.alike(rows.map((r) => r.text), ['minha', 'deles'])
  t.alike(rows.map((r) => r.from), [A, B])
})

test('thread rows pair each message with its own source in time order', async (t) => {
  const { threadRows } = await screen()
  const rows = threadRows([
    { id: '2'.repeat(32), from: B, text: 'depois', at: '2026-11-01T10:01:00.000Z', mine: false, replyTo: ID },
    { id: ID, from: A, text: 'antes', at: '2026-11-01T10:00:00.000Z', mine: true, replyTo: null },
    null,
    { from: A, text: 'sem id' }
  ])
  t.alike(rows.map((r) => r.rawText), ['antes', 'depois'])
  t.alike(rows.map((r) => r.mine), [true, false])
  t.is(rows[1].replyTo, 'antes')
})

test('quote targets: a bound reply names its row, author and text from one message', async (t) => {
  const { threadRows, quoteTargets } = await screen()
  const at = (m) => '2026-11-01T10:0' + m + ':00.000Z'
  const raw = [
    { id: ID, from: B, text: 'deles', at: at(0), mine: false, replyTo: null },
    { id: ID, from: A, text: 'minha', at: at(1), mine: true, replyTo: null },
    { id: '2'.repeat(32), from: B, text: 'resposta', at: at(2), mine: false, replyTo: ID, replyFrom: B },
    { id: '3'.repeat(32), from: B, text: 'sem alvo', at: at(3), mine: false, replyTo: ID, replyMissing: true },
    { id: '4'.repeat(32), from: B, text: 'antiga', at: at(4), mine: false, replyTo: ID }
  ]
  const rows = threadRows(raw)
  const quotes = quoteTargets(raw, rows)
  const bound = quotes.get(B + ':' + '2'.repeat(32))
  t.is(bound.target.key, B + ':' + ID, 'the sender it names, not the smaller key')
  t.is(bound.target.mine, false)
  t.is(rows[2].replyTo, 'deles', 'the text comes from the same message')
  t.alike(quotes.get(B + ':' + '3'.repeat(32)), { missing: true, target: null })
  t.is(rows[3].replyTo, 'respondendo a uma mensagem que não está neste aparelho')
  t.is(quotes.get(B + ':' + '4'.repeat(32)).target.key, A + ':' + ID, 'a bare id keeps the smaller sender key')
  t.is(rows[4].replyTo, 'minha')
  t.absent(quotes.has(A + ':' + ID), 'no reply, no entry')
})

test('an older thread page is prepended and the held copy wins', async (t) => {
  const { mergeMessages } = await screen()
  const old = { id: '3'.repeat(32), from: A, text: 'velha', at: '2026-10-01T10:00:00.000Z' }
  const mine = { id: ID, from: A, text: 'x', at: '2026-11-01T10:00:00.000Z' }
  const theirs = { id: ID, from: B, text: 'y', at: '2026-11-01T10:00:00.000Z' }
  const merged = mergeMessages([old, mine], [{ ...mine, deleted: true }, theirs])
  t.is(merged.length, 3)
  t.ok(merged.find((m) => m.from === A && m.id === ID).deleted)
  t.ok(merged.includes(old))
})

test('a newest thread page replaces its window and keeps only older rows', async (t) => {
  const { refreshThread } = await screen()
  const msg = (id, from, at) => ({ id: id.repeat(32), from, text: id, at })
  const older = msg('1', A, '2026-10-01T10:00:00.000Z')
  const gone = msg('2', B, '2026-11-01T10:05:00.000Z')
  const kept = msg('3', A, '2026-11-01T10:00:00.000Z')
  const fresh = msg('4', B, '2026-11-01T10:10:00.000Z')
  const out = refreshThread([older, kept, gone], [kept, fresh])
  t.alike(out.messages.map((m) => m.text), ['1', '3', '4'])
  t.ok(out.keepOlder)
  const none = refreshThread([kept, gone], [kept, fresh])
  t.alike(none.messages.map((m) => m.text), ['3', '4'])
  t.absent(none.keepOlder)
  const empty = refreshThread([older, kept], [])
  t.alike(empty.messages, [])
  t.absent(empty.keepOlder)
})

test('a refresh keeps a held row tied with the page oldest time', async (t) => {
  const { refreshThread } = await screen()
  const at = '2026-11-01T10:00:00.000Z'
  // Same time and id: the node may order the two senders either way, so the
  // page can cut the tie and leave one of them for the older page.
  const tiedA = { id: ID, from: A, text: 'a', at }
  const tiedB = { id: ID, from: B, text: 'b', at }
  const fresh = { id: '4'.repeat(32), from: B, text: 'c', at: '2026-11-01T10:10:00.000Z' }
  const out = refreshThread([tiedA, tiedB, fresh], [tiedB, fresh])
  t.alike(out.messages.map((m) => m.text).sort(), ['a', 'b', 'c'])
  const changed = refreshThread([tiedA, tiedB], [{ ...tiedA, deleted: true }, tiedB])
  t.is(changed.messages.length, 2)
  t.ok(changed.messages.find((m) => m.from === A).deleted)
})

test('the newest key is the last message of the newest page', async (t) => {
  const { newestOf } = await screen()
  const page = [{ id: ID, from: A, at: '2026-11-01T10:00:00.000Z' }, { id: '2'.repeat(32), from: B, at: '2026-11-01T09:00:00.000Z' }]
  t.is(newestOf(page), B + ':' + '2'.repeat(32))
  t.is(newestOf([]), '')
  t.is(newestOf(null), '')
})

test('a conversation preview is one line', async (t) => {
  const { previewLine } = await screen()
  t.is(previewLine('oi\ntudo\r\nbem'), 'oi tudo bem')
  t.is(previewLine(null), '')
})

test('App.js lists the groups on the Conversas tab and stacks Comunidades and Pedidos', async (t) => {
  const app = readFileSync(join(__dirname, '../App.js'), 'utf8')
  t.absent(app.includes('convSegment') || app.includes('onSegment='), 'no segment coupling')
  t.ok(app.includes("const groupsTab = tab === 'comunidades'"))
  t.ok(app.includes("if (entry.screen === 'comunidades') {") && app.includes('<Comunidades onBack={goBack} onOpenGroup={openGroup} onOpenCommunity={openCommunity} />'))
  t.ok(app.includes("pushScreen({ screen: 'comunidades' })"))
  t.absent(app.includes("{ icon: 'lupa',") || app.includes('convSearch'), 'no lupa in the Conversas top bar')
  t.ok(app.includes("{ icon: 'plus', label: 'nova conversa', onPress: () => setConvCompose(true) }"), '+ in the top bar')
  t.ok(app.includes("if (entry.screen === 'pedidos') {") && app.includes('<Mensagens onBack={goBack} onOpenThread={openMessage} oldPage={entry.params.oldPage || undefined} />'), 'Pedidos is a stacked screen')
  t.ok(app.includes("pushScreen({ screen: 'pedidos' })") && app.includes('onOpenRequests={openRequests}'), 'the pinned row pushes it')
  t.ok(app.includes('composing={convCompose}') && app.includes('onOpenCommunities={openCommunities}') && app.includes('seenTick={seenTick}'))
  t.ok(app.includes('onSeen={bumpSeen}'), 'group.seen still reported by an opened group')
})

test('an uncertain send stays held until a different text is confirmed', async (t) => {
  const { sendPlan } = await screen()
  t.is(sendPlan(null, 'oi', null), 'send')
  t.is(sendPlan({ text: 'oi', quoteId: null }, 'oi', null), 'retry')
  t.is(sendPlan({ text: 'oi', quoteId: ID }, 'oi', ID), 'retry')
  t.is(sendPlan({ text: 'oi', quoteId: ID }, 'oi', null), 'confirm')
  t.is(sendPlan({ text: 'oi', quoteId: null }, 'oi!', null), 'confirm')
})

test('dm-screen stays pure', async (t) => {
  const source = readFileSync(join(__dirname, '../src/dm-screen.js'), 'utf8')
  const imports = source.split('\n').filter((line) => line.startsWith('import '))
  t.alike(imports, ["import { threadOf, quoteIndex, quoteOf } from './dm.js'", "import { dayHeading } from './format.js'", "import { sendPlan as attachmentSendPlan } from './attach-plan.js'", "import { plainPreview } from './chatPreview.js'"])
  t.absent(source.includes(String.fromCharCode(0x2014)))
})

test('an uncertain attachment send requires confirmation after a selection changes', async (t) => {
  const { sendPlan } = await screen()
  const first = { name: 'first' }
  const second = { name: 'second' }
  const hold = { text: '', quoteId: ID, attachments: [first, second] }
  t.is(sendPlan(null, '', ID, [first]), 'send')
  t.is(sendPlan(hold, '', ID, [first, second]), 'retry')
  t.is(sendPlan(hold, '', ID, [second, first]), 'confirm')
  t.is(sendPlan(hold, '', ID, [first]), 'confirm')
  t.is(sendPlan(hold, '', ID, [first, { ...second }]), 'confirm')
  t.is(sendPlan(hold, '', ID), 'confirm')
  t.is(sendPlan({ text: '', quoteId: ID }, '', ID, [first]), 'confirm')
})

test('day marks sit on the first row of each local day', async (t) => {
  const { withDayMarks } = await screen()
  const now = new Date(2026, 9, 23, 12).getTime()
  const at = (d, h, m = 0) => new Date(2026, 9, d, h, m).toISOString()
  const rows = [{ at: at(22, 9) }, { at: at(22, 10) }, { at: at(23, 8) }, { at: 'x' }, { at: at(23, 9) }]
  const marked = withDayMarks(rows, now)
  t.alike(marked.map((r) => r.dayMark), ['ontem', null, 'hoje', null, null])
  t.is(marked[0].at, rows[0].at)
  const old = withDayMarks([{ at: new Date(2025, 2, 4, 9).toISOString() }, { at: new Date(2026, 2, 4, 9).toISOString() }], now)
  t.alike(old.map((r) => r.dayMark), ['4 mar 2025', '4 mar'])
})

test('bubbleShape groups same-side rows within five minutes', async (t) => {
  const { withDayMarks, bubbleShape } = await screen()
  const now = new Date(2026, 9, 23, 12).getTime()
  const at = (d, h, m) => new Date(2026, 9, d, h, m).toISOString()
  const row = (mine, when, from = 'a') => ({ mine, from: mine ? 'me' : from, at: when })
  const shapes = (rows) => { const r = withDayMarks(rows, now); return r.map((_, i) => bubbleShape(r, i)) }
  t.alike(shapes([row(true, at(23, 9, 0)), row(true, at(23, 9, 2)), row(true, at(23, 9, 4))]), ['first', 'middle', 'last'])
  t.alike(shapes([row(true, at(23, 9, 0)), row(false, at(23, 9, 1)), row(true, at(23, 9, 2))]), ['single', 'single', 'single'])
  t.alike(shapes([row(true, at(23, 9, 0)), row(true, at(23, 9, 6))]), ['single', 'single'], 'a 6 minute gap splits')
  t.alike(shapes([row(true, at(22, 23, 59)), row(true, new Date(2026, 9, 23, 0, 1).toISOString())]), ['single', 'single'], 'a day break splits')
  t.alike(shapes([row(true, 'x'), row(true, 'x')]), ['single', 'single'])
  t.alike(shapes([row(false, at(23, 9, 0), 'a'), row(false, at(23, 9, 1), 'b')]), ['single', 'single'], 'different senders split')
})

test('bubble groups span at most five minutes from their first message', async (t) => {
  const { bubbleShape, withDayMarks, DM_GROUP_MS } = await screen()
  const start = new Date(2026, 9, 23, 10).getTime()
  const rowsAt = (minutes) => withDayMarks(minutes.map((minute) => ({
    mine: true, from: A, at: new Date(start + minute * 60000).toISOString()
  })), start)
  const shapes = (rows) => rows.map((_, i) => bubbleShape(rows, i))
  t.is(DM_GROUP_MS, 300000)
  t.alike(shapes(rowsAt([0, 4, 9])), ['first', 'last', 'single'])
  const steady = rowsAt([0, 3, 6, 9, 12, 15, 18, 21, 24])
  t.alike(shapes(steady), ['first', 'last', 'first', 'last', 'first', 'last', 'first', 'last', 'single'])
  t.alike(steady.map((_, i) => bubbleShape(steady, steady.length - 1 - i)).reverse(), shapes(steady), 'independent of render order')
  t.alike(shapes(rowsAt([0, 5, 6])), ['first', 'last', 'single'], 'five minutes is inclusive')
})

test('an invite pill ends its bubble group', async (t) => {
  const { bubbleShape, withDayMarks } = await screen()
  const { inviteLinkOf } = await import('../src/inviteMessage.js')
  const origin = 'https://example.test'
  const inviteLink = inviteLinkOf(origin + '/g/' + B, origin)
  t.ok(inviteLink)
  const start = new Date(2026, 9, 23, 10).getTime()
  const rows = withDayMarks([0, 1, 2, 3].map((minute) => ({
    mine: false,
    from: B,
    at: new Date(start + minute * 60000).toISOString(),
    inviteLink: minute === 1 ? inviteLink : null
  })), start)
  const shapes = () => rows.map((_, i) => bubbleShape(rows, i))
  t.alike(shapes(), ['first', 'last', 'first', 'last'], 'the invite can follow a bubble but ends that run')
  rows[0].inviteLink = inviteLink
  t.alike(shapes(), ['single', 'single', 'first', 'last'], 'consecutive invite pills stay apart')
  rows[0].inviteLink = rows[1].inviteLink = null
  t.alike(shapes(), ['first', 'middle', 'middle', 'last'], 'without a rendered pill there is no break')
})

test('an open menu keeps its neighbours from joining it', async (t) => {
  const { bubbleShape, withDayMarks } = await screen()
  const start = new Date(2026, 9, 23, 10).getTime()
  const rows = withDayMarks([0, 1, 2].map((minute) => ({
    key: B + ':m' + minute,
    mine: false,
    from: B,
    at: new Date(start + minute * 60000).toISOString()
  })), start)
  const shapes = (opts) => rows.map((_, i) => bubbleShape(rows, i, opts))
  t.alike(shapes(), ['first', 'middle', 'last'])
  t.alike(shapes({ breakKey: null }), ['first', 'middle', 'last'], 'no open menu changes nothing')
  t.alike(shapes({ breakKey: rows[1].key }), ['single', 'single', 'single'], 'the row above ends its run, the row below starts a new one')
  t.alike(shapes({ breakKey: rows[0].key }), ['single', 'first', 'last'])
  t.alike(shapes({ breakKey: 'other' }), ['first', 'middle', 'last'], 'an unknown key changes nothing')
})

test('a private message links from its raw text, but not beside Abrir convite', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes('rawText: link ? undefined : item.rawText'), 'Bubble renders the raw text through MentionText, plain beside the invite button')
  t.absent(existsSync(join(__dirname, '../src/ui/DmMessageRow.js')), 'Bubble replaced the private row')
})

test('mentions in a private message are tappable and open the profile', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes('onOpenMention={mentionTap}'), 'the bubble gets the mention handler')
  t.ok(screen.includes('peerProfile.username === username) open()'), 'the peer own @nome opens the profile without a lookup')
  t.ok(screen.includes('onOpenMention(username)'), 'other mentions go to the app resolver')
  t.ok(screen.includes('onOpenMember(peer)'))
})

test('the private header shows the peer and replaces the perfil and mais pills', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes('<ChatHeader') && screen.includes('subtitle={peerWho.subtitle || undefined}') && screen.includes('publicKey={peer}'))
  t.ok(screen.includes("peerWho.title === UNNAMED ? 'Pessoa' : peerWho.title"), 'never sem nome')
  t.ok(screen.includes("icon: 'mais', label: 'opções da conversa'"))
  t.absent(screen.includes("label='perfil'") || screen.includes("label='mais'"))
  t.ok(screen.includes('<ChatComposer') && screen.includes('notice={notice}'), 'the uncertain hold lives in the composer notice')
  t.ok(screen.includes("label: 'Responder'") && screen.includes("label: 'Copiar'") && screen.includes('LABELS.report'))
})

test('the private header learns an unfollowed peer from a verified peek', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  const start = screen.indexOf('const [peekTick, setPeekTick]')
  const deps = '}, [ready, hosted, isTop, visible, node.online, peerProfile, peer, peekScope, peekTick, request, learnVerified, forgetVerified, isPeeked])'
  const end = screen.indexOf(deps, start)
  t.ok(start > 0 && end > start, 'the peek effect, with its deps')
  const effect = screen.slice(start, end + deps.length)
  const shown = effect.indexOf('if (!ready || !hosted || !isTop || !visible || node.online === false) {')
  const wants = effect.indexOf('if (!(wantsPeek(peerProfile) || isPeeked(peer))) return')
  const markAt = effect.indexOf("const mark = peer + ':'")
  t.ok(shown > 0 && wants > shown && markAt > wants, 'not shown, then wants a read, then the mark')
  const hidden = effect.slice(shown, wants)
  t.ok(/\{\s*peekedFor\.current = ''\s*peekRun\.current\+\+\s*return\s*\}/.test(hidden), 'a screen that is not shown clears the mark and leaves its read behind, so coming back reads again')
  t.absent(effect.slice(wants, markAt).includes('peekedFor'), 'the wants gate returns without touching the mark')
  t.ok(effect.includes("const mark = peer + ':' + peekScope + ':' + peekTick"), 'one read per open, scope and refresh')
  t.ok(effect.includes('peekedFor.current = mark'), 'the mark is set before the read')
  t.ok(effect.includes('peekTick > 0 ? refetchMember : fetchMember'), 'only a refresh skips the member cache')
  t.is(effect.split('refetchMember').length, 2, 'refetchMember only on the refresh path')
  const peek = effect.match(/readPeerEntry\(peer, \{[\s\S]*?\}\)\.then/)
  t.ok(peek, 'the peer goes through the verified entry reader')
  t.ok(peek && peek[0].includes("current() ? request('diary.peek', params) : null"), 'a read left behind never asks the node')
  const runAt = effect.indexOf('const run = ++peekRun.current')
  t.ok(runAt > effect.indexOf('peekedFor.current = mark'), 'each read takes its own run number after the mark')
  t.ok(effect.includes('const current = () => live.current && peekRun.current === run'), 'left behind: unmounted, hidden or superseded')
  t.absent(/const current = [^\n]*peekedFor/.test(effect), 'the mark, rebuilt the same on coming back, never decides whether a read lands')
  t.ok(peek && peek[0].includes('{ front: true }'), 'the header peek uses the visible lane')
  const then = effect.slice(effect.indexOf('}).then((entry) => {'))
  t.ok(then.indexOf('if (!current()) return') >= 0 && then.indexOf('if (!current()) return') < then.indexOf('learnVerified('), 'an old result never lands')
  t.ok(then.includes('if (entry === PEER_GONE) forgetVerified([peer], peekScope)'), 'a gone diary drops the kept peek')
  t.ok(then.includes('else if (entry !== null) learnVerified([[peer, entry]], peekScope)'), 'only a verified entry, tagged with its scope, fills the names cache')
  t.ok(screen.includes('const { resolveMany, learnVerified, forgetVerified, isPeeked, peekScope } = names'), 'the screen takes the scope from the names provider')
  t.ok(screen.includes('const live = useRef(true)') && /useEffect\(\(\) => \{\s*live\.current = true\s*return \(\) => \{ live\.current = false \}\s*\}, \[\]\)/.test(screen), 'live follows the mount only')
  t.absent(screen.includes('peekScopeRef'), 'no screen-local scope copy that freezes on unmount')
  const refresh = screen.slice(screen.indexOf('const refreshAll = async () => {'), screen.indexOf('const loadOlder'))
  t.ok(refresh.includes('if (wantsPeek(peerProfile) || isPeeked(peer)) setPeekTick('), 'an explicit refresh allows another read')
})

test('invite links in a conversation only open a screen, never join', (t) => {
  const read = (p) => readFileSync(join(__dirname, p), 'utf8')
  const screen = read('../src/screens/Mensagem.js')
  t.ok(screen.includes('inviteLinkOf(') && screen.includes('OPEN_INVITE'))
  t.ok(screen.includes("link.kind === 'grupo' ? ', abre o grupo' : ', abre a comunidade'"), 'label follows the link kind')
  t.ok(screen.includes('onPress={() => onOpenInvite(link)}') && screen.includes('origin'))
  t.absent(/join/i.test(screen))
  const app = read('../App.js')
  t.ok(app.includes('onOpenInvite={h.handleOpenInvite}'), 'the screen gets the stable invite handler')
  const at = app.indexOf('handleOpenInvite: (link)')
  t.ok(at > 0)
  const line = app.slice(at, app.indexOf('\n', at))
  t.ok(line.includes('openGroup(link.key)') && line.includes('openCommunity(link.key)'))
  t.absent(line.includes('community.join'))
})

test('conversation row: group titles, unread labels and the search share one title rule', (t) => {
  const row = readFileSync(join(__dirname, '../src/ui/ConversationRow.js'), 'utf8')
  const conversas = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(row.includes('count >= 99 ? ') && row.includes('99 ou mais mensagens novas'))
  t.ok(row.includes("item.unread === true\n    ? 'mensagens novas'"))
  t.ok(row.includes("(groupTitle || 'Sem título')") && row.includes('const avatarName = person ? who.avatarName : title'))
  t.ok(row.includes("whoOf({ name: typeof item.name === 'string' ? item.name : '' }).title"), 'a group name drops a leading at-sign like a person name')
  t.ok(row.includes('export function personTitle') && conversas.includes('personTitle(profileOf(row.peer))'))
  t.ok(!conversas.includes('whoOf('))
})

test('groups older than the loaded inbox wait for the next dm.list page', (t) => {
  const conversas = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(conversas.includes('if (!ready || !inbox.next || inbox.rows.length === 0) return merged'), 'no hold once the inbox is complete')
  t.ok(conversas.includes('Date.parse(inbox.rows[inbox.rows.length - 1].at)'), 'cut at the oldest loaded conversation')
  t.ok(conversas.includes("const rows = filter === 'todas' ? paged : merged"), 'Não lidas and Grupos list every group')
  t.ok(conversas.includes('return applyFilter(merged.filter((row) =>'), 'a search covers every group')
})

test('a person row is named only by the names cache, never by row fields', (t) => {
  const row = readFileSync(join(__dirname, '../src/ui/ConversationRow.js'), 'utf8')
  const folder = readFileSync(join(__dirname, '../src/screens/Mensagens.js'), 'utf8')
  t.ok(row.includes('? { name: cached ? cached.name : null, username: cached ? cached.username : null }'))
  t.absent(row.includes('item.username'), 'no username from the row')
  t.absent(folder.includes('name: item.name'), 'the request folder forwards no name')
})

test('a group with one new message shows the badge', (t) => {
  const row = readFileSync(join(__dirname, '../src/ui/ConversationRow.js'), 'utf8')
  t.ok(row.includes('const dot = item.unread === true\n'), 'only a private conversation gets the dot')
  t.ok(row.includes('const unread = dot || count > 0\n'), 'any group count above zero is unread')
})

test('an older inbox page never lands after a fresher first page', (t) => {
  const conversas = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(conversas.includes('if (s.next !== cursor) return s'), 'the append checks the cursor in the state it updates')
  t.ok(conversas.includes("else if (showNaoLidasEmpty({ rows: items, requests: inbox.requests, more: inbox.next !== null, inboxUnread: inbox.inboxUnread })) footer = <EmptyState icon='conversas' title='Nada novo por aqui' />"), 'no "nada novo" beside an unread Pedidos row')
})

test('App.js hands the mention handler to the private chat', (t) => {
  const app = readFileSync(join(__dirname, '../App.js'), 'utf8')
  t.ok(app.includes('onOpenMember={openMember} onOpenMention={mentionHandler} onReport={setReport}'), 'a mention in a private chat opens the profile')
})

test('a quote of an unloaded message names no author yet', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes("    if (!target) return ''\n    return target.mine === true ? OWN_LABEL : quoteName"))
})

test('private chat: quote author, personal retry and one character counter', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes('const quotes = quoteTargets(raw, rows)'), 'a quote resolves like threadOf')
  t.ok(screen.includes('onPress: quoteMissing(item) ? undefined : () => scrollToKey(quoteTarget(item)?.key)'), 'a quote that is not here jumps nowhere')
  t.ok(screen.includes('replyTo: quotes.get(r.key)?.target?.id ?? null'), 'an offer answer counts only through the quoted row')
  t.ok(screen.includes("onPress={typeof hold.retry === 'function' ? retryHeld : () => send(hold.text, hold.quoteId, hold.card || null)}"), 'Tentar de novo resends on a personal account')
  t.ok(screen.includes("{typeof hold.retry === 'function' || pageKey === null"), 'a page never signs a second message from this button')
  t.absent(screen.includes('caracteres restantes'), 'the composer draws the counter once')
})

test('a retried held message keeps a newer draft', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes("setDraft((d) => (d === text ? '' : d))"))
  t.ok(screen.includes('setReplyTo((rt) => (rt && rt.id === quoteId ? null : rt))'))
  t.ok(/import \{[^}]*followAutocorrect[^}]*\} from '..\/chatSend'/.test(screen), 'followAutocorrect comes from chatSend')
  t.ok(screen.indexOf('followed.text') > screen.indexOf("setDraft((d) => (d === text ? '' : d))"), 'the autocorrected text is cleared after the pinned line')
  const group = readFileSync(join(__dirname, '../src/screens/Grupo.js'), 'utf8')
  t.ok(/import \{[^}]*followAutocorrect[^}]*\} from '..\/chatSend'/.test(group), 'the group imports followAutocorrect too')
  t.ok(group.includes('if (f && f.text !== text) setDraft((d) => (d === f.text ? \'\' : d))') && group.includes('clearFollowed(followed, text)'), 'the group clears the autocorrected text next to the pinned lines')
})

test('a peer named like the own label never reads as own in a quote', (t) => {
  const screen = readFileSync(join(__dirname, '../src/screens/Mensagem.js'), 'utf8')
  t.ok(screen.includes("const quoteName = readsAs(nameText, OWN_LABEL) ? (peerWho.subtitle || 'Pessoa') : nameText"))
  t.ok(screen.includes('handle: quoteMine(item) ? undefined : quoteHandle'), 'a peer quote carries the verified @nome')
  t.ok(screen.includes('senderKey: quoteMine(item) ? undefined : peer'), 'a peer quote gets the peer color, not the own accent')
})

test('large text grows the Conversas search field and the Avisos rows instead of cutting them', (t) => {
  const conversas = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(conversas.includes('<SearchField'), 'Conversas uses the shared field')
  const screen = readFileSync(join(__dirname, '../src/ui/SearchField.js'), 'utf8')
  const search = screen.slice(screen.indexOf('  search: {'), screen.indexOf('  searchFocused:'))
  t.ok(search.includes('minHeight: layout.hit') && !/\bheight: layout\.hit/.test(search.replace('minHeight', '')), 'the field has a minimum, not a fixed height')
  t.ok(screen.includes('minHeight: layout.hit - 3, paddingVertical: 0'), 'so has its input')
  const avisos = readFileSync(join(__dirname, '../src/screens/Avisos.js'), 'utf8')
  t.ok(avisos.includes('<Text style={styles.name} numberOfLines={2}>'), 'the action line takes two lines')
  const badge = avisos.slice(avisos.indexOf('  kindBadge: {'))
  t.ok(badge.includes('right: -4,') && badge.includes('bottom: -4,'), 'the type badge sits off the initials')
})

test('the Pedidos and Comunidades strip: two separate 44 pt targets, gone during a search', (t) => {
  const src = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  const part = src.slice(src.indexOf('function StripPart'), src.indexOf('const makeStyles'))
  t.is((part.match(/<Pressable\b/g) || []).length, 1, 'one Pressable per part')
  t.ok(part.includes('onPress={onPress}') && part.includes("accessibilityRole='button'"), 'each part is its own button')
  t.ok(src.includes("stripPart: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs, minHeight: layout.hit, minWidth: layout.hit,"), 'each part is at least 44 pt')
  t.is((src.match(/<StripPart kind=/g) || []).length, 3, 'Pedidos, the old key and Comunidades')
  t.ok(src.includes("needle !== '' ? [] : applyFilter(") && src.includes('if (!inbox.requests) return filtered'), 'the strip is absent during a search unless a request is pending')
  t.ok(src.includes('{pinned.length > 0') && src.indexOf('{pinned.length > 0') < src.indexOf('let footer = null'), 'the strip sits in the list header')
  t.ok(src.includes("{i > 0 ? <Text style={styles.stripSep} aria-hidden importantForAccessibility='no' accessibilityElementsHidden>·</Text> : null}"), 'the separator is not spoken')
  t.absent(src.includes('PinnedRow') || src.includes("item.kind === 'requests') {"), 'no pinned rows in the list')
})

test('Nova conversa focuses its search only while its screen is in view', async (t) => {
  const sheet = readFileSync(join(__dirname, '../src/screens/NovaConversa.js'), 'utf8')
  t.ok(sheet.includes("import { ScreenVisible } from '../ui/screenVisible'") && sheet.includes('const seen = useContext(ScreenVisible)'), 'reads the screen focus state')
  t.ok(sheet.indexOf('const seen = useContext(ScreenVisible)') > sheet.indexOf('export function NovaConversa'), 'read outside the Sheet, which marks its own body visible')
  t.ok(sheet.includes('autoFocus={open === true && seen === true}') && sheet.includes('autoFocus={autoFocus}'), 'autoFocus only while open on the screen in view')
  t.absent(sheet.includes('Platform'), 'no platform gate')
  t.is((sheet.match(/\bautoFocus=/g) || []).length, 2, 'the gated value is the only one set')
  t.absent(/\sautoFocus(?:\s*\/?>|\n)/.test(sheet), 'no bare autoFocus')
})

test('round 8: a row without a preview has no empty second line', (t) => {
  const row = readFileSync(join(__dirname, '../src/ui/ConversationRow.js'), 'utf8')
  t.ok(row.includes("{preview !== '' || unread"), 'second line only with a preview or unread')
})

test('conversasReadsAllowed holds hidden-tab reads until the first show', async (t) => {
  const { conversasReadsAllowed } = await import('../src/conversas.js')
  t.is(conversasReadsAllowed({ active: false, shownOnce: false }), false)
  t.is(conversasReadsAllowed({ active: true, shownOnce: false }), true)
  t.is(conversasReadsAllowed({ active: false, shownOnce: true }), true)
  t.is(conversasReadsAllowed(), false)
})

test('Conversas reads and the shell dot wait out the boot', (t) => {
  const conversas = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  const app = readFileSync(join(__dirname, '../App.js'), 'utf8')
  t.ok(conversas.includes('conversasReadsAllowed({ active, shownOnce: shownOnce.current })'))
  t.ok(conversas.includes('useInbox({ ready: ready && allowed,'))
  t.ok(conversas.includes('enabled: hosted && allowed && pageKey === null'))
  t.ok(app.includes('nodeWhenIdle(4000)') && app.includes('if (dmReady && dmDotGate) readDmDot()'))
  // The mailbox pull finds waiting messages for the dot, so it waits only for
  // a quiet node, never for the tab to be opened.
  t.ok(conversas.includes('const pulls = allowed || quiet'), 'pulls start on the first show or once the node is quiet')
  t.ok(conversas.includes('if (!ready || !pulls) return'), 'the first pull is gated on pulls, not allowed')
  t.ok(conversas.includes('if (!ready || !pulls || !visible) return'), 'the periodic pull is gated on pulls, not allowed')
  t.ok(conversas.includes('const wait = nodeWhenIdle(4000)') && conversas.includes('wait.cancel()'), 'the quiet wait uses whenIdle and is cancelled')
})

test('group images survive the conversation projection without community inheritance', async (t) => {
  const { mergeRows } = await import('../src/conversas.js')
  const { pictureProps } = await import('../src/groupImage.js')
  const image = { core: 'a'.repeat(64), mime: 'image/jpeg', start: 1, blocks: 1, bytes: 100, sha256: 'b'.repeat(64), width: 512, height: 512 }
  const imageAuthor = 'c'.repeat(64)
  const project = (fields) => mergeRows({ groups: [{ group: 'd'.repeat(64), community: 'e'.repeat(64), ...fields }] })[0]
  const row = project({ image, imageAuthor })
  t.alike(row.image, image)
  t.is(row.imageAuthor, imageAuthor)
  t.alike(pictureProps(row), { picture: image, mediaAuthor: imageAuthor })
  for (const fields of [{}, { image: null, imageAuthor: null }, { image, imageAuthor: 'invalid' }, { image }]) {
    t.alike(pictureProps(project(fields)), { picture: null, mediaAuthor: null }, 'no fetchable picture without a valid pair')
  }
  const screen = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(screen.includes('image: item.image, imageAuthor: item.imageAuthor'), 'screen forwards both fields')
  const ui = readFileSync(join(__dirname, '../src/ui/ConversationRow.js'), 'utf8')
  t.ok(ui.includes('pictureProps(item)'), 'row validates the pair at the Avatar boundary')
})

test('a public group snapshot keeps its image pair, a community snapshot omits it', async (t) => {
  const { buildScreenSnapshot } = await import('../src/screenSnapshot.js')
  const image = { core: 'a'.repeat(64), mime: 'image/jpeg', start: 1, blocks: 1, bytes: 100, sha256: 'b'.repeat(64), width: 512, height: 512 }
  const row = { group: 'c'.repeat(64), community: 'd'.repeat(64), role: 'member', visibility: 'public', state: 'ready', name: 'Leitura', image, imageAuthor: 'e'.repeat(64) }
  const binding = { origin: 'https://example.test', association: 'f'.repeat(64), owner: 'a'.repeat(64), acting: { kind: 'me' } }
  const grupos = buildScreenSnapshot('conversasGrupos', { ...binding, rows: [row] })
  t.ok(grupos)
  t.is(grupos.body.rows.length, 1)
  t.alike(grupos.body.rows[0].image, image)
  t.is(grupos.body.rows[0].imageAuthor, 'e'.repeat(64))
  const comunidades = buildScreenSnapshot('comunidades', { ...binding, rows: [row] })
  t.ok(comunidades)
  t.is(comunidades.body.rows.length, 1)
  t.absent(Object.hasOwn(comunidades.body.rows[0], 'image'))
  t.absent(Object.hasOwn(comunidades.body.rows[0], 'imageAuthor'))
})

test('private group images stay in live rows and are stripped before storage', async (t) => {
  const { mergeRows, rowsForStorage } = await import('../src/conversas.js')
  const { pictureProps } = await import('../src/groupImage.js')
  const { buildScreenSnapshot } = await import('../src/screenSnapshot.js')
  const image = { core: A, mime: 'application/octet-stream', start: 1, blocks: 1, bytes: 32768, sha256: B, key: 'c'.repeat(64), nonce: 'd'.repeat(48), plainMime: 'image/jpeg', plainSha256: A, w: 512, h: 512, ms: 0 }
  const group = { group: A, community: B, role: 'member', visibility: 'private', name: 'Reservado', image, imageAuthor: B }
  const [row] = mergeRows({ groups: [group] })
  t.alike(row.image, image)
  t.is(row.visibility, 'private')
  t.alike(pictureProps(row), { privateItem: image, mediaAuthor: B })
  for (const live of [group, row, { ...row, visibility: undefined }, { ...row, privateItem: image }]) {
    const [saved] = rowsForStorage([live])
    for (const field of ['image', 'imageAuthor', 'privateItem']) t.absent(Object.hasOwn(saved, field), field + ' is not stored')
    t.is(saved.group, A)
    t.alike(live.image, image, 'saving never mutates the live row')
  }
  const binding = { origin: 'https://example.test', association: 'e'.repeat(64), owner: A, acting: { kind: 'me' } }
  const snapshot = buildScreenSnapshot('conversasGrupos', { ...binding, rows: rowsForStorage([group]) })
  t.ok(snapshot)
  t.absent(Object.hasOwn(snapshot.body.rows[0], 'image'))
  t.absent(Object.hasOwn(snapshot.body.rows[0], 'imageAuthor'))
  t.is(snapshot.body.rows[0].name, null, 'private name stays out too')
  const source = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  t.ok(source.includes("saveGroupSnapshot('conversasGrupos', { ...snapshotBinding, blocked: blockedRef.current }, rowsForStorage(all), cacheGen)"), 'the save boundary strips private images')
  t.ok(source.includes('visibility: item.visibility, image: item.image, imageAuthor: item.imageAuthor'), 'live rows keep visibility through the screen')
  t.alike(pictureProps({ ...row, image: { core: A, mime: 'image/jpeg', start: 1, blocks: 1, bytes: 100, sha256: B, width: 512, height: 512 } }), { picture: null, mediaAuthor: null }, 'private rows never display a public descriptor')
})

test('listSkeleton is true only while the list is not loaded and has no rows', async (t) => {
  const { listSkeleton } = await import('../src/conversas.js')
  const table = [
    [{ loaded: false, count: 0 }, true],
    [{ loaded: false, count: 1 }, false],
    [{ loaded: false, count: 8 }, false],
    [{ loaded: true, count: 0 }, false],
    [{ loaded: true, count: 3 }, false],
    [{ count: 0 }, true],
    [{ loaded: false }, false],
    [{ loaded: false, count: '0' }, false],
    [{}, false]
  ]
  for (const [input, shown] of table) t.is(listSkeleton(input), shown, JSON.stringify(input))
  t.is(listSkeleton(), false)
  const src = readFileSync(join(__dirname, '../src/screens/Conversas.js'), 'utf8')
  const footer = src.slice(src.indexOf('let footer = null'), src.indexOf('else if (inbox.pageError)'))
  t.ok(footer.includes('listSkeleton({ loaded, count: data.length })'), 'the skeleton footer reads the helper with the rows the list is given')
  t.absent(footer.includes('!loaded'), 'the skeleton footer no longer reads !loaded alone')
  t.ok(footer.includes('[0, 1, 2].map((key) => <SkeletonRow key={key} />)'), 'three skeleton rows stay on that branch')
})

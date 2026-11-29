// A tapped unread row passes { unread: true }. Every other open passes nothing:
// the hint is true or absent, never false.
'use strict'

const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')

const source = (file) => readFileSync(join(__dirname, '..', file), 'utf8')
const app = source('App.js')
const conversas = source('src/screens/Conversas.js')
const comunidade = source('src/screens/Comunidade.js')

function count (hay, needle) {
  return hay.split(needle).length - 1
}

// Objects built inside a vm context have that context's prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value))

function element (src, name) {
  const at = src.indexOf('<' + name + ' ')
  if (at < 0) return ''
  const end = src.indexOf('/>', at)
  return end < 0 ? '' : src.slice(at, end + 2)
}

function callPress (arrow, free) {
  const calls = []
  const record = (...args) => { calls.push(args) }
  const fn = runInNewContext('(' + arrow + ')', { ...free, onOpenThread: record, onOpenGroup: record, openGroup: record })
  fn()
  return calls[0]
}

const HINTS = [
  [{ unread: true }, { unread: true }],
  [{ unread: false }, {}],
  [{}, {}],
  [undefined, {}],
  [{ unread: 1 }, {}],
  [{ unread: 'true' }, {}]
]

test('openGroup stores unread: true only when options.unread is strictly true', (t) => {
  const head = 'const openGroup = useCallback'
  const at = app.indexOf(head)
  const close = at < 0 ? -1 : app.indexOf('}, [pushScreen])', at)
  t.ok(at !== -1 && close > at, 'openGroup callback')
  if (at === -1 || close < 0) return
  t.is(app.slice(close, app.indexOf('\n', close)), '}, [pushScreen])', 'dependency list stays pushScreen')
  const arrow = app.slice(at + head.length + 1, close + 1)
  t.ok(arrow.includes('options && options.unread === true ? { unread: true } : {}'), 'true or an empty params object')
  const pushed = []
  const openGroup = runInNewContext('(' + arrow + ')', {
    pushScreen: (entry) => { pushed.push(entry) }
  })
  for (const [options, params] of HINTS) {
    pushed.length = 0
    openGroup('AbC', options)
    t.is(pushed.length, 1)
    t.is(pushed[0].screen, 'grupo')
    t.is(pushed[0].key, 'abc', 'the group key is still lowercased')
    t.alike(plain(pushed[0].params), params)
  }
})

test('openMessage adds unread: true beside initial and oldPage, and only then', (t) => {
  const openAt = app.indexOf('const openMessage = useCallback(')
  const initialAt = app.indexOf('const initial = options &&', openAt)
  const pushAt = app.indexOf("pushScreen({ screen: 'mensagem', key, params:", initialAt)
  const pushEnd = pushAt < 0 ? -1 : app.indexOf('\n', pushAt)
  t.ok(openAt !== -1 && initialAt > openAt && pushAt > initialAt, 'params are built inside open()')
  if (initialAt < 0 || pushEnd < 0) return
  const body = app.slice(initialAt, pushEnd)
  t.ok(body.includes('...(initial ? { initial } : {})') && body.includes('...(oldPage ? { oldPage } : {})'), 'initial and oldPage stay')
  t.ok(body.includes('...(options && options.unread === true ? { unread: true } : {})'), 'the hint is spread only when it is true')
  t.is(body.includes('unread: false'), false)
  const after = app.slice(pushEnd, app.indexOf('const decide = ', pushEnd))
  t.ok(after.includes("if (!(options && options.context && typeof key === 'string'))") && after.includes('return open()'), 'a context still reaches the same open()')
  t.ok(app.includes("if (plan === 'direct') return pushScreen({ screen: 'mensagem', key, params: {} })"), 'a page opened with no context stays empty')
  t.ok(app.includes('}, [pushScreen, ownKey, nodeEpoch, names, node.request, node.hosted, node.accountOrigin])'), 'openMessage dependencies stay')
  const key = 'cd'.repeat(32)
  const paramsOf = (options) => {
    const got = []
    runInNewContext(body, {
      options,
      key,
      pushScreen: (entry) => { got.push(entry) }
    })
    t.is(got.length, 1)
    t.is(got[0].screen, 'mensagem')
    t.is(got[0].key, key)
    return got[0].params
  }
  for (const [options, params] of HINTS) t.alike(plain(paramsOf(options)), params)
  const oldPage = 'ab'.repeat(32)
  t.alike(plain(paramsOf({ unread: true, draft: 'oi', oldPage })), { initial: { draft: 'oi', card: null }, oldPage, unread: true })
  t.alike(plain(paramsOf({ unread: false, draft: 'oi', oldPage })), { initial: { draft: 'oi', card: null }, oldPage })
})

test('Grupo and Mensagem take unreadHint only from a true param', (t) => {
  const expr = 'entry.params.unread === true ? true : undefined'
  const attr = 'unreadHint={' + expr + '}'
  t.is(count(app, attr), 2, 'Grupo and Mensagem, nowhere else')
  for (const name of ['Grupo', 'Mensagem']) {
    t.ok(element(app, name).includes(attr), name)
  }
  t.ok(element(app, 'Grupo').startsWith('<Grupo group={entry.key} isTop={i === stack.length - 1}'))
  t.ok(element(app, 'Mensagem').startsWith('<Mensagem peer={entry.key} intent={i === stack.length - 1 ? intentsRef.current.get(entry.key) : undefined}'))
  const hint = (params) => runInNewContext(expr, { entry: { params } })
  t.is(hint({ unread: true }), true)
  t.is(hint({ unread: false }), undefined)
  t.is(hint({}), undefined)
  t.is(hint({ unread: 1 }), undefined)
})

test('Conversas rows pass the hint only for an unread row', (t) => {
  const dm = '() => onOpenThread(item.peer, item.unread === true ? { unread: true } : undefined)'
  const group = '() => onOpenGroup(item.group, item.unread > 0 ? { unread: true } : undefined)'
  t.ok(conversas.includes('onPress={' + dm + '}'), 'a DM row')
  t.ok(conversas.includes('onPress={' + group + '}'), 'a group row')
  t.is(count(conversas, '{ unread: true }'), 2, 'only the two row presses')
  const dmOn = callPress(dm, { item: { peer: 'peer', unread: true } })
  t.is(dmOn[0], 'peer')
  t.alike(plain(dmOn[1]), { unread: true })
  const dmOff = callPress(dm, { item: { peer: 'peer', unread: false } })
  t.is(dmOff.length, 2)
  t.is(dmOff[1], undefined, 'a stored DM row has no hint')
  const groupOn = callPress(group, { item: { group: 'G', unread: 2 } })
  t.is(groupOn[0], 'G')
  t.alike(plain(groupOn[1]), { unread: true })
  const groupOff = callPress(group, { item: { group: 'G', unread: 0 } })
  t.is(groupOff.length, 2)
  t.is(groupOff[1], undefined, 'a stored group row has no hint')
  t.ok(conversas.includes('onOpenThread={(peer) => onOpenThread(peer)}'), 'Nova conversa passes no hint')
  t.ok(conversas.includes('if (groupKey !== null) onOpenGroup(groupKey)'))
  t.ok(conversas.includes('onOpenGroup(createdGroupNotice.group)'))
  t.is(conversas.includes('onOpenGroup(groupKey,'), false)
  t.is(conversas.includes('onOpenGroup(createdGroupNotice.group,'), false)
})

test('Comunidade member rows pass the hint only when the row shows unread', async (t) => {
  const { unreadLabel } = await import('../src/groups.js')
  const member = "() => openGroup(g.group, unread !== '' ? { unread: true } : undefined)"
  t.ok(comunidade.includes('const unread = unreadLabel(g.unread)'), 'the hint follows the row badge')
  t.is(count(comunidade, member), 2, 'the plain row and the repair row')
  t.is(count(comunidade, '{ unread: true }'), 2)
  const press = (g) => callPress(member, { g, unread: unreadLabel(g.unread) })
  const memberOn = press({ group: 'G', unread: 4 })
  t.is(memberOn[0], 'G')
  t.alike(plain(memberOn[1]), { unread: true })
  const memberOff = press({ group: 'G', unread: 0 })
  t.is(memberOff.length, 2)
  t.is(memberOff[1], undefined)
  const memberMissing = press({ group: 'G' })
  t.is(memberMissing[1], undefined, 'a missing count is not unread')
  for (const odd of [1.5, '3', true]) t.is(press({ group: 'G', unread: odd })[1], undefined, 'no badge, no hint: ' + String(odd))
  const page = comunidade.split('\n').find((line) => line.includes('if (asPage.page) return'))
  t.ok(page && page.includes('onPress={() => openGroup(g.group)}'), 'the page row passes no hint')
  t.ok(page && !page.includes('{ unread'))
  const pageArgs = callPress('() => openGroup(g.group)', { g: { group: 'G', unread: 4 } })
  t.is(pageArgs.length, 1)
  t.is(pageArgs[0], 'G')
  t.is(count(comunidade, 'onPress={() => openGroup(g.group)}'), 2, 'the page row and the index list')
  t.ok(comunidade.includes('onPress={() => openGroup(g)}'), 'a dropped row passes no hint')
  const droppedArgs = callPress('() => openGroup(g)', { g: 'abc' })
  t.is(droppedArgs.length, 1)
  t.is(droppedArgs[0], 'abc')
  t.ok(comunidade.includes('onOpenGroup(group, { unread })'), 'the prop comment names the hint')
  t.ok(comunidade.includes("const openGroup = (g, options) => { if (typeof onOpenGroup === 'function') onOpenGroup(g, options) }"))
  const live = comunidade.split('\n').filter((line) => !line.trim().startsWith('//') && line.includes('onOpenGroup('))
  t.is(live.length, 3)
  t.is(live.filter((line) => line.includes('onOpenGroup(group)')).length, 2, 'queued opens pass no hint')
  t.ok(live.some((line) => line.includes('onOpenGroup(g, options)')))
  t.ok(comunidade.includes('openGroup(createNote.group)'))
  t.ok(comunidade.includes("if (!notice && typeof group === 'string') openGroup(group)"))
})

test('no call site passes an explicit false unread hint', (t) => {
  for (const src of [app, conversas, comunidade]) t.is(src.includes('{ unread: false }'), false)
})

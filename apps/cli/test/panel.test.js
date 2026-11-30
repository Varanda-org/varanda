'use strict'

// The moderation panel's static assets (apps/cli/lib/account/panel), served
// by mod-routes.js under a CSP without inline code. app.js is required under
// Node with an injected fake document and fetch.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const { REASON_LABELS } = require('@varanda/core/lib/report')

const DIR = path.join(__dirname, '..', 'lib', 'account', 'panel')
const APP = path.join(DIR, 'app.js')
const panel = require(APP)

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
// Bidi controls built at run time: never raw in source (orchestrator rule).
const RLO = String.fromCodePoint(0x202e)
const LRI = String.fromCodePoint(0x2066)
const PDI = String.fromCodePoint(0x2069)

// A minimal DOM: just what app.js's builders use.
class FakeNode {
  constructor (doc, tag) {
    this.ownerDocument = doc
    this.tagName = tag.toUpperCase()
    this.children = []
    this.attributes = {}
    this.listeners = {}
    this.className = ''
    this.disabled = false
    this.value = ''
    this._text = ''
  }

  set textContent (v) {
    this.children = []
    this._text = String(v)
  }

  get textContent () {
    return this._text + this.children.map((c) => c.textContent).join('')
  }

  get innerHTML () {
    throw new Error('innerHTML must never be used')
  }

  set innerHTML (v) {
    throw new Error('innerHTML must never be used')
  }

  appendChild (c) {
    this.children.push(c)
    return c
  }

  replaceChildren () {
    this.children = []
    this._text = ''
  }

  setAttribute (k, v) {
    this.attributes[k] = String(v)
  }

  getAttribute (k) {
    return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null
  }

  removeAttribute (k) {
    delete this.attributes[k]
  }

  addEventListener (type, fn) {
    if (!this.listeners[type]) this.listeners[type] = []
    this.listeners[type].push(fn)
  }

  click () {
    if (this.disabled) return
    for (const fn of this.listeners.click || []) fn({ type: 'click' })
  }
}

function fakeDocument () {
  const doc = { created: [] }
  const main = new FakeNode(doc, 'main')
  doc.getElementById = (id) => (id === 'app' ? main : null)
  doc.createElement = (tag) => {
    const n = new FakeNode(doc, tag)
    doc.created.push(n)
    return n
  }
  doc.write = () => { throw new Error('document.write must never be used') }
  doc.main = main
  return doc
}

// C0 (except TAB/LF), DEL, C1, zero-width/marks, bidi embeddings and
// isolates, BOM: the orchestrator's raw-character scan.
function isRawInvisible (ch) {
  const cp = ch.codePointAt(0)
  return (cp < 0x20 && cp !== 0x09 && cp !== 0x0a) ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0xfeff
}

function walk (node, out = []) {
  out.push(node)
  for (const c of node.children) walk(c, out)
  return out
}

function buttons (doc, text) {
  return walk(doc.main).filter((n) => n.tagName === 'BUTTON' && n.textContent === text)
}

function response (status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body }
}

// routes: { 'GET /account/mod/api/me': (opts) => [status, body], ... }
function fakeFetch (routes) {
  const calls = []
  const fetch = async (url, opts) => {
    calls.push({ url, opts })
    const key = opts.method + ' ' + url
    const route = routes[key]
    // Every report without a group asks /alvo; a test that is not about it
    // gets a served diary.
    if (!route && opts.method === 'GET' && url.endsWith('/alvo')) return response(200, { confirmed: true })
    if (!route) return response(404, { error: 'nao-encontrado' })
    const [status, body] = await route(opts)
    return response(status, body)
  }
  return { fetch, calls }
}

function env (doc, fetch, extra = {}) {
  const assigned = []
  const replaced = []
  const e = {
    document: doc,
    fetch,
    location: { search: '', pathname: '/account/mod/', assign: (u) => assigned.push(u) },
    history: { replaceState: (s, t, u) => replaced.push(u) },
    confirm: () => true,
    ...extra
  }
  e.assigned = assigned
  e.replaced = replaced
  return e
}

const ME = { email: 'mod@example.org', published: { seq: 3, at: '2026-10-20T10:00:00.000Z' }, open: 1, pending: 0 }

function signedIn (openReports, blocked = { published: { seq: 3, at: '2026-10-20T10:00:00.000Z' }, blocked: [], pending: [] }) {
  return {
    'GET /account/mod/api/me': () => [200, ME],
    'GET /account/mod/api/reports?estado=aberta': () => [200, { reports: openReports, truncated: false }],
    'GET /account/mod/api/reports?estado=decidida': () => [200, { reports: [], truncated: false }],
    'GET /account/mod/api/blocked': () => [200, blocked]
  }
}

function report (fields = {}) {
  return {
    id: 'r1abcdefghijklmnopqrst',
    at: '2026-10-21T12:00:00.000Z',
    kind: 'post',
    target: A,
    seq: 4,
    quote: 'oi',
    reason: 'spam',
    text: '',
    reporter: { member: B, username: 'ana' },
    reported: { member: A, username: '', linked: true },
    status: 'aberta',
    decidedBy: null,
    decidedAt: null,
    note: '',
    ...fields
  }
}

test('index.html: viewport meta, external assets only, no inline code, no form', async (t) => {
  const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8')
  t.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'))
  t.ok(html.includes('lang="pt-BR"'))
  t.ok(html.includes('<link rel="stylesheet" href="/account/mod/app.css">'))
  t.ok(html.includes('<script src="/account/mod/app.js" defer></script>'))
  t.ok(/<main id="app"><\/main>/.test(html), 'empty main')
  t.absent(html.includes('Entrar com Google'), 'the login button is rendered by the script')
  t.absent(/<script\b[^>]*>[^<]/i.test(html), 'no script body')
  t.is((html.match(/<script\b/gi) || []).length, 1)
  t.absent(/\son[a-z]+\s*=/i.test(html), 'no inline event handler')
  t.absent(/<form/i.test(html))
  t.absent(/style=/i.test(html))
  t.absent(/<style/i.test(html))
  t.absent(/https?:\/\//i.test(html), 'no external resource')
})

test('app.js and app.css: global line, no HTML sinks, no storage, no external resource', async (t) => {
  const src = fs.readFileSync(APP, 'utf8')
  t.is(src.split('\n')[0], '/* global document, fetch, location, history, confirm */')
  for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'localStorage', 'sessionStorage', 'http://', 'https://']) {
    t.absent(src.includes(bad), 'app.js has no ' + bad)
  }
  t.absent(Array.from(src).some(isRawInvisible), 'no raw control or bidi characters')
  const css = fs.readFileSync(path.join(DIR, 'app.css'), 'utf8')
  t.absent(/url\(|@import|https?:/i.test(css), 'no external resource in css')
  t.ok(/max-width:\s*32rem/.test(css))
  t.ok(/min-height:\s*44px/.test(css))
})

test('pure helpers', async (t) => {
  t.alike(panel.REASON_LABELS, { ...REASON_LABELS }, 'same labels as packages/core/lib/report.js')
  t.is(panel.reasonLabel('assedio'), 'assédio')
  t.is(panel.reasonLabel('__proto__'), 'motivo desconhecido')
  t.is(panel.formatDate('nope'), '')
  t.is(panel.formatDate(null), '')
  t.ok(panel.formatDate('2026-10-21T12:00:00.000Z').length > 0)
  t.is(panel.nextAction(401), 'login')
  t.is(panel.nextAction(200), 'ok')
  t.is(panel.nextAction(409), 'error')
  t.is(panel.shortKey(A), 'aaaaaaaa…')
  t.is(panel.who(A, 'ana'), '@ana')

  const s = panel.buildState({
    me: ME,
    open: { reports: [report(), { id: '../x' }], truncated: true },
    decided: { reports: [] },
    blocked: {
      published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
      blocked: [{ member: C, username: '', reportIds: [] }],
      pending: [
        { id: 'c1', op: 'unblock', member: C, username: '', by: 'x', at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: null },
        { id: 'c2', op: 'block', member: A, username: '', by: 'x', at: '2026-10-22T00:00:01.000Z', reportIds: [], claimedAt: '2026-10-22T01:00:00.000Z' }
      ]
    }
  })
  t.is(s.open.reports.length, 1, 'a row with an unusable id is dropped')
  t.is(s.open.truncated, true)
  t.is(s.published.seq, 3)
  t.is(s.net.get(C).blocked, false)
  t.is(s.net.get(A).blocked, true)
  t.is(s.net.get(A).changes[0].claimed, true)
  t.is(panel.buildState({ me: ME, blocked: { published: null, blocked: [], pending: [] } }).published.seq, 3, 'falls back to me.published')
  t.is(panel.buildState({ me: { email: 'x', published: null }, blocked: { published: null } }).published, null)

  // A report stripped of its deleted reporter (moderation-store forgetDeleted).
  const stripped = panel.buildState({ me: ME, decided: { reports: [report({ status: 'bloquear', text: '', reporter: { member: null, username: null }, decidedBy: ME.email, decidedAt: '2026-10-22T00:00:00.000Z' })] } })
  t.alike(stripped.decided.reports[0].reporter, { member: '', username: '' })
  t.is(panel.who('', ''), '?', 'shown as an unknown key')
})

test('a 401 renders the login button and the mapped ?erro notice', async (t) => {
  const doc = fakeDocument()
  const { fetch, calls } = fakeFetch({ 'GET /account/mod/api/me': () => [401, { error: 'nao-autorizado' }] })
  const e = env(doc, fetch)
  e.location.search = '?erro=nao-autorizado'
  await panel.createPanel(e).start()
  t.is(calls[0].opts.credentials, 'same-origin')
  t.is(calls[0].opts.cache, 'no-store')
  t.alike(e.replaced, ['/account/mod/'], 'the query is removed')
  const login = buttons(doc, 'Entrar com Google')
  t.is(login.length, 1)
  t.ok(doc.main.textContent.includes('Esta conta Google não está na lista de moderação.'))
  login[0].click()
  t.alike(e.assigned, ['/account/mod/login'])
})

test('?erro=sem-diario asks for the Google account linked to the diary', async (t) => {
  const doc = fakeDocument()
  const { fetch } = fakeFetch({ 'GET /account/mod/api/me': () => [401, { error: 'nao-autorizado' }] })
  const e = env(doc, fetch)
  e.location.search = '?erro=sem-diario'
  await panel.createPanel(e).start()
  t.is(panel.LOGIN_ERRORS['sem-diario'], 'Entre no painel com a conta Google vinculada ao seu diário.')
  t.ok(doc.main.textContent.includes('Entre no painel com a conta Google vinculada ao seu diário.'))
  t.is(buttons(doc, 'Entrar com Google').length, 1)
})

test('an unknown ?erro value is never echoed', async (t) => {
  const doc = fakeDocument()
  const { fetch } = fakeFetch({ 'GET /account/mod/api/me': () => [401, { error: 'nao-autorizado' }] })
  const e = env(doc, fetch)
  e.location.search = '?erro=qualquer-coisa'
  await panel.createPanel(e).start()
  t.absent(doc.main.textContent.includes('qualquer-coisa'))
  t.is(buttons(doc, 'Entrar com Google').length, 1)
})

test('a hostile quote renders as inert text and creates no element', async (t) => {
  const doc = fakeDocument()
  const quote = '<script>alert(1)</script><img src=x onerror=alert(1)> ' + RLO + 'olleh' + LRI + 'x' + PDI
  const text = '<b>' + RLO + 'gnorw'
  const { fetch } = fakeFetch(signedIn([report({ quote, text, reporter: { member: B, username: '<i>' } })]))
  await panel.createPanel(env(doc, fetch)).start()
  const tags = new Set(doc.created.map((n) => n.tagName))
  for (const bad of ['SCRIPT', 'IMG', 'B', 'I', 'IFRAME', 'STYLE', 'LINK']) t.absent(tags.has(bad), 'no ' + bad + ' element')
  const nodes = walk(doc.main)
  const q = nodes.find((n) => n._text === quote)
  t.ok(q, 'the quote is one textContent value, byte for byte')
  t.is(q.tagName, 'BLOCKQUOTE')
  t.is(q.className, 'untrusted')
  t.is(q.getAttribute('dir'), 'auto')
  t.is(q.children.length, 0)
  t.ok(nodes.find((n) => n._text === text && n.className === 'untrusted'), 'the comment too')
  t.ok(doc.main.textContent.includes('denunciada por: @<i>'), 'the username is text too')
  t.ok(doc.main.textContent.includes('Texto enviado por quem denunciou, não conferido.'))
  t.absent(doc.main.textContent.includes('O servidor não abre o diário'), 'the old claim is gone')
  t.ok(doc.main.textContent.includes('O bloqueio vale para a conta inteira, incluindo suas publicações.'))
  t.ok(doc.main.textContent.includes('mod@example.org'))
})

test('decide POSTs JSON with credentials after confirm, then refetches', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()])
  let decided = null
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = (opts) => {
    decided = opts
    return [200, { ok: true }]
  }
  const { fetch, calls } = fakeFetch(routes)
  const asked = []
  const e = env(doc, fetch, { confirm: (q) => { asked.push(q); return true } })
  const p = panel.createPanel(e)
  await p.start()
  const textarea = walk(doc.main).find((n) => n.tagName === 'TEXTAREA')
  t.is(textarea.getAttribute('maxlength'), '280')
  textarea.value = 'spam repetido'
  buttons(doc, 'Bloquear')[0].click()
  await p.settled()
  t.ok(decided, 'decide was called')
  t.is(decided.method, 'POST')
  t.is(decided.credentials, 'same-origin')
  t.is(decided.cache, 'no-store')
  t.is(decided.headers['Content-Type'], 'application/json')
  t.alike(JSON.parse(decided.body), { decision: 'bloquear', note: 'spam repetido' })
  t.is(asked.length, 1)
  t.ok(asked[0].includes('O bloqueio vale para a conta inteira'))
  t.ok(doc.main.textContent.includes('Decisão registrada. Ela vale quando a operação assinar e publicar.'))
  t.is(calls.filter((c) => c.url === '/account/mod/api/me').length, 2, 'the queue is refetched')
})

test('a private group report shows the reporter quote with its provenance, never the seeder label', async (t) => {
  const doc = fakeDocument()
  const W = 'a1'.repeat(32)
  const G = 'b2'.repeat(32)
  const routes = signedIn([report({ writer: W, group: G, quote: 'citação <i>x' })])
  routes['GET /account/mod/api/reports/r1abcdefghijklmnopqrst/grupo'] = () => [200, { confirmed: true, root: true, name: null, creator: B, texto: null, sealed: true, provenance: 'cifrada: citação do denunciante' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  const card = cardsOf(doc)[0]
  const labels = walk(card).filter((n) => n.className === 'label').map((n) => n.textContent)
  t.ok(labels.includes('cifrada: citação do denunciante'))
  t.absent(labels.includes(panel.TEXT.groupVerifiedText))
  t.is(buttons(doc, 'Bloquear conta').length, 1)
  t.absent(buttons(doc, 'Bloquear conta')[0].disabled)
  t.absent(buttons(doc, 'Bloquear grupo')[0].disabled)
})

test('a group message shows its label beside the unverified quote and offers both blocks', async (t) => {
  const doc = fakeDocument()
  const W = 'a1'.repeat(32)
  const G = 'b2'.repeat(32)
  const routes = signedIn([report({ writer: W, group: G, quote: 'mensagem' }), report({ id: 'r2abcdefghijklmnopqrst', writer: null, group: null })])
  routes['GET /account/mod/api/reports/r1abcdefghijklmnopqrst/grupo'] = () => [200, { confirmed: true, name: 'Horta <b>', creator: B, texto: 'mensagem <i>lida' }]
  const bodies = []
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = (opts) => {
    bodies.push(JSON.parse(opts.body))
    return [200, { ok: true }]
  }
  const { fetch } = fakeFetch(routes)
  const asked = []
  const p = panel.createPanel(env(doc, fetch, { confirm: (q) => { asked.push(q); return true } }))
  await p.start()
  const diaryCard = cardsOf(doc)[1]
  const labels = (card) => walk(card).filter((n) => n.className === 'label').map((n) => n.textContent)
  await p.settled()
  const card = cardsOf(doc)[0]
  t.alike(labels(card), ['mensagem de grupo', 'Grupo conferido no semeador', panel.TEXT.groupVerifiedText, 'Texto enviado por quem denunciou, não conferido.'])
  t.ok(walk(card).some((n) => n.className === 'untrusted' && n.textContent === 'mensagem <i>lida'), 'the verified message is peer text')
  const keyLines = walk(card).filter((n) => n.className === 'key').map((n) => n.textContent)
  t.alike(keyLines, ['chave do grupo: ' + G, 'chave de escrita do autor no grupo: ' + W, 'chave da conta denunciada: ' + A, 'criado pela conta: ' + B], 'full keys, each labelled with its kind')
  t.ok(card.textContent.includes('mensagem nº 4'))
  t.ok(walk(card).some((n) => n.className === 'untrusted' && n.textContent === 'Horta <b>'), 'the group name is peer text')
  t.absent(labels(diaryCard).includes('mensagem de grupo'), 'a diary report has no group label')
  t.is(buttons(doc, 'Bloquear').length, 1, 'the diary card keeps one Bloquear')
  t.is(buttons(doc, 'Bloquear conta').length, 1)
  t.is(buttons(doc, 'Bloquear grupo').length, 1)
  buttons(doc, 'Bloquear grupo')[0].click()
  await p.settled()
  t.alike(bodies[0], { decision: 'bloquear', note: '', block: 'grupo' })
  t.ok(asked[0].includes(panel.TEXT.groupBlockWarning))
  t.ok(asked[0].includes('grupo') && asked[0].includes(G), 'the confirm names the group and its full key')
  buttons(doc, 'Bloquear conta')[0].click()
  await p.settled()
  t.alike(bodies[1], { decision: 'bloquear', note: '', block: 'diario' })
  t.ok(asked[1].includes('O bloqueio vale para a conta inteira'))
})

test('a confirmed author without the group root header offers Bloquear conta only, with an explanation', async (t) => {
  const doc = fakeDocument()
  const W = 'a1'.repeat(32)
  const G = 'b2'.repeat(32)
  const routes = signedIn([report({ writer: W, group: G })])
  routes['GET /account/mod/api/reports/r1abcdefghijklmnopqrst/grupo'] = () => [200, { confirmed: true, root: false, name: null, creator: null, texto: 'lida' }]
  const bodies = []
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = (opts) => {
    bodies.push(JSON.parse(opts.body))
    return [200, { ok: true }]
  }
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch, { confirm: () => true }))
  await p.start()
  await p.settled()
  t.is(buttons(doc, 'Bloquear grupo').length, 0, 'no group block offered')
  t.ok(doc.main.textContent.includes(panel.TEXT.groupRootUnconfirmed))
  t.absent(buttons(doc, 'Bloquear conta')[0].disabled)
  t.absent(buttons(doc, 'Descartar')[0].disabled)
  buttons(doc, 'Bloquear conta')[0].click()
  await p.settled()
  t.alike(bodies, [{ decision: 'bloquear', note: '', block: 'diario' }])
})

test('an unconfirmed group disables both blocks with an explanation; Descartar stays', async (t) => {
  const doc = fakeDocument()
  const W = 'a1'.repeat(32)
  const G = 'b2'.repeat(32)
  const routes = signedIn([report({ writer: W, group: G })])
  routes['GET /account/mod/api/reports/r1abcdefghijklmnopqrst/grupo'] = () => [200, { confirmed: false, reason: 'ausente' }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.ok(buttons(doc, 'Bloquear conta')[0].disabled, 'disabled while the seeder is asked')
  await p.settled()
  t.ok(buttons(doc, 'Bloquear grupo')[0].disabled, 'disabled once refused')
  t.ok(buttons(doc, 'Bloquear conta')[0].disabled, 'the account block waits for the same confirmation')
  t.absent(buttons(doc, 'Descartar')[0].disabled)
  t.ok(doc.main.textContent.includes(panel.TEXT.groupUnconfirmed))
  t.ok(doc.main.textContent.includes('chave do grupo: ' + G))
  buttons(doc, 'Bloquear grupo')[0].click()
  buttons(doc, 'Bloquear conta')[0].click()
  await p.settled()
  t.absent(calls.some((c) => c.opts.method === 'POST'), 'nothing sent')
  t.is(calls.filter((c) => c.url.endsWith('/grupo')).length, 1, 'asked once')
})

test('a report without a group waits for /alvo before Bloquear, linked target or not', async (t) => {
  const doc = fakeDocument()
  const ids = ['r1abcdefghijklmnopqrst', 'r2abcdefghijklmnopqrst', 'r3abcdefghijklmnopqrst']
  const routes = signedIn([
    report({ id: ids[0], writer: null, group: null, reported: { member: A, username: '', linked: false } }),
    report({ id: ids[1], writer: null, group: null, reported: { member: C, username: '', linked: false } }),
    report({ id: ids[2], writer: null, group: null })
  ])
  routes['GET /account/mod/api/reports/' + ids[0] + '/alvo'] = () => [200, { confirmed: false, reason: 'ausente' }]
  routes['GET /account/mod/api/reports/' + ids[2] + '/alvo'] = () => [200, { confirmed: false, reason: 'ausente' }]
  let up = false
  routes['GET /account/mod/api/reports/' + ids[1] + '/alvo'] = () => up ? [200, { confirmed: true }] : [200, { confirmed: false, reason: 'timeout' }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.ok(cardsOf(doc)[0].textContent.includes(panel.TEXT.targetChecking))
  await p.settled()
  const bloquear = () => buttons(doc, 'Bloquear')
  t.ok(bloquear()[0].disabled, 'not a served diary')
  t.ok(cardsOf(doc)[0].textContent.includes(panel.TEXT.targetUnconfirmed))
  t.ok(bloquear()[1].disabled, 'a transient failure')
  t.ok(cardsOf(doc)[1].textContent.includes(panel.TEXT.groupRetry))
  t.ok(bloquear()[2].disabled, 'a linked account the seeder does not serve as a diary (a linked root key)')
  t.ok(cardsOf(doc)[2].textContent.includes(panel.TEXT.targetUnconfirmed))
  t.absent(buttons(doc, 'Descartar')[2].disabled)
  up = true
  await p.start()
  await p.settled()
  t.absent(bloquear()[1].disabled, 'confirmed on the next load')
  const asked = calls.filter((c) => c.url.endsWith('/alvo') || c.url.endsWith('/grupo')).map((c) => c.url.split('/')[5])
  t.alike(asked, [ids[0], ids[1], ids[2], ids[1]], 'the linked report is asked too; only the transient one again')
})

test('a /grupo confirmation without the message text keeps both blocks disabled', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report({ writer: 'a1'.repeat(32), group: 'b2'.repeat(32) })])
  routes['GET /account/mod/api/reports/r1abcdefghijklmnopqrst/grupo'] = () => [200, { confirmed: true, name: 'Horta', creator: null }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  t.ok(buttons(doc, 'Bloquear conta')[0].disabled)
  t.ok(buttons(doc, 'Bloquear grupo')[0].disabled)
  t.ok(doc.main.textContent.includes(panel.TEXT.groupUnconfirmed))
  t.absent(doc.main.textContent.includes(panel.TEXT.groupVerifiedText))
})

test('a transient /grupo reason is asked again on the next load; a definite one is not', async (t) => {
  const doc = fakeDocument()
  const ids = ['r1abcdefghijklmnopqrst', 'r2abcdefghijklmnopqrst']
  const routes = signedIn(ids.map((id) => report({ id, writer: 'a1'.repeat(32), group: 'b2'.repeat(32) })))
  routes['GET /account/mod/api/reports/' + ids[0] + '/grupo'] = () => [200, { confirmed: false, reason: 'recusado' }]
  routes['GET /account/mod/api/reports/' + ids[1] + '/grupo'] = () => [200, { confirmed: false, reason: 'nao-membro' }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  t.ok(cardsOf(doc)[0].textContent.includes(panel.TEXT.groupRetry), 'the transient case says it will try again')
  t.ok(cardsOf(doc)[1].textContent.includes(panel.TEXT.groupUnconfirmed))
  await p.start()
  await p.settled()
  const asked = calls.filter((c) => c.url.endsWith('/grupo')).map((c) => c.url.split('/')[5])
  t.alike(asked, [ids[0], ids[1], ids[0]], 'only the recusado one is asked again')
})

test('a refused group block is asked again on the next load; sem-mensagem says why', async (t) => {
  const doc = fakeDocument()
  const ids = ['r1abcdefghijklmnopqrst', 'r2abcdefghijklmnopqrst']
  const routes = signedIn(ids.map((id) => report({ id, writer: 'a1'.repeat(32), group: 'b2'.repeat(32) })))
  routes['GET /account/mod/api/reports/' + ids[0] + '/grupo'] = () => [200, { confirmed: true, name: null, creator: null, texto: 'lida' }]
  routes['GET /account/mod/api/reports/' + ids[1] + '/grupo'] = () => [200, { confirmed: false, reason: 'sem-mensagem' }]
  routes['POST /account/mod/api/reports/' + ids[0] + '/decide'] = () => [409, { error: 'grupo-nao-confirmado' }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  t.ok(doc.main.textContent.includes(panel.TEXT.groupNoMessage), 'the missing message is named')
  buttons(doc, 'Bloquear conta')[0].click()
  await p.settled()
  t.ok(buttons(doc, 'Bloquear conta')[0].disabled, 'unconfirmed after the 409')
  await p.start()
  await p.settled()
  const asked = calls.filter((c) => c.url.endsWith('/grupo')).map((c) => c.url.split('/')[5])
  t.alike(asked, [ids[0], ids[1], ids[0]], 'only the refused one is asked again')
})

test('group lookups run one at a time, and a failed one is asked again on the next load', async (t) => {
  const doc = fakeDocument()
  const G = 'b2'.repeat(32)
  const ids = ['r1abcdefghijklmnopqrst', 'r2abcdefghijklmnopqrst', 'r3abcdefghijklmnopqrst']
  const routes = signedIn(ids.map((id) => report({ id, writer: 'a1'.repeat(32), group: G })))
  let active = 0
  let most = 0
  for (const id of ids) {
    routes['GET /account/mod/api/reports/' + id + '/grupo'] = async () => {
      active++
      most = Math.max(most, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      return id === ids[2] ? [429, { error: 'pedido-invalido' }] : [200, { confirmed: true, name: null, creator: null, texto: 'lida' }]
    }
  }
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  t.is(most, 1, 'never two lookups at once')
  t.is(calls.filter((c) => c.url.endsWith('/grupo')).length, 3)
  t.is(buttons(doc, 'Bloquear conta').filter((b) => !b.disabled).length, 2, 'only the confirmed ones')
  await p.start()
  await p.settled()
  const asked = calls.filter((c) => c.url.endsWith('/grupo')).map((c) => c.url.split('/')[5])
  t.alike(asked.slice(3), [ids[2]], 'only the failed lookup is asked again')
})

test('blocked and pending tabs label each key as conta or grupo', async (t) => {
  const doc = fakeDocument()
  const G = 'b2'.repeat(32)
  const routes = signedIn([], {
    published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
    blocked: [{ member: A, username: 'bia', reportIds: [], kind: 'conta' }, { member: G, username: null, reportIds: [], kind: 'grupo' }],
    pending: [{ id: 'c1abcdefghijklmnopqrst', op: 'block', member: B, username: '', at: '2026-10-21T12:00:00.000Z', reportIds: [], claimedAt: null, byAi: false, kind: 'grupo' }]
  })
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Bloqueadas')[0].click()
  const heads = walk(doc.main).filter((n) => n.tagName === 'H2').map((n) => n.textContent)
  t.alike(heads, ['@bia · conta', panel.shortKey(G) + ' · grupo'])
  t.ok(doc.main.textContent.includes('chave do grupo: ' + G))
  buttons(doc, 'Pendentes')[0].click()
  t.alike(walk(doc.main).filter((n) => n.tagName === 'H2').map((n) => n.textContent), [panel.shortKey(B) + ' · grupo'])
})

test('a declined confirm sends nothing', async (t) => {
  const doc = fakeDocument()
  const { fetch, calls } = fakeFetch(signedIn([report()]))
  const p = panel.createPanel(env(doc, fetch, { confirm: () => false }))
  await p.start()
  const before = calls.length
  buttons(doc, 'Descartar')[0].click()
  await p.settled()
  t.is(calls.length, before)
})

test('a 401 on a later call returns to the login view', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()])
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = () => [401, { error: 'nao-autorizado' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.ok(p.state)
  buttons(doc, 'Descartar')[0].click()
  await p.settled()
  t.is(p.state, null, 'the state is cleared')
  t.is(buttons(doc, 'Entrar com Google').length, 1)
  t.absent(doc.main.textContent.includes('mod@example.org'), 'nothing of the old view is left')
  t.absent(doc.main.textContent.includes('oi'))
})

test('a pending block disables Bloquear; tabs show pending, blocked and history', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()], {
    published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
    blocked: [{ member: C, username: 'carla', reportIds: [] }],
    pending: [
      { id: 'c1', op: 'block', member: A, username: '', by: 'x', at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: '2026-10-22T01:00:00.000Z' }
    ]
  })
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, { reports: [report({ id: 'r2', status: 'descartar', decidedAt: '2026-10-22T00:00:00.000Z' })], truncated: false }]
  let cancelled = null
  routes['POST /account/mod/api/pending/c1/cancel'] = (opts) => { cancelled = opts; return [200, { change: null }] }
  let unblocked = null
  routes['POST /account/mod/api/unblock'] = (opts) => { unblocked = opts; return [200, { change: null }] }
  const { fetch } = fakeFetch(routes)
  const asked = []
  const p = panel.createPanel(env(doc, fetch, { confirm: (q) => { asked.push(q); return true } }))
  await p.start()
  t.ok(doc.main.textContent.includes('aguardando assinatura do operador'))
  t.is(buttons(doc, 'Bloquear')[0].disabled, true)

  buttons(doc, 'Pendentes')[0].click()
  t.ok(doc.main.textContent.includes('As decisões só valem depois que a associação rodar `varanda mod apply` e publicar a lista.'))
  t.ok(doc.main.textContent.includes('enviada para assinatura'))
  buttons(doc, 'cancelar')[0].click()
  await p.settled()
  t.ok(asked[0].includes('a operação vai desfazer esta decisão na próxima assinatura'))
  t.is(cancelled.method, 'POST')
  t.alike(JSON.parse(cancelled.body), {})

  buttons(doc, 'Bloqueadas')[0].click()
  t.ok(doc.main.textContent.includes('última lista confirmada pela operação: nº 3'))
  t.ok(doc.main.textContent.includes('@carla'))
  buttons(doc, 'Desbloquear')[0].click()
  await p.settled()
  t.alike(JSON.parse(unblocked.body), { member: C })

  buttons(doc, 'Histórico')[0].click()
  t.ok(doc.main.textContent.includes('descartada'))
})

test('no published list and an empty queue show their fixed messages', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([], { published: null, blocked: [], pending: [] })
  routes['GET /account/mod/api/me'] = () => [200, { ...ME, published: null }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.ok(doc.main.textContent.includes('Nenhuma denúncia aberta.'))
  buttons(doc, 'Bloqueadas')[0].click()
  t.ok(doc.main.textContent.includes('A lista publicada ainda não foi confirmada neste painel. A operação precisa rodar mod apply.'))
})

test('truncated queue and logout', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()])
  routes['GET /account/mod/api/reports?estado=aberta'] = () => [200, { reports: [report()], truncated: true }]
  let out = null
  routes['POST /account/mod/logout'] = (opts) => { out = opts; return [200, { ok: true }] }
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.ok(doc.main.textContent.includes('Há mais denúncias depois destas.'))
  buttons(doc, 'Sair')[0].click()
  await p.settled()
  t.is(out.method, 'POST')
  t.is(out.headers['Content-Type'], 'application/json')
  t.is(p.state, null)
  t.is(buttons(doc, 'Entrar com Google').length, 1)
})

test('pageshow from the back/forward cache refetches the queue', async (t) => {
  const doc = fakeDocument()
  const { fetch, calls } = fakeFetch(signedIn([report()]))
  let onShow = null
  const p = panel.createPanel(env(doc, fetch, { onPageShow: (fn) => { onShow = fn } }))
  await p.start()
  const before = calls.length
  onShow({ persisted: true })
  await p.settled()
  t.ok(calls.length > before)
})

function textareas (doc) {
  return walk(doc.main).filter((n) => n.tagName === 'TEXTAREA')
}

function typeInto (node, value) {
  node.value = value
  for (const fn of node.listeners.input || []) fn({ type: 'input' })
}

const R1 = 'r1abcdefghijklmnopqrst'
const R2 = 'r2abcdefghijklmnopqrst'

test('a failed decide keeps the typed note and the retry sends it', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report({ id: R1 }), report({ id: R2 })])
  const bodies = []
  let fail = true
  routes['POST /account/mod/api/reports/' + R1 + '/decide'] = (opts) => {
    bodies.push(JSON.parse(opts.body))
    return fail ? [409, { error: 'nao-encontrado' }] : [200, { report: null, change: null }]
  }
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  typeInto(textareas(doc)[0], 'nota um')
  typeInto(textareas(doc)[1], 'nota dois')
  buttons(doc, 'Descartar')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('não encontrada'), 'the failure is shown')
  t.is(textareas(doc)[0].value, 'nota um', 'the note survives the re-render')
  t.is(textareas(doc)[1].value, 'nota dois', 'the other draft survives too')
  fail = false
  buttons(doc, 'Descartar')[0].click()
  await p.settled()
  t.alike(bodies.map((b) => b.note), ['nota um', 'nota um'], 'the retry sent the note')
})

test('a successful decide clears only that report draft', async (t) => {
  const doc = fakeDocument()
  let open = [report({ id: R1 }), report({ id: R2 })]
  const routes = signedIn(open)
  routes['GET /account/mod/api/reports?estado=aberta'] = () => [200, { reports: open, truncated: false }]
  routes['POST /account/mod/api/reports/' + R1 + '/decide'] = () => {
    open = open.filter((r) => r.id !== R1)
    return [200, { report: null, change: null }]
  }
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  typeInto(textareas(doc)[0], 'nota um')
  typeInto(textareas(doc)[1], 'nota dois')
  buttons(doc, 'Descartar')[0].click()
  await p.settled()
  t.is(textareas(doc).length, 1)
  t.is(textareas(doc)[0].value, 'nota dois', 'the other report keeps its draft')
})

test('a draft is dropped when its report no longer appears, and does not return', async (t) => {
  const doc = fakeDocument()
  let open = [report({ id: R1 })]
  const routes = signedIn(open)
  routes['GET /account/mod/api/reports?estado=aberta'] = () => [200, { reports: open, truncated: false }]
  const { fetch } = fakeFetch(routes)
  let onShow = null
  const p = panel.createPanel(env(doc, fetch, { onPageShow: (fn) => { onShow = fn } }))
  await p.start()
  typeInto(textareas(doc)[0], 'velha')
  open = []
  onShow({ persisted: true })
  await p.settled()
  open = [report({ id: R1 })]
  onShow({ persisted: true })
  await p.settled()
  t.is(textareas(doc)[0].value, '', 'no stale draft comes back')
})

test('ja-revertido, expirado and defasado show fixed messages, never the token', async (t) => {
  for (const [token, msg] of [
    ['ja-revertido', 'Essa decisão já foi desfeita por outra mais recente.'],
    ['expirado', 'a sessão expirou, entre de novo'],
    ['defasado', 'a lista mudou, recarregue o painel e tente de novo'],
    ['qualquer-token', 'erro no servidor']
  ]) {
    const doc = fakeDocument()
    const routes = signedIn([], {
      published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
      blocked: [],
      pending: [{ id: 'c1', op: 'block', member: A, username: '', by: 'x', at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: null }]
    })
    routes['POST /account/mod/api/pending/c1/cancel'] = () => [409, { error: token }]
    const { fetch } = fakeFetch(routes)
    const p = panel.createPanel(env(doc, fetch))
    await p.start()
    buttons(doc, 'Pendentes')[0].click()
    buttons(doc, 'cancelar')[0].click()
    await p.settled()
    t.ok(doc.main.textContent.includes(msg), token)
    t.absent(doc.main.textContent.includes(token), 'token not echoed: ' + token)
  }
})

test('a pending row with claimedAt shows enviada para assinatura; without it, not', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([], {
    published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
    blocked: [],
    pending: [{ id: 'c1', op: 'block', member: A, username: '', by: 'x', at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: '2026-10-22T01:00:00.000Z' }]
  })
  const { fetch } = fakeFetch(routes)
  await panel.createPanel(env(doc, fetch)).start()
  buttons(doc, 'Pendentes')[0].click()
  t.ok(doc.main.textContent.includes('enviada para assinatura'))
  const doc2 = fakeDocument()
  const routes2 = signedIn([], {
    published: null,
    blocked: [],
    pending: [{ id: 'c1', op: 'block', member: A, username: '', by: 'x', at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: null }]
  })
  await panel.createPanel(env(doc2, fakeFetch(routes2).fetch)).start()
  buttons(doc2, 'Pendentes')[0].click()
  t.absent(doc2.main.textContent.includes('enviada para assinatura'))
})

// AI triage (report.ia, report.actor, report.publicacao, change.byAi).

function cardsOf (doc) {
  return walk(doc.main).filter((n) => n.className === 'card')
}

test('quote label no longer claims the server never opens the diary', async (t) => {
  t.is(panel.TEXT.quoteLabel, 'Texto enviado por quem denunciou, não conferido.')
  t.absent(fs.readFileSync(APP, 'utf8').includes('O servidor não abre o diário'))
})

test('pure AI helpers: comma decimal, closed reason map, fallback', async (t) => {
  t.is(panel.formatSimilarity(0.93), '0,93')
  t.is(panel.formatSimilarity(0.5), '0,50')
  t.is(panel.formatSimilarity(1.5), '')
  t.is(panel.formatSimilarity('0.9'), '')
  t.is(panel.formatSimilarity(NaN), '')
  t.is(panel.aiReasonLabel('humano-revisou'), 'esta conta tem uma mudança pendente ou uma pessoa já desfez um bloqueio dela')
  t.is(panel.aiReasonLabel('midia'), 'a publicação tem fotos ou vídeo, que a IA não vê')
  t.is(panel.TEXT.verifiedMedia, 'A publicação tem fotos ou vídeo; a IA não vê imagens nem vídeo.')
  t.is(panel.aiReasonLabel('__proto__'), 'sem precedente suficiente')
  t.is(panel.aiReasonLabel('nao-existe'), 'sem precedente suficiente')
  for (const tok of ['frio', 'sem-exemplo', 'margem', 'divergente', 'conta', 'ilegal', 'contexto', 'midia', 'citacao', 'enquete', 'recurso', 'truncado', 'curto', 'sem-vetor', 'teto-bloquear', 'teto-descartar', 'ja-bloqueado', 'sombra', 'erro', 'timeout', 'ausente', 'recusado', 'certificado', 'config', 'humano-revisou', 'ja-decidida', 'lotado', 'exato', 'motivo', 'modelo', 'falha-ia', 'editada', 'edicao-incerta']) {
    t.ok(Object.prototype.hasOwnProperty.call(panel.AI_REASONS, tok), 'label for ' + tok)
    t.not(panel.AI_REASONS[tok], tok, 'not the raw token: ' + tok)
  }
})

test('an AI suggestion renders one line with a comma decimal, never a percentage', async (t) => {
  const doc = fakeDocument()
  const ia = { sugestao: 'bloquear', semelhanca: 0.9312, vizinhos: 3, motivo: 'margem', modo: 'sombra' }
  const { fetch } = fakeFetch(signedIn([report({ ia, actor: null })]))
  await panel.createPanel(env(doc, fetch)).start()
  const lines = walk(doc.main).filter((n) => n.className === 'ai')
  t.is(lines.length, 1)
  t.is(lines[0].textContent, 'Sugestão da IA: bloquear (semelhança 0,93) · modo de observação: a IA só registra, não decide', 'sombra is said')
  t.absent(doc.main.textContent.includes('%'))
  t.absent(doc.main.textContent.includes('0.93'))
  t.is(buttons(doc, 'Bloquear').length, 1, 'block stays on the open card')
  t.is(buttons(doc, 'Descartar').length, 1)
})

test('an exact-match suggestion names its reason', async (t) => {
  const doc = fakeDocument()
  const ia = { sugestao: 'descartar', semelhanca: 1, vizinhos: 1, motivo: 'exato', modo: 'auto' }
  const { fetch } = fakeFetch(signedIn([report({ ia })]))
  await panel.createPanel(env(doc, fetch)).start()
  t.ok(doc.main.textContent.includes('Sugestão da IA: descartar (semelhança 1,00) · igual a um caso já decidido'))
})

test('an abstention shows its Portuguese label; an unknown token falls back and is not echoed', async (t) => {
  const doc = fakeDocument()
  const { fetch } = fakeFetch(signedIn([
    report({ id: R1, ia: { sugestao: null, semelhanca: null, vizinhos: 0, motivo: 'frio', modo: 'auto' } }),
    report({ id: R2, ia: { sugestao: 'apagar', semelhanca: 0.4, vizinhos: 0, motivo: 'xyz-token', modo: 'auto' } })
  ]))
  await panel.createPanel(env(doc, fetch)).start()
  const lines = walk(doc.main).filter((n) => n.className === 'ai').map((n) => n.textContent)
  t.alike(lines, [
    'A IA não sugeriu nada: ainda há poucas decisões para comparar',
    'A IA não sugeriu nada: sem precedente suficiente'
  ])
  t.absent(doc.main.textContent.includes('xyz-token'))
  t.absent(doc.main.textContent.includes('apagar'))
})

test('the verified post renders as text with its notes; a bad shape is ignored', async (t) => {
  const doc = fakeDocument()
  const texto = 'linha um\n<b>linha dois</b>'
  const { fetch } = fakeFetch(signedIn([
    report({ id: R1, publicacao: { texto, midia: true, citacao: true, enquete: true } }),
    report({ id: R2, publicacao: { texto: 'x'.repeat(1001), midia: false, citacao: false } })
  ]))
  await panel.createPanel(env(doc, fetch)).start()
  const [c1, c2] = cardsOf(doc)
  t.ok(c1.textContent.includes('Publicação lida no semeador'))
  const q = walk(c1).find((n) => n._text === texto)
  t.ok(q, 'the post is one textContent value')
  t.is(q.className, 'untrusted')
  t.is(q.children.length, 0)
  t.ok(c1.textContent.includes('A publicação tem fotos ou vídeo; a IA não vê imagens nem vídeo.'))
  t.ok(c1.textContent.includes('A publicação cita outra; confira no app.'))
  t.ok(c1.textContent.includes('A publicação é uma enquete ou um evento; confira no app.'))
  t.absent(doc.created.some((n) => n.tagName === 'B'))
  t.absent(c2.textContent.includes('Publicação lida no semeador'), 'over 1000 code points is ignored')

  for (const bad of [null, 'texto', [], { texto: 1, midia: false, citacao: false }, { texto: 'a', midia: 'sim', citacao: false }, { texto: 'a', midia: false, citacao: false, enquete: 'sim' }, { texto: 'a' }]) {
    const d = fakeDocument()
    await panel.createPanel(env(d, fakeFetch(signedIn([report({ publicacao: bad })])).fetch)).start()
    t.absent(d.main.textContent.includes('Publicação lida no semeador'), 'ignored: ' + JSON.stringify(bad))
  }

  const plain = fakeDocument()
  await panel.createPanel(env(plain, fakeFetch(signedIn([report({ publicacao: { texto: 'a', midia: false, citacao: false } })])).fetch)).start()
  t.ok(plain.main.textContent.includes('Publicação lida no semeador'), 'a server without the enquete flag still renders')
  t.absent(plain.main.textContent.includes('A publicação é uma enquete'), 'no flag, no note')
  t.absent(plain.main.textContent.includes('foi editada'), 'not edited, no note')
})

test('an edited post shows the text read and, below it, the text as first written', async (t) => {
  const doc = fakeDocument()
  const original = 'antes\n<i>da edição</i>'
  const { fetch } = fakeFetch(signedIn([report({ publicacao: { texto: 'depois', midia: false, citacao: false, enquete: false, editada: true, original } })]))
  await panel.createPanel(env(doc, fetch)).start()
  const [card] = cardsOf(doc)
  t.ok(card.textContent.includes('Publicação lida no semeador'))
  t.ok(walk(card).find((n) => n._text === 'depois' && n.className === 'untrusted'), 'the current text')
  t.ok(card.textContent.includes('A publicação foi editada. Texto original, como foi publicado:'))
  const q = walk(card).find((n) => n._text === original)
  t.ok(q, 'the original is one textContent value')
  t.is(q.className, 'untrusted')
  t.is(q.children.length, 0)
  t.absent(doc.created.some((n) => n.tagName === 'I'))

  for (const bad of [
    { texto: 'a', midia: false, citacao: false, editada: true },
    { texto: 'a', midia: false, citacao: false, original: 'b' },
    { texto: 'a', midia: false, citacao: false, editada: false, original: 'b' },
    { texto: 'a', midia: false, citacao: false, editada: 'sim', original: 'b' },
    { texto: 'a', midia: false, citacao: false, editada: true, original: 1 },
    { texto: 'a', midia: false, citacao: false, editada: true, original: 'x'.repeat(1001) }
  ]) {
    const d = fakeDocument()
    await panel.createPanel(env(d, fakeFetch(signedIn([report({ publicacao: bad })])).fetch)).start()
    t.absent(d.main.textContent.includes('Publicação lida no semeador'), 'ignored: ' + JSON.stringify(bad).slice(0, 80))
  }
  t.is(panel.aiReasonLabel('editada'), 'a publicação foi editada: uma pessoa decide')
  t.is(panel.aiReasonLabel('edicao-incerta'), 'a publicação foi editada e o texto atual não pôde ser conferido')
})

test('Histórico says pela IA or por uma pessoa, and never shows an e-mail', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, {
    reports: [
      report({ id: R1, status: 'bloquear', actor: 'ia', decidedBy: null, decidedAt: '2026-10-22T00:00:00.000Z', publicacao: { texto: 'lido', midia: false, citacao: false } }),
      report({ id: R2, status: 'descartar', actor: 'pessoa', decidedAt: '2026-10-22T00:00:00.000Z' }),
      report({ id: 'r3abcdefghijklmnopqrst', status: 'descartar', decidedAt: '2026-10-22T00:00:00.000Z' })
    ],
    truncated: false
  }]
  const { fetch } = fakeFetch(routes)
  await panel.createPanel(env(doc, fetch)).start()
  buttons(doc, 'Histórico')[0].click()
  const cards = cardsOf(doc)
  t.is(cards.length, 3)
  t.ok(cards[0].textContent.includes(' · pela IA'))
  t.ok(cards[0].textContent.includes('Publicação lida no semeador'))
  t.ok(cards[1].textContent.includes(' · por uma pessoa'))
  t.ok(cards[2].textContent.includes(' · por uma pessoa'), 'a missing actor on a decided report is a person')
  for (const c of cards) t.absent(c.textContent.includes('@'), 'no e-mail or handle in a history card')
  t.is(buttons(doc, 'Bloquear').length, 0, 'no decision buttons in history')
  t.is(buttons(doc, 'Descartar').length, 0)
})

test('Histórico: Reabrir only on an AI decision; confirm, POST, and the report is back in Abertas', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  let reopened = false
  const aiRow = report({ id: R1, status: 'descartar', actor: 'ia', decidedAt: '2026-10-22T00:00:00.000Z', note: 'IA: parecido' })
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, {
    reports: reopened
      ? [report({ id: R2, status: 'descartar', actor: 'pessoa', decidedAt: '2026-10-22T00:00:00.000Z' })]
      : [aiRow, report({ id: R2, status: 'descartar', actor: 'pessoa', decidedAt: '2026-10-22T00:00:00.000Z' })],
    truncated: false
  }]
  routes['GET /account/mod/api/reports?estado=aberta'] = () => [200, { reports: reopened ? [report({ id: R1 })] : [], truncated: false }]
  let posted = null
  routes['POST /account/mod/api/reports/' + R1 + '/reopen'] = (opts) => {
    posted = opts
    reopened = true
    return [200, { report: report({ id: R1 }) }]
  }
  const { fetch } = fakeFetch(routes)
  const asked = []
  const p = panel.createPanel(env(doc, fetch, { confirm: (q) => { asked.push(q); return true } }))
  await p.start()
  buttons(doc, 'Histórico')[0].click()
  const cards = cardsOf(doc)
  t.is(buttons(doc, 'Reabrir').length, 1, 'one button, on the AI row only')
  t.ok(cards[0].textContent.includes('Reabrir'))
  t.absent(cards[1].textContent.includes('Reabrir'), 'never on a decision a person took')
  buttons(doc, 'Reabrir')[0].click()
  await p.settled()
  t.alike(asked, [panel.TEXT.reopenQuestion])
  t.ok(asked[0].includes('o bloqueio continua até alguém usar Desbloquear'), 'says the block stays')
  t.ok(posted, 'reopen was called')
  t.is(posted.method, 'POST')
  t.is(posted.credentials, 'same-origin')
  t.alike(JSON.parse(posted.body), {})
  t.ok(doc.main.textContent.includes(panel.TEXT.reopened))
  t.is(buttons(doc, 'Reabrir').length, 0, 'gone from Histórico')
  buttons(doc, 'Abertas')[0].click()
  t.is(cardsOf(doc).length, 1, 'the report is in Abertas')
})

test('Histórico: a report kept without its deleted reporter says "conta excluída" and offers no Reabrir', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  // As moderation-store forgetDeleted leaves them: a block still standing
  // keeps its quote; a dismissed record has none.
  const gone = { member: null, username: null }
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, {
    reports: [
      report({ id: R1, status: 'bloquear', actor: 'ia', text: '', reporter: gone, decidedBy: 'ia', decidedAt: '2026-10-22T00:00:00.000Z' }),
      report({ id: 'r2abcdefghijklmnopqrst', status: 'descartar', actor: 'ia', text: '', quote: '', reporter: gone, decidedBy: 'ia', decidedAt: '2026-10-22T00:00:00.000Z' })
    ],
    truncated: false
  }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Histórico')[0].click()
  t.is(doc.main.textContent.split('denunciada por: conta excluída').length - 1, 2, 'one line per card')
  t.absent(doc.main.textContent.includes('denunciada por: ?'))
  t.is(buttons(doc, 'Reabrir').length, 0, 'the store would refuse it')
})

test('Histórico: a declined Reabrir sends nothing; a refusal shows a fixed line, never the token', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, {
    reports: [report({ id: R1, status: 'bloquear', actor: 'ia', decidedAt: '2026-10-22T00:00:00.000Z' })],
    truncated: false
  }]
  let posts = 0
  routes['POST /account/mod/api/reports/' + R1 + '/reopen'] = () => { posts++; return [403, { error: 'sem-permissao' }] }
  const { fetch } = fakeFetch(routes)
  let answer = false
  const p = panel.createPanel(env(doc, fetch, { confirm: () => answer }))
  await p.start()
  buttons(doc, 'Histórico')[0].click()
  buttons(doc, 'Reabrir')[0].click()
  await p.settled()
  t.is(posts, 0, 'declined: nothing sent')
  answer = true
  buttons(doc, 'Reabrir')[0].click()
  await p.settled()
  t.is(posts, 1)
  t.ok(doc.main.textContent.includes('Só uma decisão da IA pode ser reaberta.'))
  t.absent(doc.main.textContent.includes('sem-permissao'))
})

test('Reabrir texts are pt-BR without an em dash; reaberto has its own AI label', async (t) => {
  const texts = [panel.TEXT.reopen, panel.TEXT.reopenQuestion, panel.TEXT.reopened, panel.AI_REASONS.reaberto]
  for (const s of texts) {
    t.is(typeof s, 'string')
    t.absent(s.includes(String.fromCodePoint(0x2014)), 'no em dash: ' + s)
  }
  t.is(panel.TEXT.reopen, 'Reabrir')
  t.is(panel.aiReasonLabel('reaberto'), panel.AI_REASONS.reaberto)
})

test('Histórico: mostrar mais appends the next page without reading the other lists again', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  const row = (id) => report({ id, status: 'descartar', decidedAt: '2026-10-22T00:00:00.000Z' })
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, { reports: [row('d1abcdefghijklmnopqrst'), row('d2abcdefghijklmnopqrst')], truncated: true }]
  routes['GET /account/mod/api/reports?estado=decidida&antes=d2abcdefghijklmnopqrst'] = () => [200, { reports: [row('d2abcdefghijklmnopqrst'), row('d3abcdefghijklmnopqrst')], truncated: false }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Histórico')[0].click()
  t.is(cardsOf(doc).length, 2)
  t.ok(doc.main.textContent.includes('Há mais decisões antes destas.'))
  const before = calls.length
  buttons(doc, 'mostrar mais')[0].click()
  await p.settled()
  t.is(cardsOf(doc).length, 3, 'a repeated row is not shown twice')
  t.absent(doc.main.textContent.includes('Há mais decisões antes destas.'))
  t.is(buttons(doc, 'mostrar mais').length, 0, 'no button on the last page')
  t.alike(calls.slice(before).map((c) => c.url), ['/account/mod/api/reports?estado=decidida&antes=d2abcdefghijklmnopqrst'])
})

test('Histórico: a failed mostrar mais keeps the rows and shows the error', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, { reports: [report({ id: 'd1abcdefghijklmnopqrst', status: 'descartar', decidedAt: '2026-10-22T00:00:00.000Z' })], truncated: true }]
  routes['GET /account/mod/api/reports?estado=decidida&antes=d1abcdefghijklmnopqrst'] = () => [400, { error: 'pedido-invalido' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Histórico')[0].click()
  buttons(doc, 'mostrar mais')[0].click()
  await p.settled()
  t.is(cardsOf(doc).length, 1)
  t.ok(doc.main.textContent.includes('pedido inválido'))
  t.is(buttons(doc, 'mostrar mais')[0].disabled, false, 'it can be tried again')
})

test('Histórico: avisa quando há decisões além do limite do painel', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, {
    reports: [report({ id: 'd1abcdefghijklmnopqrst', status: 'descartar', decidedAt: '2026-10-22T00:00:00.000Z' })],
    truncated: false,
    alemDoLimite: true
  }]
  const { fetch } = fakeFetch(routes)
  await panel.createPanel(env(doc, fetch)).start()
  buttons(doc, 'Histórico')[0].click()
  t.ok(doc.main.textContent.includes('Há decisões mais antigas que o painel não mostra.'))
  t.is(buttons(doc, 'mostrar mais').length, 0, 'there is no page to ask for')
})

test('Pendentes marks a change requested by the AI; cancel still undoes it', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([], {
    published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
    blocked: [],
    pending: [
      { id: 'c1', op: 'block', member: A, username: '', by: null, byAi: true, at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: null },
      { id: 'c2', op: 'block', member: C, username: '', by: 'x', at: '2026-10-22T00:00:00.000Z', reportIds: [], claimedAt: null }
    ]
  })
  let cancelled = false
  routes['POST /account/mod/api/pending/c1/cancel'] = () => { cancelled = true; return [200, { change: null }] }
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Pendentes')[0].click()
  const [ca, cc] = cardsOf(doc)
  t.ok(ca.textContent.includes('pedido pela IA'))
  t.absent(cc.textContent.includes('pedido pela IA'), 'missing byAi is false')
  buttons(doc, 'cancelar')[0].click()
  await p.settled()
  t.ok(cancelled)
})

test('old fixtures without the AI fields render unchanged', async (t) => {
  const doc = fakeDocument()
  const { fetch } = fakeFetch(signedIn([report()]))
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.is(walk(doc.main).filter((n) => n.className === 'ai' || n.className === 'verified').length, 0)
  t.absent(doc.main.textContent.includes('IA'))
  t.absent(doc.main.textContent.includes('semeador'))
  t.is(p.state.open.reports[0].actor, null, 'an open report has no actor')
  t.is(p.state.open.reports[0].ai, null)
  t.is(p.state.open.reports[0].verified, null)
})

// Hidden posts (#225): "Ocultar publicação" on a diary post report. The
// pending rows come from api/blocked `hides`, never from the block net.
const HIDE_Q = 'Ocultar esta publicação para todos? A conta continua ativa e as outras publicações dela continuam visíveis. Só vale quando a operação assinar e publicar a lista.'
const HIDE_ERR = 'o semeador não confirmou agora que isto é uma publicação: nada foi ocultado'
const HAT = '2026-10-22T03:00:00.000Z'
const HCLAIM = '2026-10-22T04:00:00.000Z'
const R3 = 'r3abcdefghijklmnopqrst'
const R4 = 'r4abcdefghijklmnopqrst'
const R5 = 'r5abcdefghijklmnopqrst'
const R6 = 'r6abcdefghijklmnopqrst'
const H1 = 'h1abcdefghijklmnopqrst'
const H2 = 'h2abcdefghijklmnopqrst'

function buttonLabels (node) {
  return walk(node).filter((n) => n.tagName === 'BUTTON').map((n) => n.textContent)
}

function hideChange (fields = {}) {
  return {
    id: H1,
    op: 'hide',
    member: A,
    seq: 4,
    username: 'ana',
    at: HAT,
    reportIds: [],
    claimedAt: null,
    ...fields
  }
}

function blockedBody ({ hides, pending = [], blocked = [] } = {}) {
  const body = {
    published: { seq: 3, at: '2026-10-20T10:00:00.000Z' },
    blocked,
    pending
  }
  if (hides !== undefined) body.hides = hides
  return body
}

test('buildState reads hides apart from net and skips a bad row', async (t) => {
  const s = panel.buildState({
    me: ME,
    blocked: blockedBody({
      hides: [
        hideChange({ username: 'ana', claimedAt: HCLAIM }),
        hideChange({ id: 'bad id' }),
        hideChange({ id: 'hblockabcdefghijklm', op: 'block', member: C }),
        hideChange({ id: 'hbadkeyabcdefghijkl', member: 'not-a-key' }),
        hideChange({ id: 'hbadseqabcdefghijkl', seq: '4' }),
        hideChange({ id: 'hfloatabcdefghijklm', op: 'unhide', seq: 4.5 }),
        null,
        hideChange({ id: H2, op: 'unhide', seq: 9, username: null, at: 1, claimedAt: '' })
      ]
    })
  })
  t.alike(s.hides, [
    { id: H1, op: 'hide', member: A, seq: 4, username: 'ana', at: HAT, claimed: true },
    { id: H2, op: 'unhide', member: A, seq: 9, username: '', at: '', claimed: false }
  ])
  t.alike(s.pending, [])
  t.is(s.net.size, 0, 'a hide is not a block change')
  t.alike(panel.buildState({ me: ME, blocked: blockedBody() }).hides, [])
  t.alike(panel.buildState({ me: ME, blocked: blockedBody({ hides: null }) }).hides, [])
  t.alike(panel.buildState({ me: ME }).hides, [])
})

test('Ocultar publicação is only on a diary post, between Bloquear and Descartar', async (t) => {
  const doc = fakeDocument()
  const W = 'a1'.repeat(32)
  const G = 'b2'.repeat(32)
  const routes = signedIn([
    report({ id: R1, kind: 'post', seq: 4 }),
    report({ id: R2, writer: W, group: G, seq: 4 }),
    report({ id: R3, kind: 'listing', seq: 4 }),
    report({ id: R4, kind: 'account', seq: 2 }),
    report({ id: R5, kind: 'dm', seq: 9, quote: 'secreto' }),
    report({ id: R6, kind: 'post', seq: null })
  ])
  routes['GET /account/mod/api/reports/' + R2 + '/grupo'] = () => [200, { confirmed: true, name: null, creator: null, texto: 'lida' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  const cards = cardsOf(doc)
  t.alike(buttonLabels(cards[0]), ['Bloquear', 'Ocultar publicação', 'Descartar'])
  t.absent(buttonLabels(cards[1]).includes('Ocultar publicação'), 'not on a group message')
  t.ok(buttonLabels(cards[1]).includes('Bloquear conta'))
  t.ok(buttonLabels(cards[1]).includes('Bloquear grupo'))
  t.absent(buttonLabels(cards[2]).includes('Ocultar publicação'), 'not on a listing')
  t.absent(buttonLabels(cards[3]).includes('Ocultar publicação'), 'not on an account')
  t.absent(buttonLabels(cards[4]).includes('Ocultar publicação'), 'not on a private message')
  t.absent(buttonLabels(cards[5]).includes('Ocultar publicação'), 'a post report needs a seq')
  t.is(buttons(doc, 'Ocultar publicação').length, 1)
  t.is(buttons(doc, 'Desocultar').length, 0)
  const src = fs.readFileSync(APP, 'utf8')
  t.absent(src.includes('Desocultar'), 'no unhide control')
  t.absent(/decision:\s*'desocultar'/.test(src))
})

test('Ocultar publicação confirms, then POSTs ocultar and no block key', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report({ id: R1 })])
  let posted = null
  routes['POST /account/mod/api/reports/' + R1 + '/decide'] = (opts) => {
    posted = opts
    return [200, { ok: true }]
  }
  const { fetch, calls } = fakeFetch(routes)
  const asked = []
  let allow = false
  const p = panel.createPanel(env(doc, fetch, { confirm: (q) => { asked.push(q); return allow } }))
  await p.start()
  await p.settled()
  t.is(panel.TEXT.hideQuestion, HIDE_Q)
  buttons(doc, 'Ocultar publicação')[0].click()
  await p.settled()
  t.alike(asked, [HIDE_Q])
  t.is(posted, null, 'a declined confirm sends nothing')
  t.absent(calls.some((c) => c.opts.method === 'POST'))
  allow = true
  walk(doc.main).find((n) => n.tagName === 'TEXTAREA').value = 'não cabe'
  buttons(doc, 'Ocultar publicação')[0].click()
  await p.settled()
  t.ok(posted, 'decide was called')
  t.is(posted.method, 'POST')
  t.is(posted.credentials, 'same-origin')
  t.alike(JSON.parse(posted.body), { decision: 'ocultar', note: 'não cabe' })
  t.absent(Object.prototype.hasOwnProperty.call(JSON.parse(posted.body), 'block'))
  t.ok(doc.main.textContent.includes(panel.TEXT.decided))
  t.absent(doc.main.textContent.includes(panel.TEXT.discarded))
  t.alike(asked, [HIDE_Q, HIDE_Q])
})

test('a 409 publicacao-nao-confirmada shows the fixed line and never the token', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report({ id: R1 })])
  routes['GET /account/mod/api/reports/' + R1 + '/alvo'] = () => [200, { confirmed: false, reason: 'ausente' }]
  routes['POST /account/mod/api/reports/' + R1 + '/decide'] = () => [409, { error: 'publicacao-nao-confirmada' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.absent(buttons(doc, 'Ocultar publicação')[0].disabled, 'it does not wait on the diary check')
  await p.settled()
  t.ok(buttons(doc, 'Bloquear')[0].disabled, 'Bloquear still waits')
  t.absent(buttons(doc, 'Ocultar publicação')[0].disabled, 'Ocultar does not depend on targetOk')
  walk(doc.main).find((n) => n.tagName === 'TEXTAREA').value = 'nota'
  buttons(doc, 'Ocultar publicação')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes(HIDE_ERR))
  t.absent(doc.main.textContent.includes('publicacao-nao-confirmada'))
  t.absent(doc.main.textContent.includes(panel.TEXT.decided), 'nothing was hidden')
  t.absent(buttons(doc, 'Ocultar publicação')[0].disabled)
  t.is(walk(doc.main).find((n) => n.tagName === 'TEXTAREA').value, 'nota', 'the note stays for a retry')
})

test('Pendentes lists a hide with the claimed mark and cancel, with no block change', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([], blockedBody({
    hides: [
      hideChange({ username: '<i>ana', claimedAt: HCLAIM, reportIds: ['<script>alert(1)</script>'] }),
      hideChange({ id: H2, op: 'unhide', seq: 8, username: '', claimedAt: null }),
      hideChange({ id: 'bad id' }),
      hideChange({ id: 'hbadopabcdefghijklm', op: 'drop' })
    ]
  }))
  const urls = {}
  for (const id of [H1, H2]) {
    const url = '/account/mod/api/pending/' + encodeURIComponent(id) + '/cancel'
    urls[id] = url
    routes['POST ' + url] = (opts) => { urls.posted = opts; urls.hit = url; return [200, { change: null }] }
  }
  const { fetch, calls } = fakeFetch(routes)
  const asked = []
  const p = panel.createPanel(env(doc, fetch, { confirm: (q) => { asked.push(q); return true } }))
  await p.start()
  await p.settled()
  t.is(p.state.net.size, 0)
  t.is(p.state.pending.length, 0)
  t.is(p.state.hides.length, 2)
  buttons(doc, 'Pendentes')[0].click()
  t.ok(doc.main.textContent.includes(panel.TEXT.pendingBanner))
  t.absent(doc.main.textContent.includes(panel.TEXT.noPending))
  t.absent(doc.main.textContent.includes('efeito:'), 'not a block card')
  t.absent(doc.main.textContent.includes('<script>'))
  t.absent(doc.created.some((n) => n.tagName === 'SCRIPT' || n.tagName === 'I'))
  const cards = cardsOf(doc)
  t.is(cards.length, 2)
  const claimed = cards[0]
  t.is(walk(claimed).find((n) => n.tagName === 'H2').textContent, '@<i>ana')
  t.ok(claimed.textContent.includes('publicação nº 4'))
  const when = panel.formatDate(HAT)
  t.ok(when.length > 0, 'the pending line shows the date')
  const line = walk(claimed).find((n) => typeof n._text === 'string' && n._text.startsWith('ocultar publicação'))
  t.ok(line)
  t.is(line.children.length, 0, 'the line is one text node')
  t.is(line._text, 'ocultar publicação · ' + when)
  t.ok(claimed.textContent.includes(panel.TEXT.claimed))
  t.absent(cards[1].textContent.includes(panel.TEXT.claimed))
  t.ok(cards[1].textContent.includes('desocultar publicação'))
  t.ok(cards[1].textContent.includes('publicação nº 8'))
  t.is(walk(cards[1]).find((n) => n.tagName === 'H2').textContent, panel.shortKey(A))
  t.is(buttons(doc, 'Desocultar').length, 0)
  walk(claimed).find((n) => n.tagName === 'BUTTON' && n.textContent === 'cancelar').click()
  await p.settled()
  t.is(asked[0], 'Cancelar? ' + panel.TEXT.cancelClaimed + '.')
  t.is(urls.hit, urls[H1])
  t.ok(calls.some((c) => c.url === urls[H1] && c.opts.method === 'POST'))
  t.alike(JSON.parse(urls.posted.body), {})
  t.ok(doc.main.textContent.includes('Cancelamento registrado: ' + panel.TEXT.cancelClaimed + '.'))
  const again = cardsOf(doc)
  walk(again[1]).find((n) => n.tagName === 'BUTTON' && n.textContent === 'cancelar').click()
  await p.settled()
  t.is(asked[1], 'Cancelar esta mudança?')
  t.is(urls.hit, urls[H2])
  t.ok(doc.main.textContent.includes('Mudança cancelada.'))
})

test('a pending hide disables Ocultar on every open report of that post', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([
    report({ id: R1, seq: 4 }),
    report({ id: R2, seq: 4 }),
    report({ id: R3, seq: 8 }),
    report({ id: R4, seq: 4, reported: { member: C, username: 'carla', linked: true } }),
    report({ id: R5, seq: 4, reported: { member: B, username: '', linked: true } })
  ], blockedBody({
    hides: [
      hideChange({ id: 'h8aabcdefghijklmnop', op: 'hide', seq: 8 }),
      hideChange({ id: 'h8babcdefghijklmnop', op: 'unhide', seq: 8 }),
      hideChange({ claimedAt: HCLAIM, reportIds: [R1] }),
      hideChange({ id: 'hbabcdefghijklmnopq', member: B, username: '' })
    ]
  }))
  let posts = 0
  routes['POST /account/mod/api/reports/' + R2 + '/decide'] = () => { posts++; return [200, { ok: true }] }
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  const ocultar = (card) => walk(card).find((n) => n.tagName === 'BUTTON' && n.textContent === 'Ocultar publicação')
  const cards = cardsOf(doc)
  t.ok(ocultar(cards[0]).disabled, 'the reported post')
  t.ok(ocultar(cards[1]).disabled, 'another open report of the same post')
  t.absent(ocultar(cards[2]).disabled, 'the last row for this seq is unhide')
  t.absent(ocultar(cards[3]).disabled, 'same seq, other member')
  t.ok(ocultar(cards[4]).disabled, 'this member has a pending hide')
  t.is(buttons(doc, 'Bloquear').filter((b) => b.disabled).length, 0, 'a hide does not disable Bloquear')
  const before = calls.length
  ocultar(cards[1]).click()
  await p.settled()
  t.is(posts, 0)
  t.is(calls.length, before)
})

test('lotado on a hide names the pending queue; on a block it still names the blocklist', async (t) => {
  const BLOCK_FULL = 'a lista de bloqueio está cheia'
  const QUEUE_FULL = 'a fila de mudanças pendentes está cheia; avise a operação'
  const doc = fakeDocument()
  const routes = signedIn([report({ id: R1 })], blockedBody({
    pending: [{ id: 'c1', op: 'block', member: C, username: '', by: 'x', at: HAT, reportIds: [], claimedAt: null }],
    // Another post, so the pending hide does not disable Ocultar on R1.
    hides: [hideChange({ seq: 9 })]
  }))
  routes['POST /account/mod/api/reports/' + R1 + '/decide'] = () => [409, { error: 'lotado' }]
  routes['POST /account/mod/api/pending/c1/cancel'] = () => [409, { error: 'lotado' }]
  routes['POST /account/mod/api/pending/' + H1 + '/cancel'] = () => [409, { error: 'lotado' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()

  buttons(doc, 'Ocultar publicação')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes(QUEUE_FULL), 'hide decide: neutral text')
  t.absent(doc.main.textContent.includes(BLOCK_FULL))

  buttons(doc, 'Bloquear')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes(BLOCK_FULL), 'block decide: blocklist text')
  t.absent(doc.main.textContent.includes(QUEUE_FULL))

  buttons(doc, 'Pendentes')[0].click()
  const hideCard = cardsOf(doc).find((c) => c.textContent.includes('ocultar publicação'))
  walk(hideCard).find((n) => n.tagName === 'BUTTON' && n.textContent === 'cancelar').click()
  await p.settled()
  t.ok(doc.main.textContent.includes(QUEUE_FULL), 'hide cancel: neutral text')
  t.absent(doc.main.textContent.includes(BLOCK_FULL))

  const blockCard = cardsOf(doc).find((c) => c.textContent.includes('efeito:'))
  walk(blockCard).find((n) => n.tagName === 'BUTTON' && n.textContent === 'cancelar').click()
  await p.settled()
  t.ok(doc.main.textContent.includes(BLOCK_FULL), 'block cancel: blocklist text')
  t.absent(doc.main.textContent.includes(QUEUE_FULL))
})

test('Histórico shows ocultar as its own heading', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, {
    reports: [
      report({ id: R1, status: 'ocultar', actor: 'pessoa', decidedAt: HAT, note: 'fora' }),
      report({ id: R2, status: 'sumiu', actor: 'pessoa', decidedAt: HAT })
    ],
    truncated: false
  }]
  const { fetch } = fakeFetch(routes)
  await panel.createPanel(env(doc, fetch)).start()
  buttons(doc, 'Histórico')[0].click()
  const heads = cardsOf(doc).map((c) => walk(c).find((n) => n.tagName === 'H2').textContent)
  t.alike(heads, ['ocultar', '?'])
  t.is(buttons(doc, 'Ocultar publicação').length, 0)
  t.is(buttons(doc, 'Desocultar').length, 0)
})

test('a fixture without hides renders the pending list as before', async (t) => {
  const doc = fakeDocument()
  const pending = [{ id: 'c1', op: 'block', member: A, username: '', at: HAT, reportIds: [], claimedAt: HCLAIM }]
  const routes = signedIn([report({ id: R1 })], blockedBody({ pending }))
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  await p.settled()
  t.alike(p.state.hides, [])
  t.is(p.state.net.get(A).blocked, true)
  t.ok(buttons(doc, 'Bloquear')[0].disabled, 'the pending block still disables Bloquear')
  t.absent(buttons(doc, 'Ocultar publicação')[0].disabled, 'no hide row, so Ocultar stays')
  buttons(doc, 'Pendentes')[0].click()
  t.ok(doc.main.textContent.includes(panel.TEXT.claimed))
  t.ok(doc.main.textContent.includes('efeito: fica bloqueada'))
  t.absent(doc.main.textContent.includes('ocultar publicação'))
  t.absent(doc.main.textContent.includes('desocultar'))
  t.absent(doc.main.textContent.includes(panel.TEXT.noPending))
  t.is(cardsOf(doc).length, 1)
  t.is(walk(doc.main).find((n) => n.tagName === 'H2').textContent, panel.shortKey(A) + ' · conta')

  const empty = fakeDocument()
  await panel.createPanel(env(empty, fakeFetch(signedIn([], blockedBody())).fetch)).start()
  buttons(empty, 'Pendentes')[0].click()
  t.ok(empty.main.textContent.includes(panel.TEXT.noPending))
  t.absent(empty.main.textContent.includes('ocultar publicação'))
})

test('Ocultar publicação is disabled while the decide POST is in flight', async (t) => {
  const doc = fakeDocument()
  const url = '/account/mod/api/reports/' + R1 + '/decide'
  const routes = signedIn([report({ id: R1 })])
  routes['POST ' + url] = () => [200, { ok: true }]
  const f = heldFetch(routes, [url])
  const p = panel.createPanel(env(doc, f.fetch))
  await p.start()
  await p.settled()
  buttons(doc, 'Ocultar publicação')[0].click()
  t.ok(buttons(doc, 'Ocultar publicação')[0].disabled)
  f.release(url)
  await p.settled()
  t.absent(buttons(doc, 'Ocultar publicação')[0].disabled)
  t.ok(doc.main.textContent.includes(panel.TEXT.decided))
})

test('an AI suggestion of ocultar is not echoed and sends nothing', async (t) => {
  const doc = fakeDocument()
  const ia = { sugestao: 'ocultar', semelhanca: 0.99, motivo: 'exato', modo: 'auto' }
  const { fetch, calls } = fakeFetch(signedIn([report({ id: R1, ia })]))
  await panel.createPanel(env(doc, fetch)).start()
  t.ok(doc.main.textContent.includes('A IA não sugeriu nada'))
  t.absent(doc.main.textContent.includes('ocultar'), 'the token is not a suggestion')
  t.is(buttons(doc, 'Ocultar publicação').length, 1, 'only a person can hide')
  t.absent(calls.some((c) => c.opts.method === 'POST'))
})

test('hide texts are pt-BR without an em dash', async (t) => {
  const src = fs.readFileSync(APP, 'utf8')
  for (const s of [panel.TEXT.hideQuestion, HIDE_ERR, 'Ocultar publicação', 'ocultar publicação', 'desocultar publicação']) {
    t.absent(s.includes(String.fromCodePoint(0x2014)), 'no em dash: ' + s)
    t.ok(src.includes(s), 'the panel source has the line')
  }
})

// --- Estatísticas (api/stats, stats admins only) ---

const STATS_URL = '/account/mod/api/stats'

function statsBody (fields = {}) {
  return {
    at: '2026-10-27T12:00:00.000Z',
    members: { total: 1234567, max: 2000000 },
    seeder: {
      at: '2026-10-27T11:59:00.000Z',
      uptimeSeconds: 3600,
      admitted: 900,
      activeDay: 12,
      activeWeek: null,
      blocks: 10,
      bytes: 1024,
      mediaBytes: 512,
      topicPosts: 77,
      connections: 5,
      external: 1
    },
    signups: {
      weeks: [{ start: '2026-10-19', count: 4 }, { start: '2026-10-26', count: null }],
      months: [{ month: '2026-09', count: 3, total: 10 }, { month: '2026-10', count: 8, total: 18 }]
    },
    history: [
      { day: '2026-10-25', members: 16, admitted: 800, activeDay: 3, activeWeek: 9, blocks: 1, bytes: 1, mediaBytes: 1, topicPosts: 1, connections: 1, external: 0 },
      { day: '2026-10-26', members: 18, admitted: 850, activeDay: null, activeWeek: 11, blocks: 1, bytes: 1, mediaBytes: 1, topicPosts: 1, connections: 1, external: 0 }
    ],
    ...fields
  }
}

function statsRoutes (body = statsBody(), status = 200) {
  const routes = signedIn([report()])
  routes['GET /account/mod/api/me'] = () => [200, { ...ME, stats: true }]
  routes['GET ' + STATS_URL] = () => [status, body]
  return routes
}

function statsCalls (calls) {
  return calls.filter((c) => c.url === STATS_URL).length
}

test('stats: no tab and no api/stats call without me.stats', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()])
  routes['GET /account/mod/api/me'] = () => [200, { ...ME, stats: 'true' }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.is(p.state.stats, false, 'only a boolean true counts')
  t.is(buttons(doc, 'Estatísticas').length, 0)
  t.is(statsCalls(calls), 0)
  t.is(calls.filter((c) => !c.url.endsWith('/alvo')).length, 6, 'load() is api/me plus the five lists (and the per-report seeder lookups)')

  const doc2 = fakeDocument()
  const plain = fakeFetch(signedIn([report()]))
  await panel.createPanel(env(doc2, plain.fetch)).start()
  t.is(buttons(doc2, 'Estatísticas').length, 0)
  t.is(statsCalls(plain.calls), 0)
})

test('stats: lazy fetch on click, text figures, meters, Atualizar, no refetch on mutate', async (t) => {
  const doc = fakeDocument()
  const routes = statsRoutes()
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = () => [200, { ok: true }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.is(calls.filter((c) => !c.url.endsWith('/alvo')).length, 6, 'load() is the same five lists plus api/me')
  t.is(statsCalls(calls), 0, 'nothing fetched before the click')
  t.is(buttons(doc, 'Estatísticas').length, 1)

  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  const got = calls.filter((c) => c.url === STATS_URL)
  t.is(got.length, 1)
  t.is(got[0].opts.method, 'GET')
  t.is(got[0].opts.credentials, 'same-origin')

  const text = doc.main.textContent
  t.ok(text.includes('Membros vinculados'))
  t.ok(text.includes('1.234.567 de 2.000.000'))
  t.ok(text.includes('Ativos hoje (dia de Brasília)'))
  t.ok(text.includes('Ativos nos últimos 7 dias'))
  t.ok(text.includes('1,5 KB'), 'storage is bytes + mediaBytes')
  t.ok(text.includes('—'), 'a null count is a dash')
  t.absent(text.includes('UTC'))
  t.ok(text.includes('horário de Brasília'))
  t.ok(text.includes('O semeador reiniciou há menos de 7 dias'))
  t.ok(text.includes('semana de 19/10'))
  t.ok(text.includes('out. 2026'))
  t.ok(text.includes('8 (total 18)'))
  t.ok(text.includes('Só contagens: nenhuma chave, e-mail ou @nome.'))

  const nodes = walk(doc.main)
  const meters = nodes.filter((n) => n.tagName === 'METER')
  t.is(meters.length, 4, 'two weeks and two months')
  for (const m of meters) {
    t.is(m.getAttribute('min'), '0')
    t.ok(m.getAttribute('max') !== null)
    t.ok(m.getAttribute('value') !== null)
    t.ok(m.getAttribute('aria-label') !== null)
  }
  t.is(meters[0].getAttribute('max'), '4', 'the peak week fills its bar')
  t.is(meters[1].getAttribute('value'), '0', 'a null count draws an empty bar')

  const table = nodes.find((n) => n.tagName === 'TABLE')
  t.is(table.className, 'days')
  const rows = walk(table).filter((n) => n.tagName === 'TR')
  t.is(rows.length, 3, 'header plus two days')
  t.is(rows[1].children[0].textContent, '26/10/2026', 'newest first')
  t.is(rows[1].children[2].textContent, '—')
  t.is(rows[2].children[0].textContent, '25/10/2026')

  buttons(doc, 'Atualizar')[0].click()
  await p.settled()
  t.is(statsCalls(calls), 2, 'Atualizar fetches again')

  buttons(doc, 'Abertas')[0].click()
  buttons(doc, 'Descartar')[0].click()
  await p.settled()
  t.is(statsCalls(calls), 2, 'a decision does not refetch stats')
  t.is(calls.filter((c) => c.url === '/account/mod/api/me').length, 2, 'but it does reload the queue')

  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  t.is(statsCalls(calls), 2, 'the cached answer is reused on revisit')
})

test('stats: a 403 shows the fixed message, never the token', async (t) => {
  const doc = fakeDocument()
  const { fetch } = fakeFetch(statsRoutes({ error: 'nao-autorizado' }, 403))
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('sem acesso às estatísticas'))
  t.absent(doc.main.textContent.includes('nao-autorizado'))
  t.ok(p.state, 'still signed in')
  t.absent(doc.main.textContent.includes('carregando…'), 'no endless loading line')
  t.is(buttons(doc, 'Atualizar').length, 1, 'a retry is offered')
})

test('stats: a failed first GET offers Atualizar, which retries and renders', async (t) => {
  const doc = fakeDocument()
  const routes = statsRoutes()
  let mode = 'down'
  routes['GET ' + STATS_URL] = () => {
    if (mode === 'down') return [503, { error: 'indisponivel' }]
    if (mode === 'net') throw new Error('offline')
    return [200, statsBody()]
  }
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('serviço de moderação indisponível'))
  t.absent(doc.main.textContent.includes('carregando…'))
  t.is(buttons(doc, 'Atualizar').length, 1)
  t.is(buttons(doc, 'Atualizar')[0].disabled, false)

  mode = 'net'
  buttons(doc, 'Atualizar')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('sem conexão com o servidor'), 'a network failure too')
  t.is(buttons(doc, 'Atualizar').length, 1)

  mode = 'up'
  buttons(doc, 'Atualizar')[0].click()
  await p.settled()
  t.is(statsCalls(calls), 3)
  t.ok(doc.main.textContent.includes('1.234.567 de 2.000.000'))
  t.absent(doc.main.textContent.includes('sem conexão com o servidor'), 'the old error is cleared')
})

test('stats: an in-flight GET disables only Atualizar, never Sair or decisions, and is not doubled', async (t) => {
  const doc = fakeDocument()
  const routes = statsRoutes()
  let decided = 0
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = () => { decided++; return [200, { ok: true }] }
  const inner = fakeFetch(routes)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  // The stats GET hangs until the gate opens; every other call is immediate.
  const fetch = async (url, opts) => {
    if (url === STATS_URL) {
      const res = inner.fetch(url, opts)
      await gate
      return res
    }
    return inner.fetch(url, opts)
  }
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await new Promise((resolve) => setImmediate(resolve))
  t.is(statsCalls(inner.calls), 1)
  t.ok(doc.main.textContent.includes('carregando…'))

  buttons(doc, 'Estatísticas')[0].click()
  await new Promise((resolve) => setImmediate(resolve))
  t.is(statsCalls(inner.calls), 1, 'a second click does not send a second GET')

  buttons(doc, 'Abertas')[0].click()
  t.is(buttons(doc, 'Sair')[0].disabled, false, 'Sair stays enabled')
  t.is(buttons(doc, 'Descartar')[0].disabled, false, 'decisions stay enabled')
  t.is(buttons(doc, 'Bloquear')[0].disabled, false)
  buttons(doc, 'Descartar')[0].click()
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
  t.is(decided, 1, 'the decision is not queued behind the stats read')

  release()
  await p.settled()
  buttons(doc, 'Estatísticas')[0].click()
  t.is(statsCalls(inner.calls), 1, 'cached after it lands')
  t.ok(doc.main.textContent.includes('1.234.567'))
  t.is(buttons(doc, 'Atualizar')[0].disabled, false)
})

test('stats: Atualizar is disabled while its own GET is in flight', async (t) => {
  const doc = fakeDocument()
  const inner = fakeFetch(statsRoutes())
  let gate = Promise.resolve()
  const fetch = async (url, opts) => {
    const res = inner.fetch(url, opts)
    if (url === STATS_URL) await gate
    return res
  }
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  let release
  gate = new Promise((resolve) => { release = resolve })
  buttons(doc, 'Atualizar')[0].click()
  await new Promise((resolve) => setImmediate(resolve))
  t.is(buttons(doc, 'Atualizar')[0].disabled, true)
  buttons(doc, 'Atualizar')[0].click()
  t.is(statsCalls(inner.calls), 2, 'no extra GET')
  release()
  await p.settled()
  t.is(buttons(doc, 'Atualizar')[0].disabled, false)
})

test('stats: impossible dates and months are dropped; an all-bad history is unavailable', async (t) => {
  const s = panel.statsOf({
    signups: {
      weeks: [{ start: '2026-02-30', count: 1 }, { start: '9999-99-99', count: 1 }, { start: '2024-02-29', count: 2 }],
      months: [{ month: '2026-13', count: 1, total: 1 }, { month: '2026-00', count: 1, total: 1 }, { month: '2026-12', count: 1, total: 1 }]
    },
    history: [{ day: '2026-04-31', members: 1 }, { day: '2026-10-26', members: 2 }]
  })
  t.alike(s.signups.weeks.map((w) => w.start), ['2024-02-29'])
  t.alike(s.signups.months.map((m) => m.month), ['2026-12'])
  t.alike(s.history.map((r) => r.day), ['2026-10-26'])
  t.is(panel.formatDay('2026-02-30'), '—')
  t.is(panel.formatMonth('2026-00'), '—')

  t.is(panel.statsOf({ history: [{ day: '2026-02-30' }, { day: 'x' }] }).history, null, 'rows sent, none usable -> unavailable')
  t.alike(panel.statsOf({ history: [] }).history, [], 'an empty array is a history that starts today')

  const doc = fakeDocument()
  const { fetch } = fakeFetch(statsRoutes(statsBody({ history: [{ day: '9999-99-99', members: 1 }] })))
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('Histórico indisponível (usage.json inválido): avise a operação.'))
  t.absent(doc.main.textContent.includes('O histórico diário começa hoje.'))
})

test('stats: a null seeder and history show their notes', async (t) => {
  const doc = fakeDocument()
  const { fetch } = fakeFetch(statsRoutes(statsBody({ seeder: null, history: null, members: { total: 3, max: null } })))
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  const text = doc.main.textContent
  t.ok(text.includes('O semeador não respondeu: só os números do serviço de conta.'))
  t.ok(text.includes('Histórico indisponível (usage.json inválido): avise a operação.'))
  t.absent(text.includes(' de —'), 'no cap, no " de "')
  t.absent(text.includes('reiniciou'))
  t.is(walk(doc.main).filter((n) => n.tagName === 'TABLE').length, 0)

  const doc2 = fakeDocument()
  const empty = fakeFetch(statsRoutes(statsBody({ history: [] })))
  const p2 = panel.createPanel(env(doc2, empty.fetch))
  await p2.start()
  buttons(doc2, 'Estatísticas')[0].click()
  await p2.settled()
  t.ok(doc2.main.textContent.includes('O histórico diário começa hoje.'))
})

test('stats: statsOf drops bad rows and nulls bad counts; hostile keys make no element', async (t) => {
  const s = panel.statsOf(statsBody({
    members: { total: -1, max: 0 },
    seeder: { uptimeSeconds: 1.5, admitted: '3', activeDay: 2 },
    signups: {
      weeks: [{ start: '<img src=x>', count: 1 }, { start: '2026-10-26', count: -1 }],
      months: [{ month: '2026-10-01', count: 1, total: 1 }, { month: '2026-10', count: 1.5, total: '3' }]
    },
    history: [
      { day: '<img src=x>', members: 1 },
      { day: '2026-10-26', members: -1, admitted: 1.5, activeDay: '3', activeWeek: 4 }
    ]
  }))
  t.alike(s.members, { total: null, max: null })
  t.is(s.seeder.uptimeSeconds, null)
  t.is(s.seeder.admitted, null)
  t.is(s.seeder.activeDay, 2)
  t.alike(s.signups.weeks, [{ start: '2026-10-26', count: null }])
  t.alike(s.signups.months, [{ month: '2026-10', count: null, total: null }])
  t.is(s.history.length, 1)
  t.alike(s.history[0].day, '2026-10-26')
  t.is(s.history[0].members, null)
  t.is(s.history[0].admitted, null)
  t.is(s.history[0].activeDay, null)
  t.is(s.history[0].activeWeek, 4)
  t.is(panel.statsOf({ history: 'x', seeder: [] }).history, null, 'not an array -> null')
  t.is(panel.statsOf({ seeder: [] }).seeder, null, 'not a plain object -> null')
  t.is(panel.statsOf(null).members.total, null)

  const many = Array.from({ length: 30 }, (_, i) => ({ start: '2026-01-' + String(i + 1).padStart(2, '0'), count: i }))
  const longHistory = Array.from({ length: 450 }, (_, i) => ({ day: '2026-10-26', members: i }))
  const capped = panel.statsOf({ signups: { weeks: many, months: [] }, history: longHistory })
  t.is(capped.signups.weeks.length, 24)
  t.is(capped.history.length, 400)
  t.is(capped.history[399].members, 449, 'the newest rows are kept')

  const doc = fakeDocument()
  const { fetch } = fakeFetch(statsRoutes(statsBody({
    history: [{ day: '<img src=x>', members: 1 }, { day: '2026-10-26', members: 2 }],
    signups: { weeks: [{ start: '<script>x</script>', count: 1 }], months: [] }
  })))
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  const tags = new Set(doc.created.map((n) => n.tagName))
  t.absent(tags.has('SCRIPT'))
  t.absent(tags.has('IMG'))
  t.absent(doc.main.textContent.includes('<img'))
  t.absent(doc.main.textContent.includes('<script'))
})

test('stats: formatters', async (t) => {
  t.is(panel.formatCount(null), '—')
  t.is(panel.formatCount(0), '0')
  t.is(panel.formatCount(999), '999')
  t.is(panel.formatCount(1000), '1.000')
  t.is(panel.formatCount(1234567), '1.234.567')
  t.is(panel.formatCount(-1), '—')
  t.is(panel.formatBytes(null), '—')
  t.is(panel.formatBytes(0), '0 B')
  t.is(panel.formatBytes(1023), '1023 B')
  t.is(panel.formatBytes(1024), '1,0 KB')
  t.is(panel.formatBytes(1536), '1,5 KB')
  t.is(panel.formatBytes(1024 * 1024 * 5.25), '5,3 MB')
  t.is(panel.formatBytes(1024 * 1024 - 1), '1,0 MB', 'no 1024,0 KB')
  t.is(panel.formatBytes(1024 ** 3 * 2), '2,0 GB')
  t.is(panel.formatBytes(1024 ** 4 * 3), '3,0 TB')
  t.is(panel.formatBytes(1024 ** 5), '1024,0 TB', 'TB is the last unit')
  t.is(panel.formatDay('2026-10-26'), '26/10/2026')
  t.is(panel.formatDay('26/10/2026'), '—')
  t.is(panel.formatMonth('2026-10'), 'out. 2026')
  t.is(panel.formatMonth('2026-05'), 'maio 2026')
  t.is(panel.formatMonth('2026-01'), 'jan. 2026')
  t.is(panel.formatMonth('2026-13'), '—')
  t.is(panel.TEXT.statsActiveDay, 'Ativos hoje (dia de Brasília)')
  t.absent(Object.values(panel.TEXT).some((v) => v.includes('UTC')), 'no panel string mentions UTC')
})

function tick () {
  return new Promise((resolve) => setImmediate(resolve))
}

// Holds the calls whose URL is in `held` until release(url) is called.
function heldFetch (routes, held) {
  const inner = fakeFetch(routes)
  const gates = new Map()
  for (const url of held) {
    let open
    const gate = new Promise((resolve) => { open = resolve })
    gates.set(url, { gate, open })
  }
  const fetch = async (url, opts) => {
    const res = inner.fetch(url, opts)
    if (gates.has(url)) await gates.get(url).gate
    return res
  }
  return { fetch, calls: inner.calls, release: (url) => gates.get(url).open() }
}

test('stats: a failure on another tab paints nothing there and keeps the decision error and the form', async (t) => {
  const doc = fakeDocument()
  const routes = statsRoutes({ error: 'indisponivel' }, 503)
  routes['POST /account/mod/api/reports/r1abcdefghijklmnopqrst/decide'] = () => [409, { error: 'defasado' }]
  const f = heldFetch(routes, [STATS_URL])
  const p = panel.createPanel(env(doc, f.fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await tick()
  buttons(doc, 'Abertas')[0].click()
  buttons(doc, 'Descartar')[0].click()
  for (let i = 0; i < 5; i++) await tick()
  t.ok(doc.main.textContent.includes('a lista mudou, recarregue o painel e tente de novo'))
  const textarea = walk(doc.main).find((n) => n.tagName === 'TEXTAREA')
  textarea.value = 'digitando'

  f.release(STATS_URL)
  await p.settled()
  t.is(walk(doc.main).find((n) => n.tagName === 'TEXTAREA'), textarea, 'no remount while typing')
  t.ok(doc.main.textContent.includes('a lista mudou, recarregue o painel e tente de novo'), 'the decision error stays')
  t.absent(doc.main.textContent.includes('serviço de moderação indisponível'), 'the stats error is not on Abertas')

  buttons(doc, 'Estatísticas')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('serviço de moderação indisponível'), 'it shows on Estatísticas')
  t.is(buttons(doc, 'Atualizar').length, 1)
  buttons(doc, 'Abertas')[0].click()
  t.absent(doc.main.textContent.includes('serviço de moderação indisponível'), 'and only there')
})

test('stats: a 401 on the stats GET wins over a decision that later fails', async (t) => {
  const doc = fakeDocument()
  const routes = statsRoutes({ error: 'nao-autorizado' }, 401)
  const DECIDE = '/account/mod/api/reports/r1abcdefghijklmnopqrst/decide'
  routes['POST ' + DECIDE] = () => [503, { error: 'indisponivel' }]
  const f = heldFetch(routes, [STATS_URL, DECIDE])
  const p = panel.createPanel(env(doc, f.fetch))
  await p.start()
  buttons(doc, 'Estatísticas')[0].click()
  await tick()
  buttons(doc, 'Abertas')[0].click()
  buttons(doc, 'Descartar')[0].click()
  await tick()

  f.release(STATS_URL)
  for (let i = 0; i < 5; i++) await tick()
  t.is(buttons(doc, 'Entrar com Google').length, 1, 'the stats 401 went to login')

  f.release(DECIDE)
  await p.settled()
  t.is(p.state, null)
  t.is(buttons(doc, 'Entrar com Google').length, 1, 'the login view is still there')
  t.absent(doc.main.textContent.includes('serviço de moderação indisponível'), 'no bare error screen')
  t.is(f.calls.filter((c) => c.url === '/account/mod/api/me').length, 1, 'the queue is not reloaded behind the login')
})

function appeal (fields = {}) {
  return {
    id: 'a1abcdefghijklmnopqrst',
    at: '2026-10-23T12:00:00.000Z',
    member: A,
    username: 'dona',
    text: 'foi <b>um</b> engano',
    bloqueios: [{ id: 'r9', reason: 'spam', at: '2026-10-22T00:00:00.000Z' }],
    status: 'aberta',
    decidedAt: null,
    note: '',
    ...fields
  }
}

test('Recursos tab: untrusted words as text, the block behind it, Aceitar and Negar post the decision', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  routes['GET /account/mod/api/appeals?estado=aberta'] = () => [200, { appeals: [appeal(), appeal({ id: 'a2abcdefghijklmnopqrst', member: C, username: '', text: '', bloqueios: [] })], truncated: false }]
  routes['GET /account/mod/api/appeals?estado=decidida'] = () => [200, { appeals: [appeal({ id: 'a3abcdefghijklmnopqrst', status: 'negado', decidedAt: '2026-10-24T00:00:00.000Z', note: 'mantido <i>' })], truncated: false }]
  const sent = []
  routes['POST /account/mod/api/appeals/a1abcdefghijklmnopqrst/decide'] = (opts) => { sent.push(JSON.parse(opts.body)); return [200, { appeal: {}, change: null }] }
  routes['POST /account/mod/api/appeals/a2abcdefghijklmnopqrst/decide'] = (opts) => { sent.push(JSON.parse(opts.body)); return [200, { appeal: {}, change: null }] }
  const { fetch } = fakeFetch(routes)
  const asked = []
  const p = panel.createPanel(env(doc, fetch, { confirm: (q) => { asked.push(q); return true } }))
  await p.start()
  t.absent(doc.main.textContent.includes('foi <b>um</b> engano'), 'not on the first tab')
  buttons(doc, 'Recursos')[0].click()
  const text = doc.main.textContent
  t.ok(text.includes('@dona'))
  t.ok(text.includes('foi <b>um</b> engano'), 'rendered as text, never parsed')
  t.ok(text.includes('Palavras de quem recorreu, não conferidas.'))
  t.ok(text.includes('Bloqueio decidido por denúncia de motivo: spam'))
  t.ok(text.includes('Esta chave foi bloqueada fora do painel.'))
  t.ok(text.includes('Recursos decididos'))
  t.ok(text.includes('negado'))
  t.ok(text.includes('mantido <i>'))
  t.absent(walk(doc.main).some((n) => n.tagName === 'B' || n.tagName === 'I'), 'no element came out of peer text')

  buttons(doc, 'Aceitar')[0].click()
  await p.settled()
  t.ok(asked[0].includes('Aceitar o recurso de @dona?'))
  t.ok(asked[0].includes('desbloqueio'))
  t.alike(sent[0], { decision: 'aceitar', note: '' })
  t.ok(doc.main.textContent.includes('Recurso aceito. O desbloqueio só vale quando a operação rodar `varanda mod apply`'))
  buttons(doc, 'Recursos')[0].click()
  buttons(doc, 'Negar')[1].click()
  await p.settled()
  t.ok(asked[1].includes('Negar o recurso de'))
  t.ok(asked[1].includes('30 dias'))
  t.alike(sent[1], { decision: 'negar', note: '' })
})

test('Recursos tab: an empty list, and a server without the route still loads the panel', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()])
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.ok(doc.main.textContent.includes('Nenhuma denúncia aberta') === false && buttons(doc, 'Bloquear').length === 1, 'the report queue still shows (appeals answered 404)')
  buttons(doc, 'Recursos')[0].click()
  t.ok(doc.main.textContent.includes('Nenhum recurso aberto.'))
  t.alike(p.state.appeals, { appeals: [], truncated: false, beyondLimit: false })
  t.is(p.state.appealsError, '', 'an unknown route is the old service, not an error')

  for (const [status, token] of [[429, 'muitos-pedidos'], [500, 'indisponivel']]) {
    const docE = fakeDocument()
    const failing = signedIn([])
    failing['GET /account/mod/api/appeals?estado=aberta'] = () => [status, { error: token }]
    const pE = panel.createPanel(env(docE, fakeFetch(failing).fetch))
    await pE.start()
    buttons(docE, 'Recursos')[0].click()
    t.ok(docE.main.textContent.includes(status === 429 ? 'muitos pedidos' : 'serviço de moderação indisponível'), 'the tab shows the ' + status)
    t.absent(docE.main.textContent.includes('Nenhum recurso aberto.'), 'a failure is not an empty queue (' + status + ')')
  }

  const doc2 = fakeDocument()
  const lost = signedIn([])
  lost['GET /account/mod/api/appeals?estado=aberta'] = () => [401, { error: 'nao-autorizado' }]
  const p2 = panel.createPanel(env(doc2, fakeFetch(lost).fetch))
  await p2.start()
  t.ok(doc2.main.textContent.includes('Entrar com Google'), 'a lost session still goes to the login')
})

test('Recursos tab: the decided ones page with "mostrar mais" and antes', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([])
  const row = (id, status = 'negado') => appeal({ id, status, decidedAt: '2026-10-24T00:00:00.000Z' })
  const urls = []
  routes['GET /account/mod/api/appeals?estado=decidida'] = () => [200, { appeals: [row('b1abcdefghijklmnopqrst')], truncated: true }]
  routes['GET /account/mod/api/appeals?estado=decidida&antes=b1abcdefghijklmnopqrst'] = () => {
    urls.push('antes')
    return [200, { appeals: [row('b2abcdefghijklmnopqrst', 'encerrado')], truncated: false, alemDoLimite: true }]
  }
  const p = panel.createPanel(env(doc, fakeFetch(routes).fetch))
  await p.start()
  buttons(doc, 'Recursos')[0].click()
  t.ok(doc.main.textContent.includes('Há mais decisões antes destas.'))
  buttons(doc, 'mostrar mais')[0].click()
  await p.settled()
  t.is(urls.length, 1)
  t.alike(p.state.appealsDecided.appeals.map((a) => a.id), ['b1abcdefghijklmnopqrst', 'b2abcdefghijklmnopqrst'])
  t.ok(doc.main.textContent.includes('encerrado'))
  t.absent(buttons(doc, 'mostrar mais').length > 0, 'the last page has no button')
  t.ok(doc.main.textContent.includes('Há decisões mais antigas que o painel não mostra.'))
})

test('a voice note report plays in an audio control the panel CSP allows', (t) => {
  const fs = require('fs')
  const path = require('path')
  const src = fs.readFileSync(path.join(__dirname, '../lib/account/panel/app.js'), 'utf8')
  t.ok(/r\.anexo\.mime === 'audio\/mp4'/.test(src), 'an audio anexo is told apart by its mime')
  t.ok(/h\('audio', \{ className: 'anexo', src, controls: true, preload: 'none'/.test(src), 'it renders as <audio controls>, loaded only on play')
  t.ok(/anexoAudioProvenance/.test(src), 'with its own provenance label')
  const routes = fs.readFileSync(path.join(__dirname, '../lib/account/mod-routes.js'), 'utf8')
  t.ok(/img-src 'self'; media-src 'self'; frame-ancestors/.test(routes), 'the panel CSP allows same-origin media')
  const store = require('../lib/account/moderation-store')
  t.ok(store.ANEXO_MIMES === undefined || store.ANEXO_MIMES.includes('audio/mp4'), 'the store accepts audio/mp4 anexos')
})

test('a report anexo renders as an image or an audio control, and logout releases both', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([
    report({ id: R1, anexo: { mime: 'image/jpeg', size: 10 } }),
    report({ id: R2, anexo: { mime: 'audio/mp4', size: 10 } }),
    report({ id: 'r3abcdefghijklmnopqrst' })
  ])
  routes['POST /account/mod/logout'] = () => [200, { ok: true }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  const media = walk(doc.main).filter((n) => n.className === 'anexo')
  t.is(media.length, 2, 'only the reports with an anexo show one')
  const [img, audio] = media
  t.is(img.tagName, 'IMG')
  t.is(img.getAttribute('src'), '/account/mod/api/reports/' + R1 + '/anexo')
  t.is(img.getAttribute('alt'), 'Imagem anexada à denúncia')
  t.is(audio.tagName, 'AUDIO')
  t.is(audio.getAttribute('src'), '/account/mod/api/reports/' + R2 + '/anexo')
  t.is(audio.getAttribute('controls'), '')
  t.is(audio.getAttribute('preload'), 'none', 'nothing loads before the moderator plays it')
  t.is(audio.getAttribute('aria-label'), 'Áudio anexado à denúncia')
  const text = doc.main.textContent
  t.ok(text.includes('imagem enviada por quem denunciou, não conferida'))
  t.ok(text.includes('áudio enviado por quem denunciou, não conferido'))
  buttons(doc, 'Sair')[0].click()
  await p.settled()
  t.is(p.state, null)
  t.is(img.getAttribute('src'), null, 'the image leaves with the session')
  t.is(audio.getAttribute('src'), null, 'the audio leaves with the session')
})

// Feira listing reports: the panel row and the api/reports/<id>/anuncio view.
const LISTING_ID = 'l1abcdefghijklmnopqrst'
const LISTING_URL = 'https://varanda.test/f/' + A + '/4'

function listingReport (fields = {}) {
  return report({ id: LISTING_ID, kind: 'listing', quote: 'bicicleta', anuncioUrl: LISTING_URL, ...fields })
}

test('a listing report keeps its kind, links its public page and reads the listing only on Ver anúncio', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([listingReport({ ia: { sugestao: 'bloquear', semelhanca: 0.99, motivo: 'anuncio' } }), report()])
  let reads = 0
  const title = '<img src=x>' + RLO + 'olleh'
  routes['GET /account/mod/api/reports/' + LISTING_ID + '/anuncio'] = () => {
    reads++
    return [200, { title, text: 'à venda', priceLabel: 'R$ 100', city: 'Recife', uf: 'PE', kind: 'venda', status: null }]
  }
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  const text = () => doc.main.textContent
  t.ok(text().includes('anúncio nº 4'), 'labelled as a listing, never publicação')
  t.ok(text().includes('publicação nº 4'), 'the post row stays a publication')
  const link = walk(doc.main).find((n) => n.tagName === 'A')
  t.is(link.getAttribute('href'), LISTING_URL)
  t.is(link.getAttribute('rel'), 'noopener noreferrer')
  t.ok(text().includes(panel.AI_REASONS.anuncio), 'the anuncio ledger code has its own label')
  t.absent(text().includes('Sugestão da IA'), 'no AI suggestion on a listing row')
  t.ok(text().includes('Bloquear atinge o diário inteiro'), 'blocking removes the whole diary')
  t.is(reads, 0, 'nothing read before the moderator asks')
  buttons(doc, 'Ver anúncio')[0].click()
  await p.settled()
  t.is(reads, 1)
  t.ok(text().includes('versão atual; o anúncio pode ter mudado'))
  const node = walk(doc.main).find((n) => n._text === 'título: ' + title)
  t.ok(node, 'the title is one textContent value')
  t.is(node.className, 'untrusted')
  t.absent(doc.created.some((n) => n.tagName === 'IMG'), 'no element from the title')
  t.ok(text().includes('Recife / PE'))
  t.ok(text().includes('bicicleta'), 'the reporter quote stays')
  t.is(buttons(doc, 'Ver anúncio').length, 0)
})

test('a listing link that is not the documented shape is not shown; ausente and erro have fixed lines', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([listingReport({ anuncioUrl: 'javascript:alert(1)' }), listingReport({ id: 'l2abcdefghijklmnopqrst', anuncioUrl: undefined })])
  routes['GET /account/mod/api/reports/' + LISTING_ID + '/anuncio'] = () => [200, { ausente: true }]
  routes['GET /account/mod/api/reports/l2abcdefghijklmnopqrst/anuncio'] = () => [200, { erro: 'timeout' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.absent(walk(doc.main).some((n) => n.tagName === 'A'), 'no link')
  for (const b of buttons(doc, 'Ver anúncio')) b.click()
  await p.settled()
  t.ok(doc.main.textContent.includes(panel.TEXT.listingGone))
  t.ok(doc.main.textContent.includes(panel.TEXT.listingFailed))
  t.absent(doc.main.textContent.includes('timeout'), 'the token is never echoed')
  t.alike(panel.anuncioOf({ ausente: true }), { ausente: true })
  t.alike(panel.anuncioOf(null), { failed: true })
  t.is(panel.anuncioOf({ title: 3, text: 'x' }).title, null)
})

test('the Anúncios chip filters the open list; history labels a listing decision as anúncio', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([listingReport(), report()])
  routes['GET /account/mod/api/reports?estado=decidida'] = () => [200, { reports: [listingReport({ status: 'bloquear', decidedAt: '2026-10-22T12:00:00.000Z', actor: 'pessoa' })], truncated: false }]
  routes['GET /account/mod/api/reports?estado=aberta&kind=listing'] = () => [200, { reports: [listingReport()], truncated: false }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  const chip = buttons(doc, 'Anúncios')[0]
  t.ok(chip, 'the chip is there')
  t.is(chip.getAttribute('aria-pressed'), 'false')
  chip.click()
  await p.settled()
  t.absent(doc.main.textContent.includes('publicação nº 4'), 'only listings')
  t.ok(doc.main.textContent.includes('anúncio nº 4'))
  t.is(buttons(doc, 'Anúncios')[0].getAttribute('aria-pressed'), 'true')
  buttons(doc, 'Histórico')[0].click()
  t.ok(doc.main.textContent.includes('· anúncio · por uma pessoa'))
  t.absent(doc.main.textContent.includes('publicação'))
})

test('the panel source has the Anúncios chip and no delete-listing control', (t) => {
  const src = fs.readFileSync(APP, 'utf8')
  t.ok(src.includes("listingChip: 'Anúncios'"))
  t.absent(/(apagar|excluir|remover) (o |este )?anúncio/i.test(src), 'no delete copy')
  t.absent(/\/anuncio\/(delete|apagar|excluir)|decision: 'apagar'|'remover'/.test(src), 'no delete call')
  const css = fs.readFileSync(path.join(DIR, 'app.css'), 'utf8')
  t.ok(/\.chips button\.chip/.test(css))
  t.ok(/\.badge-listing/.test(css))
})

// The account service end to end for the anuncio route: a fake Google on
// 127.0.0.1 and a fake listingReader (no seeder).
const http = require('node:http')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { createIssuerCert } = require('@varanda/core/lib/cert')
const { signListingReport } = require('@varanda/core/lib/report')
const { createGoogle } = require('../lib/account/google')
const { openAccountStore } = require('../lib/account/store')
const { openModerationStore } = require('../lib/account/moderation-store')
const { createAccountServer } = require('../lib/account/server')
const { SESSION_COOKIE, LOGIN_COOKIE } = require('../lib/account/mod-routes')
const { tmpDir } = require('./helpers/net')

const S_ORIGIN = 'https://varanda.test'
const S_CLIENT = 'client-123.apps.googleusercontent.com'
const S_MOD = 'mod@example.test'

function sKeys () {
  const kp = hcrypto.keyPair()
  return { kp, hex: b4a.toString(kp.publicKey, 'hex') }
}

async function sFakeGoogle (t, sub) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const send = (res, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
    res.end(body)
  }
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const p = new URL(req.url, 'http://127.0.0.1').pathname
      if (p === '/token') return send(res, { access_token: 'ya29.teste', token_type: 'Bearer', expires_in: 3599, id_token: b64({ alg: 'RS256' }) + '.' + b64({ iss: 'https://accounts.google.com', aud: S_CLIENT, sub, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.c2ln' })
      if (p === '/userinfo') return send(res, { sub, email: S_MOD, email_verified: true })
      res.writeHead(404).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }), { force: true })
  const base = 'http://127.0.0.1:' + server.address().port
  return { authUrl: base + '/auth', tokenUrl: base + '/token', userinfoUrl: base + '/userinfo' }
}

async function serviceSetup (t, listingReader) {
  const root = tmpDir(t)
  const dir = path.join(root, 'account')
  const assoc = hcrypto.keyPair()
  const ikp = hcrypto.keyPair()
  const cert = createIssuerCert({ issuer: b4a.toString(ikp.publicKey, 'hex') }, assoc)
  const SUB = '3333333333333333333333'
  const endpoints = await sFakeGoogle(t, SUB)
  const accounts = openAccountStore(dir)
  const moderation = openModerationStore(dir, { association: cert.association })
  const ana = sKeys()
  const bia = sKeys()
  const carol = sKeys()
  const link = async (m, username, sub, email) => {
    const row = accounts.start({ member: m.hex, username })
    accounts.reserve(row.id)
    accounts.putGoogle(row.id, { sub, email })
    await accounts.finish(row.id, { signature: 'a'.repeat(128) }, ikp, cert, cert.association)
  }
  await link(ana, 'ana', '1111111111111111111111', 'ana@example.test')
  await link(bia, 'bia', '2222222222222222222222', 'bia@example.test')
  await link(carol, 'carol', SUB, S_MOD)
  const google = (uri) => createGoogle({ clientId: S_CLIENT, clientSecret: 's', redirectUri: S_ORIGIN + uri, endpoints, fetch: globalThis.fetch })
  const panelDir = path.join(root, 'panel')
  fs.mkdirSync(panelDir)
  const served = new Set([ana.hex, bia.hex, carol.hex])
  const logs = []
  const server = createAccountServer({
    association: cert.association,
    origin: S_ORIGIN,
    google: google('/account/callback'),
    store: accounts,
    issuer: null,
    log: (e) => logs.push(JSON.stringify(e)),
    moderation,
    googleMod: google('/account/mod/callback'),
    modEmails: [S_MOD],
    groupCheck: { check: async () => ({ ok: false, code: 'config' }), checkDiary: async ({ diary }) => served.has(diary) ? { ok: true } : { ok: false, code: 'ausente' } },
    listingReader,
    panelDir
  })
  const listener = await server.listen({ host: '127.0.0.1', port: 0 })
  t.teardown(() => listener.close(), { force: true })
  const base = 'http://127.0.0.1:' + listener.port
  async function api (method, pathname, { body, cookie } = {}) {
    const init = { method, redirect: 'manual', headers: {} }
    if (cookie) init.headers.cookie = cookie
    if (body !== undefined) {
      init.headers.origin = S_ORIGIN
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetch(base + pathname, init)
    const text = await res.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, body: parsed, text }
  }
  function cookieOf (res, name) {
    for (const line of res.headers.getSetCookie()) {
      const m = new RegExp('^' + name + '=([^;]*);').exec(line)
      if (m) return m[1]
    }
    return null
  }
  async function signIn () {
    const login = await api('GET', '/account/mod/login')
    const state = new URL(login.headers.get('location')).searchParams.get('state')
    const cb = await api('GET', '/account/mod/callback?state=' + state + '&code=c1', { cookie: LOGIN_COOKIE + '=' + cookieOf(login, LOGIN_COOKIE) })
    return SESSION_COOKIE + '=' + cookieOf(cb, SESSION_COOKIE)
  }
  async function sendListing (reporter, target, seq) {
    const started = await api('POST', '/account/report/start', { body: { member: reporter.hex } })
    const nonce = started.body.nonce
    const fields = { nonce, member: reporter.hex, association: cert.association, target, seq, reason: 'spam', text: 'golpe', quote: 'bicicleta' }
    return api('POST', '/account/report', { body: { member: reporter.hex, nonce, target, kind: 'listing', seq, reason: 'spam', text: 'golpe', quote: 'bicicleta', signature: signListingReport(fields, reporter.kp) } })
  }
  return { api, signIn, sendListing, moderation, logs, ana, bia }
}

test('service: a listing row projects its public url; the anuncio route needs a session and answers safe strings', async (t) => {
  const asked = []
  let answer = null
  const reader = { readCurrent: async (author, seq) => { asked.push([author, seq]); return answer }, readListing: async () => 'config' }
  const s = await serviceSetup(t, reader)
  const sent = await s.sendListing(s.ana, s.bia.hex, 3)
  t.is(sent.status, 200, sent.text)
  const id = sent.body.id
  const route = '/account/mod/api/reports/' + id + '/anuncio'

  const anon = await s.api('GET', route)
  t.is(anon.status, 401, 'no session, no read')
  t.is(asked.length, 0)

  const cookie = await s.signIn()
  const list = await s.api('GET', '/account/mod/api/reports', { cookie })
  const row = list.body.reports.find((r) => r.id === id)
  t.is(row.kind, 'listing')
  t.is(row.anuncioUrl, S_ORIGIN + '/f/' + s.bia.hex + '/3')

  answer = { title: 'bike' + RLO + '\u0007', text: 'linha\nnova', priceLabel: null, city: 'Recife', uf: 'PE', kind: 'venda', status: 'vendido' }
  const got = await s.api('GET', route, { cookie })
  t.is(got.status, 200, got.text)
  t.is(got.headers.get('cache-control'), 'no-store')
  t.alike(got.body, { title: 'bike\\u{202e}\\u{7}', text: 'linha\\u{a}nova', priceLabel: null, city: 'Recife', uf: 'PE', kind: 'venda', status: 'vendido' })
  t.alike(asked, [[s.bia.hex, 3]], 'the listing of the report, through the injected reader')

  answer = 'ausente'
  t.alike((await s.api('GET', route, { cookie })).body, { ausente: true }, 'a deleted listing')
  answer = 'timeout'
  t.alike((await s.api('GET', route, { cookie })).body, { erro: 'timeout' })

  const post = await s.api('GET', '/account/mod/api/reports/nao-existe/anuncio', { cookie })
  t.is(post.status, 404)
  t.absent(s.logs.join('\n').includes('bike'), 'no listing text in the logs')
})

test('service: bloquear on a listing report blocks the diary and queues no delete', async (t) => {
  const s = await serviceSetup(t, { readCurrent: async () => 'ausente', readListing: async () => 'config' })
  const sent = await s.sendListing(s.ana, s.bia.hex, 2)
  const cookie = await s.signIn()
  const decided = await s.api('POST', '/account/mod/api/reports/' + sent.body.id + '/decide', { cookie, body: { decision: 'bloquear' } })
  t.is(decided.status, 200, decided.text)
  const changes = s.moderation.pending().changes
  t.is(changes.length, 1)
  t.is(changes[0].op, 'block')
  t.is(changes[0].member, s.bia.hex, 'the whole diary')
  t.absent(changes.some((c) => c.op !== 'block'), 'no delete change')
  const refused = await s.api('POST', '/account/mod/api/reports/' + sent.body.id + '/decide', { cookie, body: { decision: 'apagar' } })
  t.not(refused.status, 200, 'no per-listing delete decision')
})

test('service: without a listingReader the anuncio route answers erro config', async (t) => {
  const s = await serviceSetup(t, null)
  const sent = await s.sendListing(s.ana, s.bia.hex, 2)
  const cookie = await s.signIn()
  const got = await s.api('GET', '/account/mod/api/reports/' + sent.body.id + '/anuncio', { cookie })
  t.alike(got.body, { erro: 'config' })
})

test('a 429 on Ver anúncio says to wait, not that the seeder failed', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([listingReport()])
  routes['GET /account/mod/api/reports/' + LISTING_ID + '/anuncio'] = () => [429, { error: 'pedido-invalido' }]
  const { fetch } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  buttons(doc, 'Ver anúncio')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('Muitos pedidos agora; tente de novo em instantes'))
  t.absent(doc.main.textContent.includes(panel.TEXT.listingFailed))
  t.is(buttons(doc, 'Ver anúncio').length, 1, 'it can be asked again')
})

test('the Anúncios chip asks the server for kind=listing and keeps its truncation warning', async (t) => {
  const doc = fakeDocument()
  const routes = signedIn([report()])
  routes['GET /account/mod/api/reports?estado=aberta&kind=listing'] = () => [200, { reports: [listingReport()], truncated: true }]
  const { fetch, calls } = fakeFetch(routes)
  const p = panel.createPanel(env(doc, fetch))
  await p.start()
  t.absent(doc.main.textContent.includes('anúncio nº 4'), 'not in the first page')
  buttons(doc, 'Anúncios')[0].click()
  await p.settled()
  t.ok(calls.some((c) => c.url === '/account/mod/api/reports?estado=aberta&kind=listing'), 'filtered on the server')
  t.ok(doc.main.textContent.includes('anúncio nº 4'))
  t.absent(doc.main.textContent.includes('publicação nº 4'))
  t.ok(doc.main.textContent.includes(panel.TEXT.moreOpen), 'the filtered list is itself capped')
  buttons(doc, 'Anúncios')[0].click()
  await p.settled()
  t.ok(doc.main.textContent.includes('publicação nº 4'), 'back to every kind')
})

test('service: kind=listing filters open reports before the page cap; another kind is refused', async (t) => {
  const s = await serviceSetup(t, { readCurrent: async () => 'ausente', readListing: async () => 'config' })
  const listing = await s.sendListing(s.ana, s.bia.hex, 2)
  const cookie = await s.signIn()
  const got = await s.api('GET', '/account/mod/api/reports?estado=aberta&kind=listing', { cookie })
  t.is(got.status, 200, got.text)
  t.alike(got.body.reports.map((r) => r.id), [listing.body.id])
  t.is(got.body.truncated, false)
  for (const bad of ['post', 'LISTING', '']) {
    const r = await s.api('GET', '/account/mod/api/reports?estado=aberta&kind=' + bad, { cookie })
    t.is(r.status, 400, 'kind ' + JSON.stringify(bad))
  }
})

test('service: the anuncio route has its own per-session window, apart from the lookups', async (t) => {
  const s = await serviceSetup(t, { readCurrent: async () => 'ausente', readListing: async () => 'config' })
  const sent = await s.sendListing(s.ana, s.bia.hex, 2)
  const cookie = await s.signIn()
  // Spend the lookup window (/alvo) first.
  for (let i = 0; i < 30; i++) await s.api('GET', '/account/mod/api/reports/' + sent.body.id + '/alvo', { cookie })
  t.is((await s.api('GET', '/account/mod/api/reports/' + sent.body.id + '/alvo', { cookie })).status, 429, 'the lookup window is spent')
  const route = '/account/mod/api/reports/' + sent.body.id + '/anuncio'
  for (let i = 0; i < 30; i++) {
    const r = await s.api('GET', route, { cookie })
    if (r.status !== 200) return t.fail('anuncio refused at ' + i + ': ' + r.status)
  }
  t.is((await s.api('GET', route, { cookie })).status, 429, 'its own window ends at 30')
})

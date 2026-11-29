'use strict'

// Enter opens a focused link on the web (#427). react-native-web leaves Enter
// on role="link" to the browser, and its links are divs, so nothing opened.
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const load = () => import('../src/linkEnterRule.js')
const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8')
const el = (attrs, tagName = 'DIV') => ({ tagName, getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null) })
const key = (target, more = {}) => ({ key: 'Enter', target, ...more })

test('enterOpensLink: Enter on a role="link" div or span opens it', async (t) => {
  const { enterOpensLink } = await load()
  t.ok(enterOpensLink(key(el({ role: 'link' }))))
  t.ok(enterOpensLink(key(el({ role: 'link' }, 'SPAN'))))
})

test('enterOpensLink: anything else is left alone', async (t) => {
  const { enterOpensLink } = await load()
  const link = el({ role: 'link' })
  t.absent(enterOpensLink(key(el({ role: 'button' }))), 'a button already presses on Enter')
  t.absent(enterOpensLink(key(el({}))), 'no role')
  t.absent(enterOpensLink(key(el({ role: 'link' }, 'A'))), 'a real anchor opens itself')
  t.absent(enterOpensLink(key(el({ role: 'link', 'aria-disabled': 'true' }))), 'a disabled link stays shut')
  t.absent(enterOpensLink({ key: ' ', target: link }), 'Space scrolls, as on a real link')
  t.absent(enterOpensLink(key(link, { repeat: true })), 'a held key opens once')
  t.absent(enterOpensLink(key(link, { defaultPrevented: true })), 'a handler that took the key wins')
  for (const mod of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) t.absent(enterOpensLink(key(link, { [mod]: true })), mod)
  t.absent(enterOpensLink(key({})), 'a target without attributes')
  t.absent(enterOpensLink(key(null)))
  t.absent(enterOpensLink(null))
})

test('linkEnterListener clicks the link once the key event is done', async (t) => {
  const { linkEnterListener } = await load()
  const queued = []
  const listen = linkEnterListener((fn) => queued.push(fn))
  let clicks = 0
  const link = { ...el({ role: 'link' }), isConnected: true, click: () => { clicks++ } }
  const event = key(link)
  listen(event)
  t.is(clicks, 0, 'nothing happens before the Pressable and the link handlers ran')
  queued.shift()()
  t.is(clicks, 1, 'then the click runs onPress once')

  const mention = key(link)
  listen(mention)
  mention.defaultPrevented = true
  queued.shift()()
  t.is(clicks, 1, 'a link that opened itself on Enter (a mention) is not opened twice')

  const gone = { ...link, isConnected: false }
  listen(key(gone))
  queued.shift()()
  t.is(clicks, 1, 'a link removed by the key press is not clicked')

  listen(key(el({ role: 'button' })))
  t.is(queued.length, 0, 'anything but a link schedules nothing')
})

test('linkEnter: one capture listener on the web, nothing on iOS and Android, installed at startup', (t) => {
  const web = read('src/linkEnter.web.js')
  t.ok(web.includes("document.addEventListener('keydown', linkEnterListener((open) => setTimeout(open, 0)), true)"), 'capture: a Pressable stops Enter at the React root, before a bubbling listener')
  t.ok(web.includes('if (installed ||'), 'installed once')
  t.ok(/export function installLinkEnter \(\) \{\}/.test(read('src/linkEnter.native.js')), 'screen readers activate links themselves')
  const index = read('index.js')
  t.ok(index.includes("import { installLinkEnter } from './src/linkEnter'") && index.includes('installLinkEnter()'))
  t.ok(index.indexOf('installLinkEnter()') < index.indexOf('registerRootComponent('), 'before the first screen')
})

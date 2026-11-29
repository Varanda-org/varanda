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

test('linkEnter: one listener on the web, nothing on iOS and Android, installed at startup', (t) => {
  const web = read('src/linkEnter.web.js')
  t.ok(web.includes("document.addEventListener('keydown'"), 'one document listener, not one per link')
  t.ok(web.includes('if (!enterOpensLink(event)) return') && web.includes('event.target.click()'), 'goes through the press handling')
  t.ok(web.includes('if (installed ||'), 'installed once')
  t.ok(/export function installLinkEnter \(\) \{\}/.test(read('src/linkEnter.native.js')), 'screen readers activate links themselves')
  const index = read('index.js')
  t.ok(index.includes("import { installLinkEnter } from './src/linkEnter'") && index.includes('installLinkEnter()'))
  t.ok(index.indexOf('installLinkEnter()') < index.indexOf('registerRootComponent('), 'before the first screen')
})

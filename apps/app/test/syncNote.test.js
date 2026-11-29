// The sync note: when it shows, its look, the help button on the paused state,
// and where the shell mounts it. App.js is read as text because it pulls in
// react-native.
'use strict'

const test = require('brittle')
const fs = require('fs')
const path = require('path')
const { runInNewContext } = require('node:vm')
const { transformSync } = require('@babel/core')

const app = fs.readFileSync(path.join(__dirname, '..', 'App.js'), 'utf8')
const NOW = 1000000

function loadNote ({ node, signals = {}, metered = true, seed = [] }) {
  const element = (type, props) => typeof type === 'function' ? type(props) : { type, props }
  const colors = { soft: 'soft', accent: 'accent', warm: 'warm', line: 'line' }
  const queue = seed.slice()
  const realNow = Date.now
  Date.now = () => NOW
  const modules = {
    'react/jsx-runtime': { jsx: element, jsxs: element },
    react: {
      useState: (init) => [queue.length ? queue.shift() : (typeof init === 'function' ? init() : init), () => {}],
      useEffect: () => {}
    },
    'react-native': { Pressable: 'Pressable', Text: 'Text', View: 'View', StyleSheet: { create: (styles) => styles, hairlineWidth: 1 } },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 24 }) },
    '../node': { useNode: () => node, useSyncSignals: () => signals },
    '../online': { canTellMetered: metered },
    './Help': { HelpButton: 'HelpButton' },
    './index': { useDayWake: () => {} },
    './Icon': { Icon: 'Icon' },
    './theme': { layout: { hit: 44 }, space: { xs: 4, sm: 8, lg: 16 }, type: { replyMark: {} } },
    './ThemeProvider': { useStyles: (make) => make(colors), useTheme: () => ({ colors }) }
  }
  function compile (file) {
    const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8')
    const { code } = transformSync(source, {
      babelrc: false,
      configFile: false,
      plugins: [[require.resolve('@babel/plugin-transform-react-jsx'), { runtime: 'automatic' }], require.resolve('@babel/plugin-transform-modules-commonjs')]
    })
    const exports = {}
    runInNewContext(code, {
      exports,
      Date,
      Number,
      String,
      require (name) {
        if (!Object.hasOwn(modules, name)) throw new Error('Unexpected import: ' + name)
        return modules[name]
      }
    })
    return exports
  }
  modules['./format.js'] = compile('format.js')
  modules['./wifiOnly.js'] = compile('wifiOnly.js')
  modules['../syncState'] = compile('syncState.js')
  modules['./NoteBar'] = compile('ui/NoteBar.js')
  const loaded = compile('ui/SyncNote.js')
  return { SyncNote: (props) => { try { return loaded.SyncNote(props) } finally { Date.now = realNow } } }
}

function nodes (node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(nodes)
  return [node, ...nodes(node.props?.children), ...nodes(node.props?.trailing)]
}

const ready = (auto, extra = {}) => ({ phase: 'ready', online: true, sync: { active: null }, autoSync: Object.assign({ wanted: true, held: false, idleSince: null }, extra), ...auto })
const pausedNode = () => ready({}, { held: true })

// seed order: track first, then now
const busyTrack = (burstAt) => ({ lastAt: NOW - 500, burstAt, linked: true, syncedAt: null })

test('paused shows the sentence, the pause icon and a help button, announced politely', (t) => {
  const { SyncNote } = loadNote({ node: pausedNode() })
  const row = SyncNote({})
  const tree = nodes(row)
  t.alike(tree.filter((n) => n.type === 'Text').map((n) => n.props.children), ['Sincronização pausada nos dados móveis'])
  t.alike(tree.filter((n) => n.type === 'Icon').map((n) => n.props.name), ['pausar'])
  const help = tree.filter((n) => n.type === 'HelpButton')
  t.is(help.length, 1)
  t.is(help[0].props.doc.title, 'Sincronização pausada')
  t.is(help[0].props.size, 18)
  t.is(row.props.accessibilityLiveRegion, 'polite')
  t.absent(row.props.accessibilityRole, 'a status, not an alarm')
})

test('a held device that cannot read the meter shows nothing', (t) => {
  const { SyncNote } = loadNote({ node: pausedNode(), metered: false })
  t.is(SyncNote({}), null)
})

test('syncing shows only after the burst has lasted 3 s, with no help button', (t) => {
  const node = ready({})
  const shown = loadNote({ node, seed: [busyTrack(NOW - 3000), NOW] }).SyncNote({})
  const tree = nodes(shown)
  t.alike(tree.filter((n) => n.type === 'Text').map((n) => n.props.children), ['Sincronizando…'])
  t.alike(tree.filter((n) => n.type === 'Icon').map((n) => n.props.name), ['sinc'])
  t.is(tree.filter((n) => n.type === 'HelpButton').length, 0)
  t.is(loadNote({ node, seed: [busyTrack(NOW - 1000), NOW] }).SyncNote({}), null, 'not before 3 s')
})

test('off, offline and synced show nothing', (t) => {
  t.is(loadNote({ node: ready({ phase: 'locked' }) }).SyncNote({}), null, 'locked')
  t.is(loadNote({ node: ready({}, { wanted: false }) }).SyncNote({}), null, 'not wanted')
  t.is(loadNote({ node: ready({ online: false }, { held: true }) }).SyncNote({}), null, 'offline')
  const quiet = { lastAt: NOW - 10000, burstAt: NOW - 20000, linked: true, syncedAt: null }
  t.is(loadNote({ node: ready({}), seed: [quiet, NOW] }).SyncNote({}), null, 'synced')
})

test('inset adds the Diário safe-area padding', (t) => {
  const { SyncNote } = loadNote({ node: pausedNode() })
  const row = SyncNote({ inset: true })
  const style = Object.assign({}, ...row.props.style.filter(Boolean))
  t.is(style.paddingTop, 30)
})

test('sources: no platform branch, no em dash, OfflineNote points here', (t) => {
  const src = fs.readFileSync(path.join(__dirname, '../src/ui/SyncNote.js'), 'utf8')
  t.absent(src.includes('Platform'))
  t.absent(src.includes(String.fromCharCode(0x2014)))
  const offline = fs.readFileSync(path.join(__dirname, '../src/ui/OfflineNote.js'), 'utf8')
  t.ok(offline.includes('SyncNote.js'))
  t.absent(offline.includes('"syncing" state'))
})

test('the shell mounts the note once, after the push note, and the hold reaches autoSync', (t) => {
  const at = app.indexOf('<SyncNote')
  t.is(app.split('<SyncNote').length - 1, 1, 'mounted once')
  t.ok(at > app.indexOf('<PushNote text='), 'after PushNote')
  t.ok(at < app.indexOf('</Animated.View>', at), 'inside the note stack')
  const jsx = app.slice(at, app.indexOf('/>', at))
  t.ok(jsx.includes('!lowerNoteShown') && jsx.includes('!storageNoteShown'))
  t.ok(app.includes('const lowerNoteShown = (updateReady && !updateDismissed)'))
  t.ok(app.includes("import { SyncNote } from './src/ui/SyncNote'"))
  const nodeSrc = fs.readFileSync(path.join(__dirname, '../src/node.js'), 'utf8')
  t.ok(nodeSrc.includes('idleSince: signals.idleSince, held }'))
})

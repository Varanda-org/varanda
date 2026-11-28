'use strict'

// The leading avatar must stay mounted when onPress appears. A different
// element type remounts it, and the photo loads again once the screen's
// info arrives. Compilation matches mediaAvatar.test.js.
const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { transformSync } = require('@babel/core')
const { runInNewContext } = require('node:vm')

function compile (file, modules) {
  const { code } = transformSync(readFileSync(join(__dirname, '../src/ui', file), 'utf8'), {
    configFile: false,
    babelrc: false,
    plugins: [
      ['@babel/plugin-transform-react-jsx', { runtime: 'automatic' }],
      ['@babel/plugin-transform-modules-commonjs', { noInterop: true }]
    ]
  })
  const exports = {}
  runInNewContext(code, {
    exports,
    require (name) {
      if (!Object.hasOwn(modules, name)) throw new Error('Unexpected import: ' + name)
      return modules[name]
    }
  })
  return exports
}

test('ChatHeader leading keeps its element type when onPress arrives', (t) => {
  const element = (type, props) => ({ type, props })
  const { ChatHeader } = compile('ChatHeader.js', {
    'react/jsx-runtime': { jsx: element, jsxs: element },
    'react-native': { Pressable: 'Pressable', StyleSheet: { create: (s) => s } },
    '@varanda/rpc': require('@varanda/rpc'),
    './Avatar': { Avatar: 'Avatar' },
    './TopBar': { TopBar: 'TopBar' },
    './ThemeProvider': { useStyles: (fn) => fn() }
  })
  const props = { title: 'Grupo', publicKey: '12'.repeat(32), group: true }
  const idle = ChatHeader(props).props.leading
  const live = ChatHeader({ ...props, onPress: () => {} }).props.leading
  t.is(idle.type, live.type, 'same leading element with and without onPress')
  t.is(idle.type, 'Pressable')
  t.is(idle.props.disabled, true, 'no press: disabled')
  t.absent(idle.props.accessibilityRole, 'no press: no role')
  t.absent(idle.props.role, 'no press: no role')
  t.absent(idle.props.accessibilityLabel, 'no press: no accessibility label')
  t.is(idle.props.focusable, false, 'no press: not focusable')
  t.is(live.props.disabled, false)
})

'use strict'

// The group chat, the community screen and the Conversas tab stay mounted
// while hidden, so their minute clock pauses with ScreenVisible and
// refreshes at once on return.
const test = require('brittle')
const fs = require('fs')
const path = require('path')

const read = (rel) => fs.readFileSync(path.join(__dirname, '../src', rel), 'utf8')

function count (src, needle) {
  return src.split(needle).length - 1
}

test('group chat clocks pause while the screen is hidden', (t) => {
  const paused = [
    ['screens/Grupo.js', 'useVisibleNow(60 * 1000)', 1],
    ['screens/Comunidade.js', 'useVisibleNow(60000)', 1],
    ['screens/Conversas.js', 'useVisibleNow(60000)', 1]
  ]
  for (const [rel, call, n] of paused) {
    const src = read(rel)
    t.is(count(src, call), n, rel + ' pauses its minute clock')
    t.absent(src.includes('useNow('), rel + ' no longer calls useNow')
    t.ok(src.includes('useVisibleNow } from \'../ui\''), rel + ' imports useVisibleNow')
  }
})

'use strict'

// useVisibleNow (src/visibleNow.js + src/ui/index.js): the interval
// pauses on a hidden screen and refreshes at once on return.
const test = require('brittle')
const fs = require('fs')
const path = require('path')

const load = () => import('../src/visibleNow.js')
const read = (rel) => fs.readFileSync(path.join(__dirname, '../src', rel), 'utf8')

function rig (createVisibleNow) {
  const state = { t: 1000, seen: [], timers: new Map(), id: 0 }
  const ticker = createVisibleNow({
    intervalMs: 100,
    clock: () => state.t,
    setTimer: (fn) => { state.timers.set(++state.id, fn); return state.id },
    clearTimer: (id) => state.timers.delete(id),
    onNow: (n) => state.seen.push(n)
  })
  const tick = () => { state.t += 100; for (const fn of [...state.timers.values()]) fn() }
  return { state, ticker, tick }
}

test('ticks while visible, none while hidden, refresh at once on return', async (t) => {
  const { createVisibleNow } = await load()
  const { state, ticker, tick } = rig(createVisibleNow)
  ticker.setVisible(true)
  t.alike(state.seen, [], 'first show: no refresh')
  ticker.setVisible(false)
  t.is(state.timers.size, 0, 'hidden: no timer')
  tick(); tick()
  t.alike(state.seen, [], 'hidden: nothing renders')
  state.t = 5000
  ticker.setVisible(true)
  t.alike(state.seen, [5000], 'visible again: refreshed at once')
  tick()
  t.alike(state.seen, [5000, 5100], 'then ticks')
  ticker.setVisible(true)
  t.is(state.timers.size, 1, 'no second timer')
  ticker.setVisible(false)
  t.is(state.timers.size, 0, 'hiding clears the timer')
  tick()
  t.is(state.seen.length, 2, 'no tick after hiding')
  ticker.setVisible(true)
  ticker.stop()
  t.is(state.timers.size, 0, 'stop clears')
})

test('a screen mounted hidden refreshes on its first show', async (t) => {
  const { createVisibleNow } = await load()
  const { state, ticker, tick } = rig(createVisibleNow)
  ticker.setVisible(false)
  t.is(state.timers.size, 0, 'mounted hidden: no timer')
  state.t = 9000
  ticker.setVisible(true)
  t.alike(state.seen, [9000], 'first show after a hidden mount: refreshed at once')
  tick()
  t.alike(state.seen, [9000, 9100], 'then ticks')
  ticker.stop()
})

test('useNow is untouched and useVisibleNow reads ScreenVisible', (t) => {
  const src = read('ui/index.js')
  const plain = src.slice(src.indexOf('export function useNow'), src.indexOf('// useNow for a screen'))
  t.absent(plain.includes('ScreenVisible') || plain.includes('useContext'), 'useNow does not read ScreenVisible')
  t.ok(plain.includes('const timer = setInterval(() => setNow(Date.now()), intervalMs)'), 'default interval as before')
  const vis = src.slice(src.indexOf('export function useVisibleNow'), src.indexOf('// Bottom space'))
  t.ok(vis.includes('useContext(ScreenVisible)') && vis.includes('createVisibleNow'), 'visible variant gates on ScreenVisible')
})

// A hidden tab or a covered stack entry stays mounted, so its minute clock
// pauses with ScreenVisible. ARuaPreview renders before those providers, so
// it keeps the one useNow(60000). Identidade, Sincronizar, ExcluirSemPasskey,
// SorteCard and Momentos stay on useNow.
const MINUTE_USE_NOW = ['useNow(60000)', 'useNow(60 * 1000)']

function count (src, needle) {
  return src.split(needle).length - 1
}

function hasMinuteUseNow (src) {
  return MINUTE_USE_NOW.some((call) => src.includes(call))
}

test('hidden screens pause the minute clock and the excluded ones do not', (t) => {
  const paused = [
    ['screens/Avisos.js', 'useVisibleNow(60000)', 1],
    ['screens/Mensagens.js', 'useVisibleNow(60000)', 1],
    ['screens/Topico.js', 'useVisibleNow(60 * 1000)', 1],
    ['screens/Assunto.js', 'useVisibleNow(60000)', 1],
    ['screens/Recados.js', 'useVisibleNow(60000)', 1],
    ['screens/Salvos.js', 'useVisibleNow(60000)', 1],
    ['screens/Eventos.js', 'useVisibleNow(60 * 1000)', 1],
    ['screens/Visitas.js', 'useVisibleNow(60000)', 1],
    ['screens/Depoimentos.js', 'useVisibleNow(60000)', 2],
    ['screens/Varandinha.js', 'gardenTime(useVisibleNow(60000))', 1],
    ['screens/Citacoes.js', 'useVisibleNow(60000)', 1],
    ['screens/PaginaAjustes.js', 'useVisibleNow(60000)', 1]
  ]
  for (const [rel, call, n] of paused) {
    const src = read(rel)
    t.is(count(src, call), n, rel + ' pauses its minute clock')
    t.absent(hasMinuteUseNow(src), rel + ' no longer calls useNow for the minute')
    t.ok(src.includes('useVisibleNow } from \'../ui\''), rel + ' imports useVisibleNow')
  }
  const rua = read('screens/ARua.js')
  const previewAt = rua.indexOf('export function ARuaPreview')
  const previewEnd = rua.indexOf('\nconst makeStyles', previewAt)
  const preview = rua.slice(previewAt, previewEnd)
  const rest = rua.slice(0, previewAt) + rua.slice(previewEnd)
  t.ok(previewAt > 0 && previewEnd > previewAt, 'ARuaPreview has a body')
  t.is(count(preview, 'useNow(60000)'), 1, 'ARuaPreview keeps exactly one useNow(60000)')
  t.absent(preview.includes('useVisibleNow'), 'ARuaPreview stays on useNow')
  t.absent(hasMinuteUseNow(rest), 'the live A Rua screens do not keep a minute useNow')
  t.is(count(rest, 'useVisibleNow(60000)'), 2, 'PageARua and MemberARua pause')
  t.ok(rua.includes('useNow, useVisibleNow } from \'../ui\''), 'ARua keeps useNow for the preview')
  const kept = [
    ['screens/Identidade.js', 'const now = useNow(60000)'],
    ['screens/Sincronizar.js', 'const now = useNow(1000)'],
    ['screens/ExcluirSemPasskey.js', 'const now = useNow(1000)'],
    ['ui/SorteCard.js', 'const now = useNow(60000)'],
    ['screens/Momentos.js', 'const now = useNow(EXPIRY_TICK_MS)']
  ]
  for (const [rel, call] of kept) {
    const src = read(rel)
    t.is(count(src, call), 1, rel + ' keeps its useNow call')
    t.absent(src.includes('useVisibleNow'), rel + ' was not switched')
  }
})

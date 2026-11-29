// Person-visible sync state: bursts, the hold, and the quiet note.
'use strict'

const test = require('brittle')
const load = () => import('../src/syncState.js')

function ready (track, over = {}) {
  return {
    phase: 'ready',
    online: true,
    wanted: true,
    held: false,
    canTellMetered: true,
    track,
    idleSince: null,
    now: 0,
    ...over
  }
}

test('windows, copy and the empty track', async (t) => {
  const { SYNC_QUIET_MS, SYNC_SHOW_AFTER_MS, NO_SYNC_TRACK, SYNC_PAUSED_TEXT, SYNC_BUSY_TEXT } = await load()
  t.is(SYNC_QUIET_MS, 2000)
  t.is(SYNC_SHOW_AFTER_MS, 3000)
  t.is(SYNC_PAUSED_TEXT, 'Sincronização pausada nos dados móveis')
  t.is(SYNC_BUSY_TEXT, 'Sincronizando…')
  t.ok(Object.isFrozen(NO_SYNC_TRACK))
  t.alike(NO_SYNC_TRACK, { lastAt: null, burstAt: null, linked: false, syncedAt: null })
})

test('foldSyncTrack returns the same object when nothing changed', async (t) => {
  const { NO_SYNC_TRACK, foldSyncTrack } = await load()
  const peer = { runId: 1, peer: true, lastDownloadAt: null }
  t.is(foldSyncTrack(NO_SYNC_TRACK, { now: 50 }), NO_SYNC_TRACK, 'no run and no downloads')
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: null, signals: null, now: 50 }), NO_SYNC_TRACK)
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: false, runId: 1 }, signals: null, now: 50 }), NO_SYNC_TRACK)
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: null, signals: peer, now: 50 }), NO_SYNC_TRACK)
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: true, runId: 1 }, signals: peer, now: 50 }), NO_SYNC_TRACK, 'a once run is not linked')
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: 0, runId: 1 }, signals: peer, now: 50 }), NO_SYNC_TRACK, 'once has to be false')
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: false, runId: 2 }, signals: peer, now: 50 }), NO_SYNC_TRACK, 'another run is not linked')
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: false, runId: '1' }, signals: peer, now: 50 }), NO_SYNC_TRACK, 'run id is strict')
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: false, runId: 1 }, signals: { ...peer, peer: false }, now: 50 }), NO_SYNC_TRACK, 'peer false is not linked')
  t.is(foldSyncTrack(NO_SYNC_TRACK, { active: { once: false, runId: 1 }, signals: { ...peer, peer: 1 }, now: 50 }), NO_SYNC_TRACK, 'only peer true links')

  const linked = foldSyncTrack(NO_SYNC_TRACK, { active: { once: false, runId: 1 }, signals: peer, now: 50 })
  t.alike(linked, { lastAt: null, burstAt: null, linked: true, syncedAt: null })
  t.is(foldSyncTrack(linked, { active: { once: false, runId: 1 }, signals: peer, now: 99999 }), linked, 'a later fold of the same link is the same object')
})

test('a burst follows signal time: open, keep, split, clear', async (t) => {
  const { NO_SYNC_TRACK, SYNC_QUIET_MS, foldSyncTrack } = await load()
  const active = { once: true, runId: 1 }
  const at = (lastDownloadAt) => ({ runId: 1, peer: true, lastDownloadAt })

  const first = foldSyncTrack(NO_SYNC_TRACK, { active, signals: at(5000), now: 1 })
  t.is(first.lastAt, 5000)
  t.is(first.burstAt, 5000, 'the first download opens a burst at the signal time')
  t.is(first.linked, false, 'a once run downloads without linking')
  t.is(foldSyncTrack(first, { active, signals: at(5000), now: 5000 + SYNC_QUIET_MS + 10 }), first, 'the same signal time stays the same object')

  const inside = foldSyncTrack(first, { active, signals: at(5000 + SYNC_QUIET_MS - 1), now: 5000 + 100000 })
  t.is(inside.lastAt, 5000 + SYNC_QUIET_MS - 1)
  t.is(inside.burstAt, 5000, 'a gap under the quiet window keeps the burst')
  t.not(inside, first)

  const again = foldSyncTrack(inside, { active, signals: at(inside.lastAt + SYNC_QUIET_MS), now: inside.lastAt })
  t.is(again.lastAt, inside.lastAt + SYNC_QUIET_MS)
  t.is(again.burstAt, again.lastAt, 'a gap of the quiet window opens a new burst')

  const cleared = foldSyncTrack(again, { active, signals: { runId: 1, peer: true }, now: 1 })
  t.is(cleared.lastAt, null)
  t.is(cleared.burstAt, null, 'a missing download time ends the burst')

  const textTime = foldSyncTrack(NO_SYNC_TRACK, {
    active: { once: false, runId: 1 },
    signals: { runId: 1, peer: true, lastDownloadAt: '5000' },
    now: 1
  })
  t.is(textTime.lastAt, null, 'only a numeric signal time counts')
  t.is(textTime.burstAt, null)
  t.is(textTime.linked, true)
})

test('a quiet end stamps syncedAt and a mid-burst end keeps the earlier one', async (t) => {
  const { NO_SYNC_TRACK, SYNC_QUIET_MS, foldSyncTrack } = await load()
  const active = { once: false, runId: 1 }
  const signals = (lastDownloadAt, peer = true) => ({ runId: 1, peer, lastDownloadAt })

  const linked = foldSyncTrack(NO_SYNC_TRACK, { active, signals: signals(null), now: 10 })
  t.is(linked.linked, true)
  t.is(linked.syncedAt, null)

  const quiet = foldSyncTrack(linked, { active: null, signals: signals(null), now: 4000 })
  t.is(quiet.linked, false)
  t.is(quiet.syncedAt, 4000, 'ending with no download stamps now')

  const back = foldSyncTrack(quiet, { active, signals: signals(8000), now: 1 })
  t.is(back.linked, true)
  t.is(back.lastAt, 8000)
  t.is(back.burstAt, 8000)
  t.is(back.syncedAt, 4000, 'relinking does not move the stamp')
  t.is(foldSyncTrack(back, { active, signals: signals(8000), now: 8000 + SYNC_QUIET_MS + 10 }), back, 'staying linked while quiet keeps the stamp')

  const mid = foldSyncTrack(back, {
    active: { once: true, runId: 1 },
    signals: signals(8000),
    now: 8000 + SYNC_QUIET_MS - 1
  })
  t.is(mid.linked, false)
  t.is(mid.syncedAt, 4000, 'ending inside the quiet window keeps the earlier stamp')

  const back2 = foldSyncTrack(mid, { active, signals: signals(20000), now: 1 })
  const edge = foldSyncTrack(back2, {
    active,
    signals: signals(20000, false),
    now: 20000 + SYNC_QUIET_MS
  })
  t.is(edge.linked, false)
  t.is(edge.syncedAt, 20000 + SYNC_QUIET_MS, 'the quiet window is exclusive at its end')

  const back3 = foldSyncTrack(edge, { active, signals: signals(30000), now: 1 })
  const preempted = foldSyncTrack(back3, { active: { once: false, runId: 2 }, signals: signals(30000), now: 30000 + SYNC_QUIET_MS + 5 })
  t.is(preempted.linked, false, 'a new run id is not the linked run')
  t.is(preempted.syncedAt, 30000 + SYNC_QUIET_MS + 5, 'losing the link to another run while quiet stamps now')
})

test('a closed node connection mid-burst keeps the earlier stamp, and a quiet one stamps now', async (t) => {
  const { NO_SYNC_TRACK, SYNC_QUIET_MS, foldSyncTrack } = await load()
  const active = { once: false, runId: 1 }
  const reset = { runId: null, peer: false, lastDownloadAt: null }

  const linked = foldSyncTrack(NO_SYNC_TRACK, { active, signals: { runId: 1, peer: true, lastDownloadAt: null }, now: 10 })
  const quiet = foldSyncTrack(linked, { active: null, signals: reset, now: 4000 })
  t.is(quiet.syncedAt, 4000)

  const busy = foldSyncTrack(quiet, { active, signals: { runId: 1, peer: true, lastDownloadAt: 9000 }, now: 9000 })
  const closed = foldSyncTrack(busy, { active: null, signals: reset, now: 9000 + SYNC_QUIET_MS - 1 })
  t.is(closed.linked, false)
  t.is(closed.lastAt, null, 'the reset clears the download time')
  t.is(closed.syncedAt, 4000, 'a close inside the quiet window keeps the earlier stamp')

  const back = foldSyncTrack(closed, { active, signals: { runId: 1, peer: true, lastDownloadAt: null }, now: 20000 })
  t.is(back.linked, true)
  const late = foldSyncTrack({ ...back, lastAt: 15000 }, { active: null, signals: reset, now: 15000 + SYNC_QUIET_MS })
  t.is(late.syncedAt, 15000 + SYNC_QUIET_MS, 'a close after the quiet window stamps now')
})

test('sync stays busy until the quiet window and not at it', async (t) => {
  const { SYNC_QUIET_MS, syncBusy } = await load()
  const track = { lastAt: 0, burstAt: 0, linked: false, syncedAt: null }
  t.is(syncBusy(track, SYNC_QUIET_MS - 1), true)
  t.is(syncBusy(track, SYNC_QUIET_MS), false)
  t.is(syncBusy({ lastAt: null, burstAt: null, linked: false, syncedAt: null }, 0), false, 'no download is not busy')
})

test('sync state follows off, offline, paused, syncing, synced, then waiting', async (t) => {
  const { SYNC_QUIET_MS, syncState } = await load()
  const now = 20000
  const busy = { lastAt: now, burstAt: now - 5000, linked: true, syncedAt: 1 }
  const loud = {
    phase: 'starting',
    online: false,
    wanted: false,
    held: true,
    canTellMetered: true,
    track: busy,
    idleSince: 5,
    now
  }
  t.is(syncState(loud), 'off')
  t.is(syncState({ ...loud, phase: 'ready' }), 'off', 'wanted not true is off even while offline')
  t.is(syncState({ ...loud, phase: 'ready', wanted: 1 }), 'off', 'wanted has to be true')
  t.is(syncState({ ...loud, wanted: true }), 'off', 'a phase other than ready is off even while offline')
  t.is(syncState({ ...loud, phase: 'ready', wanted: true }), 'offline', 'offline before paused')
  t.is(syncState({ ...loud, phase: 'ready', wanted: true, online: true, track: { ...busy, linked: false } }), 'paused', 'paused before a download outside the continuous run')
  t.is(syncState({ ...loud, phase: 'ready', wanted: true, online: true }), 'syncing', 'a continuous run the hold has not stopped yet still syncs')
  t.is(syncState({ ...loud, phase: 'ready', wanted: true, online: true, track: { ...busy, lastAt: now - SYNC_QUIET_MS } }), 'synced', 'and is em dia once quiet, until its link ends')
  t.is(syncState({ ...loud, phase: 'ready', wanted: true, online: true, held: false }), 'syncing', 'syncing before synced')
  const quiet = { ...busy, lastAt: now - SYNC_QUIET_MS }
  t.is(syncState({ ...loud, phase: 'ready', wanted: true, online: true, held: false, track: quiet }), 'synced', 'synced before waiting')
  t.is(syncState({
    phase: 'ready',
    online: true,
    wanted: true,
    held: false,
    canTellMetered: true,
    track: { lastAt: now - SYNC_QUIET_MS, burstAt: now - SYNC_QUIET_MS, linked: false, syncedAt: 1 },
    idleSince: null,
    now
  }), 'waiting', 'a finished download without a link or a lease gap is not em dia')
  t.is(syncState(ready({ lastAt: null, burstAt: null, linked: false, syncedAt: null })), 'waiting')
})

test('a hold pauses only when the meter can be read, and a lease gap counts as synced', async (t) => {
  const { NO_SYNC_TRACK, syncState, SYNC_QUIET_MS } = await load()
  const held = ready(NO_SYNC_TRACK, { held: true, canTellMetered: false })
  t.is(syncState(held), 'waiting', 'held without a meter reading is never paused')
  t.is(syncState({ ...held, canTellMetered: 1 }), 'waiting', 'the meter flag has to be true')
  t.is(syncState({ ...held, held: 1, canTellMetered: true }), 'waiting', 'the hold flag has to be true')
  t.is(syncState({ ...held, canTellMetered: true }), 'paused')
  const busy = { lastAt: 10, burstAt: 10, linked: true, syncedAt: null }
  t.is(syncState({ ...held, track: busy, now: 10 }), 'syncing', 'busy while held, but the meter cannot be read')
  t.is(syncState(ready(NO_SYNC_TRACK, { online: null })), 'waiting')
  t.is(syncState(ready(NO_SYNC_TRACK, { online: undefined })), 'waiting')
  t.is(syncState(ready(NO_SYNC_TRACK, { online: false })), 'offline')
  t.is(syncState(ready(NO_SYNC_TRACK, { idleSince: 0 })), 'synced', 'a lease gap with no link is em dia, even at time 0')
  t.is(syncState(ready(NO_SYNC_TRACK, { idleSince: undefined })), 'waiting')
  t.is(syncState(ready(NO_SYNC_TRACK, { idleSince: null })), 'waiting')
  t.is(syncState(ready({ ...NO_SYNC_TRACK, linked: true }, { idleSince: null, now: SYNC_QUIET_MS })), 'synced')
})

test('the note is the pause line, or the syncing line only after the burst has lasted', async (t) => {
  const { syncNote, NO_SYNC_TRACK, SYNC_SHOW_AFTER_MS, SYNC_PAUSED_TEXT, SYNC_BUSY_TEXT } = await load()
  t.alike(syncNote({ state: 'paused', track: NO_SYNC_TRACK, now: 0 }), {
    text: SYNC_PAUSED_TEXT,
    icon: 'pausar',
    help: true
  })
  const track = { lastAt: 9000, burstAt: 1000, linked: true, syncedAt: null }
  t.is(syncNote({ state: 'syncing', track, now: 1000 + SYNC_SHOW_AFTER_MS - 1 }), null)
  t.alike(syncNote({ state: 'syncing', track, now: 1000 + SYNC_SHOW_AFTER_MS }), {
    text: SYNC_BUSY_TEXT,
    icon: 'sinc',
    help: false
  })
  t.is(syncNote({ state: 'syncing', track: { ...track, burstAt: null }, now: 99999 }), null, 'no burst, no line')
  for (const state of ['off', 'offline', 'synced', 'waiting']) {
    t.is(syncNote({ state, track, now: 99999 }), null, state)
  }
})

test('one download stays quiet for the whole busy window', async (t) => {
  const { NO_SYNC_TRACK, SYNC_QUIET_MS, SYNC_SHOW_AFTER_MS, foldSyncTrack, syncState, syncNote } = await load()
  const track = foldSyncTrack(NO_SYNC_TRACK, {
    active: { once: false, runId: 1 },
    signals: { runId: 1, peer: true, lastDownloadAt: 4000 },
    now: 99999
  })
  t.is(track.burstAt, track.lastAt, 'burst length 0')
  const look = (now) => {
    const state = syncState(ready(track, { now }))
    return { state, note: syncNote({ state, track, now }) }
  }
  const busy = look(4000 + SYNC_QUIET_MS - 1)
  t.is(busy.state, 'syncing')
  t.is(busy.note, null, 'a single download never shows while busy')
  const after = look(4000 + SYNC_SHOW_AFTER_MS)
  t.is(after.state, 'synced')
  t.is(after.note, null)
})

test('a download every second shows from 3 s and leaves syncing one quiet window after the last', async (t) => {
  const { NO_SYNC_TRACK, SYNC_QUIET_MS, SYNC_SHOW_AFTER_MS, foldSyncTrack, syncState, syncNote, SYNC_BUSY_TEXT } = await load()
  const active = { once: false, runId: 4 }
  const shown = { text: SYNC_BUSY_TEXT, icon: 'sinc', help: false }
  const look = (track, now) => {
    const state = syncState(ready(track, { now }))
    return { state, note: syncNote({ state, track, now }) }
  }
  const step = (prev, sec) => foldSyncTrack(prev, {
    active,
    signals: { runId: 4, peer: true, lastDownloadAt: 10000 + sec * 1000 },
    now: sec * 60000
  })
  const step0 = step(NO_SYNC_TRACK, 0)
  const step1 = step(step0, 1)
  const step2 = step(step1, 2)
  const step3 = step(step2, 3)
  const step4 = step(step3, 4)
  t.is(step0.lastAt, 10000)
  t.is(step1.lastAt, 11000)
  t.is(step2.lastAt, 12000)
  t.is(step3.lastAt, 13000)
  t.is(step4.lastAt, 14000)
  for (const track of [step0, step1, step2, step3, step4]) t.is(track.burstAt, 10000, 'signal gaps under the quiet window stay one burst')
  t.is(look(step0, 10000).state, 'syncing')
  t.is(look(step0, 10000).note, null)
  t.is(look(step2, 10000 + SYNC_SHOW_AFTER_MS - 1).state, 'syncing')
  t.is(look(step2, 10000 + SYNC_SHOW_AFTER_MS - 1).note, null)
  const shownAt = look(step2, 10000 + SYNC_SHOW_AFTER_MS)
  t.is(shownAt.state, 'syncing')
  t.alike(shownAt.note, shown, 'the line shows from 3 s, between downloads')
  t.alike(look(step4, 14000).note, shown)
  const last = 14000
  t.is(look(step4, last + SYNC_QUIET_MS - 1).state, 'syncing')
  t.alike(look(step4, last + SYNC_QUIET_MS - 1).note, shown)
  const left = look(step4, last + SYNC_QUIET_MS)
  t.is(left.state, 'synced', 'syncing ends a quiet window after the last download')
  t.is(left.note, null)
})

test('last sync time is now only while em dia', async (t) => {
  const { lastSyncedAt, NO_SYNC_TRACK } = await load()
  const track = { lastAt: 1, burstAt: 1, linked: true, syncedAt: 80 }
  t.is(lastSyncedAt({ state: 'synced', track, now: 500 }), 500)
  t.is(lastSyncedAt({ state: 'synced', track: NO_SYNC_TRACK, now: 0 }), 0)
  for (const state of ['off', 'offline', 'paused', 'syncing', 'waiting']) {
    t.is(lastSyncedAt({ state, track, now: 500 }), 80, state)
  }
})

test('paused help names the switch, the last sync and the pull-to-refresh line', async (t) => {
  const { syncPausedHelp } = await load()
  const { HELP } = await import('../src/help.js')
  const { WIFI_ONLY_LABEL } = await import('../src/wifiOnly.js')
  const p1 = 'O aparelho está usando dados móveis (ou uma conexão que o sistema marca como cara). Com "' + WIFI_ONLY_LABEL + '" ligada, o app espera o Wi-Fi para sincronizar sozinho.'
  const none = 'Desde que o app foi aberto, nenhuma sincronização terminou.'
  const p3 = 'Puxar para atualizar sincroniza mesmo com dados móveis, até a conexão mudar.'
  const p4 = 'Para sincronizar sempre, desligue "' + WIFI_ONLY_LABEL + '" em Ajustes.'
  t.is(p3, HELP.wifiOnly.paragraphs[2])
  const now = new Date(2026, 10, 29, 15, 0).getTime()
  const absent = syncPausedHelp({ lastSyncedAt: null, now })
  t.alike(absent, { title: 'Sincronização pausada', paragraphs: [p1, none, p3, p4] })
  t.is(absent.paragraphs[2], HELP.wifiOnly.paragraphs[2])
  for (const at of [undefined, NaN, Infinity]) {
    t.is(syncPausedHelp({ lastSyncedAt: at, now }).paragraphs[1], none)
  }
  const cases = [
    [now, new Date(2026, 10, 29, 9, 5).getTime(), 'Última sincronização: hoje às 09:05.'],
    [now, new Date(2026, 10, 28, 9, 5).getTime(), 'Última sincronização: ontem às 09:05.'],
    [now, new Date(2026, 10, 5, 9, 5).getTime(), 'Última sincronização: 5 nov às 09:05.'],
    [now, new Date(2025, 10, 5, 9, 5).getTime(), 'Última sincronização: 5 nov 2025 às 09:05.'],
    [new Date(2024, 0, 15, 12, 0).getTime(), new Date(2024, 0, 15, 8, 9).getTime(), 'Última sincronização: hoje às 08:09.'],
    [new Date(2024, 0, 15, 12, 0).getTime(), new Date(2024, 0, 14, 8, 9).getTime(), 'Última sincronização: ontem às 08:09.'],
    [new Date(2024, 0, 15, 12, 0).getTime(), new Date(2023, 0, 5, 8, 9).getTime(), 'Última sincronização: 5 jan 2023 às 08:09.']
  ]
  for (const [atNow, at, line] of cases) {
    t.alike(syncPausedHelp({ lastSyncedAt: at, now: atNow }), {
      title: 'Sincronização pausada',
      paragraphs: [p1, line, p3, p4]
    })
  }
})

test('the module source stays pure', (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/syncState.js'), 'utf8')
  t.alike(src.match(/^import .+$/gm), [
    "import { dayHeading } from './format.js'",
    "import { WIFI_ONLY_LABEL } from './wifiOnly.js'"
  ])
  t.absent(src.includes('\u2014'), 'no em dash')
  t.absent(src.includes("from 'react"), 'no react')
  t.absent(src.includes('Platform'), 'no Platform')
  t.ok(src.includes('.toISOString()'), 'dayHeading receives an ISO string')
  t.ok(src.includes('.getHours()') && src.includes('.getMinutes()') && src.includes("padStart(2, '0')"))
  t.absent(src.includes('getUTCHours'))
  t.absent(src.includes('Intl'))
  t.absent(src.includes('toLocale'))
})

test('an out-of-range last sync time reads as none instead of throwing', async (t) => {
  const { syncPausedHelp } = await load()
  t.is(syncPausedHelp({ lastSyncedAt: 1e20, now: Date.now() }).paragraphs[1], 'Desde que o app foi aberto, nenhuma sincronização terminou.')
})

// Derives the person-visible sync state from the sync signals and the
// "Sincronizar só no Wi-Fi" hold. "em dia" draws no note on purpose: the
// note slot under the top bar stays silent while all is well, like
// OfflineNote. Nothing here is stored or sent.

import { dayHeading } from './format.js'
import { WIFI_ONLY_LABEL } from './wifiOnly.js'

// Downloads closer than this are one burst. Busy lasts this long after the latest.
export const SYNC_QUIET_MS = 2000

// A short catch-up stays quiet: the syncing line waits the burst out.
export const SYNC_SHOW_AFTER_MS = 3000

// Frozen singleton: a fold that changes nothing returns this same object.
export const NO_SYNC_TRACK = Object.freeze({
  lastAt: null,
  burstAt: null,
  linked: false,
  syncedAt: null
})

export const SYNC_PAUSED_TEXT = 'Sincronização pausada nos dados móveis'
export const SYNC_BUSY_TEXT = 'Sincronizando…'

// The same object comes back when nothing changed, so a setState bails out.
export function foldSyncTrack (prev, { active, signals, now }) {
  const linked = !!active &&
    active.once === false &&
    !!signals &&
    signals.runId === active.runId &&
    signals.peer === true
  const lastAt = signals && typeof signals.lastDownloadAt === 'number' ? signals.lastDownloadAt : null
  // Burst gaps use the signal timestamps. A late fold must not split a burst.
  let burstAt
  if (lastAt === prev.lastAt) burstAt = prev.burstAt
  else if (lastAt === null) burstAt = null
  else if (prev.lastAt === null || lastAt - prev.lastAt >= SYNC_QUIET_MS) burstAt = lastAt
  else burstAt = prev.burstAt
  // Link ended (hold, lease idle, drop, preemption). Quiet end: this moment
  // is the last time the device was in sync. Mid-burst keeps the earlier stamp.
  // A closed node connection resets the signals (lastDownloadAt null), so the
  // last download seen before the fold decides then.
  let syncedAt = prev.syncedAt
  if (prev.linked && !linked) {
    const lastSeen = lastAt !== null ? lastAt : prev.lastAt
    syncedAt = lastSeen !== null && now - lastSeen < SYNC_QUIET_MS ? prev.syncedAt : now
  }
  const same = lastAt === prev.lastAt &&
    burstAt === prev.burstAt &&
    linked === prev.linked &&
    syncedAt === prev.syncedAt
  if (same) return prev
  return { lastAt, burstAt, linked, syncedAt }
}

export function syncBusy (track, now) {
  return track.lastAt !== null && now - track.lastAt < SYNC_QUIET_MS
}

export function syncState ({ phase, online, wanted, held, canTellMetered, track, idleSince, now }) {
  if (phase !== 'ready' || wanted !== true) return 'off'
  if (online === false) return 'offline'
  // No meter reading: never claim the hold is waiting on mobile data.
  // The hold pauses only once the continuous link ends: its stop waits for a
  // start in flight and is tried once per run, so until then the run syncs.
  if (held === true && canTellMetered === true && !track.linked) return 'paused'
  if (syncBusy(track, now)) return 'syncing'
  // idleSince is the browser node's lease gap after catching up.
  if (track.linked || idleSince != null) return 'synced'
  // Starting, connecting, backoff: only the diagnostic screen tells these apart.
  return 'waiting'
}

export function lastSyncedAt ({ state, track, now }) {
  return state === 'synced' ? now : track.syncedAt
}

export function syncNote ({ state, track, now }) {
  if (state === 'paused') return { text: SYNC_PAUSED_TEXT, icon: 'pausar', help: true }
  // The line appears only once this burst has already lasted. "em dia" stays silent.
  if (state === 'syncing' && track.burstAt !== null && now - track.burstAt >= SYNC_SHOW_AFTER_MS) {
    return { text: SYNC_BUSY_TEXT, icon: 'sinc', help: false }
  }
  return null
}

// Absolute clock time: an open help sheet does not re-render, so a relative
// 'há 5 min' would go stale. Digits come from getHours and getMinutes because
// Hermes and Node disagree on locale time. dayHeading parses String(at), so
// it has to receive the ISO string, never the epoch number.
export function syncPausedHelp ({ lastSyncedAt, now }) {
  let when = 'Desde que o app foi aberto, nenhuma sincronização terminou.'
  const date = new Date(Number.isFinite(lastSyncedAt) ? lastSyncedAt : NaN)
  // An out-of-range time is an invalid Date, and toISOString would throw.
  if (!Number.isNaN(date.getTime())) {
    const hh = String(date.getHours()).padStart(2, '0')
    const mm = String(date.getMinutes()).padStart(2, '0')
    when = 'Última sincronização: ' + dayHeading(date.toISOString(), now) + ' às ' + hh + ':' + mm + '.'
  }
  return {
    title: 'Sincronização pausada',
    paragraphs: [
      'O aparelho está usando dados móveis (ou uma conexão que o sistema marca como cara). Com "' + WIFI_ONLY_LABEL + '" ligada, o app espera o Wi-Fi para sincronizar sozinho.',
      when,
      'Puxar para atualizar sincroniza mesmo com dados móveis, até a conexão mudar.',
      'Para sincronizar sempre, desligue "' + WIFI_ONLY_LABEL + '" em Ajustes.'
    ]
  }
}

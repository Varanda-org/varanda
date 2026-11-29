// The sync state in the note slot under the top bar, in the look of
// OfflineNote. syncState.js decides what shows. Nothing shows while all is
// well ("em dia" is the calm absence of a note) or offline (OfflineNote covers
// that). `inset` adds the Diário top safe-area padding like the other notes.

import { useEffect, useState } from 'react'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useNode, useSyncSignals } from '../node'
import { canTellMetered } from '../online'
import { NO_SYNC_TRACK, foldSyncTrack, lastSyncedAt, syncBusy, syncNote, syncPausedHelp, syncState } from '../syncState'
import { HelpButton } from './Help'
import { useDayWake } from './index'
import { NoteBar } from './NoteBar'
import { space } from './theme'

export function SyncNote ({ inset = false }) {
  const node = useNode()
  const signals = useSyncSignals()
  const insets = useSafeAreaInsets()
  const active = node.sync ? node.sync.active : null
  const auto = node.autoSync || {}
  const [track, setTrack] = useState(NO_SYNC_TRACK)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const at = Date.now()
    setNow(at)
    setTrack((prev) => foldSyncTrack(prev, { active, signals, now: at }))
  }, [active, signals])
  const busy = syncBusy(track, now)
  // The clock ticks only while busy, so a calm screen costs nothing.
  useEffect(() => {
    if (!busy) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [busy])
  // The paused help names the day of the last sync: midnight moves "hoje".
  useDayWake(() => setNow(Date.now()))
  const state = syncState({ phase: node.phase, online: node.online, wanted: auto.wanted, held: auto.held, canTellMetered, track, idleSince: auto.idleSince, now })
  const note = syncNote({ state, track, now })
  if (note === null) return null
  const trailing = note.help
    ? <HelpButton doc={syncPausedHelp({ lastSyncedAt: lastSyncedAt({ state, track, now }), now })} size={18} style={{ marginVertical: -space.xs }} />
    : undefined
  return (
    <NoteBar
      text={note.text}
      icon={note.icon}
      trailing={trailing}
      accessibilityLiveRegion='polite'
      style={inset && { paddingTop: 6 + insets.top }}
    />
  )
}

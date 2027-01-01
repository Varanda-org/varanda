// Web: one module-level store shared by the shell's note and Ajustes, so a tap
// on either already holds the registration read earlier.
/* global localStorage, navigator, MessageChannel */

import { useSyncExternalStore } from 'react'
import { pushCheck, pushKey } from './account'
import { disablePush, enablePush, getPushState, pushSupportNow } from './pushClient'
import { createPushStore } from './push-offer'
import { requestDmOpen, requestDmWake } from './dm-open'
import { vitrineEnabled } from './vitrine/enabled'

/* global __DEV__ */
const VITRINE = vitrineEnabled({ EXPO_PUBLIC_VARANDA_VITRINE: process.env.EXPO_PUBLIC_VARANDA_VITRINE }, typeof __DEV__ !== 'undefined' && __DEV__)

const store = createPushStore({ getPushState, pushKey, pushCheck: checkPush, enablePush, disablePush, pushSupportNow, storage: () => localStorage })

// Probe the active worker at check time: a registration can still be running
// the previous release, even when this window already has the new code.
function workerCaps () {
  return new Promise((resolve) => {
    let port
    let done = false
    const finish = (caps) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { port?.close() } catch {}
      resolve(caps)
    }
    const timer = setTimeout(() => finish(), 1500)
    Promise.resolve().then(async () => {
      const registration = await navigator.serviceWorker.getRegistration()
      if (done) return
      if (!registration?.active || typeof MessageChannel !== 'function') return finish()
      const channel = new MessageChannel()
      port = channel.port1
      port.onmessage = ({ data }) => {
        const caps = data?.caps
        const valid = data?.source === 'varanda-sw' && data.push === 1 && Array.isArray(caps) &&
          (caps.length === 0 || (caps.length === 1 && caps[0] === 'seen-sync'))
        finish(valid ? caps : undefined)
      }
      registration.active.postMessage({ type: 'varanda-push-ping' }, [channel.port2])
    }).catch(() => finish())
  })
}

async function checkPush (args) {
  const caps = await workerCaps()
  return pushCheck(caps === undefined ? args : { ...args, caps })
}

function isDmOpen (d) {
  return d !== null && typeof d === 'object' && !Array.isArray(d) && Object.keys(d).length === 1 && (d.type === 'varanda-dm-open' || d.type === 'varanda-group-open')
}

function inFront () {
  try {
    return document.visibilityState === 'visible' && document.hasFocus() === true
  } catch {
    return false
  }
}

function isDmWake (d) {
  if (d === null || typeof d !== 'object') return false
  const proto = Object.getPrototypeOf(d)
  return (proto === Object.prototype || proto === null) && Reflect.ownKeys(d).length === 1 && d.type === 'varanda-dm-wake'
}

// A click on the DM wake notice (scripts/sw.js) opens Conversas. Only this
// origin's worker posts to navigator.serviceWorker.
try {
  const sw = typeof navigator === 'object' && navigator !== null ? navigator.serviceWorker : null
  if (sw) {
    sw.addEventListener('message', (e) => {
      try {
        if (isDmOpen(e && e.data)) requestDmOpen(e.data.type === 'varanda-group-open' ? 'group' : 'dm')
        if (isDmWake(e && e.data)) {
          // The worker hides the notice only once the app says it took the
          // wake: not before App.js is listening, and not once the person
          // has left this window (any other answer makes it show at once).
          const taken = requestDmWake()
          const port = e.ports && e.ports[0]
          if (port) port.postMessage({ type: taken && inFront() ? 'varanda-dm-wake-ok' : 'varanda-dm-wake-no' })
        }
      } catch {}
    })
  }
} catch {}

export function getPush () {
  return store.getSnapshot()
}

export function subscribePush (fn) {
  return store.subscribe(fn)
}

// `node` lets the read renew a lost subscription; the Vitrine never does.
export function readPush (member, node = null) {
  return store.read(member, VITRINE ? null : node)
}

export function activatePush (arg) {
  return store.activate(arg)
}

export function togglePush (arg) {
  return store.toggle(arg)
}

export function turnOffPush (arg) {
  // Ajustes turns push off before Sair and Recomeçar, which the Vitrine
  // refuses: it must not drop a real subscription this origin already holds.
  if (VITRINE) return Promise.resolve()
  return store.offHere(arg)
}

export function dismissPush () {
  return store.dismiss()
}

// The five functions are stable module references, safe as effect deps.
export function usePush () {
  const { member, state, pending, error, note } = useSyncExternalStore(subscribePush, getPush, getPush)
  return { member, state, pending, error, note, readPush, activatePush, togglePush, turnOffPush, dismissPush }
}

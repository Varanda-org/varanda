// "Sincronizar só no Wi-Fi" also holds post photos (issue #80). With the
// switch on and a metered connection (cellular or expensive,
// online.native.js), a photo not already on the device (the in-memory cache
// or the kept store) is not downloaded by itself: its tile waits for a tap,
// which allows that photo for the rest of the run. Never held: the person's
// own photos, and photos in a layer the person opened on purpose (the
// full-screen viewer). The web never tells metered apart (canTellMetered is
// false), so nothing is held there. Pure: no React, no network module.

export const HELD_LABEL = 'Toque para carregar'
export const HELD_CODE = 'MEDIA_HELD'
export const TAP_ALLOW_MAX = 256

export function mediaHeld ({ wifiOnly, metered, own = false, demand = false }) {
  return wifiOnly !== false && metered === true && own !== true && demand !== true
}

// author and memberKey: hex strings; case does not matter.
export function ownMedia (author, memberKey) {
  return typeof author === 'string' && typeof memberKey === 'string' && memberKey !== '' &&
    author.toLowerCase() === memberKey.toLowerCase()
}

// Thrown in place of the network fetch. Not retryable: the tile waits for a
// tap, never for the automatic retry ladder.
export function heldError () {
  const err = new Error('aguardando Wi-Fi')
  err.code = HELD_CODE
  err.retryable = false
  return err
}

export function isHeld (err) {
  return Boolean(err) && err.code === HELD_CODE
}

// Tiles left on a held photo, by key. When any tile loads that photo (the
// viewer, another tile after a tap), loaded(key) wakes the waiting ones so
// they read it from the cache instead of keeping the placeholder.
export function createHeldWaiters () {
  const waiting = new Map()
  return {
    wait (key, fn) {
      if (typeof key !== 'string' || key === '' || typeof fn !== 'function') return () => {}
      let set = waiting.get(key)
      if (!set) {
        set = new Set()
        waiting.set(key, set)
      }
      const entry = () => fn()
      set.add(entry)
      return () => {
        set.delete(entry)
        if (set.size === 0 && waiting.get(key) === set) waiting.delete(key)
      }
    },
    loaded (key) {
      const set = waiting.get(key)
      if (!set) return
      for (const fn of [...set]) {
        try { fn() } catch {}
      }
    },
    get size () {
      return waiting.size
    }
  }
}

// The keys the person tapped to load. Bounded: past max the oldest tap is
// forgotten, so that photo waits for a tap again if it also left the cache.
export function createTapAllow (max = TAP_ALLOW_MAX) {
  const keys = new Set()
  const limit = Number.isSafeInteger(max) && max > 0 ? max : TAP_ALLOW_MAX
  return {
    has (key) {
      return keys.has(key)
    },
    add (key) {
      if (typeof key !== 'string' || key === '') return
      keys.delete(key)
      keys.add(key)
      while (keys.size > limit) keys.delete(keys.values().next().value)
    },
    clear () {
      keys.clear()
    },
    get size () {
      return keys.size
    }
  }
}

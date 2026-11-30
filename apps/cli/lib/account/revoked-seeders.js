'use strict'

// The account service's ONE copy of the association's seeder revocation
// list (#68, packages/core/lib/seeder-revocations.js). The service does not
// follow the swarm: it learns the list on its own long-lived loopback seeder
// links (pages-writer.js and pages-groups.js attach channel 3 on them) and
// keeps it in <dir>/revoked-seeders.json (0600, store.js). Every pages
// module judges a seeder hello against opts(), so a list adopted on one link
// is what every other link and every short dial (pages-delegate.js,
// pages-notices.js) checks next.
//
// watch(fn): the long-lived links re-run their seeder verdict right after
// each adoption (deferred one tick, so the have answering the list is
// written first; the close that follows can still drop it, which costs
// nothing: the list is already saved, and the seeder offers it again on the
// next link) and every recheckMs, which is how a certificate that
// expires while the link is up ends it. A watcher only ever withdraws a
// verdict; the reconnect is judged by its own hello.
//
// Known limit: an un-revoke (a newer list without the key) does not reach
// the account service through a seeder it already refuses, since channel 3
// is attached only after a verified hello and the account service has no
// other source. The operator removes revoked-seeders.json and its .prev copy
// from the account dir and restarts the service; the next verified link hands the current
// list over again.
//
// Nothing logged ever names a key.

const fs = require('node:fs')
const path = require('node:path')
const { readRevokedSeeders, writeRevokedSeeders, REVOKED_SEEDERS_FILE } = require('@varanda/core/lib/store')
const { SEEDER_RECHECK_MS } = require('@varanda/core/lib/cert')
const { createRevokedSeedersState, verifyRevokedSeeders, compareRevokedSeeders } = require('@varanda/core/lib/seeder-revocations')
const { attachBlocklist, PROTOCOL_REVOKED_SEEDERS } = require('@varanda/core/lib/blocklist-net')
const { held } = require('./guarded-write')

function noop () {}

function refused () {
  const err = new Error('indisponivel')
  err.code = 'indisponivel'
  return err
}

function unreadable () {
  const err = new Error('ilegivel')
  err.code = 'ilegivel'
  return err
}

// What a long-lived pages link needs of the state below.
function isRevokedSeeders (x) {
  return Boolean(x) && typeof x.opts === 'function' && typeof x.attach === 'function' && typeof x.watch === 'function'
}

// The link-down reason for a seeder verdict withdrawn while the link was up.
function lapseReason (reason) {
  if (reason === 'revoked-seeder') return 'seeder-revoked'
  if (reason === 'expired') return 'seeder-cert-expired'
  return 'seeder-cert-invalid'
}

function createAccountRevokedSeeders ({ dir, association, log = noop, now = Date.now, recheckMs = SEEDER_RECHECK_MS, guard = () => true } = {}) {
  if (typeof dir !== 'string' || dir === '') throw new TypeError('dir must be a path')
  if (typeof now !== 'function') throw new TypeError('now must be a function')
  if (!Number.isFinite(recheckMs) || recheckMs <= 0) throw new TypeError('recheckMs must be a positive number')
  if (typeof guard !== 'function') throw new TypeError('guard must be a function')

  const state = createRevokedSeedersState({
    association,
    // Fail closed: a list that once existed but yields nothing valid (torn
    // with no usable copy, wrong shape, not signed for this association)
    // rejects ready(), so the pages links stay off instead of trusting a
    // seeder that list may revoke. Only a list never written is empty. A
    // torn primary with a valid .prev reads as the copy.
    load: () => {
      const stored = readRevokedSeeders(dir)
      if (stored === null) {
        const file = path.join(dir, REVOKED_SEEDERS_FILE)
        if (fs.existsSync(file) || fs.existsSync(file + '.prev')) throw unreadable()
        return null
      }
      if (!verifyRevokedSeeders(stored.snapshot, association).ok) throw unreadable()
      return stored.snapshot
    },
    // A holder that lost the account lock writes nothing; the refused offer
    // keeps the previous list and blocklist-net retries it later. The lock
    // is asked again right before each rename, after the fsync.
    save: (list) => {
      if (!held(guard)) throw refused()
      writeRevokedSeeders(dir, list, {
        beforeRename: () => { if (!held(guard)) throw refused() }
      })
    }
  })
  const watchers = new Set()
  let timer = null
  let closed = false

  return {
    ready: () => state.ready(),
    revoked: () => state.revoked(),
    opts: () => ({ now: now(), revokedSeeders: state.revoked() }),
    attach,
    watch,
    close
  }

  function note (extra) {
    try { log({ event: 'revoked-seeders', ...extra }) } catch {}
  }

  function attach (noise) {
    return attachBlocklist(noise, {
      protocol: PROTOCOL_REVOKED_SEEDERS,
      current: () => state.current(),
      offer,
      compare: compareRevokedSeeders,
      // blocklist-net names the peer's key; this log never does.
      log: (e) => note({ reason: e && e.event, ...(e && typeof e.reason === 'string' ? { why: e.reason } : {}) })
    })
  }

  async function offer (list) {
    const result = await state.offer(list)
    if (result.adopted) {
      const current = state.current()
      note({ reason: 'adotada', seq: current.seq, count: current.revokedSeeders.length })
      setImmediate(runWatchers)
    }
    return result
  }

  function runWatchers () {
    if (closed) return
    for (const fn of [...watchers]) {
      try { fn() } catch {}
    }
  }

  function watch (fn) {
    if (typeof fn !== 'function') throw new TypeError('fn must be a function')
    if (closed) return noop
    watchers.add(fn)
    if (timer === null) {
      timer = setInterval(runWatchers, recheckMs)
      if (timer.unref) timer.unref()
    }
    return function unwatch () {
      watchers.delete(fn)
      if (watchers.size === 0 && timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
  }

  function close () {
    closed = true
    watchers.clear()
    if (timer !== null) clearInterval(timer)
    timer = null
  }
}

module.exports = { createAccountRevokedSeeders, isRevokedSeeders, lapseReason }

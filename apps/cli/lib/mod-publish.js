'use strict'

// Publishes a signed blocklist snapshot from the operator machine (`mod
// block`, `mod publish` and friends) to ONE node: the association's seeder,
// dialed directly by its Noise public key (`seed status` prints it) with
// hyperswarm's joinPeer. The publisher never joins the association's public
// rendezvous topic and never listens, so it never connects to, or is reached
// by, arbitrary peers of the association. Any connection from another key is
// closed at once.
//
// The publisher is a throwaway peer: a temporary data dir, an empty
// corestore (store.replicate only creates the protomux the channels ride
// on, admission.js:173-176) and an ephemeral Noise key, never the moderator
// or the association key. Who sees the operator machine's address: the
// seeder (association infrastructure) and the DHT nodes that route the
// lookup and the connection to the seeder's key. Peers on the topic do not.
//
// Delivery is decided on the seeder's connection only, and needs BOTH, in
// either order of arrival:
// - its admission hello verified it as a seeder of this association: role
//   'seeder' and a seeder certificate from the association for the very
//   Noise key of the connection (the same check as packages/core/lib/sync.js
//   onMessage 'hello'); and
// - its 'varanda/blocklist/1' `have` equals the new snapshot's
//   (moderatorDate, seq) under compareSnapshots AND its `sig` equals the
//   first 32 hex characters of the new snapshot's signature, i.e. it
//   verified and stored THIS snapshot (blocklist-net.js answers with a have
//   only after offer() adopted).
// A `have` from an unverified peer never counts: anyone can echo the have
// the publisher itself sends first. From the seeder the nodes fan the
// snapshot out (C4).
//
// The hidden-posts list (#225) goes the same way on 'varanda/blocklist/2'
// (`protocol: PROTOCOL_HIDDEN`, `snapshot` being the list): its have answers
// for the list. A verified seeder that rejects that channel does not know
// the list yet: publishing stops at once with { delivered: false,
// unsupported: true }.
//
// The association-signed list of revoked seeders (#68) goes the same way
// on 'varanda/blocklist/3' (`protocol: PROTOCOL_REVOKED_SEEDERS`, `snapshot`
// being the list, `compare` seeder-revocations.js compareRevokedSeeders):
// its order is seq alone, so delivery and conflict are decided on seq and
// sig. The seeder's hello is still verified with NO revoked set: this dial
// is how a list, an un-revoke included, reaches a seeder whose own key is
// revoked. Its certificate must still be unexpired by this machine's clock.
//
// Conflict: a verified seeder whose have has the same ordering key
// (moderatorDate and seq, or seq alone on channel 3) but another sig holds
// a DIFFERENT document under that key (the operator restored an old backup
// and signed a new change at a seq already used). The seeder keeps its own
// ('stale' for ours) and the publisher never even sends ours (equal keys),
// so publishing stops at once with { delivered: false, conflict: true }.
//
// Newer (only with `stopOnNewer`, for channel 3): a verified seeder whose
// have orders after ours will never adopt it, so publishing stops at once
// with { delivered: false, newer: true, newerSeq }. Channels 1 and 2 keep
// waiting until timeoutMs, as before.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const b4a = require('b4a')
const Corestore = require('corestore')
const { createSwarm, generateNoiseKeyPair, refuseOverConnectionLimit, attachAdmission } = require('@varanda/core/lib/net')
const { attachBlocklist, SIG_HEX_LENGTH } = require('@varanda/core/lib/blocklist-net')
const { compareSnapshots } = require('@varanda/core/lib/blocklist')
const { seederCertForKey } = require('@varanda/core/lib/cert')

const DEFAULT_TIMEOUT_MS = 30000
// hyperswarm 4 gives up on an explicit peer after a few failed attempts
// (index.js _attemptClientConnections, attempts >= 5); joinPeer again
// re-queues it, and is a no-op while a connection to that key is open or in
// flight (index.js joinPeer, _allConnections.has).
const REDIAL_MS = 2000
// After delivery: how long the connection may take to end gracefully before
// the swarm is destroyed anyway.
const END_WAIT_MS = 2000
const HEX64_RE = /^[0-9a-f]{64}$/

function noop () {}

// offer() of a publisher: whatever a peer sends is not adopted. 'stale' is
// never counted as a bad message by the peer-side rules (blocklist-net.js
// BAD_REASONS), and the publisher's own snapshot stays the one it announces.
async function refuseOffer () {
  return { adopted: false, reason: 'stale', added: new Set(), removed: new Set(), revokedAdded: new Set(), revokedRemoved: new Set() }
}

// Ends the socket and waits (bounded) for it to close, so nothing still
// queued on it is cut by swarm.destroy().
function endGracefully (socket) {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve()
    const timer = setTimeout(resolve, END_WAIT_MS)
    if (timer.unref) timer.unref()
    socket.once('close', () => { clearTimeout(timer); resolve() })
    try {
      socket.end()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

// Resolves { delivered, conflict, unsupported, peers } (plus newer and
// newerSeq with stopOnNewer): delivered is true as
// soon as the verified seeder holds the snapshot, false after timeoutMs
// without that or at once on a conflict or an unknown channel (conflict or
// unsupported true, see the header). `peers`
// counts connections from the seeder's key. Never prints or returns a peer
// address. Everything it opened is closed and the temp dir removed before it
// resolves.
async function publish ({ snapshot, protocol, compare = compareSnapshots, association, seeder, bootstrap, host, timeoutMs = DEFAULT_TIMEOUT_MS, stopOnNewer = false, log = noop } = {}) {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('snapshot required')
  if (typeof seeder !== 'string' || !HEX64_RE.test(seeder)) throw new TypeError('seeder key required')
  if (typeof compare !== 'function') throw new TypeError('compare must be a function')
  const seederKey = b4a.from(seeder, 'hex')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'varanda-mod-'))
  let store = null
  let swarm = null
  let timer = null
  let redial = null
  let peers = 0
  let deliveredOn = null
  let conflict = false
  let unsupported = false
  let newer = false
  let newerSeq = null
  const ownSig = typeof snapshot.signature === 'string' ? snapshot.signature.slice(0, SIG_HEX_LENGTH) : ''
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  try {
    store = new Corestore(path.join(tmp, 'store'))
    await store.ready()
    swarm = createSwarm({ bootstrap, host, keyPair: generateNoiseKeyPair() })
    swarm.on('connection', (socket) => {
      socket.on('error', noop)
      // Only the seeder's key is ever dialed and the swarm never listens;
      // anything else is closed before a channel is opened on it.
      if (!socket.remotePublicKey || !b4a.equals(socket.remotePublicKey, seederKey)) {
        socket.destroy()
        return
      }
      if (refuseOverConnectionLimit(swarm, socket, { log })) return
      peers++
      let verified = false
      let holds = false
      let differs = false
      let refused = false
      let ahead = null
      const check = () => {
        if (!verified || deliveredOn !== null || conflict || unsupported || newer) return
        if (holds) {
          deliveredOn = socket
          resolveDone(true)
        } else if (differs) {
          conflict = true
          resolveDone(false)
        } else if (refused) {
          unsupported = true
          resolveDone(false)
        } else if (ahead !== null) {
          newer = true
          newerSeq = ahead
          resolveDone(false)
        }
      }
      try {
        store.replicate(socket)
        // Blocklist first, before the hello (C2): whichever side opens the
        // channel first is paired.
        const handle = attachBlocklist(socket, {
          protocol,
          current: () => snapshot,
          offer: refuseOffer,
          compare,
          log,
          onhave: (have) => {
            const sameKey = compare(have, snapshot) === 0
            holds = sameKey && have.sig === ownSig
            differs = sameKey && have.sig !== ownSig
            if (stopOnNewer) ahead = compare(have, snapshot) > 0 ? have.seq : null
            check()
          }
        })
        // Refused by a live peer (a transport that went away is not).
        handle.supported.then((ok) => {
          if (ok || socket.destroyed) return
          refused = true
          check()
        }, noop)
        // An empty member hello keeps the seeder from dropping us on its
        // hello timeout before the snapshot is through; ITS hello is what
        // proves it is a seeder of this association.
        attachAdmission(socket, {
          role: 'member',
          have: [],
          log,
          onmessage: (msg, peer) => {
            if (msg.type !== 'hello') return
            // No revoked set (see the header): a revoked seeder must still
            // be able to receive the list that un-revokes it.
            verified = msg.role === 'seeder' &&
              peer.peerKey === seeder &&
              seederCertForKey(peer.remoteCert, peer.peerKey, association).ok
            check()
          }
        })
      } catch (err) {
        log({ event: 'publish-peer-error', error: err.message })
        socket.destroy()
      }
    })
    timer = setTimeout(() => resolveDone(false), timeoutMs)
    // Never swarm.join(topic): only this one key is dialed.
    swarm.joinPeer(seederKey)
    redial = setInterval(() => {
      if (!swarm.destroyed) swarm.joinPeer(seederKey)
    }, REDIAL_MS)
    if (redial.unref) redial.unref()
    const delivered = await done
    if (delivered) await endGracefully(deliveredOn)
    if (stopOnNewer) return { delivered, conflict, unsupported, newer, newerSeq, peers }
    return { delivered, conflict, unsupported, peers }
  } finally {
    if (timer) clearTimeout(timer)
    if (redial) clearInterval(redial)
    if (swarm !== null) {
      try { swarm.leavePeer(seederKey) } catch {}
      try { await swarm.destroy() } catch {}
    }
    if (store !== null) {
      try { await store.close() } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

module.exports = { publish, DEFAULT_TIMEOUT_MS }

// The member's link to a seeder over a WebSocket: Noise initiator with an
// ephemeral key (never the diary key), Hypercore 10 replication on the
// secret stream and the admission channel from @varanda/core/lib/admission
// (never lib/net.js, which loads the node-only network stack).
// Seeder pinning is done on 'connect' by comparing noise.remotePublicKey
// ourselves: @hyperswarm/secret-stream 6.9.2 overwrites the remotePublicKey
// option from the wire under the default XX pattern (index.js:191, 385;
// noise-handshake noise.js:184) and never compares it, so the option is no
// pin. The seeder is then verified exactly as lib/sync.js:864-866 does: hello
// role 'seeder' and seederCertForKey(cert, remote Noise key, association).
// The diary's replication channel is opened only AFTER that verification:
// before it, the stream carries the Protomux and the admission channel alone,
// so an endpoint impersonating a seeder can never request a diary block.
// The transport runs behind a frame guard (./ws-stream.js guardedWsStream,
// MAX_EXTERNAL_FRAME: a member's legitimate batches reach 8 MiB): a frame
// declaring more is cut at its header, before the secret stream allocates
// it, and the link then fails through the ordinary close path.
// Right after the announce, a seeder that opened admission with
// CAP_PEER_PROOF gets one `prove` (@varanda/core lib/peer-proof.js): the
// diary key's signature over this link's own Noise public key.
// The hello is checked with revokedSeeders and the certificate's expiry
// (seederCertNow). Unlike the short DM-family dials, this link has no
// lifetime deadline (the admission timer stops at admission), so while it
// is open a timer re-runs seederCertForKey on the certificate and key taken
// at the hello every seederCertCheckMs and closes the link once it no longer
// passes: a seeder revoked or expired later is dropped, never re-admitted.
const Hypercore = require('hypercore')
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { attachAdmission, CAP_PEER_PROOF } = require('@varanda/core/lib/admission')
const { signPeerProof } = require('@varanda/core/lib/peer-proof')
const { seederCertForKey, SEEDER_RECHECK_MS } = require('@varanda/core/lib/cert')
const { guardedWsStream } = require('./ws-stream')

function noop () {}

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

// Why a re-check withdrew the verdict, in the words the caller's error shows.
const LAPSED = {
  'revoked-seeder': 'semeador revogado',
  expired: 'certificado do semeador vencido'
}

function later (fn, ms) {
  const timer = setTimeout(fn, ms)
  if (timer.unref) timer.unref()
  return timer
}

// revokedSeeders: a Set or a zero-argument function returning one
// synchronously, read at the hello and at every re-check (a getter sees
// lists adopted later); a getter that returns anything else fails the check.
function connectSeeder ({ member, socket, association, seederPublicKey = null, onEvent = noop, timeoutMs = 20000, admitTimeoutMs = timeoutMs, revokedSeeders = null, seederCertNow = Date.now, seederCertCheckMs = SEEDER_RECHECK_MS }) {
  const core = member.core
  const key = member.key
  const { stream: duplex } = guardedWsStream(socket)
  const noise = new NoiseSecretStream(true, duplex, { keyPair: crypto.keyPair() })
  noise.on('error', noop)

  let settled = false
  let resolveAdmitted
  let rejectAdmitted
  const admitted = new Promise((resolve, reject) => {
    resolveAdmitted = resolve
    rejectAdmitted = reject
  })
  // The caller may only look at `admitted` later; its rejection is never
  // unhandled here, and the returned promise still rejects for the caller.
  admitted.catch(noop)
  // One deadline covers the Noise handshake, the verified hello and the
  // admission: a silent endpoint must not keep the link open forever.
  const admitTimer = setTimeout(() => {
    if (!settled) fail(new Error('tempo esgotado: o semeador não admitiu o diário'))
  }, admitTimeoutMs)
  if (admitTimer.unref) admitTimer.unref()

  // The certificate and Noise key the hello verified, and the re-check timer.
  let snapshot = null
  let recheckTimer = null
  let replicating = false // the diary is attached only after a verified hello
  let served = -1 // highest length the seeder reported having for our key
  const waiters = new Set()
  const link = {
    noise,
    peer: null,
    hello: null,
    verified: false,
    proved: false,
    admitted,
    waitServed,
    close
  }

  const onAppend = () => {
    if (link.peer) link.peer.send({ type: 'have', key, length: core.length })
  }

  noise.once('connect', onConnect)
  noise.once('close', onClose)
  return link

  function fail (err) {
    clearTimeout(admitTimer)
    clearTimeout(recheckTimer)
    recheckTimer = null
    if (!settled) {
      settled = true
      rejectAdmitted(err)
    }
    for (const w of waiters) w.reject(err)
    waiters.clear()
    noise.destroy()
  }

  function onConnect () {
    const remote = hex(noise.remotePublicKey)
    if (seederPublicKey !== null && remote !== seederPublicKey) {
      fail(new Error('semeador desconhecido'))
      return
    }
    let peer
    try {
      // Protomux on the stream (in noise.userData) WITHOUT attaching the
      // diary: hypercore 10.38.2 index.js:157-187 creates or reuses the
      // muxer and opens no core channel. core.replicate(noise) later reuses
      // the same muxer (index.js:517-522, guarded by index.js:174).
      Hypercore.createProtocolStream(noise)
      // Our own hello's have reveals the diary key and length to an
      // unverified endpoint: both are public data (the CLI member sends the
      // same), unlike the blocks, which only replicate after verification.
      peer = attachAdmission(noise, {
        role: 'member',
        have: [{ key, length: core.length }],
        onmessage: onMessage
      })
    } catch (err) {
      fail(err)
      return
    }
    link.peer = peer
    core.on('append', onAppend)
    onEvent({ event: 'connected', peerKey: remote })
  }

  // -> the verdict reason (null when ok). A throwing getter or clock is a
  // failed check: never trusted.
  function certReason (cert, noiseHex) {
    try {
      let revoked = revokedSeeders
      if (typeof revokedSeeders === 'function') {
        revoked = revokedSeeders()
        // A getter's answer that is not a Set (nothing, a Promise) is a
        // failed read, never "none revoked"; a Promise's rejection is caught
        // here so it never goes unhandled.
        if (revoked !== null && typeof revoked === 'object' && typeof revoked.then === 'function') {
          Promise.resolve(revoked).catch(noop)
          return 'malformed'
        }
        if (!(revoked instanceof Set)) return 'malformed'
      }
      const r = seederCertForKey(cert, noiseHex, association, { now: seederCertNow(), revokedSeeders: revoked })
      return r.ok ? null : r.reason
    } catch {
      return 'malformed'
    }
  }

  function armRecheck () {
    clearTimeout(recheckTimer)
    recheckTimer = later(recheck, seederCertCheckMs)
  }

  // Only withdraws: the verdict and the link, never a new admission here.
  function recheck () {
    recheckTimer = null
    if (noise.destroyed || snapshot === null) return
    const reason = certReason(snapshot.cert, snapshot.noiseHex)
    if (reason === null) {
      armRecheck()
      return
    }
    link.verified = false
    fail(new Error(LAPSED[reason] || 'semeador não verificado'))
  }

  function onMessage (msg, peer) {
    if (msg.type === 'hello') {
      const noiseHex = hex(noise.remotePublicKey)
      const verified = msg.role === 'seeder' && certReason(msg.cert, noiseHex) === null
      link.hello = msg
      link.verified = verified
      onEvent({ event: 'peer', role: msg.role, peerKey: peer.peerKey, verified })
      if (!verified) {
        fail(new Error('semeador não verificado'))
        return
      }
      // A copy: the hello object is the caller's to look at.
      snapshot = { cert: { ...msg.cert }, noiseHex }
      armRecheck()
      // Verified: only now is the diary attached to the shared muxer.
      try {
        if (!replicating) {
          replicating = true
          core.replicate(noise)
        }
      } catch (err) {
        fail(err)
        return
      }
      announce().catch((err) => fail(err))
      return
    }
    if (msg.key !== key) return
    // Only a verified seeder (hello role 'seeder' with a certificate that
    // verifies for its Noise key, the lib/sync.js:864-866 rule) may move the
    // served length, admit or reject us: without a seederPublicKey pin any
    // endpoint can send have/admitted before or instead of a hello.
    if (link.verified !== true) return
    if (msg.type === 'have' || msg.type === 'admitted') {
      if (msg.type === 'admitted') {
        onEvent({ event: 'admitted', key, length: msg.length })
        clearTimeout(admitTimer)
        if (!settled) {
          settled = true
          resolveAdmitted(msg)
        }
      } else {
        onEvent({ event: 'have', key, length: msg.length })
      }
      if (msg.length > served) served = msg.length
      for (const w of waiters) {
        if (served >= w.length) w.resolve(served)
      }
      return
    }
    if (msg.type === 'rejected') {
      onEvent({ event: 'rejected', key, reason: msg.reason })
      fail(new Error(msg.reason))
    }
  }

  async function announce () {
    const block0 = await member.block(0)
    if (block0 === null || block0.cert === null || typeof block0.cert !== 'object') throw new Error('certificado ausente no bloco 0')
    if (link.peer) {
      link.peer.send({ type: 'announce', key, cert: block0.cert })
      prove()
    }
  }

  // Once per link, to the verified seeder only, when it offered the cap.
  function prove () {
    if (link.proved || !link.verified || (link.peer.remoteCaps & CAP_PEER_PROOF) === 0) return
    link.proved = true
    let proof
    try {
      proof = signPeerProof({ noiseHex: hex(noise.publicKey), keyHex: key, keyPair: member.keyPair })
    } catch {
      return // a member without its secret key stays unproven
    }
    link.peer.send({ type: 'prove', key: proof.key, signer: proof.signer, sig: proof.sig })
  }

  // Resolves with the served length once the seeder reports (have or
  // admitted) at least `length` blocks of our key.
  function waitServed (length) {
    if (served >= length) return Promise.resolve(served)
    if (noise.destroyed) return Promise.reject(new Error('conexão com o semeador encerrada'))
    return new Promise((resolve, reject) => {
      const waiter = {
        length,
        resolve: (n) => {
          clearTimeout(timer)
          waiters.delete(waiter)
          resolve(n)
        },
        reject: (err) => {
          clearTimeout(timer)
          waiters.delete(waiter)
          reject(err)
        }
      }
      const timer = setTimeout(() => waiter.reject(new Error('tempo esgotado: semeador não serviu ' + length + ' blocos')), timeoutMs)
      if (timer.unref) timer.unref()
      waiters.add(waiter)
    })
  }

  function onClose () {
    core.off('append', onAppend)
    fail(new Error('conexão com o semeador encerrada'))
    onEvent({ event: 'closed' })
  }

  function close () {
    noise.destroy()
  }
}

module.exports = { connectSeeder }

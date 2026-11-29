'use strict'

// The kept copy of peeked diaries (`peekKept`, lib/peek-kept.js) as the
// browser node session manages it (lib/session.js): erased on a lock, Sair,
// reset, a block here and a block merged from another device; swept at start
// when expired, even locked; kept across a same-key resume and an unblock.
// No socket is ever opened.
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const seenBlob = require('@varanda/core/lib/seen-blob')
const { createCert, generateAssociationKeyPair } = require('@varanda/core/lib/cert')
const { createBrowserNode } = require('../lib/node')
const { memoryNodeStorage } = require('../lib/node-storage')
const { KEPT_KEY, KEPT_LIMITS, buildKept } = require('../lib/peek-kept')
const { connectClient, errorOf } = require('./helpers/session')
const ops = require('../lib/member-ops')

const hex = (buf) => b4a.toString(buf, 'hex')
const OFFLINE_URL = 'ws://127.0.0.1:9/seeder'
const LOCKED = 'identidade bloqueada: entre com a passkey'
const NOT_ERASED = 'aviso: cópia da espiadinha não apagada'
const X = 'ab'.repeat(32)

function account () {
  const assoc = generateAssociationKeyPair()
  return { assoc, association: hex(assoc.publicKey), keyPair: crypto.keyPair(), storage: memoryNodeStorage() }
}

function openNode (t, a) {
  const node = createBrowserNode({
    storage: a.storage,
    association: a.association,
    seederUrl: OFFLINE_URL,
    createSocket: () => { throw new Error('unexpected socket') },
    writeGate: false
  })
  t.teardown(() => node.close(), { force: true })
  return node
}

// A diary created and certified, the node unlocked and a client connected.
async function sessionNode (t, a = account()) {
  const key = hex(a.keyPair.publicKey)
  const ctx = { storage: a.storage, association: a.association, keyPair: a.keyPair }
  await ops.idCreate(ctx)
  await ops.certAdd(ctx, createCert({ member: key }, a.assoc))
  const node = openNode(t, a)
  await node.setKeyPair(a.keyPair, { prf: crypto.randomBytes(32) })
  const web = await connectClient(node, { timeoutMs: 60000 })
  await web.request('node.info')
  return { ...a, node, web, key }
}

function keptValue (a, { savedAt = Date.now() } = {}) {
  return buildKept([], { association: a.association, owner: hex(a.keyPair.publicKey), now: savedAt })
}

async function seed (a, value = keptValue(a)) {
  await a.storage.writeJson(KEPT_KEY, value)
  return value
}

function sealedBlocks (s, blocks) {
  const seenKey = seenBlob.seenKeyFromSeed(s.keyPair.secretKey.subarray(0, 32), s.association, s.key)
  const doc = { gen: 1, member: s.key, association: s.association, avisos: { own: [], pages: {} }, dm: [], groups: [], blocks, testimonials: [], moments: [] }
  return b4a.toString(seenBlob.seal(doc, seenKey), 'base64')
}

test('a lock keeping the media erases the kept copy', async (t) => {
  const s = await sessionNode(t)
  await seed(s)
  await s.node.clearKeyPair({ keepMedia: true })
  t.is(await s.storage.readJson(KEPT_KEY), null)
})

test('a lock dropping the media (Sair) erases the kept copy', async (t) => {
  const s = await sessionNode(t)
  await seed(s)
  await s.node.clearKeyPair()
  t.is(await s.storage.readJson(KEPT_KEY), null)
})

test('reset erases the kept copy', async (t) => {
  const s = await sessionNode(t)
  await seed(s)
  await s.node.reset()
  t.is(await s.storage.readJson(KEPT_KEY), null)
})

test('block.set on erases the kept copy, block.set off keeps it', async (t) => {
  const s = await sessionNode(t)
  await seed(s)
  t.is((await s.web.request('block.set', { key: X, on: true })).changed, true)
  t.is(await s.storage.readJson(KEPT_KEY), null, 'a block')

  const value = await seed(s)
  t.is((await s.web.request('block.set', { key: X, on: false })).changed, true)
  t.alike(await s.storage.readJson(KEPT_KEY), value, 'an unblock')
})

test('a seen.merge bringing a block from another device erases the kept copy', async (t) => {
  const s = await sessionNode(t)
  const value = await seed(s)
  const same = await s.web.request('seen.merge', { blob: sealedBlocks(s, []), avisos: { own: [] }, unchanged: false })
  t.is(same.blocksChanged, false)
  t.alike(await s.storage.readJson(KEPT_KEY), value, 'no block change: kept')

  const r = await s.web.request('seen.merge', { blob: sealedBlocks(s, [{ key: X, on: true, t: 100 }]), avisos: { own: [] }, unchanged: false })
  t.is(r.blocksChanged, true)
  t.is(await s.storage.readJson(KEPT_KEY), null)
})

test('an expired entry is swept at start while locked, a fresh one stays', async (t) => {
  const a = account()
  await seed(a, keptValue(a, { savedAt: Date.now() - KEPT_LIMITS.ttlMs - 60000 }))
  const node = openNode(t, a)
  await connectClient(node, { timeoutMs: 60000 })
  // close() awaits the start sweep.
  await node.close()
  t.is(await a.storage.readJson(KEPT_KEY), null, 'expired: cleared with no key')

  const b = account()
  const value = await seed(b)
  const again = openNode(t, b)
  await connectClient(again, { timeoutMs: 60000 })
  await again.close()
  t.alike(await b.storage.readJson(KEPT_KEY), value, 'fresh: kept')
})

test('a same-key resume after a restart keeps a fresh entry', async (t) => {
  const first = await sessionNode(t)
  const value = await seed(first)
  await first.node.close()

  const node = openNode(t, first)
  await node.setKeyPair(first.keyPair, { prf: crypto.randomBytes(32) })
  const web = await connectClient(node, { timeoutMs: 60000 })
  await web.request('node.info')
  t.alike(await first.storage.readJson(KEPT_KEY), value)
})

test('a failing erase does not fail the lock: a warning, and the identity is locked', async (t) => {
  const s = await sessionNode(t)
  await seed(s)
  const writeJson = s.storage.writeJson
  s.storage.writeJson = async (key, value) => {
    if (key === KEPT_KEY) throw new Error('disco cheio')
    return writeJson.call(s.storage, key, value)
  }
  t.teardown(() => { s.storage.writeJson = writeJson })
  await s.node.clearKeyPair({ keepMedia: true })
  t.ok(s.web.events.some((e) => e.name === 'warning' && e.data.line.includes(NOT_ERASED)), 'warned')
  const err = await errorOf(s.web.request('block.set', { key: X, on: true }))
  t.is(err && err.message, LOCKED)
})

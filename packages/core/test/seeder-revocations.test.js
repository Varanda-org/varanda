'use strict'

// lib/seeder-revocations.js: the list bytes (golden vector), every rejection
// of verifyRevokedSeeders, the accept / compare order by seq, the stored
// wrapper reader, the atomic adoption queue and that the module stays pure.
const test = require('brittle')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const rs = require('../lib/seeder-revocations')

const coreRoot = path.join(__dirname, '..')
const LF = '\n'

// Golden vector: association seed = 32 bytes 0x01 (the same association
// key as the blocklist golden vector).
const GOLDEN_ASSOC = '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c'
const REVOKED_SEEDERS_SIGNATURE = 'efae6efc4eddefa1e250e1562ec548b8ab6c13c199d5b66f4f4a9296224ebeb45f4e3f539404a4f69e015f4357496f6e10124c2e881df43fef5930548fc3e504'
const DATE = '2026-11-30T12:00:00.000Z'
const DATE2 = '2026-12-01T12:00:00.000Z'
const A = 'ab'.repeat(32)
const C = 'cd'.repeat(32)
const E = 'ef'.repeat(32)

function setup (assocKp = crypto.keyPair()) {
  const assocHex = b4a.toString(assocKp.publicKey, 'hex')
  const list = (seq, revokedSeeders = [], date = DATE) => rs.createRevokedSeeders({ seq, date, revokedSeeders }, assocKp)
  // Signs any object over its payload, for lists create would refuse.
  const resign = (o) => ({ ...o, signature: b4a.toString(crypto.sign(rs.revokedSeedersPayload(o), assocKp.secretKey), 'hex') })
  return { assocKp, assocHex, list, resign }
}

function hexKey (i) {
  return i.toString(16).padStart(64, '0')
}

test('revoked-seeders golden vector', (t) => {
  t.is(rs.REVOKED_SEEDERS_PREFIX, 'varanda-revoked-seeders-v1')
  t.alike(rs.REVOKED_SEEDERS_KEYS, ['v', 'seq', 'date', 'revokedSeeders', 'association', 'signature'])
  t.is(rs.MAX_REVOKED_SEEDERS, 256)
  t.is(rs.MAX_REVOKED_SEEDERS_BYTES, 24576)
  const assocKp = crypto.keyPair(b4a.alloc(32, 1))
  t.is(b4a.toString(assocKp.publicKey, 'hex'), GOLDEN_ASSOC)
  const l = rs.createRevokedSeeders({ seq: 1, date: DATE, revokedSeeders: [C, A.toUpperCase()] }, assocKp)
  t.alike(Object.keys(l), rs.REVOKED_SEEDERS_KEYS)
  t.alike(l, {
    v: 1,
    seq: 1,
    date: DATE,
    revokedSeeders: [A, C],
    association: GOLDEN_ASSOC,
    signature: REVOKED_SEEDERS_SIGNATURE
  })
  const expected = b4a.from(['varanda-revoked-seeders-v1', '1', DATE, A + ',' + C, GOLDEN_ASSOC].join(LF), 'utf8')
  t.ok(b4a.equals(rs.revokedSeedersPayload(l), expected))
  t.ok(crypto.verify(expected, b4a.from(REVOKED_SEEDERS_SIGNATURE, 'hex'), assocKp.publicKey), 'signature over the hand-built payload')
  t.is(rs.validateRevokedSeedersShape(l), null)
  t.alike(rs.verifyRevokedSeeders(l, GOLDEN_ASSOC), { ok: true })
  t.alike(rs.verifyRevokedSeeders(l, GOLDEN_ASSOC.toUpperCase()), { ok: true })
  t.alike(rs.verifyRevokedSeeders(JSON.parse(JSON.stringify(l)), GOLDEN_ASSOC), { ok: true }, 'survives JSON')

  // an empty list is an '' line
  const empty = rs.createRevokedSeeders({ seq: 7, date: DATE }, assocKp)
  t.alike(empty.revokedSeeders, [])
  t.is(b4a.toString(rs.revokedSeedersPayload(empty), 'utf8'), ['varanda-revoked-seeders-v1', '7', DATE, '', GOLDEN_ASSOC].join(LF))
  t.alike(rs.verifyRevokedSeeders(empty, GOLDEN_ASSOC), { ok: true })
})

test('createRevokedSeeders normalizes and refuses bad input', (t) => {
  const { assocKp, assocHex, list } = setup()
  const l = list(2, [E, A, C, A.toUpperCase(), C])
  t.alike(l.revokedSeeders, [A, C, E], 'lowercase, sorted, distinct')
  t.is(l.association, assocHex)
  t.alike(rs.verifyRevokedSeeders(l, assocHex), { ok: true })

  const now = rs.createRevokedSeeders({ seq: 1 }, assocKp)
  t.ok(Number.isFinite(Date.parse(now.date)) && new Date(now.date).toISOString() === now.date, 'default date is canonical')
  t.alike(now.revokedSeeders, [])

  const full = Array.from({ length: rs.MAX_REVOKED_SEEDERS }, (_, i) => hexKey(i))
  const max = list(1, full)
  t.is(max.revokedSeeders.length, 256)
  t.ok(b4a.byteLength(JSON.stringify(max)) <= rs.MAX_REVOKED_SEEDERS_BYTES)
  t.alike(rs.verifyRevokedSeeders(max, assocHex), { ok: true })
  t.is(list(1, [...full, full[0].toUpperCase(), full[1]]).revokedSeeders.length, 256, 'repeats do not count toward the cap')

  t.exception.all(() => list(0), /seq/)
  t.exception.all(() => list(1.5), /seq/)
  t.exception.all(() => list('1'), /seq/)
  t.exception.all(() => list(Number.MAX_SAFE_INTEGER + 1), /seq/)
  t.exception.all(() => rs.createRevokedSeeders({}, assocKp), /seq/)
  t.exception.all(() => rs.createRevokedSeeders(undefined, assocKp), /seq/)
  t.exception.all(() => list(1, [], 'today'), /date/)
  t.exception.all(() => list(1, [], '2026-11-30'), /date/)
  t.exception.all(() => list(1, 'x'), /revokedSeeders/)
  t.exception.all(() => list(1, ['zz']), /revokedSeeders/)
  t.exception.all(() => list(1, [A.slice(2)]), /revokedSeeders/)
  t.exception.all(() => list(1, [A + '00']), /revokedSeeders/)
  t.exception.all(() => list(1, [1]), /revokedSeeders/)
  t.exception.all(() => list(1, [...full, hexKey(256)]), /revokedSeeders/, '257 keys')
  t.exception.all(() => rs.createRevokedSeeders({ seq: 1 }), /key pair/)
  t.exception.all(() => rs.createRevokedSeeders({ seq: 1 }, {}), /key pair/)
  t.exception.all(() => rs.createRevokedSeeders({ seq: 1 }, { publicKey: assocKp.publicKey, secretKey: b4a.alloc(32) }), /key pair/)
  for (const fn of [() => list(0), () => list(1, ['zz']), () => rs.createRevokedSeeders({ seq: 1 }, {})]) {
    try { fn() } catch (err) { t.ok(err instanceof TypeError, err.message) }
  }
})

test('verifyRevokedSeeders rejections', (t) => {
  const { assocHex, list, resign } = setup()
  const l = list(3, [A, C])
  t.alike(rs.verifyRevokedSeeders(l, assocHex), { ok: true })
  const without = { ...l }
  delete without.date
  const full = Array.from({ length: rs.MAX_REVOKED_SEEDERS + 1 }, (_, i) => hexKey(i))
  const malformed = {
    'missing key': without,
    'extra key': { ...l, moderator: assocHex },
    'v 2': resign({ ...l, v: 2 }),
    'v as string': resign({ ...l, v: '1' }),
    'seq 0': resign({ ...l, seq: 0 }),
    'negative seq': resign({ ...l, seq: -1 }),
    'seq as string': resign({ ...l, seq: '3' }),
    'fractional seq': resign({ ...l, seq: 1.5 }),
    'unsafe seq': resign({ ...l, seq: 2 ** 53 }),
    'bad date': resign({ ...l, date: '2026-13-01T00:00:00.000Z' }),
    'non-canonical date': resign({ ...l, date: '2026-11-30' }),
    'unsorted keys': resign({ ...l, revokedSeeders: [C, A] }),
    'duplicate keys': resign({ ...l, revokedSeeders: [A, A] }),
    'uppercase key': resign({ ...l, revokedSeeders: [A.toUpperCase(), C] }),
    'short key': resign({ ...l, revokedSeeders: [A.slice(2)] }),
    'non-hex key': resign({ ...l, revokedSeeders: ['zz'.repeat(32)] }),
    'key not a string': { ...l, revokedSeeders: [1] },
    'keys not an array': { ...l, revokedSeeders: A },
    '257 keys': resign({ ...l, revokedSeeders: full }),
    'uppercase association': { ...l, association: l.association.toUpperCase() },
    'short association': { ...l, association: l.association.slice(2) },
    'uppercase signature': { ...l, signature: l.signature.toUpperCase() },
    'short signature': { ...l, signature: l.signature.slice(2) },
    'non-hex signature': { ...l, signature: 'zz' + l.signature.slice(2) },
    'an array': [l],
    'a class instance': Object.assign(new (class X {})(), l),
    null: null,
    'a string': JSON.stringify(l)
  }
  for (const [name, v] of Object.entries(malformed)) {
    t.alike(rs.verifyRevokedSeeders(v, assocHex), { ok: false, reason: 'malformed' }, name)
    t.is(rs.validateRevokedSeedersShape(v), 'malformed', name)
  }
  t.alike(rs.verifyRevokedSeeders(l, 'zz'), { ok: false, reason: 'malformed' }, 'bad association argument')
  t.alike(rs.verifyRevokedSeeders(l, null), { ok: false, reason: 'malformed' })
  t.alike(rs.verifyRevokedSeeders(l, assocHex.slice(2)), { ok: false, reason: 'malformed' })

  // another association
  const other = setup()
  t.alike(rs.verifyRevokedSeeders(l, other.assocHex), { ok: false, reason: 'untrusted-association' })
  t.alike(rs.verifyRevokedSeeders(other.list(9, [A]), assocHex), { ok: false, reason: 'untrusted-association' })
  t.alike(rs.verifyRevokedSeeders({ ...other.list(1, [C, A]), seq: 0 }, assocHex), { ok: false, reason: 'malformed' }, 'malformed comes first')
  t.alike(rs.verifyRevokedSeeders({ ...other.list(9, [A]), association: assocHex }, assocHex), { ok: false, reason: 'bad-signature' }, 'another key claiming this association')

  // tampering
  t.alike(rs.verifyRevokedSeeders({ ...l, revokedSeeders: [A] }, assocHex), { ok: false, reason: 'bad-signature' }, 'a key dropped')
  t.alike(rs.verifyRevokedSeeders({ ...l, revokedSeeders: [A, C, E] }, assocHex), { ok: false, reason: 'bad-signature' }, 'a key added')
  t.alike(rs.verifyRevokedSeeders({ ...l, revokedSeeders: [] }, assocHex), { ok: false, reason: 'bad-signature' }, 'emptied')
  t.alike(rs.verifyRevokedSeeders({ ...l, seq: 4 }, assocHex), { ok: false, reason: 'bad-signature' }, 'seq raised')
  t.alike(rs.verifyRevokedSeeders({ ...l, date: DATE2 }, assocHex), { ok: false, reason: 'bad-signature' }, 'date changed')
  t.alike(rs.verifyRevokedSeeders({ ...l, signature: list(3, [A, C], DATE2).signature }, assocHex), { ok: false, reason: 'bad-signature' })
  // the association's seeder-certificate or blocklist signatures use other
  // prefixes: a signature over the bare lines without the prefix fails
  const { assocKp } = setup(crypto.keyPair(b4a.alloc(32, 9)))
  const noPrefix = rs.createRevokedSeeders({ seq: 1, date: DATE, revokedSeeders: [A] }, assocKp)
  const bare = b4a.from(['1', DATE, A, noPrefix.association].join(LF), 'utf8')
  const forged = { ...noPrefix, signature: b4a.toString(crypto.sign(bare, assocKp.secretKey), 'hex') }
  t.alike(rs.verifyRevokedSeeders(forged, noPrefix.association), { ok: false, reason: 'bad-signature' }, 'prefix is part of the payload')
})

test('verifyRevokedSeeders checks a plain copy and never throws', (t) => {
  const { assocHex, list } = setup()
  const l = list(2, [A])
  let reads = 0
  const flipping = { ...l }
  // read 0 is the live shape check, read 1 fills the copy; any later live
  // read would see [C] and fail the signature, so ok proves the copy is used
  Object.defineProperty(flipping, 'revokedSeeders', { enumerable: true, get: () => (reads++ === 1 ? [A] : [C]) })
  t.alike(rs.verifyRevokedSeeders(flipping, assocHex), { ok: true }, 'the signature is checked on the copy')
  t.is(reads, 2, 'no live read after the copy')
  const throwing = { ...l }
  Object.defineProperty(throwing, 'seq', { enumerable: true, get () { throw new Error('boom') } })
  t.alike(rs.verifyRevokedSeeders(throwing, assocHex), { ok: false, reason: 'malformed' })
  t.is(rs.validateRevokedSeedersShape(throwing), 'malformed')
  const proxy = new Proxy(l, { ownKeys () { throw new Error('boom') } })
  t.alike(rs.verifyRevokedSeeders(proxy, assocHex), { ok: false, reason: 'malformed' })
})

test('acceptRevokedSeeders and compareRevokedSeeders order by seq', (t) => {
  const { assocHex, list } = setup()
  const l1 = list(1, [A])
  const l2 = list(2, [A, C])
  const l2b = list(2, [E], DATE2)
  const l5 = list(5, [])

  t.alike(rs.acceptRevokedSeeders(null, l1, assocHex), { ok: true }, 'first list')
  t.alike(rs.acceptRevokedSeeders(undefined, l1, assocHex), { ok: true })
  t.alike(rs.acceptRevokedSeeders(l1, l2, assocHex), { ok: true }, 'higher seq')
  t.alike(rs.acceptRevokedSeeders(l2, l5, assocHex), { ok: true }, 'higher seq with an empty list un-revokes')
  t.alike(rs.acceptRevokedSeeders(l2, l2, assocHex), { ok: false, reason: 'same' })
  t.alike(rs.acceptRevokedSeeders(l2, JSON.parse(JSON.stringify(l2)), assocHex), { ok: false, reason: 'same' })
  t.alike(rs.acceptRevokedSeeders(l2, l1, assocHex), { ok: false, reason: 'stale' }, 'lower seq')
  t.alike(rs.acceptRevokedSeeders(l2, l2b, assocHex), { ok: false, reason: 'stale' }, 'equal seq, another signature: the stored one stays')
  t.alike(rs.acceptRevokedSeeders(l2b, l2, assocHex), { ok: false, reason: 'stale' })
  t.alike(rs.acceptRevokedSeeders(l1, { ...l2, revokedSeeders: [C] }, assocHex), { ok: false, reason: 'bad-signature' })
  t.alike(rs.acceptRevokedSeeders(l1, setup().list(9), assocHex), { ok: false, reason: 'untrusted-association' })
  t.alike(rs.acceptRevokedSeeders(l1, { ...l2, extra: 1 }, assocHex), { ok: false, reason: 'malformed' })
  t.alike(rs.acceptRevokedSeeders(l1, null, assocHex), { ok: false, reason: 'malformed' })

  t.ok(rs.compareRevokedSeeders(l1, l2) < 0)
  t.ok(rs.compareRevokedSeeders(l5, l2) > 0)
  t.is(rs.compareRevokedSeeders(l2, l2b), 0, 'seq alone')
  t.ok(rs.compareRevokedSeeders(null, l1) < 0)
  t.ok(rs.compareRevokedSeeders(l1, null) > 0)
  t.is(rs.compareRevokedSeeders(null, null), 0)
  t.ok(rs.compareRevokedSeeders({ seq: 3, moderatorDate: '' }, { seq: 4 }) < 0, 'have messages')
  t.is(rs.compareRevokedSeeders({}, null), 0, 'missing seq is 0')
  t.is(rs.compareRevokedSeeders({ seq: 'x' }, { seq: 1.5 }), 0)
  const throwing = {}
  Object.defineProperty(throwing, 'seq', { get () { throw new Error('boom') } })
  t.is(rs.compareRevokedSeeders(throwing, l1), 0, 'never throws')
})

test('revokedSeederSet and revokedSeedersFrom', (t) => {
  const { assocHex, list } = setup()
  const l = list(4, [C, A])
  t.alike([...rs.revokedSeederSet(l)], [A, C])
  t.is(rs.revokedSeederSet(null).size, 0)
  t.is(rs.revokedSeederSet({}).size, 0)

  t.alike([...rs.revokedSeedersFrom({ v: 1, snapshot: l }, assocHex)], [A, C])
  t.alike([...rs.revokedSeedersFrom(JSON.parse(JSON.stringify({ v: 1, snapshot: l })), assocHex.toUpperCase())], [A, C])
  const empties = {
    null: null,
    undefined,
    'v 2': { v: 2, snapshot: l },
    'no snapshot': { v: 1 },
    'snapshot null': { v: 1, snapshot: null },
    'the bare list': l,
    'forged keys': { v: 1, snapshot: { ...l, revokedSeeders: [A, C, E] } },
    'forged seq': { v: 1, snapshot: { ...l, seq: 5 } },
    'another association': { v: 1, snapshot: setup().list(4, [A]) },
    'malformed snapshot': { v: 1, snapshot: { ...l, revokedSeeders: [C, A] } },
    'an array': [l]
  }
  for (const [name, w] of Object.entries(empties)) {
    const out = rs.revokedSeedersFrom(w, assocHex)
    t.ok(out instanceof Set && out.size === 0, name)
  }
  t.is(rs.revokedSeedersFrom({ v: 1, snapshot: l }, 'zz').size, 0, 'bad association argument')
  const throwing = { v: 1 }
  Object.defineProperty(throwing, 'snapshot', { enumerable: true, get () { throw new Error('boom') } })
  t.is(rs.revokedSeedersFrom(throwing, assocHex).size, 0, 'never throws')
})

test('createRevokedSeedersState: load, offer, atomic adoption', async (t) => {
  const { assocHex, list } = setup()
  t.exception.all(() => rs.createRevokedSeedersState({ association: 'zz', save () {} }), /association/)
  t.exception.all(() => rs.createRevokedSeedersState({ association: assocHex }), /save/)
  t.exception.all(() => rs.createRevokedSeedersState(), /association/)
  try { rs.createRevokedSeedersState({ association: assocHex }) } catch (err) { t.ok(err instanceof TypeError) }

  const saved = []
  const state = rs.createRevokedSeedersState({ association: assocHex.toUpperCase(), load: async () => null, save: async (l) => { saved.push(l.seq) } })
  await state.ready()
  t.is(state.current(), null)
  const live = state.revoked()
  t.is(live.size, 0)

  let r = await state.offer(list(1, [A, C]))
  t.is(r.adopted, true)
  t.is(r.reason, null)
  t.alike([...r.added].sort(), [A, C])
  t.is(r.removed.size, 0)
  t.is(state.current().seq, 1)
  t.is(state.revoked(), live, 'one live Set')
  t.alike([...live].sort(), [A, C])

  r = await state.offer(list(3, [C, E]))
  t.is(r.adopted, true)
  t.alike([...r.added], [E])
  t.alike([...r.removed], [A])
  t.alike([...live].sort(), [C, E], 'the held Set follows')

  r = await state.offer(list(3, [C, E]))
  t.alike({ adopted: r.adopted, reason: r.reason, added: r.added.size, removed: r.removed.size }, { adopted: false, reason: 'same', added: 0, removed: 0 })
  r = await state.offer(list(3, [A], DATE2))
  t.alike([r.adopted, r.reason], [false, 'stale'], 'equal seq, another signature')
  r = await state.offer(list(2, []))
  t.alike([r.adopted, r.reason], [false, 'stale'], 'lower seq')
  r = await state.offer({ ...list(4, [A]), revokedSeeders: [] })
  t.alike([r.adopted, r.reason], [false, 'bad-signature'])
  r = await state.offer(setup().list(9, [A]))
  t.alike([r.adopted, r.reason], [false, 'untrusted-association'])
  r = await state.offer('junk')
  t.alike([r.adopted, r.reason], [false, 'malformed'])
  t.alike(saved, [1, 3], 'only adopted lists are saved')

  r = await state.offer(list(4, []))
  t.is(r.adopted, true)
  t.alike([...r.removed].sort(), [C, E])
  t.is(live.size, 0, 'an empty list un-revokes')

  // a copy is adopted: changing the offered object afterwards changes nothing
  const l6 = list(6, [A])
  await state.offer(l6)
  l6.revokedSeeders.push(E)
  t.alike(state.current().revokedSeeders, [A])
  t.alike(rs.verifyRevokedSeeders(state.current(), assocHex), { ok: true })
})

test('createRevokedSeedersState: racing offers compare inside the queue', async (t) => {
  const { assocHex, list } = setup()
  const saved = []
  const state = rs.createRevokedSeedersState({
    association: assocHex,
    save: (l) => new Promise((resolve) => setTimeout(() => { saved.push(l.seq); resolve() }, 20))
  })
  const [r3, r2] = await Promise.all([state.offer(list(3, [A])), state.offer(list(2, [C]))])
  t.is(r3.adopted, true)
  t.alike([r2.adopted, r2.reason], [false, 'stale'], 'the lower seq loses even though both started on an empty state')
  t.alike(saved, [3])
  const [r4, r5] = await Promise.all([state.offer(list(4, [C])), state.offer(list(5, [E]))])
  t.ok(r4.adopted && r5.adopted)
  t.alike([...r5.removed], [C])
  t.is(state.current().seq, 5)
  t.alike(saved, [3, 4, 5])
})

test('createRevokedSeedersState: a failing save keeps the previous list', async (t) => {
  const { assocHex, list } = setup()
  let fail = false
  const saved = []
  const state = rs.createRevokedSeedersState({
    association: assocHex,
    save: async (l) => {
      if (fail) throw new Error('disk full')
      saved.push(l.seq)
    }
  })
  await state.offer(list(1, [A]))
  fail = true
  await t.exception(state.offer(list(2, [C])), /disk full/)
  t.is(state.current().seq, 1)
  t.alike([...state.revoked()], [A])
  fail = false
  const r = await state.offer(list(2, [C]))
  t.is(r.adopted, true, 'the queue survives a failed save')
  t.alike([...r.added], [C])
  t.alike([...r.removed], [A])
  t.alike(saved, [1, 2])
})

test('createRevokedSeedersState: stored lists', async (t) => {
  const { assocHex, list } = setup()
  const l2 = list(2, [A])

  const good = rs.createRevokedSeedersState({ association: assocHex, load: () => l2, save () {} })
  await good.ready()
  t.is(good.current().seq, 2)
  t.alike([...good.revoked()], [A])
  t.alike((await good.offer(list(1, [C]))).reason, 'stale', 'a lower seq than the stored list')

  const other = setup()
  const foreign = rs.createRevokedSeedersState({ association: assocHex, load: async () => other.list(9, [C]), save () {} })
  await foreign.ready()
  t.is(foreign.current(), null, 'a stored list of another association is ignored')
  t.is(foreign.revoked().size, 0)
  t.is((await foreign.offer(list(1, [A]))).adopted, true)

  const tampered = rs.createRevokedSeedersState({ association: assocHex, load: async () => ({ ...l2, revokedSeeders: [] }), save () {} })
  await tampered.ready()
  t.is(tampered.current(), null, 'a stored list that does not verify is ignored')

  const junk = rs.createRevokedSeedersState({ association: assocHex, load: async () => 'junk', save () {} })
  await junk.ready()
  t.is(junk.current(), null)

  const noLoad = rs.createRevokedSeedersState({ association: assocHex, save () {} })
  await noLoad.ready()
  t.is(noLoad.current(), null)

  const broken = rs.createRevokedSeedersState({ association: assocHex, load: async () => { throw new Error('io') }, save () {} })
  await t.exception(broken.ready(), /io/)
  await t.exception(broken.offer(list(5, [A])), /io/, 'a failed load fails every offer')
  await t.exception(broken.offer(list(6, [A])), /io/)
  t.is(broken.current(), null)
  t.is(broken.revoked().size, 0)
})

test('the module is pure: no fs, no network', (t) => {
  const code = [
    "const Module = require('node:module')",
    'const asked = []',
    'const load = Module._load',
    'Module._load = function (request, parent, ...rest) { asked.push([request, parent ? parent.filename : null]); return load.call(this, request, parent, ...rest) }',
    "require('./lib/seeder-revocations.js')",
    'process.stdout.write(JSON.stringify({ asked, cached: Object.keys(require.cache) }))'
  ].join('\n')
  const r = spawnSync(process.execPath, ['-e', code], { cwd: coreRoot, encoding: 'utf8' })
  t.is(r.status, 0, r.stderr)
  const { asked, cached } = JSON.parse(r.stdout)
  const own = asked.filter(([, parent]) => parent === path.join(coreRoot, 'lib', 'seeder-revocations.js')).map(([id]) => id)
  t.alike(own.sort(), ['./cert', 'b4a', 'hypercore-crypto'], 'own requires')
  const all = asked.map(([id]) => id)
  for (const id of ['./blocklist', 'net', 'node:net', 'http', 'node:http', 'https', 'node:https', 'tls', 'node:tls', 'dgram', 'node:dgram']) {
    t.absent(all.includes(id), 'not required: ' + id)
  }
  for (const frag of ['/hyperswarm/', '/hyperdht/', '/node_modules/hypercore/']) {
    t.absent(cached.some((p) => p.includes(frag)), 'not loaded: ' + frag)
  }
})

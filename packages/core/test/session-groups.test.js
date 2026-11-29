'use strict'

const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { createClient, createServerDispatcher, validateResponse, validateEvent } = require('@varanda/rpc')
const { tmpDir } = require('./helpers/tmp')
const { newSession, failure } = require('./helpers/net')
const { createCert, createIssuerCert, createUsernameRecord } = require('../lib/cert')
const { groupJoinRecord } = require('../lib/records')
const member = require('../lib/member')
const store = require('../lib/store')
const groups = require('../lib/group')
const { sealMedia } = require('../lib/group-media')

const BOOTSTRAP = ['127.0.0.1:49737']
const OTHER = 'ab'.repeat(32)
const hex = (key) => b4a.toString(key, 'hex')

async function connect (t, session, { timeoutMs = 90000, hold = null } = {}) {
  const requests = []
  const held = []
  const events = []
  const dispatcher = createServerDispatcher({
    handlers: session.handlers,
    send (message, text) {
      if (message.event) {
        t.ok(validateEvent(message).ok, 'valid event envelope')
        events.push({ event: message.event, data: message.data })
      } else {
        t.ok(validateResponse(message).ok, 'valid response envelope')
        if (requests.some((r) => r.id === message.id && r.method === hold)) {
          held.push(message)
          return
        }
      }
      queueMicrotask(() => client.receive(JSON.parse(text)))
    },
    onProtocolError: () => t.fail('unexpected protocol error')
  })
  const client = createClient({
    timeoutMs,
    send (message, text) {
      requests.push(message)
      queueMicrotask(() => dispatcher.receive(JSON.parse(text)))
    }
  })
  session.attach(dispatcher.emit)
  t.teardown(() => {
    client.close()
    dispatcher.close()
  }, { force: true })
  await client.request('session.open')
  return { call: (method, params) => client.request(method, params), client, events, requests, held }
}

// A community of `m` (protocol v2: every group lives in one), its events
// cleared.
async function communityOf (m) {
  const { community } = await m.call('community.create', { name: 'Bairro', join: 'open' })
  m.events.splice(0)
  return community
}

async function person (t, { kp = crypto.keyPair(), name = 'Ana', cert = true } = {}) {
  const dataDir = tmpDir(t)
  const association = hex(kp.publicKey)
  const session = newSession(t, { dataDir, association, bootstrap: BOOTSTRAP })
  const link = await connect(t, session)
  const { publicKey } = await link.call('identity.create')
  if (cert) {
    await link.call('cert.add', { cert: createCert({ member: publicKey }, kp) })
    await link.call('profile.set', { name })
  }
  return { dataDir, association, session, publicKey, kp, ...link }
}

// Replication uses in-process streams, without opening sockets or a DHT.
async function exchange (from, to) {
  const a = await store.openStore(from.dataDir)
  const b = await store.openStore(to.dataDir)
  let left
  let right
  try {
    const copies = []
    for await (const dk of a.list()) {
      const source = a.get({ discoveryKey: dk, writable: false })
      await source.ready()
      const target = b.get({ key: source.key, writable: false })
      await target.ready()
      copies.push({ source, target })
    }
    left = a.replicate(true)
    right = b.replicate(false)
    left.pipe(right).pipe(left)
    for (const { source, target } of copies) {
      for (let seq = 0; seq < source.contiguousLength; seq++) {
        await target.get(seq, { raw: true, timeout: 10000 })
      }
    }
  } finally {
    if (left) left.destroy()
    if (right) right.destroy()
    await b.close()
    await a.close()
  }
}

async function headerTime (m, group) {
  return member.withIdentity(m, async ({ store: s }) => {
    const local = store.readGroups(m.dataDir).find((g) => g.group === group)
    const core = await store.openGroupWriter(s, local.nonce)
    return (await core.get(0)).at
  })
}

test('group create, idempotent join, list, info and members expose every field', async (t) => {
  const m = await person(t)
  const issuer = crypto.keyPair()
  const issuerCert = createIssuerCert({ issuer: hex(issuer.publicKey) }, m.kp)
  await m.call('username.add', { record: createUsernameRecord({ member: m.publicKey, username: 'ana' }, issuer, issuerCert) })
  t.alike(await m.call('group.list'), { groups: [], total: 0 })
  const community = await communityOf(m)
  const general = (await m.call('group.list')).groups[0].group
  const created = await m.call('group.create', { name: 'Horta', join: 'open', community })
  t.alike(Object.keys(created), ['group'])
  t.ok(/^[0-9a-f]{64}$/.test(created.group))
  const { group } = created
  const log = await m.call('log.read')
  t.alike(await m.call('group.join', { group }), { state: 'member' })
  t.alike(await m.call('group.join', { group }), { state: 'member' })
  t.alike(await m.call('log.read'), log, 'joining again appends no diary record')
  const summary = { group, name: 'Horta', image: null, imageAuthor: null, join: 'open', role: 'creator', members: 1, community }
  const geral = { group: general, name: 'Geral', image: null, imageAuthor: null, join: 'open', role: 'creator', members: 1, community }
  t.alike(await m.call('group.list'), { groups: [geral, summary].sort((x, y) => x.name < y.name ? -1 : 1), total: 2 })
  t.alike(await m.call('group.list', { offset: 2, limit: 1 }), { groups: [], total: 2 })
  t.alike(await m.call('group.info', { group }), { ...summary, about: null, creator: m.publicKey, state: 'member', orphan: false, visibility: 'public', memberInvite: false })
  t.alike(await m.call('group.members', { group }), {
    members: [{ member: m.publicKey, name: 'Ana', username: 'ana', admin: true, banned: false, joinedAt: await headerTime(m, group) }],
    total: 1
  })
  t.alike(await m.call('group.members', { group, offset: 1 }), { members: [], total: 1 })
  t.alike(await m.call('group.requests', { group }), { requests: [], total: 0 })
  t.alike(await m.call('group.read', { group }), { items: [], next: null, hidden: 0, incomplete: false, sealed: 0, epoch: null, state: 'ok', firstUnread: null })
  t.alike(m.events.map((e) => e.data.group), [group, community, group, group], 'group.create also announces its community')
  t.alike(m.session.internal, [])
})

test('foruns e enquetes are refused on the core node, never ignored, nothing written', async (t) => {
  const NO = { code: 'USAGE', message: 'leitura sob demanda só na versão web' }
  const m = await person(t)
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community: await communityOf(m) })
  await m.call('group.post', { group, text: 'um' })
  const target = { writer: group, seq: 1 }
  const before = await m.call('group.read', { group })
  t.alike(await failure(m.call('group.post', { group, text: 'tópico', topic: true })), NO)
  t.alike(await failure(m.call('group.post', { group, text: 'tópico', topic: true, poll: ['a', 'b'] })), NO)
  t.alike(await failure(m.call('group.read', { group, marks: true })), NO)
  t.alike(await failure(m.call('group.read', { group, topic: target })), NO)
  t.alike(await failure(m.call('group.choose', { group, target, pick: 0 })), NO)
  t.alike(await failure(m.call('group.topics', { group })), NO)
  t.alike(await failure(m.call('group.voters', { group, target })), NO)
  t.alike(await m.call('group.read', { group }), before, 'nothing written')
})

test('group.post fwd 1 on the core node writes a forward that reads back as fwd 1', async (t) => {
  const m = await person(t)
  const community = await communityOf(m)
  for (const visibility of ['public', 'private']) {
    const { group } = await m.call('group.create', { name: 'Encaminhar', join: 'approval', visibility, community })
    await m.call('group.post', { group, text: 'comum' })
    await m.call('group.post', { group, text: 'encaminhada', fwd: 1 })
    const page = await m.call('group.read', { group })
    t.alike(page.items.map((i) => [i.text, i.fwd]), [['encaminhada', 1], ['comum', 0]], visibility)
  }
})

test('group posts serialize, page with cursors and retain hidden items', async (t) => {
  const m = await person(t)
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community: await communityOf(m) })
  const replyTo = { writer: group, seq: 1 }
  t.alike(await Promise.all([
    m.call('group.post', { group, text: 'um' }),
    m.call('group.post', { group, text: 'dois', replyTo }),
    m.call('group.post', { group, text: 'três' })
  ]), [{ seq: 1 }, { seq: 2 }, { seq: 3 }])
  const page = await m.call('group.read', { group, limit: 2 })
  t.is(page.items.length, 2)
  for (const [index, text] of ['três', 'dois'].entries()) {
    const item = page.items[index]
    t.is(new Date(item.at).toISOString(), item.at)
    t.alike(item, {
      writer: group,
      diary: m.publicKey,
      seq: 3 - index,
      at: item.at,
      text,
      fwd: 0,
      replyTo: index === 1 ? replyTo : null,
      media: null,
      card: null,
      hidden: false,
      name: 'Ana',
      username: null
    })
  }
  t.alike(page.next, { at: page.items[1].at, writer: group, seq: 2 })
  t.is(page.hidden, 0)
  t.is(page.incomplete, false)
  const older = await m.call('group.read', { group, limit: 2, before: page.next })
  t.alike(older, {
    items: [{ writer: group, diary: m.publicKey, seq: 1, at: older.items[0].at, text: 'um', fwd: 0, replyTo: null, media: null, card: null, hidden: false, name: 'Ana', username: null }],
    next: null,
    hidden: 0,
    incomplete: false,
    sealed: 0,
    epoch: null,
    state: 'ok'
  })
  t.alike(await m.call('group.hide', { group, target: { writer: group, seq: 2 }, on: true }), { ok: true })
  const hidden = await m.call('group.read', { group, limit: 2 })
  t.alike(hidden, { ...page, items: [page.items[0], { ...page.items[1], text: '', hidden: true }], hidden: 1 })
  t.alike(await m.call('group.hide', { group, target: { writer: group, seq: 2 }, on: false }), { ok: true })
  t.alike(await m.call('group.read', { group, limit: 2 }), page)
  await member.withIdentity(m, async ({ diary }) => {
    await store.appendRecord(diary, groupJoinRecord({ group, writer: OTHER, on: true }))
  })
  t.alike(await m.call('group.read', { group, limit: 2 }), { ...page, incomplete: true })
  t.alike(m.session.internal, [])
})

test('group requests, admission, administration, bans, metadata and leave through RPC', async (t) => {
  const a = await person(t)
  const b = await person(t, { kp: a.kp, name: 'Bia' })
  const community = await communityOf(a)
  const { group } = await a.call('group.create', { name: 'Horta', join: 'approval', community })
  await exchange(a, b)
  await b.call('community.join', { community })
  b.events.splice(0)
  t.alike(await b.call('group.join', { group }), { state: 'requested' })
  const log = await b.call('log.read')
  t.alike(await b.call('group.join', { group }), { state: 'requested' })
  t.alike(await b.call('log.read'), log)
  const denied = { code: 'USAGE', message: 'sem permissão no grupo' }
  t.alike(await failure(b.call('group.post', { group, text: 'cedo' })), denied)
  t.alike(await failure(b.call('group.requests', { group })), denied)
  await exchange(b, a)
  const joinedAt = await headerTime(b, group)
  t.alike(await a.call('group.requests', { group }), {
    requests: [{ member: b.publicKey, name: 'Bia', username: null, at: joinedAt }], total: 1
  })
  t.alike(await a.call('group.requests', { group, offset: 1, limit: 1 }), { requests: [], total: 1 })
  t.alike(await a.call('group.admit', { group, member: b.publicKey, on: true }), { ok: true })
  t.alike(await a.call('group.requests', { group }), { requests: [], total: 0 })
  await exchange(a, b)
  const { seq } = await b.call('group.post', { group, text: 'olá' })
  await exchange(b, a)
  const writer = store.readGroups(b.dataDir).find((g) => g.group === group).writer
  const read = await a.call('group.read', { group })
  t.alike(read, {
    items: [{ writer, diary: b.publicKey, seq, at: read.items[0].at, text: 'olá', fwd: 0, replyTo: null, media: null, card: null, hidden: false, name: 'Bia', username: null }],
    next: null,
    hidden: 0,
    incomplete: false,
    sealed: 0,
    epoch: null,
    state: 'ok',
    firstUnread: null
  })
  t.alike(await a.call('group.admin', { group, member: b.publicKey, on: true }), { ok: true })
  const admins = await a.call('group.members', { group })
  t.is(admins.total, 2)
  t.alike(admins.members.find((m) => m.member === b.publicKey), {
    member: b.publicKey, name: 'Bia', username: null, admin: true, banned: false, joinedAt
  })
  t.alike(await failure(a.call('group.ban', { group, member: b.publicKey, on: true })), denied)
  t.alike(await a.call('group.admin', { group, member: b.publicKey, on: false }), { ok: true })
  t.alike(await a.call('group.ban', { group, member: b.publicKey, on: true }), { ok: true })
  t.alike((await a.call('group.members', { group })).members.find((m) => m.member === b.publicKey), {
    member: b.publicKey, name: 'Bia', username: null, admin: false, banned: true, joinedAt
  })
  t.alike(await a.call('group.ban', { group, member: b.publicKey, on: false }), { ok: true })
  t.alike(await a.call('group.meta', { group, name: 'Jardim', join: 'open' }), { ok: true })
  t.alike(await a.call('group.info', { group }), {
    group, name: 'Jardim', about: null, image: null, imageAuthor: null, join: 'open', creator: a.publicKey, role: 'creator', members: 2, state: 'member', community, orphan: false, visibility: 'public', memberInvite: false
  })
  await exchange(a, b)
  t.alike(await b.call('group.leave', { group }), { state: 'left' })
  t.alike(await b.call('group.leave', { group }), { state: 'left' }, 'a repeated leave answers the state and writes nothing')
  t.alike(await failure(b.call('group.post', { group, text: 'depois' })), denied)
  t.alike(await b.call('group.info', { group }), {
    group, name: 'Jardim', about: null, image: null, imageAuthor: null, join: 'open', creator: a.publicKey, role: 'left', members: 1, state: 'left', community, orphan: false, visibility: 'public', memberInvite: false
  })
  t.alike([a.session.internal, b.session.internal], [[], []])
})

test('group errors map to USAGE and NOT_FOUND without leaking internals', async (t) => {
  const m = await person(t, { cert: false })
  t.alike(await failure(m.call('group.create', { name: 'Horta', join: 'open', community: OTHER })), {
    code: 'USAGE', message: 'grave o certificado de membro antes de publicar'
  })
  for (const method of ['group.info', 'group.read', 'group.members', 'group.requests', 'group.leave']) {
    t.alike(await failure(m.call(method, { group: OTHER })), { code: 'NOT_FOUND', message: 'grupo não encontrado' })
  }
  // A join of a root not held yet is recorded as pending, so it needs the
  // certificate a published join requires.
  t.alike(await failure(m.call('group.join', { group: OTHER })), {
    code: 'USAGE', message: 'grave o certificado de membro antes de publicar'
  })
  t.alike(await failure(m.call('group.meta', { group: OTHER })), { code: 'USAGE', message: 'nada a alterar' })
  t.alike(await failure(m.call('group.post', { group: OTHER, text: 'x', seen: null })), { code: 'USAGE', message: 'parâmetro desconhecido' })
  const original = member.groupCreate
  try {
    for (const message of ['sem permissão no grupo', 'limite de grupos atingido', 'nada a alterar', 'limite do grupo atingido']) {
      member.groupCreate = async () => { throw new Error(message) }
      t.alike(await failure(m.call('group.create', { name: 'Horta', join: 'open', community: OTHER })), { code: 'USAGE', message })
    }
  } finally {
    member.groupCreate = original
  }
  t.alike(m.events, [])
  t.alike(m.session.internal, [])
})

test('a timeout after a group append is uncertain and rereading finds one post', async (t) => {
  const m = await person(t)
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community: await communityOf(m) })
  const link = await connect(t, m.session, { timeoutMs: 1000, hold: 'group.post' })
  const error = await link.call('group.post', { group, text: 'uma vez' }).catch((err) => err)
  t.is(error.code, 'TIMEOUT')
  t.is(error.uncertain, true)
  t.is(link.held.length, 1, 'the append completed before the response was lost')
  t.alike(link.held[0].result, { seq: 1 })
  t.is(link.requests.filter((r) => r.method === 'group.post').length, 1, 'no automatic retry')
  const page = await m.call('group.read', { group })
  t.is(page.items.length, 1)
  t.is(page.items[0].seq, 1)
  t.is(page.items[0].text, 'uma vez')
  t.is(link.client.receive(link.held[0]), false, 'a late response does not revive the request')
  t.alike(await m.call('group.read', { group }), page)
  t.alike(m.session.internal, [])
})

test('group reports retain the core signing restriction and node.info has no capabilities', async (t) => {
  const m = await person(t)
  const params = { nonce: 'a'.repeat(43), target: OTHER, reason: 'outro', seq: 1, quote: 'texto' }
  const signed = await m.call('report.sign', params)
  t.ok(/^[0-9a-f]{128}$/.test(signed.signature) && /^[0-9a-f]{64}$/.test(signed.signer), 'a post report is signed')
  t.alike(Object.keys(signed).sort(), ['signature', 'signer'])
  t.alike(await failure(m.call('report.sign', { ...params, writer: OTHER, group: OTHER })), { code: 'USAGE', message: 'no nó core, só denúncia de publicação ou de conta' })
  t.alike(await m.call('node.info'), {
    publicKey: m.publicKey, memberCert: true, followCount: 0, sync: { state: 'idle' }, publicDht: false, postEdit: true
  })
})

test('every community method is registered, community.link is gone, and each mutation announces its affected keys', async (t) => {
  const kp = crypto.keyPair()
  const a = await person(t, { kp })
  const b = await person(t, { kp, name: 'Bia' })
  const methods = ['community.create', 'community.join', 'community.leave', 'community.admit', 'community.ban', 'community.meta', 'community.about', 'community.admin', 'community.members', 'community.requests', 'community.info', 'community.list']
  for (const method of methods) t.is(typeof a.session.handlers[method], 'function', method)
  t.is(a.session.handlers['community.link'], undefined, 'community.link is not registered')
  const keys = () => a.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group).sort()
  const { community, group: general } = await a.call('community.create', { name: 'Bairro', join: 'open' })
  t.alike(keys(), [community, general].sort(), 'create: the community and Geral')
  const { group } = await a.call('group.create', { name: 'Horta', join: 'open', community })
  t.alike(keys(), [community, group].sort(), 'group.create: the group and its community')
  t.alike(await a.call('community.meta', { community, name: 'Bairro Novo' }), { ok: true })
  t.alike(keys(), [community], 'meta: the community only')
  await exchange(a, b)
  const joined = await b.call('community.join', { community })
  t.is(joined.state, 'member')
  t.is(joined.group, general, 'join answers Geral')
  t.alike(b.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group).sort(), [community, general].sort(), 'join: the community and Geral')
  await exchange(b, a)
  t.alike(await a.call('community.admin', { community, member: b.publicKey, on: true }), { community, member: b.publicKey, on: true })
  const adminKeys = keys()
  t.ok(adminKeys.includes(community) && adminKeys.includes(general) && adminKeys.includes(group), 'admin: the community and every local group of it')
  t.alike(await a.call('community.ban', { community, member: b.publicKey, on: true }).catch((err) => err.message), 'sem permissão na comunidade', 'an admin cannot be banned')
  a.events.splice(0)
  t.alike(await a.call('community.admin', { community, member: b.publicKey, on: false }), { community, member: b.publicKey, on: false })
  a.events.splice(0)
  t.alike(await a.call('community.ban', { community, member: b.publicKey, on: true }), { ok: true })
  const banKeys = keys()
  t.ok(banKeys.includes(community) && banKeys.includes(general) && banKeys.includes(group), 'ban: the community and every local group of it')
  const info = await a.call('community.info', { community })
  t.is(info.community, community)
  t.is(info.name, 'Bairro Novo')
  t.is(info.general, general)
  t.ok(info.groups.some((g) => g.group === group), 'the catalogue names the group')
  t.ok((await a.call('community.list')).communities.some((c) => c.community === community))
  t.ok((await a.call('community.members', { community })).total >= 1)
  t.is((await a.call('community.requests', { community })).total, 0)
  t.alike(await failure(a.call('community.link', { community, group, on: true })), { code: 'USAGE', message: 'método desconhecido' }, 'community.link is unknown')
  t.alike(await failure(b.call('community.info', { community: group })), { code: 'NOT_FOUND', message: 'comunidade não encontrada' })
  // B has not seen the ban yet: its leave lands and announces C and every
  // local group of C.
  b.events.splice(0)
  t.alike(await b.call('community.leave', { community }), { state: 'left' })
  const leaveKeys = b.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group)
  t.ok(leaveKeys.includes(community) && leaveKeys.includes(general), 'leave: the community and its local groups')
  t.alike([a.session.internal, b.session.internal], [[], []])
})

test('group.about and community.about are registered, write once per change and announce the key', async (t) => {
  const m = await person(t)
  for (const method of ['group.about', 'community.about']) t.is(typeof m.session.handlers[method], 'function', method)
  const keys = () => m.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group).sort()
  const { community } = await m.call('community.create', { name: 'Bairro', join: 'open' })
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community })
  keys()
  t.alike(await m.call('group.about', { group, about: 'Horta da praça' }), { ok: true })
  t.alike(keys(), [group], 'group.about: the group')
  t.is((await m.call('group.info', { group })).about, 'Horta da praça')
  t.alike(await m.call('community.about', { community, about: 'Vizinhos' }), { ok: true })
  t.alike(keys(), [community], 'community.about: the community')
  t.is((await m.call('community.info', { community })).about, 'Vizinhos')
  t.alike(await m.call('group.about', { group, about: null }), { ok: true })
  t.is((await m.call('group.info', { group })).about, null)
  t.absent('about' in (await m.call('group.list')).groups.find((g) => g.group === group), 'group.list rows carry no about')
  t.is((await failure(m.call('group.about', { group, about: ' com espaço' }))).code, 'USAGE', 'a malformed description is refused')
  t.alike(m.session.internal, [])
})

test('group.rekey: a private group rotates for its creator, a public one is refused', async (t) => {
  const m = await person(t)
  const { community } = await m.call('community.create', { name: 'Bairro', join: 'open' })
  const { group } = await m.call('group.create', { name: 'Segredo', join: 'open', visibility: 'private', community })
  const info = await m.call('group.info', { group })
  t.is(info.visibility, 'private')
  t.is(info.join, 'approval')
  t.is(info.name, 'Segredo')
  t.alike((await m.call('group.read', { group })).epoch, { writer: group, seq: 1 })
  const r = await m.call('group.rekey', { group })
  t.is(r.group, group)
  t.alike(Object.keys(r).sort(), ['epoch', 'group'], 'only the kid, never a key')
  t.alike((await m.call('group.read', { group })).epoch, r.epoch, 'the new epoch is in use')
  const pub = await m.call('group.create', { name: 'Praça', join: 'open', community })
  t.alike(await failure(m.call('group.rekey', { group: pub.group })), { code: 'USAGE', message: 'grupo público não usa chave' })
  t.ok(m.events.some((e) => e.event === 'groups.changed' && e.data.group === group), 'groups.changed after rekey')
  t.alike(m.session.internal, [])
})

test('group.invitePolicy and community.invitePolicy flip the flag and announce the key', async (t) => {
  const m = await person(t)
  const { community } = await m.call('community.create', { name: 'Bairro', join: 'open' })
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community })
  m.events.splice(0)
  t.alike(await m.call('group.invitePolicy', { group, members: true }), { ok: true })
  t.alike(m.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group), [group])
  t.is((await m.call('group.info', { group })).memberInvite, true)
  t.alike(await failure(m.call('group.invitePolicy', { group, members: true })), { code: 'USAGE', message: 'nada a alterar' })
  t.alike(await m.call('community.invitePolicy', { community, members: true }), { ok: true })
  t.alike(m.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group), [community])
  t.is((await m.call('community.info', { community })).memberInvite, true)
  t.alike(m.session.internal, [])
})

test('group media is refused before opening the store or writing', async (t) => {
  const session = newSession(t, { dataDir: tmpDir(t), association: OTHER, bootstrap: BOOTSTRAP })
  const link = await connect(t, session)
  const media = [{ core: OTHER, mime: 'image/png', start: 1, blocks: 1, bytes: 1, sha256: OTHER, width: 1, height: 1 }]
  const denied = { code: 'USAGE', message: 'mídia disponível só na versão web' }
  for (const params of [{ media }, { media, sealed: false }]) {
    t.alike(await failure(link.call('group.post', { group: OTHER, text: 'foto', ...params })), denied, 'no identity is needed for the media refusal')
  }
  t.alike(await failure(link.call('group.post', { group: OTHER, text: 'foto', sealed: true })), { code: 'USAGE', message: 'parâmetro inválido: sealed' }, 'sealed without media fails validation')
  const m = await person(t)
  const community = await communityOf(m)
  for (const visibility of ['public', 'private']) {
    const { group } = await m.call('group.create', { name: 'Fotos', join: 'approval', visibility, community })
    const privateItem = { core: OTHER, start: 1, ...sealMedia(b4a.from('fixture'), { plainMime: 'image/gif', w: 1, h: 1 }).item }
    const before = await m.call('group.read', { group })
    const log = await m.call('log.read')
    const length = await member.withIdentity(m, async ({ store: s }) => {
      const local = store.readGroups(m.dataDir).find((g) => g.group === group)
      return (await store.openGroupWriter(s, local.nonce)).length
    })
    m.events.splice(0)
    for (const params of [{ media }, { media: [privateItem], sealed: true }]) {
      t.alike(await failure(m.call('group.post', { group, text: 'foto', ...params })), denied)
    }
    t.alike(await m.call('group.read', { group }), before)
    t.alike(await m.call('log.read'), log)
    t.alike(m.events, [], 'no change event')
    const posted = await m.call('group.post', { group, text: 'texto', sealed: false })
    t.is(posted.seq, length, 'refusals append no writer record')
  }
  t.alike(session.internal, [])
  t.alike(m.session.internal, [])
})

test('group.read copies v2 public and opened private media, and clears hidden media', async (t) => {
  const m = await person(t)
  const community = await communityOf(m)
  for (const visibility of ['public', 'private']) {
    const { group } = await m.call('group.create', { name: 'Fotos', join: 'approval', visibility, community })
    const plain = { core: OTHER, mime: 'image/png', start: 1, blocks: 1, bytes: 1, sha256: OTHER, width: 1, height: 1 }
    const media = visibility === 'public'
      ? [plain, { ...plain, start: 2, mime: 'image/gif' }]
      : [{ core: OTHER, start: 1, ...sealMedia(b4a.from('fixture'), { plainMime: 'image/gif', w: 1, h: 1 }).item }]
    const textPost = await m.call('group.post', { group, text: 'texto v1' })
    // Supply a browser-shaped record while retaining the real writer and
    // private envelope path, without sending media through the core RPC.
    const original = groups.groupPost
    let photo
    try {
      groups.groupPost = (params) => original({ ...params, media, sealed: visibility === 'private' })
      photo = await member.groupPost(m, { group, text: '' })
    } finally {
      groups.groupPost = original
    }
    const page = await m.call('group.read', { group, limit: 1 })
    t.is(page.items[0].seq, photo.seq)
    t.is(page.items[0].text, '')
    t.alike(page.items[0].media, media, 'includes the private item key only after opening the envelope')
    const older = await m.call('group.read', { group, before: page.next })
    t.is(older.items[0].seq, textPost.seq)
    t.is(older.items[0].media, null, 'v1 has no media')
    // member.groupRead copies out of the fold: two reads share nothing.
    const first = await member.groupRead(m, { group })
    const second = await member.groupRead(m, { group })
    t.not(first.items[0].media, second.items[0].media, 'the array is copied out of the fold')
    t.not(first.items[0].media[0], second.items[0].media[0], 'each descriptor is copied')
    await m.call('group.hide', { group, target: { writer: group, seq: photo.seq }, on: true })
    const hidden = await m.call('group.read', { group, limit: 1 })
    t.is(hidden.items[0].hidden, true)
    t.is(hidden.items[0].media, null)
    await m.call('group.hide', { group, target: { writer: group, seq: photo.seq }, on: false })
    t.alike((await m.call('group.read', { group, limit: 1 })).items[0].media, media)
  }
  t.alike(m.session.internal, [])
})

test('core group sessions keep text cards and reject image cards', async (t) => {
  const m = await person(t)
  const community = await communityOf(m)
  const card = { url: 'https://example.org/post', host: 'example.org', title: 'Título', desc: 'Descrição', image: null }
  for (const visibility of ['public', 'private']) {
    const { group } = await m.call('group.create', { name: 'Links', join: 'approval', visibility, community })
    const image = { core: OTHER, mime: 'image/jpeg', start: 1, blocks: 1, bytes: 10, sha256: OTHER, width: 4, height: 4 }
    t.alike(await failure(m.call('group.post', { group, text: 'link', card: { ...card, image } })), { code: 'USAGE', message: 'mídia disponível só na versão web' })
    t.alike(await failure(m.call('group.post', { group, text: 'link', card, sealed: true })), { code: 'USAGE', message: 'mídia disponível só na versão web' }, 'sealed is refused beside a text card')
    await m.call('group.post', { group, text: 'link', card })
    t.alike((await m.call('group.read', { group })).items[0].card, card)
  }
})

test('group.react and group.reactors through RPC: summary on group.read, announces the group', async (t) => {
  const m = await person(t)
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community: await communityOf(m) })
  await m.call('group.post', { group, text: 'um' })
  const target = { writer: group, seq: 1 }
  m.events.splice(0)
  t.alike(await m.call('group.react', { group, target, emoji: '\u{1f44d}' }), { ok: true })
  t.alike(m.events, [{ event: 'groups.changed', data: { group } }])
  const page = await m.call('group.read', { group })
  t.alike(page.items[0].reactions, [{ emoji: '\u{1f44d}', count: 1, mine: true }])
  t.alike(await m.call('group.reactors', { group, target }), { reactions: [{ emoji: '\u{1f44d}', count: 1, by: [m.publicKey] }] })
  t.alike(await m.call('group.react', { group, target, emoji: '' }), { ok: true })
  t.absent('reactions' in (await m.call('group.read', { group })).items[0])
  t.alike(await m.call('group.reactors', { group, target }), { reactions: [] })
  t.alike(await failure(m.call('group.react', { group, target: { writer: group, seq: 9 }, emoji: '\u{1f44d}' })), { code: 'USAGE', message: 'mensagem não encontrada' })
  t.alike(await failure(m.call('group.react', { group, target, emoji: 'x' })), { code: 'USAGE', message: 'parâmetro inválido: emoji' })
  t.alike(await failure(m.call('group.react', { group, target, emoji: '\u{1f44d}', page: OTHER })), { code: 'USAGE', message: 'parâmetro desconhecido' })
  t.alike(m.session.internal, [])
})

test('group.read through RPC fits one message with many reactors on every post', async (t) => {
  const m = await person(t)
  const { group } = await m.call('group.create', { name: 'Horta', join: 'open', community: await communityOf(m) })
  for (let i = 0; i < 26; i++) await m.call('group.post', { group, text: 'post ' + i })
  // 200 reactors per post: forwarding the `by` lists would not fit MAX_MESSAGE.
  const by = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, '0'))
  const build = groups.buildGroup
  groups.buildGroup = (...args) => {
    const view = build(...args)
    for (const p of view.posts) p.reactions = [{ emoji: '\u{1f44d}', count: by.length, by }]
    return view
  }
  try {
    const page = await m.call('group.read', { group, limit: 26 })
    t.is(page.items.length, 26)
    t.ok(page.items.every((p) => p.reactions.length === 1 && p.reactions[0].count === 200 && p.reactions[0].mine === false && !('by' in p.reactions[0])))
  } finally {
    groups.buildGroup = build
  }
})

test('group and community images are refused before session.open', async (t) => {
  const session = newSession(t, { dataDir: tmpDir(t), association: OTHER, bootstrap: BOOTSTRAP })
  for (const [method, key] of [['group.image', 'group'], ['community.image', 'community']]) {
    for (const image of [null, { core: OTHER, start: 1, blocks: 1, bytes: 27, sha256: OTHER, mime: 'image/jpeg', width: 512, height: 512 }]) {
      t.alike(await failure(session.handlers[method]({ [key]: OTHER, image })), { code: 'USAGE', message: 'mídia disponível só na versão web' })
    }
  }
})

test('core info and lists return the images written by a browser node', async (t) => {
  const webOps = require('../../web-member/lib/member-ops')
  const webStore = require('../../web-member/lib/node-store')
  const { memoryNodeStorage } = require('../../web-member/lib/node-storage')
  const { groupKeyPairFromPrf } = require('../../web-member/lib/passkey')
  const m = await person(t)
  const keyPair = crypto.keyPair()
  const prf = crypto.randomBytes(32)
  const ctx = { storage: memoryNodeStorage(), association: m.association, keyPair, mediaKeyPair: crypto.keyPair(), groupKeyPair: (nonce) => groupKeyPairFromPrf(prf, nonce) }
  const author = hex(keyPair.publicKey)
  await webOps.idCreate(ctx)
  await webOps.certAdd(ctx, createCert({ member: author }, m.kp))
  const { community, group } = await webOps.communityCreate(ctx, { name: 'Bairro', join: 'open' })
  const bytes = b4a.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 2, 0, 2, 0, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0, 2, 0xff, 0xd9])
  const { core } = await webOps.mediaPrepare(ctx)
  await webOps.declareMediaCore(ctx, core)
  const sha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex')
  const image = await webOps.mediaCommit(ctx, { blocks: [bytes], sha256, mime: 'image/jpeg', width: 512, height: 512 })
  await webOps.groupImage(ctx, { group, image })
  await webOps.communityImage(ctx, { community, image })
  const dst = await store.openStore(m.dataDir)
  try {
    for (const open of [() => webStore.openDiary(ctx.storage), ...[community, group].map((key) => () => webStore.openGroupCoreReadOnly(ctx.storage, key))]) {
      const src = await open()
      const a = src.replicate(true, { keepAlive: false })
      const b = dst.replicate(false)
      a.pipe(b).pipe(a)
      try {
        const replica = dst.get({ key: src.key })
        await replica.ready()
        await replica.download({ start: 0, end: src.length }).done()
        await replica.close()
      } finally {
        a.destroy()
        b.destroy()
        await src.close()
      }
    }
  } finally {
    await dst.close()
  }
  await m.call('community.join', { community })
  const info = await m.call('community.info', { community })
  for (const row of [await m.call('group.info', { group }), (await m.call('group.list')).groups.find((r) => r.group === group), info, info.groups.find((r) => r.group === group), (await m.call('community.list')).communities[0]]) {
    t.alike([row.image, row.imageAuthor], [image, author])
  }
})

test('a standalone group.create announces the group only, and group.standalone lists it', async (t) => {
  const none = await connect(t, newSession(t, { dataDir: tmpDir(t), association: hex(crypto.keyPair().publicKey), bootstrap: BOOTSTRAP }))
  t.alike(await failure(none.call('group.standalone', {})), { code: 'NOT_FOUND', message: 'identidade não encontrada' }, 'no identity')
  const m = await person(t)
  t.is(typeof m.session.handlers['group.standalone'], 'function')
  t.alike(await m.call('group.standalone'), { groups: [], total: 0 })
  m.events.splice(0)
  const { group } = await m.call('group.create', { name: 'Solta', join: 'open' })
  t.alike(m.events.splice(0).filter((e) => e.event === 'groups.changed').map((e) => e.data.group), [group], 'the group only, no community')
  const community = await communityOf(m)
  await m.call('group.create', { name: 'Horta', join: 'open', community })
  t.alike(await m.call('group.standalone'), {
    groups: [{ group, name: 'Solta', image: null, imageAuthor: null, visibility: 'public', join: 'open', role: 'creator', general: false, last: null, unread: 0 }],
    total: 1
  }, 'community groups are not listed')
  t.alike(await m.call('group.standalone', { offset: 1 }), { groups: [], total: 1 })
  t.is((await m.call('group.info', { group })).community, null)
  t.alike(m.session.internal, [])
})

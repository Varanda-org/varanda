// An edited post in Busca and in the Assunto page, end to end, loopback only:
// a browser node edits a post it synced to a REAL in-process Seeder behind
// apps/cli/lib/seed-ws.js, and another node reads it through the app's own
// modules (index pointers, diary.peek, fold), as the two screens do.
const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { WebSocket } = require('ws')
const { testnet, tmpDir, until, localSwarmOptions } = require('./helpers/net')
const { connectClient } = require('./helpers/session')
const { Seeder } = require('@varanda/core/lib/seeder')
const { createCert, createSeederCert, generateAssociationKeyPair } = require('@varanda/core/lib/cert')
const { startSeedWs } = require('../../../apps/cli/lib/seed-ws')
const { createBrowserNode } = require('../lib/node')
const { memoryNodeStorage } = require('../lib/node-storage')

const hex = (buf) => b4a.toString(buf, 'hex')

async function seederStack (t, bootstrap, assoc) {
  const dataDir = tmpDir(t, 'varanda-se-seed-')
  Seeder.ensureConfig(dataDir, assoc.hex)
  const { publicKey } = Seeder.createKey(dataDir)
  const certFile = path.join(tmpDir(t, 'varanda-se-sc-'), 'seeder-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(createSeederCert({ seeder: publicKey }, assoc.kp)))
  Seeder.addCert(dataDir, certFile, assoc.hex)
  const seeder = new Seeder({ dataDir, ...localSwarmOptions(bootstrap), log: () => {} })
  t.teardown(() => seeder.close(), { force: true })
  await seeder.start()
  const ws = await startSeedWs({ port: 0, seeder })
  t.teardown(() => ws.close(), { force: true })
  return { seeder, port: ws.port, url: 'ws://127.0.0.1:' + ws.port + '/seeder' }
}

async function webNode (t, assoc, url) {
  const node = createBrowserNode({
    storage: memoryNodeStorage(),
    association: assoc.hex,
    seederUrl: url,
    createSocket: (u) => {
      const ws = new WebSocket(u)
      ws.on('error', () => {})
      return ws
    },
    syncOptions: { retryMinMs: 100, retryMaxMs: 200 },
    writeGate: false
  })
  t.teardown(() => node.close(), { force: true })
  await node.setKeyPair(crypto.keyPair(), {})
  const web = await connectClient(node, { timeoutMs: 60000 })
  const { publicKey } = await web.request('identity.create')
  await web.request('cert.add', { cert: createCert({ member: publicKey }, assoc.kp) })
  return { web, key: publicKey }
}

test('Busca and Assunto show the current text and the mark of a post edited far below the top', async (t) => {
  t.timeout(240000)
  const { bootstrap } = await testnet(t)
  const kp = generateAssociationKeyPair()
  const assoc = { kp, hex: hex(kp.publicKey) }
  const { seeder, port, url } = await seederStack(t, bootstrap, assoc)
  const app = (name) => import('../../../apps/app/src/' + name + '.js')
  const [client, { planPeeks }, { withEditRefs, applyEdits }, { assembleSearch }, topic, { hasTag }] =
    await Promise.all(['indexClient', 'thread', 'postEdit', 'topics', 'topicPage', 'hashtags'].map(app))
  const deps = { fetch: (u, opts) => fetch('http://127.0.0.1:' + port + u, opts) }

  const a = await webNode(t, assoc, url)
  const edited = await a.web.request('post.create', { text: 'primeiro #teste' })
  const plain = await a.web.request('post.create', { text: 'segundo #teste' })
  await a.web.request('post.edit', { to: a.key + ':' + edited.seq, text: 'primeiro #teste XYZ' })
  // Past the tail the Espiadinha reads: only the pointer finds the edit.
  for (let i = 0; i < 10; i++) await a.web.request('post.create', { text: 'outra ' + i })
  await a.web.request('sync.start', {})
  await until(() => {
    const m = seeder.indexMember(a.key)
    return m !== null && m.posts.length === 12 && seeder.indexTopic('teste').items.length === 2
  }, { timeoutMs: 60000, name: 'the seeder indexed the diary' })

  const viewer = await webNode(t, assoc, url)
  await viewer.web.request('sync.start', {})
  const res = await client.fetchTopic('teste', null, deps)
  t.ok(res.ok)
  const edits = await client.readEdits(res.value.items, deps)
  t.alike(Object.keys(edits), [a.key + ':' + edited.seq])

  const read = async (plan) => {
    const peeked = new Map()
    for (const params of plan) {
      const peek = await viewer.web.request('diary.peek', params)
      t.alike(peek.missing, [])
      peeked.set(peek.key, peek)
    }
    return applyEdits(peeked, edits)
  }
  const rows = (items) => items.map((i) => [i.seq, i.text, i.edited === true]).sort((x, y) => x[0] - y[0])
  const expected = [[edited.seq, 'primeiro #teste XYZ', true], [plain.seq, 'segundo #teste', false]]

  const busca = assembleSearch({
    refs: res.value.items,
    peeked: await read(planPeeks({ refs: withEditRefs(res.value.items, edits), authors: res.value.authors })),
    tokens: ['teste']
  })
  t.alike(rows(busca.items), expected, 'Busca')
  const assunto = topic.assembleTopic({
    refs: res.value.items,
    peeked: await read(topic.planTopicPeeks(res.value, topic.initialTopic(), edits)),
    token: 'teste',
    hasTag
  })
  t.alike(rows(assunto.items), expected, 'Assunto')
})

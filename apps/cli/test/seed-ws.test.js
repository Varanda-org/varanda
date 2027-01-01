// The WebSocket entry of `seed --ws-port` (a phase 0 spike): a member over a
// WebSocket replicates through the seeder, plus the HTTP surface and flags.
const test = require('brittle')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const b4a = require('b4a')
const Corestore = require('corestore')
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const { WebSocket, createWebSocketStream } = require('ws')
const { testnet, tmpDir, until, bootstrapFlags, localSwarmOptions } = require('./helpers/net')
const { Seeder, MAX_EXTERNAL_FRAME } = require('@varanda/core/lib/seeder')
const { createCert, createSeederCert, generateAssociationKeyPair, seederCertForKey } = require('@varanda/core/lib/cert')
const { attachAdmission, generateNoiseKeyPair, createSwarm, joinAndFlush, topicFor } = require('@varanda/core/lib/net')
const { memberCertRecord, postRecord, mediaCoreRecord, deleteRecord, MEDIA_BLOCK_BYTES, MAX_GROUPS_PER_DIARY, MAX_GROUPS_PER_COMMUNITY, MAX_GROUP_NAME } = require('@varanda/core/lib/records')
const { mediaHeader } = require('@varanda/core/lib/media')
const { groupHeader: rawGroupHeader, groupCreateRecord, groupAdmin } = require('@varanda/core/lib/group')

// A v2 group header names its parent community and creator device's writer
// there; the seeder checks only their shape.
function makeGroupHeader (opts) {
  const parent = '7'.repeat(64)
  return (opts.kind || 'group') === 'group' ? rawGroupHeader({ community: parent, member: parent, ...opts }) : rawGroupHeader(opts)
}
const {
  startSeedWs, socketCap, MAX_SOCKETS, MAX_PAYLOAD, MEDIA_MAX_BLOCKS, MEDIA_MAX_IN_FLIGHT, MEDIA_RATE, MEDIA_BURST,
  INDEX_POST_RE, INDEX_RODA_RE, INDEX_COUNTS_RE, INDEX_MEMBER_RE, INDEX_SEARCH_RE, INDEX_TOPIC_RE, INDEX_TOPIC_TREND_RE, INDEX_ENGAGERS_RE, INDEX_GROUP_RE, INDEX_GROUPS_RE, INDEX_GROUP_SEARCH_RE, INDEX_GROUP_BROWSE_RE, INDEX_PUBLIC_GROUPS_RE, INDEX_DISCOVER_GROUPS_RE, INDEX_DISCOVER_COMMUNITIES_RE, INDEX_DISCOVER_SEARCH_RE, INDEX_DISCOVER_OF_RE, INDEX_COMMUNITY_RE, INDEX_COMMUNITY_GROUPS_RE, INDEX_GROUP_IMAGE_RE, INDEX_GROUP_ABOUT_RE, INDEX_FOLLOW_COUNTS_RE, INDEX_FOLLOWS_RE, INDEX_MAX_REFS, INDEX_MAX_IN_FLIGHT, INDEX_RATE, INDEX_BURST, INDEX_DEADLINE_MS, INDEX_MAX_BODY, GROUP_POST_RE,
  INDEX_FEIRA_RE, INDEX_FEIRA_AUTHOR_RE, INDEX_FEIRA_RATINGS_RE, FEIRA_PAGE_RE, FEIRA_FOTO_RE, FEIRA_CAPA_RE, FEIRA_SITEMAP_RE, LISTING_MOD_RE, FEIRA_LISTING_RE
} = require('../lib/seed-ws')

const BIN = path.join(__dirname, '..', 'bin', 'varanda.js')

const env = {}
for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('VARANDA_')) env[k] = v
delete env.VARANDA_BOOTSTRAP
delete env.VARANDA_DHT_HOST

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function makeAssociation () {
  const kp = generateAssociationKeyPair()
  return { kp, hex: hex(kp.publicKey) }
}

// A seeder data dir with config, Noise key pair and seeder certificate.
function prepareSeederDir (t, assoc) {
  const dataDir = tmpDir(t, 'varanda-seed-')
  Seeder.ensureConfig(dataDir, assoc.hex)
  const { publicKey } = Seeder.createKey(dataDir)
  const certFile = path.join(tmpDir(t, 'varanda-sc-'), 'seeder-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(createSeederCert({ seeder: publicKey }, assoc.kp)))
  Seeder.addCert(dataDir, certFile, assoc.hex)
  return { dataDir, publicKey }
}

// `seed --json` as a child process; lines are its stdout JSON events.
function seedProcess (t, dataDir, args, extraEnv = {}) {
  const child = spawn(process.execPath, [BIN, 'seed', '--json', '--data', dataDir, ...args], { env: { ...env, ...extraEnv } })
  const proc = { child, stdout: '', stderr: '', code: null }
  child.stdout.on('data', (d) => { proc.stdout += d })
  child.stderr.on('data', (d) => { proc.stderr += d })
  proc.exited = new Promise((resolve) => child.on('close', (code) => { proc.code = code; resolve(code) }))
  proc.events = () => proc.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  proc.event = (name) => until(() => proc.events().find((e) => e.event === name), { name: 'evento ' + name, timeoutMs: 30000 })
  t.teardown(async () => {
    if (proc.code === null) {
      child.kill('SIGKILL')
      await proc.exited
    }
  }, { force: true })
  return proc
}

function request (port, method, url) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { body += d })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('seed --ws-port: a member over a WebSocket is admitted and the seeder proves itself', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir, publicKey } = prepareSeederDir(t, assoc)
  const proc = seedProcess(t, dataDir, ['--ws-port', '0', ...bootstrapFlags(bootstrap)])

  const wsEvent = await proc.event('ws')
  t.is(wsEvent.host, '127.0.0.1')
  t.ok(wsEvent.port > 0, 'port chosen by the system')
  await proc.event('ready')
  const lines = proc.events().map((e) => e.event)
  t.ok(lines.indexOf('ws') < lines.indexOf('ready'), 'ws line precedes ready')

  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  t.teardown(() => store.close(), { force: true })
  const core = store.get({ name: 'diary', valueEncoding: 'json' })
  await core.ready()
  const key = hex(core.key)
  await core.append(memberCertRecord(createCert({ member: key }, assoc.kp)))
  await core.append(postRecord({ text: 'x' }))

  const ws = new WebSocket('ws://127.0.0.1:' + wsEvent.port + '/seeder')
  ws.on('error', () => {})
  t.teardown(() => ws.terminate(), { force: true })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const duplex = createWebSocketStream(ws)
  duplex.on('error', () => {})
  const noise = new NoiseSecretStream(true, duplex, { keyPair: generateNoiseKeyPair() })
  noise.on('error', () => {})
  t.teardown(() => noise.destroy(), { force: true })
  const messages = []
  const peer = await new Promise((resolve, reject) => {
    noise.once('close', () => reject(new Error('stream fechado antes do handshake')))
    noise.once('connect', () => {
      store.replicate(noise)
      resolve(attachAdmission(noise, {
        role: 'member',
        have: [{ key, length: core.length }],
        onmessage: (msg) => messages.push(msg)
      }))
    })
  })

  const hello = await peer.hello
  t.ok(hello, 'hello received')
  t.is(hello.role, 'seeder')
  t.is(hex(noise.remotePublicKey), publicKey, 'Noise responder keyed with seeder-key.json')
  t.is(seederCertForKey(hello.cert, hex(noise.remotePublicKey), assoc.hex).ok, true)

  peer.send({ type: 'announce', key, cert: createCert({ member: key }, assoc.kp) })
  await until(() => messages.find((m) => m.type === 'admitted' && m.key === key), { name: 'admitted', timeoutMs: 20000 })
  await until(() => proc.events().find((e) => e.event === 'have' && e.key === key && e.length === 2), { name: 'have 2', timeoutMs: 20000 })
  t.ok(proc.stdout.includes('"key":"' + key + '"'))

  proc.child.kill('SIGTERM')
  t.is(await proc.exited, 0, 'SIGTERM exits 0')
  t.is(proc.stderr, '')
})

test('seed without --ws-port prints no ws line', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const proc = seedProcess(t, dataDir, bootstrapFlags(bootstrap))
  await proc.event('ready')
  t.absent(proc.events().some((e) => e.event === 'ws'), 'no ws event')
  proc.child.kill('SIGTERM')
  t.is(await proc.exited, 0)
})

test('seed --ws-port: only /seeder upgrades, other requests are refused without CORS', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const proc = seedProcess(t, dataDir, ['--ws-port', '0', ...bootstrapFlags(bootstrap)])
  const { port } = await proc.event('ws')
  await proc.event('ready')

  const other = new WebSocket('ws://127.0.0.1:' + port + '/other')
  t.teardown(() => other.terminate(), { force: true })
  const status = await new Promise((resolve) => {
    other.once('unexpected-response', (req, res) => { res.resume(); resolve(res.statusCode) })
    other.once('open', () => resolve('open'))
    other.once('error', () => {})
  })
  t.is(status, 404, 'upgrade on /other refused')

  const root = await request(port, 'GET', '/some/path?x=1')
  t.is(root.status, 404)
  t.is(root.body, 'não encontrado\n')
  t.is(root.headers['access-control-allow-origin'], undefined, 'no CORS header')
  t.is(root.headers['cache-control'], 'no-store')
  t.is(root.headers['x-content-type-options'], 'nosniff')
  t.absent(root.body.includes('some'), 'the URL is never echoed')

  const plain = await request(port, 'GET', '/seeder')
  t.is(plain.status, 426, 'GET /seeder without an upgrade')
  t.is(plain.headers['access-control-allow-origin'], undefined)

  proc.child.kill('SIGTERM')
  t.is(await proc.exited, 0)
})

test('--ws-port and VARANDA_WS_PORT are validated as usage errors', async (t) => {
  await testnet(t)
  const run = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000 })
  const flag = run(['seed', '--ws-port', 'abc'])
  t.is(flag.status, 2)
  t.ok(flag.stderr.includes('ws-port inválido'))
  const variable = run(['seed'], { VARANDA_WS_PORT: 'abc' })
  t.is(variable.status, 2)
  t.ok(variable.stderr.includes('ws-port inválido'))
  const host = run(['seed', '--ws-port', '0', '--ws-host', 'bad host'])
  t.is(host.status, 2)
  t.ok(host.stderr.includes('ws-host inválido'))
})

// A stub seeder for startSeedWs: stats() reports status, and acceptStream
// counts the bytes that reach the raw stream.
function stubSeeder (status = 'ok') {
  const stub = { status, received: 0, streams: [] }
  stub.stats = () => ({ status: stub.status })
  stub.acceptStream = (duplex) => {
    stub.streams.push(duplex)
    duplex.on('data', (chunk) => { stub.received += chunk.byteLength })
    return {}
  }
  return stub
}

// A raw client that sends an upgrade request and NEVER ends its side
// (allowHalfOpen); resolves { socket, closed, response } where closed
// resolves with the elapsed ms once the connection is gone. The server's FIN
// alone ('end') does not prove the socket was destroyed (end() sends it too),
// so after 'end' the client keeps writing: a server socket that was only
// ended still accepts those bytes, one that was destroyed answers with a
// reset, which closes the client.
function halfOpenUpgrade (port, url, { host = '127.0.0.1:' + port, origin = null } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true })
    let response = ''
    let probe = null
    socket.setEncoding('utf8')
    socket.on('data', (d) => { response += d })
    socket.on('error', () => {})
    socket.once('end', () => {
      probe = setInterval(() => { if (!socket.destroyed) socket.write('x') }, 50)
    })
    const start = Date.now()
    const closed = new Promise((resolve) => socket.once('close', () => {
      clearInterval(probe)
      resolve(Date.now() - start)
    }))
    socket.once('connect', () => {
      socket.write('GET ' + url + ' HTTP/1.1\r\nHost: ' + host + '\r\n' + (origin === null ? '' : 'Origin: ' + origin + '\r\n') +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
      resolve({ socket, closed, response: () => response })
    })
    socket.once('error', reject)
  })
}

function within (promise, ms, name) {
  let timer
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(name + ' não terminou em ' + ms + ' ms')), ms) })
  ]).finally(() => clearTimeout(timer))
}

test('socketCap: the listener cap follows the external, /media and /index caps', async (t) => {
  // What startSeedWs computes for a seeder without maxExternal (the stub) and
  // the default /media and /index limits: today's 128.
  const stub = stubSeeder('ok')
  t.is(stub.maxExternal, undefined, 'the stub has no maxExternal')
  const defaults = { mediaInFlight: MEDIA_MAX_IN_FLIGHT, indexInFlight: INDEX_MAX_IN_FLIGHT }
  t.is(socketCap({ maxExternal: 32, ...defaults }), 128)
  t.is(socketCap({ maxExternal: 32, ...defaults }), MAX_SOCKETS)
  t.is(socketCap({ maxExternal: 32, ...defaults, sockets: 512 }), 512, 'VARANDA_MAX_SOCKETS wins')
  t.is(socketCap({ maxExternal: 512, ...defaults }), 608, 'a seeder with maxExternal 512')
  t.is(socketCap({ maxExternal: 32, ...defaults, sockets: null }), 128)
  t.is(socketCap({ maxExternal: 32, ...defaults, sockets: 0 }), 128, 'sockets below 1 is ignored')
  t.is(socketCap({ maxExternal: 1, ...defaults }), MAX_SOCKETS, 'never below MAX_SOCKETS')
})

test('startSeedWs: sockets caps the connections of the listener', async (t) => {
  t.timeout(20000)
  const ws = await startSeedWs({ port: 0, seeder: stubSeeder('ok'), sockets: 1 })
  t.teardown(() => ws.close(), { force: true })
  const first = net.connect({ host: '127.0.0.1', port: ws.port })
  first.on('error', () => {})
  t.teardown(() => first.destroy(), { force: true })
  await new Promise((resolve) => first.once('connect', resolve))
  // Let the server accept the first socket before the second arrives.
  await new Promise((resolve) => setTimeout(resolve, 100))
  const second = net.connect({ host: '127.0.0.1', port: ws.port })
  second.on('error', () => {})
  t.teardown(() => second.destroy(), { force: true })
  await within(new Promise((resolve) => second.once('close', resolve)), 2000, 'close da segunda conexão')
  t.pass('the connection beyond the cap is dropped')
  t.ok(!first.destroyed, 'the first connection stays open')
})

test('startSeedWs: refused upgrades are closed even if the client never ends its side', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('starting')
  const ws = await startSeedWs({ port: 0, seeder })
  t.teardown(() => ws.close(), { force: true })

  const other = await halfOpenUpgrade(ws.port, '/other')
  t.teardown(() => other.socket.destroy(), { force: true })
  const otherMs = await within(other.closed, 2000, 'close de /other')
  t.ok(otherMs < 2000, '/other closed by the server')
  t.ok(other.response().startsWith('HTTP/1.1 404'), '/other answered 404')
  t.ok(other.socket.destroyed, '/other socket destroyed')

  const early = await halfOpenUpgrade(ws.port, '/seeder')
  t.teardown(() => early.socket.destroy(), { force: true })
  const earlyMs = await within(early.closed, 2000, 'close de /seeder antes de pronto')
  t.ok(earlyMs < 2000, '/seeder before ready closed by the server')
  t.ok(early.response().startsWith('HTTP/1.1 503'), '/seeder before ready answered 503')
  t.ok(early.socket.destroyed, '/seeder socket destroyed')
})

test('startSeedWs: close() resolves while a half-open client is connected', async (t) => {
  t.timeout(20000)
  const ws = await startSeedWs({ port: 0, seeder: stubSeeder('starting') })
  t.teardown(() => ws.close(), { force: true })
  // A request whose headers never finish stays in the HTTP server, and one
  // refused upgrade is caught right after the 'upgrade' event.
  // Not half-open: this client stands for an unfinished request, so it closes
  // as soon as the server ends the connection (the /other client below covers
  // a client that keeps its side open).
  const partial = net.connect({ host: '127.0.0.1', port: ws.port })
  partial.on('error', () => {})
  t.teardown(() => partial.destroy(), { force: true })
  await new Promise((resolve) => partial.once('connect', resolve))
  partial.write('GET /seeder HTTP/1.1\r\nHost: 127.0.0.1:' + ws.port + '\r\n')
  const other = await halfOpenUpgrade(ws.port, '/other')
  t.teardown(() => other.socket.destroy(), { force: true })
  const partialClosed = new Promise((resolve) => partial.once('close', resolve))
  await within(ws.close(), 2000, 'close()')
  t.pass('close() resolved within 2000 ms')
  await within(partialClosed, 2000, 'close do cliente parcial')
  await within(other.closed, 2000, 'close do cliente /other')
})

test('startSeedWs: maxPayload follows the frame guard (a 2 MiB message reaches the seeder)', async (t) => {
  t.timeout(60000)
  t.ok(MAX_PAYLOAD >= MAX_EXTERNAL_FRAME + 3, 'maxPayload is at least a full guarded frame')
  const seeder = stubSeeder('ok')
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const open = (url) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.on('error', () => {})
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', () => reject(new Error('upgrade recusado')))
  })

  const ws = await open('ws://127.0.0.1:' + server.port + '/seeder')
  t.teardown(() => ws.terminate(), { force: true })
  let closeCode = null
  ws.on('close', (code) => { closeCode = code })
  const size = 2 * 1024 * 1024
  ws.send(b4a.alloc(size, 1))
  await until(() => seeder.received >= size, { name: '2 MiB recebidos', timeoutMs: 20000 })
  t.ok(seeder.received >= size, 'the seeder received the whole 2 MiB message')
  t.is(closeCode, null, 'the client was not closed (no 1009)')
  t.is(ws.readyState, WebSocket.OPEN)

  const big = await open('ws://127.0.0.1:' + server.port + '/seeder')
  t.teardown(() => big.terminate(), { force: true })
  const code = new Promise((resolve) => big.once('close', (c) => resolve(c)))
  big.send(b4a.alloc(MAX_PAYLOAD + 1, 1))
  t.is(await within(code, 20000, 'close acima de maxPayload'), 1009, 'a message above maxPayload is closed with 1009')
})

test('startSeedWs: a WebSocket closed by the client destroys the stream handed to the seeder', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('ok')
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const ws = new WebSocket('ws://127.0.0.1:' + server.port + '/seeder')
  ws.on('error', () => {})
  t.teardown(() => ws.terminate(), { force: true })
  await within(new Promise((resolve) => ws.once('open', resolve)), 5000, 'open')
  await within(new Promise((resolve) => {
    const check = () => (seeder.streams.length === 1 ? resolve() : setTimeout(check, 10))
    check()
  }), 5000, 'stream entregue ao semeador')
  const duplex = seeder.streams[0]
  const gone = new Promise((resolve) => duplex.once('close', resolve))
  ws.close()
  await within(gone, 2000, 'close do duplex')
  t.ok(duplex.destroyed, 'the duplex is destroyed, so the seeder frees the slot')
})

// Opens a WebSocket on /seeder; resolves { ws, closed } once open, closed
// resolving { code, reason } on the client's close event.
function openSeederWs (t, port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/seeder')
  ws.on('error', () => {})
  t.teardown(() => ws.terminate(), { force: true })
  const closed = new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  return within(new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, closed }))
    ws.once('unexpected-response', () => reject(new Error('upgrade recusado')))
  }), 5000, 'open')
}

test('startSeedWs: a capacity refusal by the real Seeder closes the WebSocket with 1013 lotado', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const events = []
  const seeder = new Seeder({ dataDir, ...localSwarmOptions(bootstrap), associationKey: assoc.hex, maxExternal: 1, log: (e) => events.push(e) })
  t.teardown(() => seeder.close(), { force: true })
  await seeder.start()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  // The first socket (an in-flight handshake) takes the only external slot.
  const first = await openSeederWs(t, server.port)
  await until(() => seeder.stats().connections === 1, { name: 'primeira conexão contada' })

  const second = await openSeederWs(t, server.port)
  const started = Date.now()
  const { code, reason } = await within(second.closed, 5000, 'close da segunda')
  t.is(code, 1013, 'the refused socket is closed with 1013 (try again later), not 1006')
  t.is(reason, 'lotado')
  t.ok(Date.now() - started < 3000, 'closed promptly')
  t.ok(events.some((e) => e.event === 'peer-dropped' && e.reason === 'connection-limit'), 'connection-limit logged')
  t.is(seeder.stats().connections, 1, 'the refused socket never took a slot')

  // On loopback a close frame queued just before terminate() still arrives,
  // so the code alone cannot prove the server did not tear the socket down at
  // once (createWebSocketStream terminates on destroy; behind a proxy that
  // turns into 1006). A raw client that never answers the close shows it: the
  // server must keep the socket for the grace, waiting for the client's
  // close, and only then terminate it.
  const raw = await mutedRefusal(t, server.port)
  t.ok(raw.bytes.includes(CLOSE_1013_LOTADO), 'the raw client received the 1013 lotado close frame')
  t.ok(raw.heldMs >= 500, 'the server waited for the close handshake (' + raw.heldMs + ' ms), it did not terminate at once')
  t.ok(raw.heldMs < 3000, 'and destroyed the socket after the grace')
  t.is(seeder.stats().connections, 1, 'still one connection')
  t.is(first.ws.readyState, WebSocket.OPEN, 'the admitted socket stays open')
})

// An unmasked server close frame: FIN + opcode 8, length 8, code 1013, 'lotado'.
const CLOSE_1013_LOTADO = Buffer.concat([Buffer.from([0x88, 0x08, 0x03, 0xf5]), Buffer.from('lotado')])

// A raw client that completes the /seeder upgrade and then stays silent (it
// never answers a close frame). Resolves { bytes, heldMs } once the server
// closes the connection, heldMs measured from the close frame's arrival.
function mutedRefusal (t, port) {
  return within(new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    t.teardown(() => socket.destroy(), { force: true })
    let bytes = Buffer.alloc(0)
    let closeAt = null
    socket.on('error', () => {})
    socket.on('data', (d) => {
      bytes = Buffer.concat([bytes, d])
      if (closeAt === null && bytes.includes(CLOSE_1013_LOTADO)) closeAt = Date.now()
    })
    socket.once('close', () => resolve({ bytes, heldMs: closeAt === null ? -1 : Date.now() - closeAt }))
    socket.once('connect', () => {
      socket.write('GET /seeder HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
    })
    socket.once('error', reject)
  }), 5000, 'close do cliente mudo')
}

test('startSeedWs: a stub refusal through onRefuse closes with 1013; a plain null still terminates', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('ok')
  let mode = 'refuse'
  seeder.acceptStream = (duplex, opts) => {
    if (mode === 'refuse') {
      opts.onRefuse({ reason: 'connection-limit' })
      return null
    }
    duplex.destroy()
    return null
  }
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const refused = await openSeederWs(t, server.port)
  t.alike(await within(refused.closed, 5000, 'close recusado'), { code: 1013, reason: 'lotado' })

  mode = 'null'
  const dropped = await openSeederWs(t, server.port)
  t.is((await within(dropped.closed, 5000, 'close nulo')).code, 1006, 'without the handoff the socket is terminated as before')
})

test('startSeedWs: a refused socket whose client never answers the close is destroyed after the grace', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('ok')
  seeder.acceptStream = (duplex, opts) => {
    opts.onRefuse({ reason: 'connection-limit' })
    return null
  }
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  // A raw client that completes the upgrade but never sends a close frame
  // back nor ends its side: only the server's grace timer can free it.
  const client = await halfOpenUpgrade(server.port, '/seeder')
  t.teardown(() => client.socket.destroy(), { force: true })
  const ms = await within(client.closed, 5000, 'close do cliente mudo')
  t.ok(client.response().startsWith('HTTP/1.1 101'), 'the upgrade completed')
  t.ok(ms < 3000, 'destroyed within the grace (' + ms + ' ms), not the 30 s close timeout of ws')
  t.ok(client.socket.destroyed)
})

// Opens a WebSocket on /seeder with the given extra headers; resolves the
// HTTP status of a refused upgrade, or 'open'.
function upgradeStatus (t, port, headers = {}) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/seeder', { headers })
  t.teardown(() => ws.terminate(), { force: true })
  return within(new Promise((resolve) => {
    ws.once('unexpected-response', (req, res) => { res.resume(); resolve(res.statusCode) })
    ws.once('open', () => resolve('open'))
    ws.on('error', () => {})
  }), 5000, 'upgrade')
}

test('startSeedWs: a Host that does not name the listener is refused with 421 (DNS rebinding)', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('ok')
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const evil = await halfOpenUpgrade(server.port, '/seeder', { host: 'evil.example:' + server.port })
  t.teardown(() => evil.socket.destroy(), { force: true })
  await within(evil.closed, 2000, 'close do Host inválido')
  t.ok(evil.response().startsWith('HTTP/1.1 421'), 'answered 421')
  t.ok(evil.socket.destroyed, 'socket destroyed')
  t.is(seeder.streams.length, 0, 'nothing handed to the seeder')

  const wrongPort = await halfOpenUpgrade(server.port, '/seeder', { host: '127.0.0.1:1' })
  t.teardown(() => wrongPort.socket.destroy(), { force: true })
  await within(wrongPort.closed, 2000, 'close da porta errada')
  t.ok(wrongPort.response().startsWith('HTTP/1.1 421'), 'another port answered 421')

  const plain = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, path: '/seeder', headers: { Host: 'evil.example:' + server.port } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  t.is(plain, 421, 'plain HTTP with a foreign Host answered 421')

  for (const name of ['localhost', '127.0.0.1', '[::1]']) {
    t.is(await upgradeStatus(t, server.port, { Host: name + ':' + server.port }), 'open', name + ' accepted on a loopback bind')
  }
})

test('startSeedWs: browser origins are allow-listed (loopback by default), Origin-less clients accepted', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('ok')
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  t.is(await upgradeStatus(t, server.port, { Origin: 'https://evil.example' }), 403, 'public origin refused')
  t.is(await upgradeStatus(t, server.port, { Origin: 'null' }), 403, "'null' origin refused")
  t.is(await upgradeStatus(t, server.port, { Origin: 'https://127.0.0.1:8790' }), 403, 'https loopback is not in the default list')
  t.is(seeder.streams.length, 0, 'refused origins never reach the seeder')

  const refused = await halfOpenUpgrade(server.port, '/seeder', { origin: 'https://evil.example' })
  t.teardown(() => refused.socket.destroy(), { force: true })
  await within(refused.closed, 2000, 'close da origem recusada')
  t.ok(refused.response().startsWith('HTTP/1.1 403'), 'answered 403')
  t.ok(refused.socket.destroyed, 'socket destroyed')

  t.is(await upgradeStatus(t, server.port, { Origin: 'http://127.0.0.1:8790' }), 'open', 'loopback spike origin accepted')
  t.is(await upgradeStatus(t, server.port, { Origin: 'http://localhost:5173' }), 'open', 'localhost origin accepted')
  t.is(await upgradeStatus(t, server.port), 'open', 'no Origin accepted')
  await until(() => seeder.streams.length === 3, { name: 'três streams entregues', timeoutMs: 5000 })
  t.is(seeder.streams.length, 3, 'accepted upgrades are handed to the seeder')
})

test('startSeedWs: an explicit origins list replaces the loopback default', async (t) => {
  t.timeout(20000)
  const seeder = stubSeeder('ok')
  const server = await startSeedWs({ port: 0, seeder, origins: ['https://app.example'] })
  t.teardown(() => server.close(), { force: true })

  t.is(await upgradeStatus(t, server.port, { Origin: 'https://app.example' }), 'open', 'configured origin accepted')
  t.is(await upgradeStatus(t, server.port, { Origin: 'http://127.0.0.1:8790' }), 403, 'loopback origin refused when not listed')
  t.is(await upgradeStatus(t, server.port, { Origin: 'https://app.example:8443' }), 403, 'another port of the origin refused')
  t.is(await upgradeStatus(t, server.port), 'open', 'no Origin still accepted')
})

test('seed --ws-origin: the listed browser origins replace the loopback default; Host rewritten by a proxy is accepted', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const proc = seedProcess(t, dataDir, ['--ws-port', '0', '--ws-origin', 'https://app.example', ...bootstrapFlags(bootstrap)], { VARANDA_WS_ORIGIN: 'https://ignored.example' })
  const { port } = await proc.event('ws')
  await proc.event('ready')

  t.is(await upgradeStatus(t, port, { Origin: 'https://app.example' }), 'open', 'the listed origin is accepted')
  t.is(await upgradeStatus(t, port, { Origin: 'https://ignored.example' }), 403, 'the flag wins over VARANDA_WS_ORIGIN')
  t.is(await upgradeStatus(t, port, { Origin: 'http://127.0.0.1:8790' }), 403, 'the loopback default no longer applies')
  t.is(await upgradeStatus(t, port, {}), 'open', 'an Origin-less (non-browser) client is still accepted')
  // A TLS proxy forwards to 127.0.0.1:<port> and rewrites Host to it (Caddy's
  // header_up Host {upstream_hostport}); the public name itself is refused.
  t.is(await upgradeStatus(t, port, { Origin: 'https://app.example', Host: 'app.example' }), 421, 'the public Host is refused')

  proc.child.kill('SIGTERM')
  t.is(await proc.exited, 0)
})

test('--ws-origin and VARANDA_WS_ORIGIN are validated as usage errors', async (t) => {
  await testnet(t)
  const run = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000 })
  const flag = run(['seed', '--ws-origin', 'https://app.example/'])
  t.is(flag.status, 2)
  t.ok(flag.stderr.includes('ws-origin inválido https://app.example/'))
  const variable = run(['seed'], { VARANDA_WS_ORIGIN: ' , ' })
  t.is(variable.status, 2)
  t.ok(variable.stderr.includes('ws-origin inválido (vazio)'))
})

// --- /media/<D>/<K>/<start>/<blocks> ---------------------------------------

const D = 'a'.repeat(64)
const K = 'b'.repeat(64)

// A stub seeder whose mediaRead serves `count` blocks of `size` bytes for
// D/K, counting the blocks the server pulled from the iterator and whether
// the iterator was closed. gate: optional promise awaited before each block.
function mediaSeeder ({ size = 4, gate = null } = {}) {
  const stub = stubSeeder('ok')
  stub.calls = []
  stub.pulled = 0
  stub.finished = false
  stub.mediaRead = (diary, core, start, count) => {
    stub.calls.push([diary, core, start, count])
    if (diary !== D || core !== K) return null
    async function * blocks () {
      try {
        for (let i = 0; i < count; i++) {
          if (gate) await gate
          stub.pulled++
          yield b4a.alloc(size, (start + i) % 256)
        }
      } finally {
        stub.finished = true
      }
    }
    return { bytes: size * count, blocks: blocks() }
  }
  return stub
}

// A plain HTTP request with its own connection; the body is a Buffer.
function mediaRequest (port, url, { method = 'GET', host = '127.0.0.1:' + port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: host }, agent: false }, (res) => {
      const chunks = []
      res.on('data', (d) => chunks.push(d))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b4a.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

// Starts a request and resolves { req, res } once the headers arrived; the
// body is left unread (paused).
function openMedia (port, url) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, agent: false }, (res) => {
      res.pause()
      resolve({ req, res })
    })
    req.on('error', () => {})
    req.once('error', reject)
    req.end()
  })
}

test('startSeedWs /media: limits are exported with their documented values', async (t) => {
  t.is(MEDIA_MAX_BLOCKS, 256)
  t.is(MEDIA_MAX_IN_FLIGHT, 16)
  t.is(MEDIA_RATE, 64)
  t.is(MEDIA_BURST, 128)
})

test('startSeedWs /media: GET streams the exact bytes with immutable headers, HEAD sends headers only', async (t) => {
  t.timeout(20000)
  const seeder = mediaSeeder({ size: 5 })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const url = '/media/' + D + '/' + K + '/3/4'
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  t.alike(seeder.calls[0], [D, K, 3, 4], 'mediaRead called with the parsed values')
  const expected = b4a.concat([3, 4, 5, 6].map((v) => b4a.alloc(5, v)))
  t.alike(got.body, expected, 'exact bytes in order')
  t.is(got.headers['content-type'], 'application/octet-stream')
  t.is(got.headers['content-length'], '20')
  t.is(got.headers['x-content-type-options'], 'nosniff')
  t.is(got.headers['cache-control'], 'public, max-age=31536000, immutable')
  t.is(got.headers['accept-ranges'], 'none')
  t.is(got.headers['access-control-allow-origin'], undefined, 'no CORS header')

  const pulledBefore = seeder.pulled
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], '20')
  t.is(head.headers['cache-control'], 'public, max-age=31536000, immutable')
  t.is(head.body.byteLength, 0, 'HEAD has no body')
  t.is(seeder.pulled, pulledBefore, 'HEAD pulls no block')

  const max = await mediaRequest(server.port, '/media/' + D + '/' + K + '/1/256')
  t.is(max.status, 200, '256 blocks accepted')
  t.is(max.body.byteLength, 5 * 256)
})

// The cache decision of #129 (docs/protocol.md, residual risks): a served
// range stays immutable for a year, and once the seeder declines it (a block
// of the author, an effective tombstone) the same URL answers a 404 that is
// never cached.
test('startSeedWs /media: a served range is immutable for a year; once the seeder declines it the same URL is 404 no-store (#129)', async (t) => {
  t.timeout(20000)
  const seeder = mediaSeeder({ size: 5 })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const url = '/media/' + D + '/' + K + '/1/2'
  const served = await mediaRequest(server.port, url)
  t.is(served.status, 200)
  t.is(served.headers['cache-control'], 'public, max-age=31536000, immutable', 'the decision: kept for a year')

  seeder.mediaRead = () => null
  for (const method of ['GET', 'HEAD']) {
    const gone = await mediaRequest(server.port, url, { method })
    t.is(gone.status, 404, method + ': the declined range is 404')
    t.is(gone.headers['cache-control'], 'no-store', method + ': the 404 is never cached')
  }
})

test('startSeedWs /media: malformed paths, a refused read and a missing mediaRead are the same 404', async (t) => {
  t.timeout(20000)
  const seeder = mediaSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const bad = [
    '/media',
    '/media/',
    '/media/' + D + '/' + K + '/1',
    '/media/' + D + '/' + K + '/1/1/',
    '/media/' + D + '/' + K + '/1/1/extra',
    '/media/' + 'g'.repeat(64) + '/' + K + '/1/1',
    '/media/' + D.slice(1) + '/' + K + '/1/1',
    '/media/' + D + 'a/' + K + '/1/1',
    '/media/' + 'A'.repeat(64) + '/' + K + '/1/1',
    '/media/' + D + '/' + 'B'.repeat(64) + '/1/1',
    '/media/' + D + '/' + K + '/0/1',
    '/media/' + D + '/' + K + '/1/0',
    '/media/' + D + '/' + K + '/1/257',
    '/media/' + D + '/' + K + '/1/999',
    '/media/' + D + '/' + K + '/01/1',
    '/media/' + D + '/' + K + '/1/01',
    '/media/' + D + '/' + K + '/-1/1',
    '/media/' + D + '/' + K + '/+1/1',
    '/media/' + D + '/' + K + '/1.0/1',
    '/media/' + D + '/' + K + '/1e3/1',
    '/media/' + D + '/' + K + '/' + '9'.repeat(16) + '/1',
    '/media/' + D + '/' + K + '/1/1?x=1',
    '/media/' + D + '/' + K + '/1/1?',
    '/media//' + D + '/' + K + '/1/1',
    '/media/' + D + '/' + K + '/%31/1'
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(0, 24) + '... -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['cache-control'], 'no-store')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach mediaRead')

  const refused = await mediaRequest(server.port, '/media/' + 'c'.repeat(64) + '/' + K + '/1/1')
  t.is(refused.status, 404, 'mediaRead null -> 404')
  t.is(refused.body.toString(), 'não encontrado\n')
  t.is(seeder.calls.length, 1)

  const throwing = mediaSeeder()
  throwing.mediaRead = () => { throw new Error('secret ' + D) }
  const s2 = await startSeedWs({ port: 0, seeder: throwing })
  t.teardown(() => s2.close(), { force: true })
  const thrown = await mediaRequest(s2.port, '/media/' + D + '/' + K + '/1/1')
  t.is(thrown.status, 404, 'a throwing mediaRead -> 404')
  t.absent(thrown.body.toString().includes('secret'))

  const old = await startSeedWs({ port: 0, seeder: stubSeeder('ok') })
  t.teardown(() => old.close(), { force: true })
  const missing = await mediaRequest(old.port, '/media/' + D + '/' + K + '/1/1')
  t.is(missing.status, 404, 'a seeder without mediaRead -> 404')

  const other = await mediaRequest(server.port, '/some/path?x=1')
  t.is(other.status, 404, 'other paths still 404')
})

test('startSeedWs /media: Host is checked first (421), other methods are 405 with Allow', async (t) => {
  t.timeout(20000)
  const seeder = mediaSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/media/' + D + '/' + K + '/1/1'

  const evil = await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })
  t.is(evil.status, 421, 'foreign Host -> 421')
  const evilPost = await mediaRequest(server.port, url, { method: 'POST', host: 'evil.example:' + server.port })
  t.is(evilPost.status, 421, 'the Host check runs before the method check')

  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const got = await mediaRequest(server.port, url, { method })
    t.is(got.status, 405, method + ' -> 405')
    t.is(got.headers.allow, 'GET, HEAD')
  }
  const badPathPost = await mediaRequest(server.port, '/media/x', { method: 'POST' })
  t.is(badPathPost.status, 405, 'any other method on /media -> 405')
  t.is(seeder.calls.length, 0, 'refused requests never reach mediaRead')
})

test('startSeedWs /media: a slow reader applies backpressure (the server does not buffer ahead)', async (t) => {
  t.timeout(30000)
  const size = 1024 * 1024
  const seeder = mediaSeeder({ size })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const { req, res } = await openMedia(server.port, '/media/' + D + '/' + K + '/1/64')
  t.teardown(() => req.destroy(), { force: true })
  await new Promise((resolve) => setTimeout(resolve, 500))
  const pulledWhilePaused = seeder.pulled
  t.ok(pulledWhilePaused < 16, 'only a few blocks pulled while the client reads nothing (' + pulledWhilePaused + ' of 64)')
  await new Promise((resolve) => setTimeout(resolve, 300))
  t.is(seeder.pulled, pulledWhilePaused, 'no further block pulled while paused')

  let received = 0
  res.on('data', (d) => { received += d.byteLength })
  const ended = new Promise((resolve) => res.once('end', resolve))
  res.resume()
  await within(ended, 20000, 'fim do corpo')
  t.is(received, 64 * size, 'the whole body arrives once the client reads')
  t.is(seeder.pulled, 64)
})

test('startSeedWs /media: a client that goes away stops the iteration', async (t) => {
  t.timeout(30000)
  const size = 1024 * 1024
  const seeder = mediaSeeder({ size })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const { req, res } = await openMedia(server.port, '/media/' + D + '/' + K + '/1/256')
  res.on('error', () => {})
  await new Promise((resolve) => res.once('readable', resolve))
  req.destroy()
  await until(() => seeder.finished, { name: 'iterador fechado', timeoutMs: 5000 })
  t.ok(seeder.finished, 'the iterator was closed')
  t.ok(seeder.pulled < 256, 'not every block was pulled (' + seeder.pulled + ')')
})

test('startSeedWs /media: the in-flight cap answers 503 ocupado with Retry-After', async (t) => {
  t.timeout(30000)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const seeder = mediaSeeder({ gate })
  const server = await startSeedWs({ port: 0, seeder, media: { maxInFlight: 2 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/media/' + D + '/' + K + '/1/2'

  const held = [await openMedia(server.port, url), await openMedia(server.port, url)]
  for (const h of held) t.teardown(() => h.req.destroy(), { force: true })
  const busy = await mediaRequest(server.port, url)
  t.is(busy.status, 503, 'third concurrent response refused')
  t.is(busy.body.toString(), 'ocupado\n')
  t.is(busy.headers['retry-after'], '1')
  t.is(busy.headers['cache-control'], 'no-store')

  const done = held.map(({ res }) => new Promise((resolve) => { res.on('end', resolve); res.resume() }))
  release()
  await within(Promise.all(done), 5000, 'fim das respostas retidas')
  await until(async () => (await mediaRequest(server.port, url)).status === 200, { name: 'slots liberados', timeoutMs: 5000 })
  t.pass('slots are released once the responses close')

  // An aborted response releases its slot too (once its pending read settles).
  let release2
  const gate2 = new Promise((resolve) => { release2 = resolve })
  const s2 = await startSeedWs({ port: 0, seeder: mediaSeeder({ gate: gate2 }), media: { maxInFlight: 1 } })
  t.teardown(() => s2.close(), { force: true })
  const one = await openMedia(s2.port, url)
  one.res.on('error', () => {})
  t.is((await mediaRequest(s2.port, url)).status, 503)
  one.req.destroy()
  release2()
  await until(async () => (await mediaRequest(s2.port, url, { method: 'HEAD' })).status === 200, { name: 'slot liberado', timeoutMs: 5000 })
  t.pass('an aborted response frees its slot')
})

// A seeder whose first mediaRead returns a hand-written iterator whose
// next() stalls until stub.unstall() (so return() is observable while a
// next() is pending, unlike an async generator); later reads are normal.
function stallingSeeder () {
  const stub = mediaSeeder()
  const normal = stub.mediaRead
  stub.returned = false
  let first = true
  let unstall
  const stalled = new Promise((resolve) => { unstall = resolve })
  stub.unstall = () => unstall({ done: false, value: b4a.alloc(4, 1) })
  stub.mediaRead = (diary, core, start, count) => {
    if (!first) return normal(diary, core, start, count)
    first = false
    const it = {
      next: () => stalled,
      return: () => {
        stub.returned = true
        return Promise.resolve({ done: true })
      },
      [Symbol.asyncIterator] () { return it }
    }
    return { bytes: 4 * count, blocks: it }
  }
  return stub
}

async function stalledSlotHeld (t, seeder, server, url) {
  await until(() => seeder.returned, { name: 'return() chamado', timeoutMs: 5000 })
  t.ok(seeder.returned, "the iterator's return() is called while next() is still pending")
  await new Promise((resolve) => setTimeout(resolve, 100))
  t.is((await mediaRequest(server.port, url)).status, 503, 'the stalled read still holds its slot')
  seeder.unstall()
  await until(async () => (await mediaRequest(server.port, url)).status === 200, { name: 'slot liberado', timeoutMs: 5000 })
  t.pass('the slot is freed once the stalled next() settles')
}

test('startSeedWs /media: a client abort during a stalled read closes the iterator; the slot waits for the read', async (t) => {
  t.timeout(20000)
  const seeder = stallingSeeder()
  const server = await startSeedWs({ port: 0, seeder, media: { maxInFlight: 1 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/media/' + D + '/' + K + '/1/1'
  const { req, res } = await openMedia(server.port, url)
  res.on('error', () => {})
  req.destroy()
  await stalledSlotHeld(t, seeder, server, url)
})

test('startSeedWs /media: the deadline during a stalled read closes the iterator; the slot waits for the read', async (t) => {
  t.timeout(20000)
  const seeder = stallingSeeder()
  const server = await startSeedWs({ port: 0, seeder, media: { maxInFlight: 1, deadlineMs: 200 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/media/' + D + '/' + K + '/1/1'
  const { req, res } = await openMedia(server.port, url)
  t.teardown(() => req.destroy(), { force: true })
  res.on('error', () => {})
  res.resume()
  await within(new Promise((resolve) => res.once('close', resolve)), 5000, 'close após o prazo')
  await stalledSlotHeld(t, seeder, server, url)
})

test('startSeedWs /media: the global token bucket answers 503 beyond the burst', async (t) => {
  t.timeout(20000)
  const seeder = mediaSeeder()
  const server = await startSeedWs({ port: 0, seeder, media: { rate: 0.001, burst: 3 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/media/' + D + '/' + K + '/1/1'
  for (let i = 0; i < 3; i++) t.is((await mediaRequest(server.port, url)).status, 200, 'within the burst')
  const over = await mediaRequest(server.port, url)
  t.is(over.status, 503, 'beyond the burst')
  t.is(over.headers['retry-after'], '1')
  t.is(seeder.calls.length, 3, 'a refused request never reaches mediaRead')
})

test('startSeedWs /media: a response past the deadline is destroyed', async (t) => {
  t.timeout(20000)
  const seeder = mediaSeeder({ gate: new Promise(() => {}) })
  const server = await startSeedWs({ port: 0, seeder, media: { deadlineMs: 200 } })
  t.teardown(() => server.close(), { force: true })
  const { req, res } = await openMedia(server.port, '/media/' + D + '/' + K + '/1/1')
  t.teardown(() => req.destroy(), { force: true })
  res.on('error', () => {})
  res.resume()
  await within(new Promise((resolve) => res.once('close', resolve)), 5000, 'close após o prazo')
  t.absent(res.complete, 'the body was cut short, not completed')
})

// --- /index/post, /index/counts, /index/member ------------------------------

const A = 'c'.repeat(64)
const B = 'd'.repeat(64)
const CURSOR = '1700000000000.' + B + '.7'

function pageOf (ref) {
  return {
    ref,
    parent: null,
    replies: [B + ':7'],
    next: null,
    quotes: [],
    likes: 1,
    reposts: 0,
    repliesTotal: 1,
    quotesTotal: 0,
    authors: { [A]: { profileSeq: 1, usernameSeq: null }, [B]: { profileSeq: null, usernameSeq: 3 } },
    indexing: false,
    complete: true
  }
}

// A stub seeder for the index routes, recording every call. gate:
// optional promise awaited inside each call (holds the in-flight slot).
function indexSeeder ({ gate = null } = {}) {
  const stub = stubSeeder('ok')
  stub.calls = []
  const wait = async () => { if (gate) await gate }
  stub.indexPost = async (author, seq, cursor) => {
    stub.calls.push(['indexPost', author, seq, cursor])
    await wait()
    return author === A ? pageOf(author + ':' + seq) : null
  }
  stub.indexCounts = async (refs) => {
    stub.calls.push(['indexCounts', refs])
    await wait()
    const counts = {}
    for (const ref of refs) if (ref.startsWith(A)) counts[ref] = { replies: 1, likes: 2, reposts: 3, quotes: 4 }
    return { counts, indexing: true, complete: false }
  }
  stub.indexEdits = async (refs) => {
    stub.calls.push(['indexEdits', refs])
    await wait()
    return { edits: { [A + ':1']: 9, [A + ':3']: null }, indexing: true, complete: false, extra: 'x' }
  }
  stub.indexMember = async (author, before) => {
    stub.calls.push(['indexMember', author, before])
    await wait()
    return author === A ? { length: 9, profileSeq: 1, usernameSeq: null, posts: [8, 5, 2], postsTotal: 3, indexing: false, complete: true } : null
  }
  stub.indexPageEnd = async (author) => {
    stub.calls.push(['indexPageEnd', author])
    await wait()
    return author === A ? { endSeq: 7 } : null
  }
  // A one-character segment is too short (null); 'ana' hits A, anything else
  // is a valid query with no hit.
  stub.indexSearch = async (segment) => {
    stub.calls.push(['indexSearch', segment])
    await wait()
    if (segment.length < 2) return null
    const members = segment === 'ana' ? [{ author: A, profileSeq: 1, usernameSeq: null }] : []
    return { members, more: false, indexing: false, complete: true }
  }
  stub.indexTopic = async (path, cursor) => {
    stub.calls.push(['indexTopic', path, cursor])
    await wait()
    return path === 'ceu+azul' || path === 'ceu'
      ? { items: [A + ':1'], next: null, authors: { [A]: { profileSeq: 1, usernameSeq: null } }, indexing: false, complete: true }
      : { items: [], next: null, authors: {}, indexing: false, complete: true }
  }
  stub.indexTopicTrend = async (...args) => {
    stub.calls.push(['indexTopicTrend', ...args])
    await wait()
    return { topics: [{ tag: 'ceu', authors: 3, diary: A }], indexing: false, complete: true, extra: true }
  }
  stub.indexEngagers = async (kind, author, seq, cursor) => {
    stub.calls.push(['indexEngagers', kind, author, seq, cursor])
    await wait()
    return author === A ? engagersOf(kind, author + ':' + seq) : null
  }
  return stub
}

function engagersOf (kind, ref) {
  return { ref, kind, items: [B + ':7'], next: null, total: 1, authors: { [B]: { profileSeq: null, usernameSeq: 3 } }, indexing: false, complete: true }
}

function jsonHeaders (t, got) {
  t.is(got.headers['content-type'], 'application/json; charset=utf-8')
  t.is(got.headers['cache-control'], 'no-store')
  t.is(got.headers['x-content-type-options'], 'nosniff')
  t.is(got.headers['access-control-allow-origin'], undefined, 'no CORS header')
}

test('startSeedWs /index: limits and regexes are exported with their documented values', async (t) => {
  t.is(INDEX_MAX_REFS, 31)
  t.is(INDEX_MAX_IN_FLIGHT, 16)
  t.is(INDEX_RATE, 32)
  t.is(INDEX_BURST, 64)
  t.is(INDEX_DEADLINE_MS, 30000)
  t.is(INDEX_MAX_BODY, 65536)
  t.is(INDEX_POST_RE.source, '^\\/index\\/post\\/([0-9a-f]{64})\\/([1-9][0-9]{0,14})(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}\\.[1-9][0-9]{0,14}))?$')
  t.is(INDEX_MEMBER_RE.source, '^\\/index\\/member\\/([0-9a-f]{64})(?:\\/([1-9][0-9]{0,14}))?$')
  t.is(INDEX_SEARCH_RE.source, '^\\/index\\/search\\/([a-z0-9]{1,20}(?:-[a-z0-9]{1,20}){0,3})$')
  t.is(INDEX_ENGAGERS_RE.source, '^\\/index\\/(likes|reposts)\\/([0-9a-f]{64})\\/([1-9][0-9]{0,14})(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}\\.[1-9][0-9]{0,14}))?$')
  t.ok(INDEX_COUNTS_RE.test('/index/counts/' + A + ':1'), 'one ref')
  t.ok(INDEX_COUNTS_RE.test('/index/counts/' + Array.from({ length: 31 }, (_, i) => A + ':' + (i + 1)).join(',')), '31 refs')
  t.absent(INDEX_COUNTS_RE.test('/index/counts/' + Array.from({ length: 32 }, (_, i) => A + ':' + (i + 1)).join(',')), '32 refs')
})

test('startSeedWs /index: GET answers JSON with the parsed arguments, HEAD sends the headers only', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const post = await mediaRequest(server.port, '/index/post/' + A + '/12')
  t.is(post.status, 200)
  jsonHeaders(t, post)
  t.is(post.headers['content-length'], String(post.body.byteLength))
  t.alike(JSON.parse(post.body.toString()), pageOf(A + ':12'))
  t.alike(seeder.calls[0], ['indexPost', A, 12, null], 'no cursor -> null')

  const paged = await mediaRequest(server.port, '/index/post/' + A + '/12/' + CURSOR)
  t.is(paged.status, 200)
  t.alike(seeder.calls[1], ['indexPost', A, 12, CURSOR], 'the cursor is passed as a string')

  const maxSeq = await mediaRequest(server.port, '/index/post/' + A + '/' + '9'.repeat(15))
  t.is(maxSeq.status, 200)
  t.is(seeder.calls[2][2], 999999999999999, '15 digits stay an exact safe integer')

  const counts = await mediaRequest(server.port, '/index/counts/' + A + ':1,' + B + ':2,' + A + ':3')
  t.is(counts.status, 200)
  jsonHeaders(t, counts)
  t.alike(JSON.parse(counts.body.toString()), { counts: { [A + ':1']: { replies: 1, likes: 2, reposts: 3, quotes: 4 }, [A + ':3']: { replies: 1, likes: 2, reposts: 3, quotes: 4 } }, indexing: true, complete: false })
  t.alike(seeder.calls[3], ['indexCounts', [A + ':1', B + ':2', A + ':3']], 'refs split in order')

  const member = await mediaRequest(server.port, '/index/member/' + A)
  t.is(member.status, 200)
  jsonHeaders(t, member)
  t.alike(JSON.parse(member.body.toString()), { length: 9, profileSeq: 1, usernameSeq: null, posts: [8, 5, 2], postsTotal: 3, indexing: false, complete: true })
  t.alike(seeder.calls[4], ['indexMember', A, null], 'no before -> null')
  const before = await mediaRequest(server.port, '/index/member/' + A + '/5')
  t.is(before.status, 200)
  t.alike(seeder.calls[5], ['indexMember', A, 5])
  seeder.calls.splice(6)
  const end = await mediaRequest(server.port, '/index/page-end/' + A)
  t.is(end.status, 200)
  jsonHeaders(t, end)
  t.alike(JSON.parse(end.body.toString()), { endSeq: 7 })
  t.alike(seeder.calls.splice(6), [['indexPageEnd', A]])
  t.is((await mediaRequest(server.port, '/index/page-end/' + B)).status, 404, 'null -> 404')
  t.is((await mediaRequest(server.port, '/index/page-end/' + A + '/1')).status, 404, 'no suffix')
  seeder.calls.splice(6)

  const head = await mediaRequest(server.port, '/index/post/' + A + '/12', { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], post.headers['content-length'], 'HEAD announces the GET length')
  t.is(head.body.byteLength, 0, 'HEAD has no body')
  t.is(seeder.calls.length, 7, 'HEAD still asks the seeder (it needs the length)')
})

test('startSeedWs /index: malformed paths never reach the seeder and are the same 404', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const refs32 = Array.from({ length: 32 }, (_, i) => A + ':' + (i + 1)).join(',')
  const bad = [
    '/index',
    '/index/',
    '/index/post',
    '/index/post/' + A,
    '/index/post/' + A + '/',
    '/index/post/' + A + '/1/',
    '/index/post/' + A.toUpperCase() + '/1',
    '/index/post/' + A.slice(1) + '/1',
    '/index/post/' + A + 'c/1',
    '/index/post/' + A + '/0',
    '/index/post/' + A + '/01',
    '/index/post/' + A + '/-1',
    '/index/post/' + A + '/1.0',
    '/index/post/' + A + '/' + '9'.repeat(16),
    '/index/post/' + A + '/1?x=1',
    '/index/post/' + A + '/1?',
    '/index/post/' + A + '/%31',
    '/index/post/' + A + '/1/' + CURSOR + '/',
    '/index/post/' + A + '/1/' + CURSOR + '/x',
    '/index/post/' + A + '/1/' + '1700000000000.' + B,
    '/index/post/' + A + '/1/' + '1700000000000.' + B.toUpperCase() + '.7',
    '/index/post/' + A + '/1/' + '1700000000000.' + B + '.0',
    '/index/post/' + A + '/1/' + '1700000000000.' + B + '.07',
    '/index/post/' + A + '/1/' + '1'.repeat(17) + '.' + B + '.7',
    '/index/post/' + A + '/1/' + '.' + B + '.7',
    '/index/post/' + A + '/1/' + '-1.' + B + '.7',
    '/index/post/' + A + '/1/' + '1700000000000:' + B + ':7',
    '/index/counts',
    '/index/counts/',
    '/index/counts/' + A,
    '/index/counts/' + A + ':0',
    '/index/counts/' + A + ':01',
    '/index/counts/' + A + ':1,',
    '/index/counts/,' + A + ':1',
    '/index/counts/' + A + ':1,,' + B + ':2',
    '/index/counts/' + A + ':1,%20' + B + ':2',
    '/index/counts/' + A + ':1;' + B + ':2',
    '/index/counts/' + A.toUpperCase() + ':1',
    '/index/counts/' + A + ':' + '9'.repeat(16),
    '/index/counts/' + refs32,
    '/index/counts/' + A + ':1?x=1',
    '/index/member',
    '/index/member/',
    '/index/member/' + A + '/',
    '/index/member/' + A + '/0',
    '/index/member/' + A + '/01',
    '/index/member/' + A + '/' + '9'.repeat(16),
    '/index/member/' + A.toUpperCase(),
    '/index/member/' + A + '/1/2',
    '/index/member/' + A + '?x=1',
    '/index/other/' + A,
    '/index//post/' + A + '/1',
    '/INDEX/post/' + A + '/1',
    '/indexes/post/' + A + '/1'
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(0, 40) + '... -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['cache-control'], 'no-store')
    t.is(got.headers['x-content-type-options'], 'nosniff')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  const refs31 = Array.from({ length: 31 }, (_, i) => A + ':' + (i + 1)).join(',')
  t.is((await mediaRequest(server.port, '/index/counts/' + refs31)).status, 200, '31 refs accepted')
  t.is(seeder.calls.length, 1)
})

test('startSeedWs /index: a null answer, a throw, a rejection, a non-object and a seeder without the methods are 404, nothing echoed', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  for (const url of ['/index/post/' + B + '/1', '/index/member/' + B]) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, 'null answer -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['content-type'], 'text/plain; charset=utf-8')
  }
  t.is(seeder.calls.length, 2, 'the seeder was asked')

  const throwing = indexSeeder()
  throwing.indexPost = () => { throw new Error('secret ' + A) }
  throwing.indexCounts = () => Promise.reject(new Error('secret ' + A))
  throwing.indexMember = () => [1, 2, 3]
  const s2 = await startSeedWs({ port: 0, seeder: throwing })
  t.teardown(() => s2.close(), { force: true })
  for (const url of ['/index/post/' + A + '/1', '/index/counts/' + A + ':1', '/index/member/' + A]) {
    const got = await mediaRequest(s2.port, url)
    t.is(got.status, 404, url.slice(0, 20) + ' -> 404')
    t.absent(got.body.toString().includes('secret'), 'nothing of the error is echoed')
    t.absent(got.body.toString().includes(A.slice(0, 8)), 'no key is echoed')
  }

  const old = await startSeedWs({ port: 0, seeder: stubSeeder('ok') })
  t.teardown(() => old.close(), { force: true })
  for (const url of ['/index/post/' + A + '/1', '/index/counts/' + A + ':1', '/index/member/' + A]) {
    t.is((await mediaRequest(old.port, url)).status, 404, 'a seeder without the index methods -> 404')
  }
})

test('startSeedWs /index: Host is checked first (421), other methods are 405 with Allow', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/post/' + A + '/1'

  const evil = await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })
  t.is(evil.status, 421, 'foreign Host -> 421')
  const evilPost = await mediaRequest(server.port, url, { method: 'POST', host: 'evil.example:' + server.port })
  t.is(evilPost.status, 421, 'the Host check runs before the method check')

  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const got = await mediaRequest(server.port, url, { method })
    t.is(got.status, 405, method + ' -> 405')
    t.is(got.headers.allow, 'GET, HEAD')
    t.is(got.headers['cache-control'], 'no-store')
  }
  t.is((await mediaRequest(server.port, '/index/x', { method: 'POST' })).status, 405, 'any other method under /index -> 405')
  t.is((await mediaRequest(server.port, '/index', { method: 'POST' })).status, 405, 'POST /index -> 405')
  t.is(seeder.calls.length, 0, 'refused requests never reach the seeder')
})

test('startSeedWs /index: its own in-flight cap and token bucket answer 503 ocupado with Retry-After', async (t) => {
  t.timeout(30000)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const seeder = indexSeeder({ gate })
  const server = await startSeedWs({ port: 0, seeder, index: { maxInFlight: 2 }, media: { maxInFlight: 1 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/counts/' + A + ':1'

  const held = [mediaRequest(server.port, url), mediaRequest(server.port, '/index/member/' + A)]
  await until(() => seeder.calls.length === 2, { name: 'duas chamadas retidas', timeoutMs: 5000 })
  const busy = await mediaRequest(server.port, url)
  t.is(busy.status, 503, 'third concurrent answer refused')
  t.is(busy.body.toString(), 'ocupado\n')
  t.is(busy.headers['retry-after'], '1')
  t.is(busy.headers['cache-control'], 'no-store')
  t.is(seeder.calls.length, 2, 'a refused request never reaches the seeder')
  // The caps are separate from /media's: a media read still has its slot.
  seeder.mediaRead = mediaSeeder().mediaRead
  t.is((await mediaRequest(server.port, '/media/' + D + '/' + K + '/1/1')).status, 200, '/media is not held by /index')
  release()
  const done = await Promise.all(held)
  t.alike(done.map((r) => r.status), [200, 200])
  await until(async () => (await mediaRequest(server.port, url)).status === 200, { name: 'slots liberados', timeoutMs: 5000 })
  t.pass('slots are released once the answers settle')

  const s2 = await startSeedWs({ port: 0, seeder: indexSeeder(), index: { rate: 0.001, burst: 3 } })
  t.teardown(() => s2.close(), { force: true })
  for (let i = 0; i < 3; i++) t.is((await mediaRequest(s2.port, url)).status, 200, 'within the burst')
  const over = await mediaRequest(s2.port, url)
  t.is(over.status, 503, 'beyond the burst')
  t.is(over.headers['retry-after'], '1')
  t.is((await mediaRequest(s2.port, url, { method: 'HEAD' })).status, 503, 'HEAD spends a token too')
})

test('startSeedWs /index: duplicate refs collapse before the seeder is asked', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const refs = Array.from({ length: 31 }, () => A + ':1')
  refs[1] = B + ':2'
  const got = await mediaRequest(server.port, '/index/counts/' + refs.join(','))
  t.is(got.status, 200)
  t.alike(seeder.calls[0], ['indexCounts', [A + ':1', B + ':2']], '31 refs with duplicates -> two distinct refs, first occurrence order')
  t.alike(Object.keys(JSON.parse(got.body.toString()).counts), [A + ':1'])
})

test('GET /index/edits/<refs>: edit pointers of the asked refs, checked key by key', async (t) => {
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/edits/' + A + ':1,' + B + ':2,' + A + ':3,' + A + ':1'
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), { edits: { [A + ':1']: 9, [A + ':3']: null }, indexing: true, complete: false }, 'only the known keys')
  t.alike(seeder.calls[0], ['indexEdits', [A + ':1', B + ':2', A + ':3']], 'duplicates collapse')
  for (const edits of [{ [B + ':9']: 12 }, { [A + ':3']: 3 }, { [A + ':1']: '9' }, [], null]) {
    seeder.indexEdits = async () => ({ edits, indexing: false, complete: true })
    t.is((await mediaRequest(server.port, url)).status, 404, JSON.stringify(edits))
  }
  const calls = seeder.calls.length
  for (const bad of ['', A, A + ':0', A + ':1,', A + ':1?x=1', Array.from({ length: 32 }, (_, n) => A + ':' + (n + 1)).join(',')]) {
    t.is((await mediaRequest(server.port, '/index/edits/' + bad)).status, 404, bad.slice(-12))
  }
  t.is(seeder.calls.length, calls, 'a malformed path never reaches the seeder')
})

test('startSeedWs /index: the slot is held until the response closes and the call settles; a stalled answer hits the deadline', async (t) => {
  t.timeout(20000)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const seeder = indexSeeder({ gate })
  const server = await startSeedWs({ port: 0, seeder, index: { maxInFlight: 1, deadlineMs: 200 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/member/' + A

  // A raw client: a stalled call sends no headers, so at the deadline the
  // client only sees its connection closed.
  const stalled = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: server.port })
    socket.on('error', () => {})
    const closed = new Promise((resolve) => socket.once('close', resolve))
    socket.once('connect', () => {
      socket.write('GET ' + url + ' HTTP/1.1\r\nHost: 127.0.0.1:' + server.port + '\r\n\r\n')
      resolve({ socket, closed })
    })
    socket.once('error', reject)
  })
  t.teardown(() => stalled.socket.destroy(), { force: true })
  await until(() => seeder.calls.length === 1, { name: 'chamada retida', timeoutMs: 5000 })
  t.is((await mediaRequest(server.port, url)).status, 503, 'the stalled call holds the only slot')
  await within(stalled.closed, 5000, 'close no prazo')
  t.pass('the stalled response is destroyed at the deadline')
  t.is((await mediaRequest(server.port, url)).status, 503, 'past the deadline the response is gone but the call still holds the slot')
  t.is(seeder.calls.length, 1, 'refused requests never reach the seeder')
  release()
  await until(async () => (await mediaRequest(server.port, url)).status === 200, { name: 'slot liberado', timeoutMs: 5000 })
  t.pass('the slot is freed once the call settles and the response is closed')

  // A client that never reads: the small answer still completes (it fits
  // the socket buffers), so the slot is released on the response close.
  const slow = await openMedia(server.port, url)
  t.teardown(() => slow.req.destroy(), { force: true })
  t.is(slow.res.statusCode, 200)
  await until(async () => (await mediaRequest(server.port, url)).status === 200, { name: 'slot após resposta completa', timeoutMs: 5000 })
  t.pass('a completed answer frees its slot even while the client has not read it')
})

// The largest answer the contract allows: a full reply page and a full quote
// page from 100 distinct authors, a target and a parent from two more, every
// seq at 15 digits, a 16-digit cursor and the largest counts. It must fit in
// INDEX_MAX_BODY, and an answer that does not (never built by the index) is
// refused rather than sent.
test('startSeedWs /index: the worst-case answer stays within 64 KiB; an oversize answer is 404', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const seq = '9'.repeat(15)
  const authors = {}
  const replies = []
  const quotes = []
  for (let i = 0; i < 50; i++) {
    replies.push(hex(i) + ':' + seq)
    quotes.push(hex(100 + i) + ':' + seq)
    authors[hex(i)] = { profileSeq: Number(seq), usernameSeq: Number(seq) }
    authors[hex(100 + i)] = { profileSeq: Number(seq), usernameSeq: Number(seq) }
  }
  authors[hex(200)] = { profileSeq: Number(seq), usernameSeq: Number(seq) }
  authors[hex(201)] = { profileSeq: Number(seq), usernameSeq: Number(seq) }
  const worst = {
    ref: hex(200) + ':' + seq,
    parent: hex(201) + ':' + seq,
    replies,
    next: '9'.repeat(16) + '.' + hex(49) + '.' + seq,
    quotes,
    likes: Number.MAX_SAFE_INTEGER,
    reposts: Number.MAX_SAFE_INTEGER,
    repliesTotal: Number.MAX_SAFE_INTEGER,
    quotesTotal: Number.MAX_SAFE_INTEGER,
    authors,
    indexing: false,
    complete: false
  }
  t.is(Object.keys(authors).length, 102, '102 author hints')
  const seeder = indexSeeder()
  seeder.indexPost = async () => worst
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/post/' + A + '/1')
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + got.body.byteLength + ' bytes <= ' + INDEX_MAX_BODY)
  t.ok(got.body.byteLength > 16384, 'the worst case is a real page (' + got.body.byteLength + ' bytes)')
  t.alike(JSON.parse(got.body.toString()), worst)

  const posts = Array.from({ length: 100 }, (_, i) => Number(seq) - i)
  seeder.indexMember = async () => ({ length: Number(seq), profileSeq: Number(seq), usernameSeq: Number(seq), posts, postsTotal: Number.MAX_SAFE_INTEGER, indexing: true, complete: false })
  const member = await mediaRequest(server.port, '/index/member/' + A)
  t.is(member.status, 200)
  t.ok(member.body.byteLength <= INDEX_MAX_BODY, 'member worst case is ' + member.body.byteLength + ' bytes')

  const counts = {}
  for (let i = 0; i < 31; i++) counts[hex(i) + ':' + seq] = { replies: Number.MAX_SAFE_INTEGER, likes: Number.MAX_SAFE_INTEGER, reposts: Number.MAX_SAFE_INTEGER, quotes: Number.MAX_SAFE_INTEGER }
  seeder.indexCounts = async () => ({ counts, indexing: true, complete: false })
  const c = await mediaRequest(server.port, '/index/counts/' + A + ':1')
  t.is(c.status, 200)
  t.ok(c.body.byteLength <= INDEX_MAX_BODY, 'counts worst case is ' + c.body.byteLength + ' bytes')

  seeder.indexPost = async () => ({ ...worst, replies: Array.from({ length: 1000 }, (_, i) => hex(i) + ':' + seq) })
  const over = await mediaRequest(server.port, '/index/post/' + A + '/1')
  t.is(over.status, 404, 'an answer over INDEX_MAX_BODY is never sent')
  t.is(over.body.toString(), 'não encontrado\n')
})

// The largest engagers page the contract allows: 20 refs from 20 distinct
// authors, every seq and hint at 15 digits, a 16-digit cursor and the
// largest total.
test('startSeedWs /index/likes|reposts: the worst-case answer stays within 64 KiB; an oversize answer is 404', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const seq = '9'.repeat(15)
  const items = []
  const authors = {}
  for (let i = 0; i < 20; i++) {
    items.push(hex(i) + ':' + seq)
    authors[hex(i)] = { profileSeq: Number(seq), usernameSeq: Number(seq) }
  }
  const worst = {
    ref: hex(200) + ':' + seq,
    kind: 'reposts',
    items,
    next: '9'.repeat(16) + '.' + hex(19) + '.' + seq,
    total: Number.MAX_SAFE_INTEGER,
    authors,
    indexing: false,
    complete: false
  }
  t.is(Object.keys(authors).length, 20, '20 distinct author hints')
  const seeder = indexSeeder()
  seeder.indexEngagers = async () => worst
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/reposts/' + hex(200) + '/' + seq + '/' + '9'.repeat(16) + '.' + hex(19) + '.' + seq)
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + got.body.byteLength + ' bytes <= ' + INDEX_MAX_BODY)
  t.comment('engagers worst case: ' + got.body.byteLength + ' bytes')
  t.alike(JSON.parse(got.body.toString()), worst)

  seeder.indexEngagers = async () => ({ ...worst, items: Array.from({ length: 1000 }, (_, i) => hex(i) + ':' + seq) })
  const over = await mediaRequest(server.port, '/index/likes/' + A + '/1')
  t.is(over.status, 404, 'an answer over INDEX_MAX_BODY is never sent')
  t.is(over.body.toString(), 'não encontrado\n')
})

// /index/search/<segment>: the folded search text, 1..4 tokens of
// [a-z0-9]{1,20} joined by single '-'; anything else never reaches the seeder.
test('startSeedWs /index/search: the canonical segment reaches indexSearch; GET answers JSON, HEAD the headers only', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const hit = await mediaRequest(server.port, '/index/search/ana')
  t.is(hit.status, 200)
  jsonHeaders(t, hit)
  t.is(hit.headers['content-length'], String(hit.body.byteLength))
  t.alike(JSON.parse(hit.body.toString()), { members: [{ author: A, profileSeq: 1, usernameSeq: null }], more: false, indexing: false, complete: true })
  t.alike(seeder.calls[0], ['indexSearch', 'ana'])

  const empty = await mediaRequest(server.port, '/index/search/ana-silva')
  t.is(empty.status, 200, 'a valid query with no hit is 200')
  jsonHeaders(t, empty)
  const parsed = JSON.parse(empty.body.toString())
  t.alike(Object.keys(parsed), ['members', 'more', 'indexing', 'complete'], 'exactly the contract keys')
  t.alike(parsed, { members: [], more: false, indexing: false, complete: true })
  t.alike(seeder.calls[1], ['indexSearch', 'ana-silva'])

  t.is((await mediaRequest(server.port, '/index/search/a-b')).status, 200)
  t.alike(seeder.calls[2], ['indexSearch', 'a-b'])

  const short = await mediaRequest(server.port, '/index/search/a')
  t.alike(seeder.calls[3], ['indexSearch', 'a'], 'a one-character segment reaches the seeder')
  t.is(short.status, 404, 'a null answer -> 404')
  t.is(short.body.toString(), 'não encontrado\n')

  const max = ['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20), 'd'.repeat(20)].join('-')
  t.is((await mediaRequest(server.port, '/index/search/' + max)).status, 200, 'four 20-char tokens')
  t.alike(seeder.calls[4], ['indexSearch', max])

  const head = await mediaRequest(server.port, '/index/search/ana-silva', { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], empty.headers['content-length'], 'HEAD announces the GET length')
  t.is(head.body.byteLength, 0, 'HEAD has no body')
  t.alike(seeder.calls[5], ['indexSearch', 'ana-silva'])
  t.is(seeder.calls.length, 6)
})

test('startSeedWs /index/search: malformed segments never reach the seeder and are the same 404, nothing echoed', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const bad = [
    '/index/search',
    '/index/search/',
    '/index/search/' + 'a'.repeat(21),
    '/index/search/ana-' + 'b'.repeat(21),
    '/index/search/a-b-c-d-e',
    '/index/search/-ana',
    '/index/search/ana-',
    '/index/search/ana--b',
    '/index/search/Ana',
    '/index/search/@ana',
    '/index/search/%40ana',
    '/index/search/ana_silva',
    '/index/search/ana.silva',
    '/index/search/%61na',
    '/index/search/ana%20silva',
    '/index/search/ana%2Dsilva',
    '/index/search/jos%C3%A9',
    '/index/search/ana/',
    '/index/search/ana?x=1',
    '/index/search/ana?',
    '/index/search/ana/silva',
    '/index/search/ana#x',
    '/index//search/ana',
    '/INDEX/search/ana',
    '/index/SEARCH/ana'
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url + ' -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.absent(got.body.toString().includes('ana'), 'nothing of the path is echoed')
    t.is(got.headers['cache-control'], 'no-store')
    t.is(got.headers['x-content-type-options'], 'nosniff')
  }
  t.is(seeder.calls.length, 0, 'malformed segments never reach the seeder')
})

test('startSeedWs /index/search: Host is checked first (421), other methods are 405 with Allow', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/search/ana'
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421, 'foreign Host -> 421')
  t.is((await mediaRequest(server.port, url, { method: 'POST', host: 'evil.example:' + server.port })).status, 421, 'the Host check runs before the method check')
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const got = await mediaRequest(server.port, url, { method })
    t.is(got.status, 405, method + ' -> 405')
    t.is(got.headers.allow, 'GET, HEAD')
  }
  t.is(seeder.calls.length, 0, 'refused requests never reach the seeder')
})

test('startSeedWs /index/search: a null answer, a throw, a rejection, a non-object and a missing method are 404, nothing echoed', async (t) => {
  t.timeout(20000)
  const answers = [
    () => null,
    () => { throw new Error('secret ana') },
    () => Promise.reject(new Error('secret ana')),
    () => [1, 2, 3],
    () => 'ana'
  ]
  for (const answer of answers) {
    const seeder = indexSeeder()
    seeder.indexSearch = answer
    const server = await startSeedWs({ port: 0, seeder })
    const got = await mediaRequest(server.port, '/index/search/ana')
    await server.close()
    t.is(got.status, 404)
    t.is(got.body.toString(), 'não encontrado\n')
    t.absent(got.body.toString().includes('secret'), 'nothing of the error is echoed')
  }
  const old = await startSeedWs({ port: 0, seeder: stubSeeder('ok') })
  t.teardown(() => old.close(), { force: true })
  const got = await mediaRequest(old.port, '/index/search/ana')
  t.is(got.status, 404, 'a seeder without indexSearch -> 404')
  t.is(got.body.toString(), 'não encontrado\n')
})

test('startSeedWs /index/search: the worst-case answer stays within 64 KiB; an oversize answer is 404', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const member = (i) => ({ author: hex(i), profileSeq: Number.MAX_SAFE_INTEGER, usernameSeq: Number.MAX_SAFE_INTEGER })
  const worst = { members: Array.from({ length: 20 }, (_, i) => member(i)), more: true, indexing: true, complete: false }
  const seeder = indexSeeder()
  seeder.indexSearch = async () => worst
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/search/ana')
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'search worst case is ' + got.body.byteLength + ' bytes <= ' + INDEX_MAX_BODY)
  t.alike(JSON.parse(got.body.toString()), worst)

  seeder.indexSearch = async () => ({ ...worst, members: Array.from({ length: 2000 }, (_, i) => member(i)) })
  const over = await mediaRequest(server.port, '/index/search/ana')
  t.is(over.status, 404, 'an answer over INDEX_MAX_BODY is never sent')
  t.is(over.body.toString(), 'não encontrado\n')
})

test('startSeedWs /index/search: shares the index token bucket with the other /index routes', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder, index: { rate: 0, burst: 1 } })
  t.teardown(() => server.close(), { force: true })
  t.is((await mediaRequest(server.port, '/index/search/ana')).status, 200, 'the search spends the only token')
  const member = await mediaRequest(server.port, '/index/member/' + A)
  t.is(member.status, 503, 'the next /index request finds the shared bucket empty')
  t.is(member.headers['retry-after'], '1')
  t.alike(seeder.calls, [['indexSearch', 'ana']])
})

// /index/topic: the fourth route on the same serveIndex discipline. The
// words reach the seeder only in their folded, strictly matched form; any
// other spelling is the generic 404 without a seeder call.
test('startSeedWs /index/topic: the regex is exported with its documented value', async (t) => {
  t.is(INDEX_TOPIC_RE.source, '^\\/index\\/topic\\/([a-z0-9]{2,32}(?:\\+[a-z0-9]{2,32}){0,7})(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}\\.[1-9][0-9]{0,14}))?$')
  t.ok(INDEX_TOPIC_RE.test('/index/topic/' + Array.from({ length: 8 }, () => 'ab').join('+')), '8 tokens')
  t.ok(INDEX_TOPIC_RE.test('/index/topic/' + 'a'.repeat(32)), 'a 32-char token')
})

test('startSeedWs /index/topic: GET answers JSON with the words and cursor as given, HEAD sends the headers only', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const hit = { items: [A + ':1'], next: null, authors: { [A]: { profileSeq: 1, usernameSeq: null } }, indexing: false, complete: true }

  const got = await mediaRequest(server.port, '/index/topic/ceu+azul')
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.is(got.headers['content-length'], String(got.body.byteLength))
  t.alike(JSON.parse(got.body.toString()), hit)
  t.alike(seeder.calls[0], ['indexTopic', 'ceu+azul', null], 'no cursor -> null; the + is literal')

  const paged = await mediaRequest(server.port, '/index/topic/ceu+azul/' + CURSOR)
  t.is(paged.status, 200)
  t.alike(seeder.calls[1], ['indexTopic', 'ceu+azul', CURSOR], 'the cursor is passed as a string')

  const head = await mediaRequest(server.port, '/index/topic/ceu+azul', { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], got.headers['content-length'], 'HEAD announces the GET length')
  t.is(head.body.byteLength, 0, 'HEAD has no body')
  t.alike(seeder.calls[2], ['indexTopic', 'ceu+azul', null])

  const unknown = await mediaRequest(server.port, '/index/topic/xyz')
  t.is(unknown.status, 200, 'an unknown word is a 200')
  t.alike(JSON.parse(unknown.body.toString()).items, [])
  t.alike(seeder.calls[3], ['indexTopic', 'xyz', null])
})

test('startSeedWs /index/topic: malformed, encoded, uppercase or query paths never reach the seeder and are the same 404', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const bad = [
    '/index/topic',
    '/index/topic/',
    '/index/topic/a',
    '/index/topic/CEU',
    '/index/topic/c%C3%A9u',
    '/index/topic/ceu%2Bazul',
    '/index/topic/ceu+azul?x=1',
    '/index/topic/ceu+azul/',
    '/index/topic/' + 'a'.repeat(33),
    '/index/topic/' + Array.from({ length: 9 }, () => 'ab').join('+'),
    '/index/topic/ceu/1700000000000.' + B.toUpperCase() + '.7',
    '/index/topic/ceu/1700000000000.' + B + '.07'
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(0, 40) + '... -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['cache-control'], 'no-store')
    t.absent(got.body.toString().includes('search'), 'the path is not echoed')
    t.absent(got.body.toString().includes('ceu'), 'the words are not echoed')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/topic: a null answer, a throw and a seeder without indexTopic are 404, nothing echoed', async (t) => {
  t.timeout(20000)
  const nulls = indexSeeder()
  nulls.indexTopic = async (path, cursor) => { nulls.calls.push(['indexTopic', path, cursor]); return null }
  const s1 = await startSeedWs({ port: 0, seeder: nulls })
  t.teardown(() => s1.close(), { force: true })
  const n = await mediaRequest(s1.port, '/index/topic/ceu+azul')
  t.is(n.status, 404, 'null answer -> 404')
  t.is(n.body.toString(), 'não encontrado\n')
  t.is(nulls.calls.length, 1, 'the seeder was asked')

  const throwing = indexSeeder()
  throwing.indexTopic = () => { throw new Error('secret ceu+azul') }
  const s2 = await startSeedWs({ port: 0, seeder: throwing })
  t.teardown(() => s2.close(), { force: true })
  const th = await mediaRequest(s2.port, '/index/topic/ceu+azul')
  t.is(th.status, 404, 'throw -> 404')
  t.is(th.body.toString(), 'não encontrado\n')
  t.absent(th.body.toString().includes('secret'), 'nothing of the error is echoed')
  t.absent(th.body.toString().includes('ceu'), 'the words are not echoed')

  const old = await startSeedWs({ port: 0, seeder: stubSeeder('ok') })
  t.teardown(() => old.close(), { force: true })
  const o = await mediaRequest(old.port, '/index/topic/ceu+azul')
  t.is(o.status, 404, 'a seeder without indexTopic -> 404')
  t.is(o.body.toString(), 'não encontrado\n')
})

test('startSeedWs /index/topic: shares the /index token bucket and in-flight cap', async (t) => {
  t.timeout(30000)
  const s1 = await startSeedWs({ port: 0, seeder: indexSeeder(), index: { rate: 0.001, burst: 3 } })
  t.teardown(() => s1.close(), { force: true })
  for (let i = 0; i < 3; i++) t.is((await mediaRequest(s1.port, '/index/topic/ceu')).status, 200, 'within the burst')
  const over = await mediaRequest(s1.port, '/index/counts/' + A + ':1')
  t.is(over.status, 503, 'searches spent the shared bucket')
  t.is(over.body.toString(), 'ocupado\n')
  t.is(over.headers['retry-after'], '1')

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const seeder = indexSeeder({ gate })
  const s2 = await startSeedWs({ port: 0, seeder, index: { maxInFlight: 2 } })
  t.teardown(() => s2.close(), { force: true })
  const held = [mediaRequest(s2.port, '/index/topic/ceu'), mediaRequest(s2.port, '/index/topic/ceu+azul')]
  await until(() => seeder.calls.length === 2, { name: 'duas buscas retidas', timeoutMs: 5000 })
  const busy = await mediaRequest(s2.port, '/index/member/' + A)
  t.is(busy.status, 503, 'searches hold the shared in-flight slots')
  t.is(busy.headers['retry-after'], '1')
  t.is(seeder.calls.length, 2, 'a refused request never reaches the seeder')
  release()
  t.alike((await Promise.all(held)).map((r) => r.status), [200, 200])
})

test('startSeedWs /index/topic: the worst-case answer stays within 64 KiB', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const seq = '9'.repeat(15)
  const items = []
  const authors = {}
  for (let i = 0; i < 30; i++) {
    items.push(hex(i) + ':' + seq)
    authors[hex(i)] = { profileSeq: Number(seq), usernameSeq: Number(seq) }
  }
  const worst = { items, next: '9'.repeat(16) + '.' + hex(29) + '.' + seq, authors, indexing: true, complete: false }
  t.is(Object.keys(authors).length, 30, '30 distinct author hints')
  const seeder = indexSeeder()
  seeder.indexTopic = async () => worst
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/topic/' + Array.from({ length: 8 }, () => 'a'.repeat(32)).join('+') + '/' + CURSOR)
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + got.body.byteLength + ' bytes <= ' + INDEX_MAX_BODY)
  t.alike(JSON.parse(got.body.toString()), worst)
})

// Account search and topic search share /index but never a route: a word
// valid for both reaches only the method its prefix names.
test('startSeedWs /index/search and /index/topic: the same word reaches only its own method', async (t) => {
  t.timeout(20000)
  t.absent(INDEX_SEARCH_RE.test('/index/topic/ceu'), 'the account regex refuses the topic route')
  t.absent(INDEX_TOPIC_RE.test('/index/search/ceu'), 'the topic regex refuses the account route')
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  t.is((await mediaRequest(server.port, '/index/topic/ceu')).status, 200)
  t.is((await mediaRequest(server.port, '/index/search/ceu')).status, 200)
  t.alike(seeder.calls, [['indexTopic', 'ceu', null], ['indexSearch', 'ceu']])
})

test('startSeedWs /index/topic-trend: exact path and body within the public index budget', async (t) => {
  t.timeout(20000)
  const url = '/index/topic-trend'
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN, index: { rate: 0.001, burst: 3 } })
  t.teardown(() => server.close(), { force: true })
  t.ok(INDEX_TOPIC_TREND_RE.test(url))
  for (const path of [url + '/x', url + '/', '/index/Topic-trend', url + '?x=1']) {
    t.absent(INDEX_TOPIC_TREND_RE.test(path), path)
    const got = await mediaRequest(server.port, path)
    t.is(got.status, 404, path)
    t.is(got.body.toString(), 'não encontrado\n')
  }
  t.alike(seeder.calls, [], 'malformed paths never reach the seeder')

  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  const body = JSON.parse(got.body.toString())
  t.alike(body, { topics: [{ tag: 'ceu', authors: 3 }], indexing: false, complete: true })
  t.alike(Object.keys(body).sort(), ['complete', 'indexing', 'topics'])
  t.alike(Object.keys(body.topics[0]).sort(), ['authors', 'tag'])

  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  t.alike(seeder.calls, [['indexTopicTrend'], ['indexTopicTrend']], 'the route passes no arguments')

  seeder.indexTopicTrend = async () => null
  const missing = await mediaRequest(server.port, url)
  t.is(missing.status, 404)
  t.is(missing.body.toString(), 'não encontrado\n')
  t.is((await groupPostRequest(server.port, url)).status, 503, 'a valid triage token still spends the public budget')
})

// /index/follows: public follow counts and lists on the same serveIndex
// discipline. The cursor reaches the seeder as the raw path segment.
const FOLLOW_CURSOR = '1700000000000.' + B
const UNKNOWN = 'e'.repeat(64)

function followsSeeder () {
  const stub = indexSeeder()
  stub.indexFollowCounts = async (author) => {
    stub.calls.push(['indexFollowCounts', author])
    return author === A ? { seguindo: 2, seguidores: 5, indexing: false, complete: true } : null
  }
  stub.indexFollows = async (author, kind, cursor) => {
    stub.calls.push(['indexFollows', author, kind, cursor])
    return author === A ? followsOf(kind) : null
  }
  return stub
}

function followsOf (kind) {
  return { author: A, kind, items: [{ key: B, seq: 3, at: 1700000000000 }], next: null, total: 1, authors: { [B]: { profileSeq: 1, usernameSeq: null } }, indexing: false, complete: true }
}

test('startSeedWs /index/follows: the regexes are exported and match exactly', async (t) => {
  t.is(INDEX_FOLLOW_COUNTS_RE.source, '^\\/index\\/follows\\/([0-9a-f]{64})$')
  t.is(INDEX_FOLLOWS_RE.source, '^\\/index\\/follows\\/([0-9a-f]{64})\\/(seguindo|seguidores)(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}))?$')
  t.ok(INDEX_FOLLOW_COUNTS_RE.test('/index/follows/' + A), 'counts')
  t.ok(INDEX_FOLLOWS_RE.test('/index/follows/' + A + '/seguindo'), 'seguindo')
  t.ok(INDEX_FOLLOWS_RE.test('/index/follows/' + A + '/seguidores'), 'seguidores')
  t.ok(INDEX_FOLLOWS_RE.test('/index/follows/' + A + '/seguidores/' + FOLLOW_CURSOR), 'with a cursor')
  t.ok(INDEX_FOLLOWS_RE.test('/index/follows/' + A + '/seguindo/' + '9'.repeat(16) + '.' + B), 'a 16-digit atMs')
  t.ok(INDEX_FOLLOWS_RE.test('/index/follows/' + A + '/seguindo/0.' + B), 'a zero atMs')
  const bad = [
    '/index/follows/' + A.toUpperCase(),
    '/index/follows/' + A + '/',
    '/index/follows/' + A + '?x=1',
    '/index/follows/' + A.slice(1),
    '/index/follows/' + A + '/seguidor',
    '/index/follows/' + A + '/Seguindo',
    '/index/follows/' + A + '/seguindo/',
    '/index/follows/' + A + '/seguindo?x=1',
    '/index/follows/' + A + '/seguindo/' + '9'.repeat(17) + '.' + B,
    '/index/follows/' + A + '/seguindo/1700000000000' + B,
    '/index/follows/' + A + '/seguindo/1700000000000.' + B.toUpperCase(),
    '/index/follows/' + A + '/seguindo/1700000000000.' + B + '.7',
    '/index/follows/' + A + '/seguindo/.' + B
  ]
  for (const url of bad) {
    t.absent(INDEX_FOLLOW_COUNTS_RE.test(url), url.slice(15, 50) + ' (counts)')
    t.absent(INDEX_FOLLOWS_RE.test(url), url.slice(15, 50) + ' (list)')
  }
})

test('startSeedWs /index/follows: GET answers JSON with the parsed arguments, HEAD sends the headers only', async (t) => {
  t.timeout(20000)
  const seeder = followsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const counts = await mediaRequest(server.port, '/index/follows/' + A)
  t.is(counts.status, 200)
  jsonHeaders(t, counts)
  t.is(counts.headers['content-length'], String(counts.body.byteLength))
  t.alike(JSON.parse(counts.body.toString()), { seguindo: 2, seguidores: 5, indexing: false, complete: true })
  t.alike(seeder.calls[0], ['indexFollowCounts', A])

  const list = await mediaRequest(server.port, '/index/follows/' + A + '/seguidores')
  t.is(list.status, 200)
  jsonHeaders(t, list)
  t.alike(JSON.parse(list.body.toString()), followsOf('seguidores'))
  t.alike(seeder.calls[1], ['indexFollows', A, 'seguidores', null], 'no cursor -> null')

  const paged = await mediaRequest(server.port, '/index/follows/' + A + '/seguindo/' + FOLLOW_CURSOR)
  t.is(paged.status, 200)
  t.alike(seeder.calls[2], ['indexFollows', A, 'seguindo', FOLLOW_CURSOR], 'the cursor is passed as the raw string')

  const head = await mediaRequest(server.port, '/index/follows/' + A, { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], counts.headers['content-length'], 'HEAD announces the GET length')
  t.is(head.body.byteLength, 0, 'HEAD has no body')

  const headList = await mediaRequest(server.port, '/index/follows/' + A + '/seguidores', { method: 'HEAD' })
  t.is(headList.status, 200)
  t.is(headList.headers['content-length'], list.headers['content-length'])
  t.is(headList.body.byteLength, 0)
  t.alike(seeder.calls.slice(3), [['indexFollowCounts', A], ['indexFollows', A, 'seguidores', null]])
})

test('startSeedWs /index/follows: malformed, uppercase, encoded or query paths never reach the seeder and are the same 404', async (t) => {
  t.timeout(20000)
  const seeder = followsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const bad = [
    '/index/follows',
    '/index/follows/',
    '/index/follows/' + A.toUpperCase(),
    '/index/follows/' + A + '/',
    '/index/follows/' + A + '?x=1',
    '/index/follows/' + A + '/seguidor',
    '/index/follows/' + A + '/SEGUINDO',
    '/index/follows/' + A + '/seguindo/',
    '/index/follows/' + A + '/seguindo?x=1',
    '/index/follows/' + A + '/segu%69ndo',
    '/index/follows/' + A + '/seguindo/1700000000000%2E' + B,
    '/index/follows/%63' + A.slice(1),
    '/index/follows/' + A + '/seguindo/' + '9'.repeat(17) + '.' + B,
    '/index/follows/' + A + '/seguindo/1700000000000' + B,
    '/index/follows/' + A + '/seguindo/1700000000000.' + B.toUpperCase()
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(15, 50) + '... -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['cache-control'], 'no-store')
    t.absent(got.body.toString().includes('follows'), 'the path is not echoed')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/follows: Host is checked first (421), other methods are 405 with Allow', async (t) => {
  t.timeout(20000)
  const seeder = followsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const host = await mediaRequest(server.port, '/index/follows/' + A, { host: 'evil.example:' + server.port })
  t.is(host.status, 421)
  const post = await mediaRequest(server.port, '/index/follows/' + A + '/seguindo', { method: 'POST' })
  t.is(post.status, 405)
  t.is(post.headers.allow, 'GET, HEAD')
  t.is(seeder.calls.length, 0, 'neither reaches the seeder')
})

test('startSeedWs /index/follows: a null answer, a throw and a seeder without the methods are 404, nothing echoed', async (t) => {
  t.timeout(20000)
  const seeder = followsSeeder()
  const s1 = await startSeedWs({ port: 0, seeder })
  t.teardown(() => s1.close(), { force: true })
  const unknownCounts = await mediaRequest(s1.port, '/index/follows/' + UNKNOWN)
  t.is(unknownCounts.status, 404, 'null counts -> 404')
  t.is(unknownCounts.body.toString(), 'não encontrado\n')
  const unknownList = await mediaRequest(s1.port, '/index/follows/' + UNKNOWN + '/seguindo')
  t.is(unknownList.status, 404, 'null list -> 404')
  t.is(unknownList.body.toString(), 'não encontrado\n')
  t.alike(seeder.calls, [['indexFollowCounts', UNKNOWN], ['indexFollows', UNKNOWN, 'seguindo', null]], 'the seeder was asked')

  const throwing = followsSeeder()
  throwing.indexFollowCounts = () => { throw new Error('secret ' + A) }
  throwing.indexFollows = async () => { throw new Error('secret ' + A) }
  const s2 = await startSeedWs({ port: 0, seeder: throwing })
  t.teardown(() => s2.close(), { force: true })
  for (const url of ['/index/follows/' + A, '/index/follows/' + A + '/seguidores']) {
    const got = await mediaRequest(s2.port, url)
    t.is(got.status, 404, 'throw -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.absent(got.body.toString().includes('secret'), 'nothing of the error is echoed')
  }

  const old = await startSeedWs({ port: 0, seeder: indexSeeder() })
  t.teardown(() => old.close(), { force: true })
  for (const url of ['/index/follows/' + A, '/index/follows/' + A + '/seguidores']) {
    const got = await mediaRequest(old.port, url)
    t.is(got.status, 404, 'a seeder without the method -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }
})

test('startSeedWs /index/follows: shares the /index token bucket with the other routes', async (t) => {
  t.timeout(20000)
  const seeder = followsSeeder()
  const server = await startSeedWs({ port: 0, seeder, index: { rate: 0, burst: 2 } })
  t.teardown(() => server.close(), { force: true })
  t.is((await mediaRequest(server.port, '/index/follows/' + A)).status, 200, 'counts spend a token')
  t.is((await mediaRequest(server.port, '/index/follows/' + A + '/seguidores')).status, 200, 'the list spends the last token')
  const member = await mediaRequest(server.port, '/index/member/' + A)
  t.is(member.status, 503, 'the next /index request finds the shared bucket empty')
  t.is(member.headers['retry-after'], '1')
  t.alike(seeder.calls, [['indexFollowCounts', A], ['indexFollows', A, 'seguidores', null]])
})

test('startSeedWs /index/follows: the worst-case page stays within 64 KiB', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number('9'.repeat(15))
  const items = []
  const authors = {}
  for (let i = 0; i < 20; i++) {
    items.push({ key: hex(i), seq: big, at: big })
    authors[hex(i)] = { profileSeq: big, usernameSeq: big }
  }
  const worst = { author: A, kind: 'seguidores', items, next: { atMs: big, key: hex(19) }, total: big, authors, indexing: true, complete: false }
  t.is(Object.keys(authors).length, 20, '20 distinct author hints')
  const seeder = followsSeeder()
  seeder.indexFollows = async () => worst
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/follows/' + A + '/seguidores/' + '9'.repeat(16) + '.' + B)
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + got.body.byteLength + ' bytes <= ' + INDEX_MAX_BODY)
  t.alike(JSON.parse(got.body.toString()), worst)
})

// /index/group, /index/groups, /index/group-search: the seeder's group
// answers shaped into the wire bodies. The stub answers in the shapes the
// real Seeder returns (the end-to-end test below pins them).
const G = 'd'.repeat(64)
const W = 'e'.repeat(64)
const groupHeader = { kind: 'group', visibility: 'public', join: 'open', diary: A, name: 'Jardim' }

function groupSeeder () {
  const stub = indexSeeder()
  stub.indexGroup = async (group, after) => {
    stub.calls.push(['indexGroup', group, after])
    if (group !== G) return null
    return { header: groupHeader, rootServed: true, writers: [{ key: W, diary: A, length: 3, seq: 1, left: false }], next: null, indexing: false, complete: true }
  }
  stub.indexGroups = async (diary) => {
    stub.calls.push(['indexGroups', diary])
    return diary === A ? { groups: [{ group: G, writer: W, seq: 1, left: false }], indexing: false, complete: true } : null
  }
  stub.indexGroupSearch = async (segment) => {
    stub.calls.push(['indexGroupSearch', segment])
    return segment === 'jardim' ? { groups: [{ group: G, name: 'Jardim', members: 2 }], more: false, indexing: false, complete: true } : null
  }
  // Rows carry an extra key the wire must never show.
  stub.indexGroupBrowse = async (order) => {
    stub.calls.push(['indexGroupBrowse', order])
    return { groups: [{ group: G, name: 'Jardim', creator: A, community: W, communityName: 'Bairro', members: 2, created: 1700000000000, active: 1700000500000, score: 9 }], more: true, indexing: false, complete: true }
  }
  stub.indexPublicGroups = async (diary, after) => {
    stub.calls.push(['indexPublicGroups', diary, after])
    if (diary !== A) return null
    return { groups: [{ group: G, name: 'Jardim', creator: A, community: W, communityName: 'Bairro', members: 2, created: 1 }], next: G, hidden: false, indexing: false, complete: true, extra: 1 }
  }
  return stub
}

test('startSeedWs /index/group*: routes answer the wire shapes; HEAD the headers only; unknown or blocked is 404', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const g = await mediaRequest(server.port, '/index/group/' + G)
  t.is(g.status, 200)
  jsonHeaders(t, g)
  t.alike(JSON.parse(g.body.toString()), {
    kind: 'group',
    visibility: 'public',
    join: 'open',
    name: 'Jardim',
    creator: A,
    rootServed: true,
    community: null,
    attached: false,
    writers: [{ key: W, diary: A, length: 3, seq: 1, left: false }],
    next: null,
    indexing: false,
    complete: true
  })
  t.alike(seeder.calls[0], ['indexGroup', G, null])
  t.is((await mediaRequest(server.port, '/index/group/' + G + '/' + W)).status, 200)
  t.alike(seeder.calls[1], ['indexGroup', G, W], 'the cursor reaches the seeder')

  const gs = await mediaRequest(server.port, '/index/groups/' + A)
  t.is(gs.status, 200)
  t.alike(JSON.parse(gs.body.toString()), { groups: [{ group: G, writer: W, seq: 1, left: false }], indexing: false, complete: true })

  const found = await mediaRequest(server.port, '/index/group-search/jardim')
  t.is(found.status, 200)
  t.alike(JSON.parse(found.body.toString()), { groups: [], more: false, indexing: false, complete: true }, 'legacy search answers an empty list whatever the seeder holds')

  for (const order of ['members', 'recent']) {
    const browse = await mediaRequest(server.port, '/index/group-browse/' + order)
    t.is(browse.status, 200)
    jsonHeaders(t, browse)
    t.alike(JSON.parse(browse.body.toString()), { groups: [], more: false, indexing: false, complete: true }, 'legacy browse answers an empty list')
    t.alike(seeder.calls[seeder.calls.length - 1], ['indexGroupBrowse', order])
  }

  const browseStub = seeder.indexGroupBrowse
  seeder.indexGroupBrowse = async (order) => {
    seeder.calls.push(['indexGroupBrowse', order])
    return { groups: [{ group: G, name: 'Jardim', creator: A, community: W, communityName: 'Bairro', members: 5, created: 1700000000000, active: 3 }], more: false, indexing: false, complete: false }
  }
  const trend = await mediaRequest(server.port, '/index/group-browse/trending')
  t.is(trend.status, 200)
  jsonHeaders(t, trend)
  t.alike(JSON.parse(trend.body.toString()), { groups: [], more: false, indexing: false, complete: true }, 'trending is empty too, even when the seeder says incomplete')
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexGroupBrowse', 'trending'])
  seeder.indexGroupBrowse = browseStub

  const pub = await mediaRequest(server.port, '/index/public-groups/' + A)
  t.is(pub.status, 200)
  jsonHeaders(t, pub)
  t.alike(JSON.parse(pub.body.toString()), { groups: [], next: null, hidden: false, indexing: false, complete: true }, 'legacy per-diary list is empty with no cursor')
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexPublicGroups', A, null])
  t.is((await mediaRequest(server.port, '/index/public-groups/' + A + '/' + G)).status, 200)
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexPublicGroups', A, G], 'the cursor reaches the seeder')

  const head = await mediaRequest(server.port, '/index/group/' + G, { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], g.headers['content-length'])
  t.is(head.body.byteLength, 0)

  for (const url of ['/index/group/' + 'f'.repeat(64), '/index/groups/' + 'f'.repeat(64), '/index/group-search/zzz', '/index/public-groups/' + 'f'.repeat(64)]) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url + ' unknown -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }
})

test('startSeedWs /index/public-groups: a hidden answer keeps hidden true and sends no rows and no cursor', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  seeder.indexPublicGroups = async () => ({ groups: [{ group: G, name: 'Jardim', creator: A, community: W, communityName: 'Bairro', members: 2 }], next: G, hidden: true, indexing: false, complete: true })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/public-groups/' + A)
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body.toString()), { groups: [], next: null, hidden: true, indexing: false, complete: true })
})

test('startSeedWs legacy group discovery: empty complete envelopes, null seeder answers stay 404, hidden is kept', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const get = async (url) => JSON.parse((await mediaRequest(server.port, url)).body.toString())
  const empty = { groups: [], more: false, indexing: false, complete: true }

  t.alike(await get('/index/group-search/jardim'), empty)
  for (const order of ['members', 'recent', 'trending']) t.alike(await get('/index/group-browse/' + order), empty, order)
  t.alike(await get('/index/public-groups/' + A), { groups: [], next: null, hidden: false, indexing: false, complete: true })

  seeder.indexPublicGroups = async () => ({ groups: [], next: null, hidden: true, indexing: true, complete: false })
  t.alike(await get('/index/public-groups/' + A + '/' + G), { groups: [], next: null, hidden: true, indexing: false, complete: true }, 'hidden stays true; the flags are the empty answer')
  seeder.indexPublicGroups = async () => null
  seeder.indexGroupSearch = async () => null
  for (const url of ['/index/public-groups/' + A, '/index/group-search/jardim']) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url + ' null answer -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }
  for (const url of ['/index/group-browse/active', '/index/group-search/a-b-c-d-e']) t.is((await mediaRequest(server.port, url)).status, 404, url)

  // The rows are never read, so a malformed non-null object is the empty envelope, not a 404.
  seeder.indexGroupSearch = async () => ({ groups: 'x', more: 7 })
  seeder.indexGroupBrowse = async () => ({ junk: true })
  seeder.indexPublicGroups = async () => ({ groups: [{ nope: 1 }], hidden: 'yes' })
  t.alike(await get('/index/group-search/jardim'), empty, 'a malformed search answer is 200 with the empty envelope')
  t.alike(await get('/index/group-browse/members'), empty, 'a malformed browse answer is 200 with the empty envelope')
  t.alike(await get('/index/public-groups/' + A), { groups: [], next: null, hidden: false, indexing: false, complete: true }, 'a malformed per-diary answer is 200 with the empty envelope, hidden false')
})

test('startSeedWs /index/group*: malformed paths never reach the seeder; Host 421 and method 405 policy', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  t.ok(INDEX_GROUP_RE.test('/index/group/' + G + '/' + W))
  t.ok(INDEX_GROUPS_RE.test('/index/groups/' + A))
  t.ok(INDEX_GROUP_SEARCH_RE.test('/index/group-search/a-b'))
  t.ok(INDEX_GROUP_BROWSE_RE.test('/index/group-browse/members'))
  t.ok(INDEX_GROUP_BROWSE_RE.test('/index/group-browse/recent'))
  t.ok(INDEX_GROUP_BROWSE_RE.test('/index/group-browse/trending'))
  t.ok(INDEX_PUBLIC_GROUPS_RE.test('/index/public-groups/' + A))
  t.ok(INDEX_PUBLIC_GROUPS_RE.test('/index/public-groups/' + A + '/' + G))
  const bad = [
    '/index/group', '/index/group/', '/index/group/' + 'a'.repeat(63), '/index/group/' + 'A'.repeat(64),
    '/index/group/' + G + '/', '/index/group/' + G + '/abc', '/index/group/' + G + '/' + W + '/' + W,
    '/index/group/' + G + '?x=1', '/index/groups', '/index/groups/' + A + '/x', '/index/groups/' + 'a'.repeat(65),
    '/index/group-search', '/index/group-search/', '/index/group-search/Ana', '/index/group-search/a-b-c-d-e',
    '/index/group-search/' + 'a'.repeat(21), '/index/group-search/%61na',
    '/index/group-browse', '/index/group-browse/', '/index/group-browse/active', '/index/group-browse/Trending',
    '/index/group-browse/trending/x', '/index/group-browse/Members',
    '/index/group-browse/members/x', '/index/group-browse/members?x=1',
    '/index/public-groups', '/index/public-groups/', '/index/public-groups/' + 'a'.repeat(63), '/index/public-groups/' + 'A'.repeat(64),
    '/index/public-groups/' + A + '/', '/index/public-groups/' + A + '/abc', '/index/public-groups/' + A + '/' + 'a'.repeat(63),
    '/index/public-groups/' + A + '/' + G + '/' + W
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url + ' -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  const url = '/index/group/' + G
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  t.is((await mediaRequest(server.port, url, { method: 'POST', host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const got = await mediaRequest(server.port, url, { method })
    t.is(got.status, 405, method + ' -> 405')
    t.is(got.headers.allow, 'GET, HEAD')
  }
  t.is(seeder.calls.length, 0)
})

// The real Seeder's group answers through the routes, so the stub above and
// the Seeder cannot drift apart: the index is fed as the seeder feeds it
// (a validated root header, writer bindings) and the served state is set
// to what an admitted diary and gated group cores leave behind.
test('startSeedWs /index/group*: the real Seeder\'s answers carry the public name and one row per group', async (t) => {
  t.timeout(20000)
  const seeder = new Seeder({ dataDir: tmpDir(t, 'varanda-seed-') })
  seeder._ready = true
  seeder._passesStarted = true
  const B = 'b'.repeat(64)
  const P = 'a'.repeat(64)
  const core = { contiguousLength: 2, length: 2 }
  for (const diary of [A, B]) {
    seeder._admitted.set(diary, {})
    seeder._served.set(diary, { core, gated: true, dropped: false, scanQueued: false, scanned: 2, groupLive: new Map() })
  }
  const writers = [G, P, W, 'f'.repeat(64)]
  for (const key of writers) seeder._groupServed.set(key, { core, headerOk: true, dropped: false })
  seeder._groupIndex.setHeader(G, makeGroupHeader({ diary: A, name: 'Jardim Botânico' }))
  seeder._groupIndex.setHeader(P, makeGroupHeader({ diary: A, visibility: 'private', join: 'approval', name: null, box: 'e'.repeat(64) }))
  seeder._groupIndex.addWriter(G, G, A, 1)
  seeder._groupIndex.addWriter(P, P, A, 2)
  // B joined G from two devices.
  seeder._groupIndex.addWriter(G, W, B, 1)
  seeder._groupIndex.addWriter(G, 'f'.repeat(64), B, 2)
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const g = JSON.parse((await mediaRequest(server.port, '/index/group/' + G)).body.toString())
  t.is(g.name, 'Jardim Botânico', 'the public root\'s display name')
  t.is(g.creator, A)
  t.is(g.writers.length, 3)
  const p = JSON.parse((await mediaRequest(server.port, '/index/group/' + P)).body.toString())
  t.is(p.visibility, 'private')
  t.is(p.name, null, 'a private root has no name')
  const found = JSON.parse((await mediaRequest(server.port, '/index/group-search/jardim')).body.toString())
  t.alike(found.groups, [], 'the legacy search no longer lists a group')
  const gs = JSON.parse((await mediaRequest(server.port, '/index/groups/' + B)).body.toString())
  t.alike(gs.groups, [{ group: G, writer: 'f'.repeat(64), seq: 2, left: false }], 'one row per group, the newest join')
  const browse = await mediaRequest(server.port, '/index/group-browse/members')
  t.is(browse.status, 200)
  t.alike(JSON.parse(browse.body.toString()), { groups: [], more: false, indexing: false, complete: true }, 'the legacy browse answers the empty envelope')
  const trending = await mediaRequest(server.port, '/index/group-browse/trending')
  t.is(trending.status, 200)
  t.alike(JSON.parse(trending.body.toString()), { groups: [], more: false, indexing: false, complete: true }, 'the legacy trending answers the empty envelope')
  const got = await mediaRequest(server.port, '/index/topic-trend')
  t.is(got.status, 200)
  t.ok(Array.isArray(JSON.parse(got.body.toString()).topics), 'the real Seeder answers a topic trend page')
  t.is((await mediaRequest(server.port, '/index/public-groups/' + '1'.repeat(64))).status, 404, 'a diary not served is the generic 404')
})

test('startSeedWs /index/group*: a throw or a seeder without the methods is 404; worst-case bodies stay within 64 KiB', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const max = Number.MAX_SAFE_INTEGER
  const seeder = groupSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  // A lone surrogate is the costliest JSON character (6 bytes, \udXXX).
  const name = '\ud800'.repeat(MAX_GROUP_NAME)
  const writers = Array.from({ length: 64 }, (_, i) => ({ key: hex(i), diary: hex(100 + i), length: max, seq: max, left: true }))
  seeder.indexGroup = async () => ({ header: { ...groupHeader, name }, writers, next: hex(63), indexing: true, complete: false })
  const g = await mediaRequest(server.port, '/index/group/' + G + '/' + W)
  t.is(g.status, 200)
  t.ok(g.body.byteLength <= INDEX_MAX_BODY, 'group worst case is ' + g.body.byteLength + ' bytes')
  t.ok(g.body.byteLength > 8192, 'a real page')

  const groups = Array.from({ length: MAX_GROUPS_PER_DIARY }, (_, i) => ({ group: hex(i), writer: hex(1000 + i), seq: max, left: true }))
  seeder.indexGroups = async () => ({ groups, indexing: true, complete: false })
  const gs = await mediaRequest(server.port, '/index/groups/' + A)
  t.is(gs.status, 200)
  t.ok(gs.body.byteLength <= INDEX_MAX_BODY, 'groups worst case is ' + gs.body.byteLength + ' bytes')

  const hits = Array.from({ length: 20 }, (_, i) => ({ group: hex(i), name, members: max }))
  seeder.indexGroupSearch = async () => ({ groups: hits, more: true, indexing: true, complete: false })
  const gsr = await mediaRequest(server.port, '/index/group-search/jardim')
  t.is(gsr.status, 200)

  // The legacy routes never read the seeder's rows, so even rows far over
  // INDEX_MAX_BODY give the constant envelope.
  const wide = (i) => ({ group: hex(i), name, creator: hex(200 + i), community: hex(400 + i), communityName: name, members: max, created: max, active: max })
  seeder.indexGroupBrowse = async () => ({ groups: Array.from({ length: 20 }, (_, i) => wide(i)), more: true, indexing: true, complete: false })
  const gb = await mediaRequest(server.port, '/index/group-browse/recent')
  t.is(gb.status, 200)
  seeder.indexPublicGroups = async () => ({ groups: Array.from({ length: 32 }, (_, i) => wide(i)), next: hex(31), hidden: false, indexing: true, complete: false })
  const pg = await mediaRequest(server.port, '/index/public-groups/' + A + '/' + G)
  t.is(pg.status, 200)
  seeder.indexPublicGroups = async () => ({ groups: Array.from({ length: 64 }, (_, i) => wide(i)), next: hex(63), hidden: false, indexing: true, complete: false })
  const empty = await mediaRequest(server.port, '/index/public-groups/' + A)
  t.is(empty.status, 200, 'the legacy route never builds rows, so a row count cannot exceed INDEX_MAX_BODY')
  t.is(JSON.parse(empty.body.toString()).groups.length, 0)

  seeder.indexGroups = async () => ({ groups: Array.from({ length: 3000 }, (_, i) => ({ group: hex(i), writer: hex(i), seq: max, left: true })), indexing: true, complete: false })
  const over = await mediaRequest(server.port, '/index/groups/' + A)
  t.is(over.status, 404, 'an answer over INDEX_MAX_BODY is never sent')

  seeder.indexGroup = async () => { throw new Error('secret') }
  const thrown = await mediaRequest(server.port, '/index/group/' + G)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('secret'))

  const old = await startSeedWs({ port: 0, seeder: stubSeeder('ok') })
  t.teardown(() => old.close(), { force: true })
  t.is((await mediaRequest(old.port, '/index/group/' + G)).status, 404, 'a seeder without the methods -> 404')
})

// /index/discover/*: standalone groups and communities. The stub rows carry
// an extra key the wire must never show.
const SG = '5'.repeat(64)
const SC = '6'.repeat(64)

function discoverSeeder () {
  const stub = groupSeeder()
  stub.indexDiscoverGroups = async (order) => {
    stub.calls.push(['indexDiscoverGroups', order])
    return { groups: [{ group: SG, name: 'Roda livre', creator: A, members: 3, created: 1700000000000, active: order === 'trending' ? 2 : null, score: 9 }], more: true, indexing: false, complete: true, extra: 1 }
  }
  stub.indexDiscoverCommunities = async (order) => {
    stub.calls.push(['indexDiscoverCommunities', order])
    return { communities: [{ community: SC, name: 'Roda de samba', creator: A, join: 'approval', members: 4, created: 1700000000000, geral: G }], more: false, indexing: true, complete: false }
  }
  stub.indexDiscoverSearch = async (segment) => {
    stub.calls.push(['indexDiscoverSearch', segment])
    if (segment !== 'roda') return null
    return { groups: [{ group: SG, name: 'Roda livre', creator: B, members: 3, rank: 1 }], communities: [{ community: SC, name: 'Roda de samba', members: 4, creator: A, join: 'open' }], moreGroups: false, moreCommunities: true, indexing: false, complete: true }
  }
  stub.indexDiscoverGroupsOf = async (diary, after) => {
    stub.calls.push(['indexDiscoverGroupsOf', diary, after])
    if (diary !== A) return null
    return { groups: [{ group: SG, name: 'Roda livre', creator: A, members: 3, community: null }], next: SG, hidden: false, indexing: false, complete: true }
  }
  return stub
}

test('startSeedWs /index/discover/*: each route answers its exact wire shape; the legacy bodies are unchanged', async (t) => {
  t.timeout(20000)
  const seeder = discoverSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const get = async (url) => {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 200, url)
    jsonHeaders(t, got)
    return JSON.parse(got.body.toString())
  }

  for (const order of ['members', 'recent', 'trending']) {
    const body = await get('/index/discover/groups/' + order)
    t.alike(body, {
      groups: [{ group: SG, name: 'Roda livre', creator: A, writerCount: 3, created: 1700000000000, active: order === 'trending' ? 2 : null }],
      more: true,
      indexing: false,
      complete: true
    })
    t.alike(Object.keys(body).sort(), ['complete', 'groups', 'indexing', 'more'])
    t.alike(Object.keys(body.groups[0]).sort(), ['active', 'created', 'creator', 'group', 'name', 'writerCount'], 'group row keys are exact')
    t.alike(seeder.calls[seeder.calls.length - 1], ['indexDiscoverGroups', order])
  }

  for (const order of ['members', 'recent']) {
    const body = await get('/index/discover/communities/' + order)
    t.alike(body, {
      communities: [{ community: SC, name: 'Roda de samba', creator: A, join: 'approval', members: 4, created: 1700000000000 }],
      more: false,
      indexing: true,
      complete: false
    })
    t.alike(Object.keys(body.communities[0]).sort(), ['community', 'created', 'creator', 'join', 'members', 'name'], 'community row keys are exact')
    t.alike(seeder.calls[seeder.calls.length - 1], ['indexDiscoverCommunities', order])
  }

  const found = await get('/index/discover/search/roda')
  t.alike(found, {
    groups: [{ group: SG, name: 'Roda livre', creator: B, writerCount: 3 }],
    communities: [{ community: SC, name: 'Roda de samba', creator: A, members: 4 }],
    moreGroups: false,
    moreCommunities: true,
    indexing: false,
    complete: true
  })
  t.alike(Object.keys(found).sort(), ['communities', 'complete', 'groups', 'indexing', 'moreCommunities', 'moreGroups'])
  t.alike(Object.keys(found.groups[0]).sort(), ['creator', 'group', 'name', 'writerCount'], 'group hit keys are exact')
  t.alike(Object.keys(found.communities[0]).sort(), ['community', 'creator', 'members', 'name'], 'community hit keys are exact')
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexDiscoverSearch', 'roda'])

  const of = await get('/index/discover/of/' + A)
  t.alike(of, { groups: [{ group: SG, name: 'Roda livre', creator: A, writerCount: 3 }], next: SG, hidden: false, indexing: false, complete: true })
  t.alike(Object.keys(of).sort(), ['complete', 'groups', 'hidden', 'indexing', 'next'])
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexDiscoverGroupsOf', A, null])
  await get('/index/discover/of/' + A + '/' + SG)
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexDiscoverGroupsOf', A, SG], 'the cursor reaches the seeder')

  const head = await mediaRequest(server.port, '/index/discover/groups/members', { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.body.byteLength, 0)

  for (const url of ['/index/discover/search/zzz', '/index/discover/of/' + 'f'.repeat(64)]) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url + ' unknown -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }

  t.alike(await get('/index/group-browse/members'), { groups: [], more: false, indexing: false, complete: true }, 'the legacy browse answers empty')
  t.alike(await get('/index/public-groups/' + A), { groups: [], next: null, hidden: false, indexing: false, complete: true }, 'the legacy per-diary answer is empty')
  t.alike(await get('/index/group-search/jardim'), { groups: [], more: false, indexing: false, complete: true }, 'the legacy search answers empty')
})

test('startSeedWs /index/discover/*: malformed paths never reach the seeder', async (t) => {
  t.timeout(20000)
  const seeder = discoverSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  t.ok(INDEX_DISCOVER_GROUPS_RE.test('/index/discover/groups/trending'))
  t.ok(INDEX_DISCOVER_COMMUNITIES_RE.test('/index/discover/communities/recent'))
  t.ok(INDEX_DISCOVER_SEARCH_RE.test('/index/discover/search/a-b'))
  t.ok(INDEX_DISCOVER_OF_RE.test('/index/discover/of/' + A + '/' + SG))
  const bad = [
    '/index/discover', '/index/discover/', '/index/discover/groups', '/index/discover/groups/',
    '/index/discover/groups/active', '/index/discover/groups/Members', '/index/discover/groups/members/x', '/index/discover/groups/members?x=1',
    '/index/discover/communities/trending', '/index/discover/communities/Recent', '/index/discover/communities/members/x', '/index/discover/communities',
    '/index/discover/search', '/index/discover/search/', '/index/discover/search/Roda', '/index/discover/search/a-b-c-d-e',
    '/index/discover/search/' + 'a'.repeat(21), '/index/discover/search/%72oda', '/index/discover/search/roda/x', '/index/discover/search/roda?x=1',
    '/index/discover/of', '/index/discover/of/', '/index/discover/of/' + 'a'.repeat(63), '/index/discover/of/' + 'A'.repeat(64),
    '/index/discover/of/' + A + '/', '/index/discover/of/' + A + '/abc', '/index/discover/of/' + A + '/' + 'a'.repeat(63),
    '/index/discover/of/' + A + '/' + SG + '/' + SC, '/index/discover/of/' + A + '?x=1', '/index/discover/' + A
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url + ' -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  const url = '/index/discover/groups/members'
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const got = await mediaRequest(server.port, url, { method })
    t.is(got.status, 405, method + ' -> 405')
    t.is(got.headers.allow, 'GET, HEAD')
  }
  t.is(seeder.calls.length, 0)
})

test('startSeedWs /index/discover/*: a hidden answer, a stray cursor, a malformed row, a throw or a missing method never leak; worst-case bodies fit', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const max = Number.MAX_SAFE_INTEGER
  const seeder = discoverSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const status = async (url) => (await mediaRequest(server.port, url)).status

  seeder.indexDiscoverGroupsOf = async () => ({ groups: [{ group: SG, name: 'Roda livre', creator: A, members: 3 }], next: SG, hidden: true, indexing: false, complete: true })
  t.alike(JSON.parse((await mediaRequest(server.port, '/index/discover/of/' + A)).body.toString()), { groups: [], next: null, hidden: true, indexing: false, complete: true }, 'hidden: no row and no cursor')
  seeder.indexDiscoverGroupsOf = async () => ({ groups: [{ group: SG, name: 'Roda livre', creator: A, members: 3 }], next: SC, hidden: false, indexing: false, complete: true })
  const stray = await mediaRequest(server.port, '/index/discover/of/' + A)
  t.is(stray.status, 404, 'a cursor other than the last row key -> 404')
  t.is(stray.body.toString(), 'não encontrado\n')
  seeder.indexDiscoverGroupsOf = async () => ({ groups: [], next: SG, hidden: false, indexing: false, complete: true })
  t.is(await status('/index/discover/of/' + A), 404, 'a cursor with no row -> 404')
  seeder.indexDiscoverGroupsOf = async () => ({ groups: [{ group: SG, name: 'Roda livre', creator: A, members: 3 }], next: null, hidden: false, indexing: false, complete: true })
  t.is(JSON.parse((await mediaRequest(server.port, '/index/discover/of/' + A)).body.toString()).next, null, 'a last page keeps next null')

  const row = { group: SG, name: 'Roda livre', creator: A, members: 3, created: null, active: null }
  const malformed = [
    { ...row, group: 'x' },
    { ...row, creator: 'A'.repeat(64) },
    { ...row, name: null },
    { ...row, name: ['Roda'] },
    { ...row, members: -1 },
    { ...row, members: 1.5 },
    { ...row, created: 'ontem' },
    { ...row, created: -1 },
    { ...row, active: -1 },
    { ...row, active: 2.5 },
    { ...row, active: '2' }
  ]
  for (const bad of malformed) {
    seeder.indexDiscoverGroups = async () => ({ groups: [bad], more: false, indexing: false, complete: true })
    t.is(await status('/index/discover/groups/members'), 404, 'malformed group row ' + JSON.stringify(bad) + ' -> 404')
  }
  seeder.indexDiscoverGroups = async () => ({ groups: { 0: row, length: 1 }, more: false, indexing: false, complete: true })
  t.is(await status('/index/discover/groups/members'), 404, 'a non-array groups -> 404')
  const crow = { community: SC, name: 'Roda', creator: A, join: 'open', members: 1, created: null }
  for (const bad of [{ ...crow, community: 'x' }, { ...crow, community: 'E'.repeat(64) }, { ...crow, created: -5 }]) {
    seeder.indexDiscoverCommunities = async () => ({ communities: [bad], more: false, indexing: false, complete: true })
    t.is(await status('/index/discover/communities/members'), 404, 'malformed community row ' + JSON.stringify(bad) + ' -> 404')
  }
  seeder.indexDiscoverCommunities = async () => ({ communities: Array.from({ length: 21 }, (_, i) => ({ ...crow, community: hex(i) })), more: true, indexing: false, complete: true })
  t.is(await status('/index/discover/communities/recent'), 404, 'a community row past the cap -> 404')
  const ghit = (i) => ({ group: hex(i), name: 'Roda', creator: A, members: 1 })
  const chit = (i) => ({ community: hex(i), name: 'Roda', creator: A, members: 1 })
  seeder.indexDiscoverSearch = async () => ({ groups: Array.from({ length: 21 }, (_, i) => ghit(i)), communities: [], moreGroups: true, moreCommunities: false, indexing: false, complete: true })
  t.is(await status('/index/discover/search/roda'), 404, 'a group hit past the cap -> 404')
  seeder.indexDiscoverSearch = async () => ({ groups: [], communities: Array.from({ length: 21 }, (_, i) => chit(i)), moreGroups: false, moreCommunities: true, indexing: false, complete: true })
  t.is(await status('/index/discover/search/roda'), 404, 'a community hit past the cap -> 404')
  seeder.indexDiscoverSearch = async () => ({ groups: [], communities: [{ ...chit(1), community: 'x' }], moreGroups: false, moreCommunities: false, indexing: false, complete: true })
  t.is(await status('/index/discover/search/roda'), 404, 'a malformed community hit key -> 404')
  for (const creator of [undefined, null, 'x', 'E'.repeat(64), A + 'a']) {
    seeder.indexDiscoverSearch = async () => ({ groups: [{ ...ghit(1), creator }], communities: [], moreGroups: false, moreCommunities: false, indexing: false, complete: true })
    t.is(await status('/index/discover/search/roda'), 404, 'a group hit with creator ' + JSON.stringify(creator) + ' -> 404')
    seeder.indexDiscoverSearch = async () => ({ groups: [], communities: [{ ...chit(1), creator }], moreGroups: false, moreCommunities: false, indexing: false, complete: true })
    t.is(await status('/index/discover/search/roda'), 404, 'a community hit with creator ' + JSON.stringify(creator) + ' -> 404')
  }
  seeder.indexDiscoverGroups = async () => ({ groups: [row, row], more: false, indexing: false, complete: true })
  t.is(await status('/index/discover/groups/members'), 404, 'a duplicate row -> 404')
  seeder.indexDiscoverGroups = async () => ({ groups: Array.from({ length: 21 }, (_, i) => ({ ...row, group: hex(i) })), more: true, indexing: false, complete: true })
  t.is(await status('/index/discover/groups/recent'), 404, 'a row past the cap -> 404')
  seeder.indexDiscoverCommunities = async () => ({ communities: [{ community: SC, name: 'Roda', creator: null, join: 'open', members: 1, created: null }], more: false, indexing: false, complete: true })
  t.is(await status('/index/discover/communities/members'), 404, 'a community row without a creator -> 404')
  seeder.indexDiscoverCommunities = async () => ({ communities: [{ community: SC, name: 'Roda', creator: A, join: 'aberto', members: 1, created: null }], more: false, indexing: false, complete: true })
  t.is(await status('/index/discover/communities/members'), 404, 'an unknown join -> 404')
  seeder.indexDiscoverCommunities = async () => ({ communities: [{ community: SC, name: 'Roda', creator: A, join: null, members: 1, created: null }], more: false, indexing: false, complete: true })
  t.is(await status('/index/discover/communities/members'), 404, 'a null join -> 404')

  // A shown name is never empty and at most 80 code points (an astral
  // character is one), on every discover list.
  const longName = '😀'.repeat(MAX_GROUP_NAME + 1)
  const fullName = '😀'.repeat(MAX_GROUP_NAME)
  for (const bad of ['', longName]) {
    const label = bad === '' ? 'an empty name' : 'a name of 81 code points'
    seeder.indexDiscoverGroups = async () => ({ groups: [{ ...row, name: bad }], more: false, indexing: false, complete: true })
    t.is(await status('/index/discover/groups/members'), 404, label + ' in a group row -> 404')
    seeder.indexDiscoverCommunities = async () => ({ communities: [{ ...crow, name: bad }], more: false, indexing: false, complete: true })
    t.is(await status('/index/discover/communities/members'), 404, label + ' in a community row -> 404')
    seeder.indexDiscoverSearch = async () => ({ groups: [{ ...ghit(1), name: bad }], communities: [], moreGroups: false, moreCommunities: false, indexing: false, complete: true })
    t.is(await status('/index/discover/search/roda'), 404, label + ' in a group hit -> 404')
    seeder.indexDiscoverSearch = async () => ({ groups: [], communities: [{ ...chit(1), name: bad }], moreGroups: false, moreCommunities: false, indexing: false, complete: true })
    t.is(await status('/index/discover/search/roda'), 404, label + ' in a community hit -> 404')
    seeder.indexDiscoverGroupsOf = async () => ({ groups: [{ ...row, name: bad }], next: null, hidden: false, indexing: false, complete: true })
    t.is(await status('/index/discover/of/' + A), 404, label + ' in a per-diary row -> 404')
  }
  seeder.indexDiscoverGroups = async () => ({ groups: [{ ...row, name: fullName }], more: false, indexing: false, complete: true })
  const full = await mediaRequest(server.port, '/index/discover/groups/members')
  t.is(full.status, 200, 'a name of 80 code points (160 UTF-16 units) is listed')
  t.is(JSON.parse(full.body.toString()).groups[0].name, fullName)
  seeder.indexDiscoverSearch = async () => ({ groups: [], communities: [{ community: SC, name: 'Roda', creator: A, members: 1 }, { community: SC, name: 'Roda', creator: A, members: 1 }], moreGroups: false, moreCommunities: false, indexing: false, complete: true })
  t.is(await status('/index/discover/search/roda'), 404, 'a duplicate community hit -> 404')
  seeder.indexDiscoverGroupsOf = async () => ({ groups: Array.from({ length: 33 }, (_, i) => ({ ...row, group: hex(i) })), next: null, hidden: false, indexing: false, complete: true })
  t.is(await status('/index/discover/of/' + A), 404, 'a per-diary row past the page -> 404')

  // A lone surrogate is the costliest JSON character (6 bytes, \udXXX).
  const name = '\ud800'.repeat(MAX_GROUP_NAME)
  const wide = (i) => ({ group: hex(i), community: hex(i), name, creator: hex(200 + i), join: 'approval', members: max, created: max, active: max })
  seeder.indexDiscoverGroups = async () => ({ groups: Array.from({ length: 20 }, (_, i) => wide(i)), more: true, indexing: true, complete: false })
  seeder.indexDiscoverCommunities = async () => ({ communities: Array.from({ length: 20 }, (_, i) => wide(i)), more: true, indexing: true, complete: false })
  seeder.indexDiscoverSearch = async () => ({ groups: Array.from({ length: 20 }, (_, i) => wide(i)), communities: Array.from({ length: 20 }, (_, i) => wide(100 + i)), moreGroups: true, moreCommunities: true, indexing: true, complete: false })
  seeder.indexDiscoverGroupsOf = async () => ({ groups: Array.from({ length: 32 }, (_, i) => wide(i)), next: hex(31), hidden: false, indexing: true, complete: false })
  for (const url of ['/index/discover/groups/trending', '/index/discover/communities/recent', '/index/discover/search/roda', '/index/discover/of/' + A + '/' + SG]) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 200, url)
    t.ok(got.body.byteLength <= INDEX_MAX_BODY, url + ' worst case is ' + got.body.byteLength + ' bytes')
  }

  seeder.indexDiscoverSearch = async () => { throw new Error('secret') }
  const thrown = await mediaRequest(server.port, '/index/discover/search/roda')
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('secret'))

  const old = await startSeedWs({ port: 0, seeder: groupSeeder() })
  t.teardown(() => old.close(), { force: true })
  t.is((await mediaRequest(old.port, '/index/discover/groups/members')).status, 404, 'a seeder without the methods (an old seeder) -> 404')
})

// The real Seeder's discover answers through the routes: a standalone group
// and a community are listed, the community's own group never is.
test('startSeedWs /index/discover/*: the real Seeder lists the standalone group and the community, never the community\'s group', async (t) => {
  t.timeout(20000)
  const seeder = new Seeder({ dataDir: tmpDir(t, 'varanda-seed-') })
  seeder._ready = true
  seeder._passesStarted = true
  const B2 = 'b'.repeat(64)
  const H = '8'.repeat(64)
  const WB = '9'.repeat(64)
  const core = { contiguousLength: 2, length: 2 }
  // Both diaries scanned and indexed: an owner index still pending answers
  // the per-diary list empty.
  seeder._indexStartup = new Set()
  for (const diary of [A, B2]) {
    seeder._admitted.set(diary, {})
    seeder._served.set(diary, { core, gated: true, dropped: false, scanQueued: false, scanned: 2, present: 2, indexed: 2, groupLive: new Map() })
  }
  // The roots read in order up to their length, as a finished root scan
  // leaves them.
  for (const key of [SG, SC, H]) seeder._groupServed.set(key, { core, headerOk: true, dropped: false, group: key, rootScanned: 2, rootScanning: false, cut: null })
  seeder._groupServed.set(WB, { core, headerOk: true, dropped: false, group: SG })
  seeder._groupIndex.setHeader(SG, rawGroupHeader({ diary: A, name: 'Roda livre' }))
  seeder._groupIndex.setHeader(SC, rawGroupHeader({ kind: 'community', diary: A, name: 'Roda de samba' }))
  seeder._groupIndex.setHeader(H, rawGroupHeader({ diary: A, community: SC, member: SC, name: 'Roda da praia' }))
  seeder._groupIndex.addWriter(SG, SG, A, 1)
  seeder._groupIndex.addWriter(SC, SC, A, 2)
  seeder._groupIndex.addWriter(H, H, A, 3)
  seeder._groupIndex.addWriter(SG, WB, B2, 1)
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const get = async (url) => {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 200, url)
    return JSON.parse(got.body.toString())
  }

  const groups = await get('/index/discover/groups/members')
  t.alike(groups.groups.map((r) => [r.group, r.name, r.creator, r.writerCount]), [[SG, 'Roda livre', A, 2]], 'the standalone group only')
  const communities = await get('/index/discover/communities/members')
  t.alike(communities.communities.map((r) => [r.community, r.name, r.creator, r.join]), [[SC, 'Roda de samba', A, 'open']])
  const found = await get('/index/discover/search/roda')
  t.alike(found.groups.map((r) => [r.group, r.creator]), [[SG, A]], 'the community\'s group is not found')
  t.alike(found.communities.map((r) => [r.community, r.creator]), [[SC, A]])
  const of = await get('/index/discover/of/' + B2)
  t.alike(of.groups.map((r) => r.group), [SG])
  t.is(of.hidden, false)
  t.is((await mediaRequest(server.port, '/index/discover/of/' + '1'.repeat(64))).status, 404, 'a diary not served is the generic 404')
})

// GET /index/community/<C>: the communities a seeder holds, shaped like the
// group routes and under the same caps and 404 policy.
const C = '9'.repeat(64)

const row = (group, name, writerCount) => ({ group, visibility: 'public', join: 'open', name, writerCount })

function groupImageSeeder () {
  const stub = groupSeeder()
  const image = { core: 'dc'.repeat(32), mime: 'image/jpeg', start: 1, blocks: 1, bytes: 100, sha256: 'dd'.repeat(32), width: 512, height: 512 }
  stub.indexGroupImages = async (keys) => {
    stub.calls.push(['indexGroupImages', keys])
    return { images: keys.filter(key => key === G || key === C).map(group => ({ group, image, author: A, extra: true })), indexing: false, extra: true }
  }
  return stub
}

test('startSeedWs /index/group-image: public rows keep request order without a posts origin', async (t) => {
  const seeder = groupImageSeeder()
  seeder.indexCommunity = async () => ({ name: 'Bairro', join: 'open', creator: A, members: 3, groups: [row(G, 'Jardim', 2)], next: null, indexing: false, complete: true })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const prefix = '/index/group-image/'
  const U = 'f'.repeat(64)
  const keys = [C, W, G, U]
  const got = await mediaRequest(server.port, prefix + keys.join(','))
  t.is(got.status, 200)
  jsonHeaders(t, got)
  const image = { core: 'dc'.repeat(32), mime: 'image/jpeg', start: 1, blocks: 1, bytes: 100, sha256: 'dd'.repeat(32), width: 512, height: 512 }
  t.alike(JSON.parse(got.body), { images: [{ group: C, image, author: A }, { group: G, image, author: A }], indexing: false })
  t.alike(seeder.calls, [['indexGroupImages', keys]], 'one named method receives the batch')
  const hidden = await mediaRequest(server.port, prefix + W)
  const unknown = await mediaRequest(server.port, prefix + U)
  t.is(hidden.status, 200)
  t.is(unknown.status, 200)
  t.is(hidden.body.toString(), '{"images":[],"indexing":false}\n')
  t.is(hidden.body.toString(), unknown.body.toString())
  const head = await mediaRequest(server.port, prefix + keys.join(','), { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.body.byteLength, 0)
  t.is(head.headers['content-length'], got.headers['content-length'])
  const page = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(64, '0'))
  t.is((await mediaRequest(server.port, prefix + page.join(','))).status, 200, 'one catalogue page fits')
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexGroupImages', page])

  const unchanged = [
    ['/index/group/' + G, { kind: 'group', visibility: 'public', join: 'open', name: 'Jardim', creator: A, rootServed: true, community: null, attached: false, writers: [{ key: W, diary: A, length: 3, seq: 1, left: false }], next: null, indexing: false, complete: true }],
    ['/index/group-search/jardim', { groups: [], more: false, indexing: false, complete: true }],
    ['/index/community/' + C, { name: 'Bairro', join: 'open', creator: A, members: 3, groups: [row(G, 'Jardim', 2)], next: null, indexing: false, complete: true }]
  ]
  for (const [url, body] of unchanged) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 200)
    t.is(got.body.toString(), JSON.stringify(body) + '\n', 'existing answer bytes: ' + url)
  }
})

test('startSeedWs /index/group-image: whole paths, distinct keys, method and missing-method shapes', async (t) => {
  const seeder = groupImageSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const prefix = '/index/group-image/'
  const page = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(64, '0'))
  t.ok(INDEX_GROUP_IMAGE_RE.test(prefix + G))
  t.ok(INDEX_GROUP_IMAGE_RE.test(prefix + page.join(',')))
  const bad = [prefix, prefix + G.toUpperCase(), prefix + G + ',', prefix + G + '?x=1', prefix + G + '/', prefix + G.slice(1), prefix + G + ',,' + C, prefix + [...page, G].join(',')]
  for (const url of bad) t.absent(INDEX_GROUP_IMAGE_RE.test(url))
  bad.push(prefix + G + ',' + G)
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404)
    t.is(got.body.toString(), 'não encontrado\n')
  }
  const post = await mediaRequest(server.port, prefix + G, { method: 'POST' })
  t.is(post.status, 405)
  t.is(post.headers.allow, 'GET, HEAD')
  t.is(seeder.calls.length, 0, 'invalid requests do no lookup')
  delete seeder.indexGroupImages
  const old = await mediaRequest(server.port, prefix + G)
  t.is(old.status, 404, 'an older seeder has no batch method')
  t.is(old.body.toString(), 'não encontrado\n')
})

test('startSeedWs /index/group-image: the shared index budget refuses before any lookup', async (t) => {
  const seeder = groupImageSeeder()
  const server = await startSeedWs({ port: 0, seeder, index: { rate: 0, burst: 1 } })
  t.teardown(() => server.close(), { force: true })
  t.is((await mediaRequest(server.port, '/index/group/' + G)).status, 200)
  const busy = await mediaRequest(server.port, '/index/group-image/' + G)
  t.is(busy.status, 503)
  t.is(busy.body.toString(), 'ocupado\n')
  t.is(busy.headers['retry-after'], '1')
  t.alike(seeder.calls, [['indexGroup', G, null]], 'no image lookup after spending the shared token')

  const capped = groupImageSeeder()
  const s2 = await startSeedWs({ port: 0, seeder: capped, index: { maxInFlight: 0 } })
  t.teardown(() => s2.close(), { force: true })
  t.is((await mediaRequest(s2.port, '/index/group-image/' + G)).status, 503)
  t.is(capped.calls.length, 0, 'the in-flight cap also precedes the lookup')
})

// GET /index/group-about/<keys>: descriptions travel on their own batched
// route, like images, so existing index bodies keep their exact keys.
function groupAboutSeeder () {
  const stub = groupSeeder()
  stub.indexGroupAbouts = async (keys) => {
    stub.calls.push(['indexGroupAbouts', keys])
    return { abouts: keys.filter(key => key === G || key === C).map(group => ({ group, about: 'Sobre ' + group.slice(0, 4), extra: true })), indexing: false, extra: true }
  }
  return stub
}

test('startSeedWs /index/group-about: public rows keep request order, private and unknown are omitted', async (t) => {
  const seeder = groupAboutSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const prefix = '/index/group-about/'
  const U = 'f'.repeat(64)
  const keys = [C, W, G, U]
  const got = await mediaRequest(server.port, prefix + keys.join(','))
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.is(got.body.toString(), JSON.stringify({ abouts: [{ group: C, about: 'Sobre ' + C.slice(0, 4) }, { group: G, about: 'Sobre ' + G.slice(0, 4) }], indexing: false }) + '\n', 'rows rebuilt field by field')
  t.alike(seeder.calls, [['indexGroupAbouts', keys]], 'one named method receives the batch')
  const hidden = await mediaRequest(server.port, prefix + W)
  const unknown = await mediaRequest(server.port, prefix + U)
  t.is(hidden.status, 200)
  t.is(hidden.body.toString(), '{"abouts":[],"indexing":false}\n')
  t.is(hidden.body.toString(), unknown.body.toString())
  const head = await mediaRequest(server.port, prefix + keys.join(','), { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.body.byteLength, 0)
  t.is(head.headers['content-length'], got.headers['content-length'])
  const page = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(64, '0'))
  t.is((await mediaRequest(server.port, prefix + page.join(','))).status, 200, 'one catalogue page fits')
  t.alike(seeder.calls[seeder.calls.length - 1], ['indexGroupAbouts', page])
})

test('startSeedWs /index/group-about: whole paths, distinct keys, method, missing method and budget', async (t) => {
  const seeder = groupAboutSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const prefix = '/index/group-about/'
  const page = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(64, '0'))
  t.ok(INDEX_GROUP_ABOUT_RE.test(prefix + G))
  t.ok(INDEX_GROUP_ABOUT_RE.test(prefix + page.join(',')))
  const bad = [prefix, prefix + G.toUpperCase(), prefix + G + ',', prefix + G + '?x=1', prefix + G + '/', prefix + G.slice(1), prefix + G + ',,' + C, prefix + [...page, G].join(',')]
  for (const url of bad) t.absent(INDEX_GROUP_ABOUT_RE.test(url))
  bad.push(prefix + G + ',' + G)
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404)
    t.is(got.body.toString(), 'não encontrado\n')
  }
  const post = await mediaRequest(server.port, prefix + G, { method: 'POST' })
  t.is(post.status, 405)
  t.is(post.headers.allow, 'GET, HEAD')
  t.is(seeder.calls.length, 0, 'invalid requests do no lookup')
  seeder.indexGroupAbouts = async () => { throw new Error('secret') }
  const thrown = await mediaRequest(server.port, prefix + G)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('secret'))
  delete seeder.indexGroupAbouts
  const old = await mediaRequest(server.port, prefix + G)
  t.is(old.status, 404, 'an older seeder has no batch method')
  t.is(old.body.toString(), 'não encontrado\n')

  const limited = groupAboutSeeder()
  const s2 = await startSeedWs({ port: 0, seeder: limited, index: { rate: 0, burst: 1 } })
  t.teardown(() => s2.close(), { force: true })
  t.is((await mediaRequest(s2.port, '/index/group/' + G)).status, 200)
  const busy = await mediaRequest(s2.port, prefix + G)
  t.is(busy.status, 503)
  t.is(busy.body.toString(), 'ocupado\n')
  t.is(busy.headers['retry-after'], '1')
  t.alike(limited.calls, [['indexGroup', G, null]], 'no description lookup after spending the shared token')
})

test('startSeedWs /index/community: wire shape, HEAD, unknown and malformed are 404', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  seeder.indexCommunity = async (c) => {
    seeder.calls.push(['indexCommunity', c])
    return c === C
      ? {
          name: 'Bairro',
          join: 'open',
          creator: A,
          members: 3,
          groups: [row(G, 'Jardim', 2), { group: W, visibility: 'private', join: 'approval', name: 'vazou', writerCount: 3 }],
          next: null,
          indexing: false,
          complete: true
        }
      : null
  }
  seeder.indexGroup = async (group) => ({ header: groupHeader, rootServed: true, community: C, attached: true, writers: [], next: null, indexing: false, complete: true })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const got = await mediaRequest(server.port, '/index/community/' + C)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), {
    name: 'Bairro',
    join: 'open',
    creator: A,
    members: 3,
    groups: [row(G, 'Jardim', 2), { group: W, visibility: 'private', join: 'approval', name: null, writerCount: null }],
    next: null,
    indexing: false,
    complete: true
  }, 'exact keys; a private group: no name and no count')
  t.alike(seeder.calls, [['indexCommunity', C]])
  const head = await mediaRequest(server.port, '/index/community/' + C, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.body.byteLength, 0)
  const gb = JSON.parse((await mediaRequest(server.port, '/index/group/' + G)).body.toString())
  t.is(gb.community, C, 'a group row names the parent its header names')
  t.is(gb.attached, true)
  seeder.indexGroup = async () => ({ header: groupHeader, rootServed: true, community: 'nope', attached: 'yes', writers: [], next: null, indexing: false, complete: true })
  const bad = JSON.parse((await mediaRequest(server.port, '/index/group/' + G)).body.toString())
  t.is(bad.community, null, 'anything but hex64 is null')
  t.is(bad.attached, false, 'anything but true is false')
  seeder.indexGroup = async () => ({ header: { ...groupHeader, visibility: 'private', name: 'vazou' }, rootServed: true, community: C, attached: false, writers: [], next: null, indexing: false, complete: true })
  const priv = JSON.parse((await mediaRequest(server.port, '/index/group/' + G)).body.toString())
  t.is(priv.visibility, 'private')
  t.is(priv.name, null, 'a private group never shows a name')

  const unknown = await mediaRequest(server.port, '/index/community/' + 'f'.repeat(64))
  t.is(unknown.status, 404)
  t.is(unknown.body.toString(), 'não encontrado\n')
  t.ok(INDEX_COMMUNITY_RE.test('/index/community/' + C))
  seeder.calls.length = 0
  for (const url of ['/index/community', '/index/community/', '/index/community/' + 'a'.repeat(63), '/index/community/' + 'A'.repeat(64),
    '/index/community/' + C + '/', '/index/community/' + C + '/' + G, '/index/community/' + C + '?x=1', '/index/communities/' + C,
    '/index/community/' + C + '/groups', '/index/community/' + C + '/groups/', '/index/community/' + C + '/groups/' + 'a'.repeat(63),
    '/index/community/' + C + '/groups/' + G + '/']) {
    const res = await mediaRequest(server.port, url)
    t.is(res.status, 404, url + ' -> 404')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  for (const method of ['POST', 'PUT']) t.is((await mediaRequest(server.port, '/index/community/' + C, { method })).status, 405)

  // `next` other than the last row's key is never sent: readers reject it.
  seeder.indexCommunity = async () => ({ name: null, join: 'maybe', creator: 'x', members: 0, groups: [row(G, 'Jardim', 1)], next: W, indexing: false, complete: true })
  const odd = JSON.parse((await mediaRequest(server.port, '/index/community/' + C)).body.toString())
  t.is(odd.next, null)
  t.is(odd.join, null)
  t.is(odd.creator, null)

  seeder.indexCommunity = async () => { throw new Error('secret') }
  const thrown = await mediaRequest(server.port, '/index/community/' + C)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('secret'))
})

test('startSeedWs /index/community/<C>/groups/<cursor>: wire shape and the cursor reaches the seeder', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  seeder.indexCommunityGroups = async (c, cursor) => {
    seeder.calls.push(['indexCommunityGroups', c, cursor])
    return c === C ? { groups: [row(W, 'Praça', 1)], next: W, indexing: false, complete: false } : null
  }
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  t.ok(INDEX_COMMUNITY_GROUPS_RE.test('/index/community/' + C + '/groups/' + G))
  const got = await mediaRequest(server.port, '/index/community/' + C + '/groups/' + G)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), { groups: [row(W, 'Praça', 1)], next: W, indexing: false, complete: false })
  t.alike(seeder.calls, [['indexCommunityGroups', C, G]])
  t.is((await mediaRequest(server.port, '/index/community/' + G + '/groups/' + G)).status, 404, 'an unknown community is the generic 404')
})

test('startSeedWs /index/community: the worst-case body stays within 64 KiB', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const max = Number.MAX_SAFE_INTEGER
  const seeder = groupSeeder()
  const name = '\ud800'.repeat(MAX_GROUP_NAME)
  const groups = Array.from({ length: MAX_GROUPS_PER_COMMUNITY }, (_, i) => ({ group: hex(i), visibility: 'public', join: 'approval', name, writerCount: max }))
  seeder.indexCommunity = async () => ({ name, join: 'approval', creator: A, members: max, groups, next: groups[groups.length - 1].group, indexing: true, complete: false })
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/community/' + C)
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'community worst case is ' + got.body.byteLength + ' bytes')
  seeder.indexCommunity = async () => ({ name, join: 'open', creator: A, members: max, groups: Array.from({ length: 400 }, (_, i) => ({ group: hex(i), visibility: 'public', join: 'open', name, writerCount: max })), next: null, indexing: true, complete: false })
  t.is((await mediaRequest(server.port, '/index/community/' + C)).status, 404, 'an answer over INDEX_MAX_BODY is never sent')
})

test('startSeedWs /index/community: the real Seeder lists the creator\'s attached groups only, at most 32, and hides a blocked community', async (t) => {
  t.timeout(20000)
  const seeder = new Seeder({ dataDir: tmpDir(t, 'varanda-seed-') })
  seeder._ready = true
  seeder._passesStarted = true
  const B = 'b'.repeat(64)
  const G2 = '8'.repeat(64)
  const core = { contiguousLength: 2, length: 2 }
  for (const diary of [A, B]) {
    seeder._admitted.set(diary, {})
    seeder._served.set(diary, { core, gated: true, dropped: false, scanQueued: false, scanned: 2, groupLive: new Map() })
  }
  for (const key of [G, G2, C, W]) seeder._groupServed.set(key, { core, headerOk: true, dropped: false, group: key, rootScanned: 2, rootScanning: false })
  seeder._groupServed.get(W).group = C
  seeder._groups.set(C, { diary: A, group: C, seq: 3, bound: true })
  seeder._served.get(A).groupBound = new Map([[C, { group: C, seq: 3 }]])
  seeder._groupIndex.setHeader(G, makeGroupHeader({ diary: A, name: 'Jardim', community: C, member: C }))
  seeder._groupIndex.setHeader(G2, makeGroupHeader({ diary: B, name: 'Praça', community: C, member: W }))
  seeder._groupIndex.setHeader(C, makeGroupHeader({ kind: 'community', diary: A, name: 'Bairro' }))
  seeder._groupIndex.addWriter(G, G, A, 1)
  seeder._groupIndex.addWriter(C, C, A, 3)
  seeder._groupIndex.addWriter(C, W, B, 1)
  seeder._groupIndex.foldRoot(C, groupCreateRecord({ group: G }))
  // G2 is B's group: even a create in C's root does not attach it, since
  // only the community's creator creates groups.
  seeder._groupIndex.foldRoot(C, groupCreateRecord({ group: G2 }))
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const c = JSON.parse((await mediaRequest(server.port, '/index/community/' + C)).body.toString())
  t.alike(c, { name: 'Bairro', join: 'open', creator: A, members: 2, groups: [row(G, 'Jardim', 1)], next: null, indexing: false, complete: true }, 'a group of another diary is not listed')
  const g = JSON.parse((await mediaRequest(server.port, '/index/group/' + G)).body.toString())
  t.is(g.community, C)
  t.is(g.attached, true)
  const g2 = JSON.parse((await mediaRequest(server.port, '/index/group/' + G2)).body.toString())
  t.is(g2.community, C, 'the header still names its parent')
  t.is(g2.attached, false)
  const cg = JSON.parse((await mediaRequest(server.port, '/index/group/' + C)).body.toString())
  t.is(cg.community, null, 'a community root names no community')
  t.is(cg.attached, false)
  t.alike(cg.writers.map((w) => w.key).sort(), [C, W].sort(), 'a community pages its root and its writers')
  t.is((await mediaRequest(server.port, '/index/community/' + G)).status, 404, 'a group root is no community')

  t.absent(seeder._groupIndex.foldRoot(C, groupAdmin({ member: B, on: true, cuts: [{ writer: W, seq: 1 }] })), 'a grant is not folded')
  t.alike(JSON.parse((await mediaRequest(server.port, '/index/community/' + C)).body.toString()).groups.map((r) => r.group), [G], 'an admin\'s group is not listed')
  t.is(JSON.parse((await mediaRequest(server.port, '/index/group/' + G2)).body.toString()).attached, false)

  // The root's share fills at 32 creates (G2 and G take two): 31 listed
  // groups in one page, `next` null; the cursor route answers what follows.
  const extra = Array.from({ length: 31 }, (_, i) => 'a' + i.toString(16).padStart(63, '0'))
  for (const X of extra) {
    seeder._groupServed.set(X, { core, headerOk: true, dropped: false, group: X, rootScanned: 2, rootScanning: false })
    seeder._groupIndex.setHeader(X, makeGroupHeader({ diary: A, name: 'Extra', community: C, member: C }))
    seeder._groupIndex.foldRoot(C, groupCreateRecord({ group: X }))
  }
  const listed = [G, ...extra.slice(0, 30)].sort()
  const first = JSON.parse((await mediaRequest(server.port, '/index/community/' + C)).body.toString())
  t.alike(first.groups.map((r) => r.group), listed, 'a create past the root\'s 32 is ignored')
  t.is(first.next, null)
  const rest = JSON.parse((await mediaRequest(server.port, '/index/community/' + C + '/groups/' + listed[9])).body.toString())
  t.alike(Object.keys(rest).sort(), ['complete', 'groups', 'indexing', 'next'])
  t.alike(rest.groups.map((r) => r.group), listed.slice(10), 'rows after the cursor')
  t.is(rest.next, null)

  seeder._blocklist = { blocked: () => new Set([C]), revokedIssuers: () => new Set() }
  t.is((await mediaRequest(server.port, '/index/community/' + C)).status, 404, 'a blocked community is the generic 404')
  t.is((await mediaRequest(server.port, '/index/community/' + C + '/groups/' + G)).status, 404)
  t.is(JSON.parse((await mediaRequest(server.port, '/index/group/' + G)).body.toString()).attached, false, 'and no group is attached to it')
})

// GET /moderation-group-post/<W>/<seq>: the account service's read of the
// reported group message (Seeder#groupPostBlock behind it), gated like
// /moderation-post by the triage token.
const GP_TOKEN = 'd4'.repeat(32)
const GP_W = 'e'.repeat(64)
const GP_G = '1'.repeat(64)
const GP_D = '2'.repeat(64)

function groupPostRequest (port, url, { token = GP_TOKEN, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: '127.0.0.1:' + port }
    if (token !== null) headers.Authorization = 'Bearer ' + token
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (d) => chunks.push(d))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b4a.toString(b4a.concat(chunks)) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

function groupPostSeeder () {
  const stub = stubSeeder()
  stub.calls = []
  stub.groupPostBlock = async (writer, seq) => {
    stub.calls.push([writer, seq])
    if (writer !== GP_W) return null
    if (seq === 2) return { group: GP_G, diary: GP_D, seq, texto: 'olá <b>grupo</b>', resposta: { writer: GP_W, seq: 1 } }
    if (seq === 3) return { group: GP_G, diary: GP_D, seq, texto: 'sem resposta', resposta: null }
    if (seq === 4) return { group: GP_G, diary: 'zz', seq, texto: 'forma errada', resposta: null }
    if (seq === 6) return { sealed: true, writer: GP_W, diary: GP_D, group: GP_G, seq, nonce: 'ab'.repeat(24), box: 'segredo', texto: 'segredo' }
    if (seq === 7) return { sealed: true, writer: 'zz', diary: GP_D, group: GP_G, seq }
    return null
  }
  return stub
}

test('GROUP_POST_RE: canonical keys and sequence numbers only', (t) => {
  t.ok(GROUP_POST_RE.test('/moderation-group-post/' + GP_W + '/1'))
  t.ok(GROUP_POST_RE.test('/moderation-group-post/' + GP_W + '/' + '9'.repeat(15)))
  t.absent(GROUP_POST_RE.test('/moderation-group-post/' + GP_W + '/0'))
  t.absent(GROUP_POST_RE.test('/moderation-group-post/' + GP_W + '/01'))
  t.absent(GROUP_POST_RE.test('/moderation-group-post/' + GP_W + '/' + '9'.repeat(16)))
  t.absent(GROUP_POST_RE.test('/moderation-group-post/' + 'E'.repeat(64) + '/1'))
  t.absent(GROUP_POST_RE.test('/moderation-group-post/' + GP_W + '/1?x=1'))
})

test('GET /moderation-group-post: the validated group-post with the token, the generic 404 otherwise', async (t) => {
  t.timeout(20000)
  const seeder = groupPostSeeder()
  const server = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN })
  t.teardown(() => server.close(), { force: true })
  const url = (w, seq) => '/moderation-group-post/' + w + '/' + seq

  const ok = await groupPostRequest(server.port, url(GP_W, 2))
  t.is(ok.status, 200)
  t.is(ok.headers['cache-control'], 'no-store')
  t.alike(JSON.parse(ok.body), { group: GP_G, diary: GP_D, seq: 2, texto: 'olá <b>grupo</b>', resposta: { writer: GP_W, seq: 1 } })
  t.alike(JSON.parse((await groupPostRequest(server.port, url(GP_W, 3))).body).resposta, null)
  const sealedAnswer = await groupPostRequest(server.port, url(GP_W, 6))
  t.is(sealedAnswer.status, 200)
  t.alike(JSON.parse(sealedAnswer.body), { sealed: true, writer: GP_W, diary: GP_D, group: GP_G, seq: 6 }, 'a sealed block: the structure only')
  t.absent(sealedAnswer.body.includes('segredo'), 'never the envelope or any extra field')

  const notFound = async (res, name) => {
    t.is(res.status, 404, name)
    t.is(res.body, 'não encontrado\n', name + ': generic body')
    t.absent(res.body.includes(GP_W), name + ': nothing echoed')
  }
  await notFound(await groupPostRequest(server.port, url('f'.repeat(64), 2)), 'unknown writer')
  await notFound(await groupPostRequest(server.port, url(GP_W, 5)), 'not a group-post')
  await notFound(await groupPostRequest(server.port, url(GP_W, 4)), 'a malformed answer')
  await notFound(await groupPostRequest(server.port, url(GP_W, 7)), 'a malformed sealed answer')
  const before = seeder.calls.length
  await notFound(await groupPostRequest(server.port, url(GP_W, 2), { token: null }), 'missing token')
  await notFound(await groupPostRequest(server.port, url(GP_W, 2), { token: 'ab'.repeat(32) }), 'wrong token')
  await notFound(await groupPostRequest(server.port, url(GP_W, 2), { token: 'x' }), 'short token')
  t.is(seeder.calls.length, before, 'the seeder is never asked without the token')
  await notFound(await groupPostRequest(server.port, url(GP_W, 2) + '?a=1'), 'a query string')
  const head = await groupPostRequest(server.port, url(GP_W, 2), { method: 'HEAD' })
  t.is(head.status, 405)
  t.is(head.headers.allow, 'GET')

  // No triage token configured: the route does not exist at all.
  const plain = await startSeedWs({ port: 0, seeder: groupPostSeeder() })
  t.teardown(() => plain.close(), { force: true })
  await notFound(await groupPostRequest(plain.port, url(GP_W, 2)), 'no triageToken')
})

test('/index/group and /index/groups with the triage token use the moderation budget; a wrong token is public', async (t) => {
  t.timeout(20000)
  const seeder = groupSeeder()
  const server = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN, index: { rate: 0.001, burst: 1 } })
  t.teardown(() => server.close(), { force: true })
  const public1 = await groupPostRequest(server.port, '/index/group/' + G, { token: null })
  t.is(public1.status, 200, 'the one public token')
  t.is((await groupPostRequest(server.port, '/index/group/' + G, { token: null })).status, 503, 'the public bucket is empty')
  t.is((await groupPostRequest(server.port, '/index/groups/' + A, { token: 'ab'.repeat(32) })).status, 503, 'a wrong token is a public request')
  const viaToken = await groupPostRequest(server.port, '/index/group/' + G)
  t.is(viaToken.status, 200, 'the token still answers')
  t.is(viaToken.body, public1.body, 'with the same body')
  t.is((await groupPostRequest(server.port, '/index/groups/' + A)).status, 200)
  t.is((await groupPostRequest(server.port, '/index/group-search/jardim')).status, 503, 'other index routes stay public')
})

// /index/likes and /index/reposts: who liked or reposted <author>:<seq>, on
// the same serveIndex discipline; the kind is the literal path segment.
test('startSeedWs /index/likes|reposts: GET answers JSON with the parsed arguments, HEAD sends the headers only', async (t) => {
  t.timeout(20000)
  t.ok(INDEX_ENGAGERS_RE.test('/index/likes/' + A + '/1'), 'likes')
  t.ok(INDEX_ENGAGERS_RE.test('/index/reposts/' + A + '/1/' + CURSOR), 'reposts with a cursor')
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const likes = await mediaRequest(server.port, '/index/likes/' + A + '/12')
  t.is(likes.status, 200)
  jsonHeaders(t, likes)
  t.is(likes.headers['content-length'], String(likes.body.byteLength))
  t.alike(JSON.parse(likes.body.toString()), engagersOf('likes', A + ':12'))
  t.alike(seeder.calls[0], ['indexEngagers', 'likes', A, 12, null], 'no cursor -> null')

  const reposts = await mediaRequest(server.port, '/index/reposts/' + A + '/12')
  t.is(reposts.status, 200)
  t.alike(JSON.parse(reposts.body.toString()), engagersOf('reposts', A + ':12'))
  t.alike(seeder.calls[1], ['indexEngagers', 'reposts', A, 12, null])

  const paged = await mediaRequest(server.port, '/index/likes/' + A + '/12/' + CURSOR)
  t.is(paged.status, 200)
  t.alike(seeder.calls[2], ['indexEngagers', 'likes', A, 12, CURSOR], 'the cursor is passed as a string')

  const maxSeq = await mediaRequest(server.port, '/index/reposts/' + A + '/' + '9'.repeat(15))
  t.is(maxSeq.status, 200)
  t.is(seeder.calls[3][3], 999999999999999, '15 digits stay an exact safe integer')

  const head = await mediaRequest(server.port, '/index/likes/' + A + '/12', { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], likes.headers['content-length'], 'HEAD announces the GET length')
  t.is(head.body.byteLength, 0, 'HEAD has no body')
  t.alike(seeder.calls[4], ['indexEngagers', 'likes', A, 12, null])

  const post = await mediaRequest(server.port, '/index/post/' + A + '/12')
  t.is(post.status, 200)
  t.alike(seeder.calls[5], ['indexPost', A, 12, null], '/index/post still reaches indexPost')
  t.is(seeder.calls.length, 6)
})

test('startSeedWs /index/likes|reposts: malformed, encoded, uppercase or query paths never reach the seeder and are the same 404', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const bad = [
    '/index/likes',
    '/index/likes/',
    '/index/likes/' + A,
    '/index/likes/' + A + '/',
    '/index/likes/' + A.toUpperCase() + '/1',
    '/index/Likes/' + A + '/1',
    '/index/like/' + A + '/1',
    '/index/repost/' + A + '/1',
    '/index/likes/' + A + '/0',
    '/index/likes/' + A + '/01',
    '/index/likes/' + A + '/' + '1'.repeat(16),
    '/index/likes/' + A + '/1/',
    '/index/likes/' + A + '/1?x=1',
    '/index/likes/' + A + '/1/' + CURSOR + '/',
    '/index/likes/' + A + '/1/1700000000000.' + B.toUpperCase() + '.7',
    '/index/likes/' + A + '/1/1700000000000.' + B + '.07',
    '/index/likes/' + A + '/1/1700000000000.' + B,
    '/index/likes/' + A + '/1/' + '1'.repeat(17) + '.' + B + '.7',
    '/index/likes/' + A + '%2F1',
    '/index/%6Cikes/' + A + '/1',
    '/index/reposts/' + A + '/%31'
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(0, 40) + '... -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['cache-control'], 'no-store')
    t.absent(got.body.toString().includes('like'), 'the path is not echoed')
    t.absent(got.body.toString().includes(A.slice(0, 8)), 'no key is echoed')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/likes|reposts: a null answer, a throw and a seeder without indexEngagers are 404, nothing echoed', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const s1 = await startSeedWs({ port: 0, seeder })
  t.teardown(() => s1.close(), { force: true })
  for (const url of ['/index/likes/' + B + '/1', '/index/reposts/' + B + '/1']) {
    const n = await mediaRequest(s1.port, url)
    t.is(n.status, 404, 'null answer -> 404')
    t.is(n.body.toString(), 'não encontrado\n')
  }
  t.is(seeder.calls.length, 2, 'the seeder was asked')

  const throwing = indexSeeder()
  throwing.indexEngagers = () => { throw new Error('secret ' + A) }
  const s2 = await startSeedWs({ port: 0, seeder: throwing })
  t.teardown(() => s2.close(), { force: true })
  const th = await mediaRequest(s2.port, '/index/likes/' + A + '/1')
  t.is(th.status, 404, 'throw -> 404')
  t.is(th.body.toString(), 'não encontrado\n')
  t.absent(th.body.toString().includes('secret'), 'nothing of the error is echoed')
  t.absent(th.body.toString().includes(A.slice(0, 8)), 'no key is echoed')

  const old = await startSeedWs({ port: 0, seeder: stubSeeder('ok') })
  t.teardown(() => old.close(), { force: true })
  for (const url of ['/index/likes/' + A + '/1', '/index/reposts/' + A + '/1']) {
    const o = await mediaRequest(old.port, url)
    t.is(o.status, 404, 'a seeder without indexEngagers -> 404')
    t.is(o.body.toString(), 'não encontrado\n')
  }
})

test('startSeedWs /index/likes|reposts: Host is checked first (421), other methods are 405 with Allow', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  for (const url of ['/index/likes/' + A + '/1', '/index/reposts/' + A + '/1']) {
    const evil = await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })
    t.is(evil.status, 421, 'foreign Host -> 421')
    const post = await mediaRequest(server.port, url, { method: 'POST' })
    t.is(post.status, 405, 'POST -> 405')
    t.is(post.headers.allow, 'GET, HEAD')
  }
  t.is(seeder.calls.length, 0, 'refused requests never reach the seeder')
})

test('startSeedWs /index/likes|reposts: shares the /index token bucket and in-flight cap', async (t) => {
  t.timeout(30000)
  const s1 = await startSeedWs({ port: 0, seeder: indexSeeder(), index: { rate: 0.001, burst: 3 } })
  t.teardown(() => s1.close(), { force: true })
  t.is((await mediaRequest(s1.port, '/index/likes/' + A + '/1')).status, 200, 'within the burst')
  t.is((await mediaRequest(s1.port, '/index/reposts/' + A + '/1')).status, 200, 'within the burst')
  t.is((await mediaRequest(s1.port, '/index/topic/ceu')).status, 200, 'within the burst')
  const over = await mediaRequest(s1.port, '/index/likes/' + A + '/1')
  t.is(over.status, 503, 'the routes spent the shared bucket')
  t.is(over.body.toString(), 'ocupado\n')
  t.is(over.headers['retry-after'], '1')

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const seeder = indexSeeder({ gate })
  const s2 = await startSeedWs({ port: 0, seeder, index: { maxInFlight: 2 } })
  t.teardown(() => s2.close(), { force: true })
  const held = [mediaRequest(s2.port, '/index/likes/' + A + '/1'), mediaRequest(s2.port, '/index/reposts/' + A + '/1')]
  await until(() => seeder.calls.length === 2, { name: 'duas listas retidas', timeoutMs: 5000 })
  const busy = await mediaRequest(s2.port, '/index/post/' + A + '/1')
  t.is(busy.status, 503, 'the routes hold the shared in-flight slots')
  t.is(busy.headers['retry-after'], '1')
  t.is(seeder.calls.length, 2, 'a refused request never reaches the seeder')
  release()
  t.alike((await Promise.all(held)).map((r) => r.status), [200, 200])
})

test('startSeedWs /media with the real Seeder: a deleted range and every overlapping subrange are 404, an adjacent live photo 200', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const assoc = makeAssociation()
  const { dataDir } = prepareSeederDir(t, assoc)
  const events = []
  const seeder = new Seeder({ dataDir, ...localSwarmOptions(bootstrap), associationKey: assoc.hex, log: (e) => events.push(e) })
  t.teardown(() => seeder.close(), { force: true })
  await seeder.start()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  // A member whose diary declares media core M: a photo at M[1,2] and an
  // adjacent one at M[3,1].
  const store = new Corestore(tmpDir(t, 'varanda-client-'))
  await store.ready()
  t.teardown(() => store.close(), { force: true })
  const diary = store.get({ name: 'diary', valueEncoding: 'json' })
  await diary.ready()
  const DK = hex(diary.key)
  const media = store.get({ name: 'media' })
  await media.ready()
  await media.append(b4a.from(JSON.stringify(mediaHeader({ diary: DK }))))
  for (let i = 0; i < 3; i++) await media.append(b4a.alloc(MEDIA_BLOCK_BYTES, i + 1))
  const MK = hex(media.key)
  const photo = (start, blocks) => ({ core: MK, mime: 'image/jpeg', start, blocks, bytes: blocks * MEDIA_BLOCK_BYTES, sha256: 'ab'.repeat(32), width: 100, height: 100 })
  const at = (i) => new Date(Date.parse('2026-03-01T12:00:00.000Z') + i * 1000).toISOString()
  await diary.append(memberCertRecord(createCert({ member: DK }, assoc.kp)))
  await diary.append(mediaCoreRecord({ key: MK, at: at(0) }))
  await diary.append(postRecord({ text: 'apagada', media: [photo(1, 2)], at: at(1) }))
  await diary.append(postRecord({ text: 'vizinha', media: [photo(3, 1)], at: at(2) }))

  const swarm = createSwarm(localSwarmOptions(bootstrap))
  t.teardown(() => swarm.destroy(), { force: true })
  const peers = []
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    peers.push(attachAdmission(socket, { role: 'member', have: [{ key: DK, length: diary.length }], onmessage: () => {} }))
  })
  await joinAndFlush(swarm, [topicFor(assoc.hex)])
  const peer = await until(() => peers.find((p) => p.remoteRole === 'seeder'), { name: 'hello do semeador' })
  peer.send({ type: 'announce', key: DK, cert: createCert({ member: DK }, assoc.kp) })
  await until(() => events.find((e) => e.event === 'media-admitted' && e.key === MK), { name: 'mídia admitida', timeoutMs: 30000 })
  const url = (start, blocks) => '/media/' + DK + '/' + MK + '/' + start + '/' + blocks
  await until(async () => (await mediaRequest(server.port, url(1, 3))).status === 200, { name: 'mídia servida', timeoutMs: 30000 })

  await diary.append(deleteRecord({ seq: 2, at: at(3), media: [{ core: MK, start: 1, blocks: 2 }] }))
  const core = await until(() => seeder._mediaServed.get(MK)?.core, { name: 'núcleo de mídia' })
  await until(async () => !(await core.has(1)) && !(await core.has(2)), { name: 'mídia apagada', timeoutMs: 30000 })
  for (const [start, blocks] of [[1, 2], [1, 1], [2, 1], [2, 2], [1, 3]]) {
    t.is((await mediaRequest(server.port, url(start, blocks))).status, 404, 'GET ' + start + '/' + blocks + ' is 404')
    t.is((await mediaRequest(server.port, url(start, blocks), { method: 'HEAD' })).status, 404, 'HEAD ' + start + '/' + blocks + ' is 404')
  }
  const live = await mediaRequest(server.port, url(3, 1))
  t.is(live.status, 200, 'the adjacent live photo is served')
  t.alike(live.body, b4a.alloc(MEDIA_BLOCK_BYTES, 3))
  t.is((await mediaRequest(server.port, url(3, 1), { method: 'HEAD' })).status, 200)
})

// /index/testimonials/<owner>: pointers only, rebuilt field by field.
function testimonialsSeeder () {
  const stub = indexSeeder()
  stub.indexTestimonials = async (owner) => {
    stub.calls.push(['indexTestimonials', owner])
    if (owner !== A) return null
    return {
      shown: [{ seq: 3, from: B, wseq: 2, text: 'segredo', nonce: 'e'.repeat(64) }],
      pending: [{ from: B, seq: 4, box: 'AAAA' }],
      indexing: false,
      complete: true,
      extra: 'x'
    }
  }
  return stub
}

// ---- Feira routes (stub seeder; the live seeder is in seeder-feira-http.test.js)

const FEIRA_ORIGIN = 'https://varanda.test'
const FA = 'a'.repeat(64)
const FEIRA_CURSOR = '1700000000000.' + 'b'.repeat(64) + '.3'

function feiraSeeder () {
  const stub = stubSeeder()
  stub.calls = []
  const page = (name) => (...args) => {
    stub.calls.push([name, ...args])
    return { items: [{ ref: FA + ':1', status: 'disponivel', statusSeq: null, editSeq: null }], next: null, authors: {}, indexing: false, complete: true }
  }
  stub.indexFeira = page('indexFeira')
  stub.indexFeiraAuthor = page('indexFeiraAuthor')
  stub.indexFeiraRatings = page('indexFeiraRatings')
  stub.feiraRecent = () => [FA + ':1']
  stub.listingPublic = async (hex, seq) => {
    stub.calls.push(['listingPublic', hex, seq])
    if (hex !== FA || seq !== 1) return null
    return {
      record: { type: 'listing', kind: 'produto', title: 'Bicicleta', text: 'Pouco usada.', price: 35000, unit: null, cat: 'esporte', place: { uf: 'SP', city: 'São Paulo', bairro: null }, at: '2026-11-07T12:00:00.000Z' },
      editSeq: null,
      status: 'disponivel',
      statusSeq: null,
      name: 'Ana',
      username: null,
      page: false
    }
  }
  return stub
}

test('startSeedWs /index/testimonials: pointers only, HEAD the headers only, unknown and malformed are 404, Host 421 and 405', async (t) => {
  t.timeout(20000)
  const { INDEX_TESTIMONIALS_RE } = require('../lib/seed-ws')
  t.ok(INDEX_TESTIMONIALS_RE.test('/index/testimonials/' + A))
  const seeder = testimonialsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/testimonials/' + A
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), { shown: [{ seq: 3, from: B, wseq: 2 }], pending: [{ from: B, seq: 4 }], indexing: false, complete: true }, 'no text, nonce, box or extra field leaves')
  t.alike(seeder.calls[0], ['indexTestimonials', A])
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  const unknown = await mediaRequest(server.port, '/index/testimonials/' + 'f'.repeat(64))
  t.is(unknown.status, 404)
  t.is(unknown.body.toString(), 'não encontrado\n')
  seeder.calls.length = 0
  const bad = ['/index/testimonials', '/index/testimonials/', '/index/testimonials/' + 'a'.repeat(63), '/index/testimonials/' + 'A'.repeat(64),
    '/index/testimonials/' + A + '/', '/index/testimonials/' + A + '/1', '/index/testimonials/' + A + '?x=1', '/index/testimonials/' + 'a'.repeat(65)]
  for (const u of bad) {
    const r = await mediaRequest(server.port, u)
    t.is(r.status, 404, u + ' -> 404')
    t.is(r.body.toString(), 'não encontrado\n')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await mediaRequest(server.port, url, { method })
    t.is(r.status, 405, method + ' -> 405')
    t.is(r.headers.allow, 'GET, HEAD')
  }
  t.is(seeder.calls.length, 0)
})

test('startSeedWs /index/testimonials: a malformed row, over 64 rows, a throw or a missing method are 404; the worst case fits', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number.MAX_SAFE_INTEGER
  const shown = Array.from({ length: 64 }, (_, i) => ({ seq: big, from: hex(i), wseq: big }))
  const pending = Array.from({ length: 64 }, (_, i) => ({ from: hex(i), seq: big }))
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/testimonials/' + A
  t.is((await mediaRequest(server.port, url)).status, 404, 'a seeder without the method')
  seeder.indexTestimonials = async () => ({ shown, pending, indexing: true, complete: false })
  const worst = await mediaRequest(server.port, url)
  t.is(worst.status, 200)
  t.ok(worst.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + worst.body.byteLength + ' bytes')
  t.alike(JSON.parse(worst.body.toString()), { shown, pending, indexing: true, complete: false })
  const answers = [
    { shown: [...shown, shown[0]], pending: [], indexing: false, complete: true },
    { shown: [], pending: [...pending, pending[0]], indexing: false, complete: true },
    { shown: [{ seq: 0, from: A, wseq: 1 }], pending: [], indexing: false, complete: true },
    { shown: [{ seq: 1, from: 'A'.repeat(64), wseq: 1 }], pending: [], indexing: false, complete: true },
    { shown: [], pending: [{ from: A, seq: 1.5 }], indexing: false, complete: true },
    { shown: null, pending: [], indexing: false, complete: true }
  ]
  for (const answer of answers) {
    seeder.indexTestimonials = async () => answer
    t.is((await mediaRequest(server.port, url)).status, 404)
  }
  seeder.indexTestimonials = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))
})

test('Feira regexes: path only, canonical segments', (t) => {
  const base = '/index/feira/sp/sao-paulo/todos/todas'
  t.ok(INDEX_FEIRA_RE.test(base))
  t.ok(INDEX_FEIRA_RE.test('/index/feira/sp/sao-paulo/procura/casa'), 'procura')
  t.ok(INDEX_FEIRA_RE.test('/index/feira/sp/a-b-c-d-e-f-g/todos/todas'), 'a 7-part key')
  t.ok(INDEX_FEIRA_RE.test(base + '/bicicleta+aro/' + FEIRA_CURSOR), 'words and cursor')
  t.ok(INDEX_FEIRA_RE.test(base + '/' + FEIRA_CURSOR), 'cursor alone')
  t.absent(INDEX_FEIRA_RE.test(base + '?x=1'), 'a query string')
  t.absent(INDEX_FEIRA_RE.test(base + '?'), 'an empty query string')
  t.absent(INDEX_FEIRA_RE.test('/index/feira/SP/sao-paulo/todos/todas'), 'upper-case uf')
  t.absent(INDEX_FEIRA_RE.test('/index/feira/s/sao-paulo/todos/todas'), 'one-letter uf')
  t.absent(INDEX_FEIRA_RE.test('/index/feira/sp/sao--paulo/todos/todas'), 'double dash')
  t.absent(INDEX_FEIRA_RE.test('/index/feira/sp/sao-paulo/venda/todas'), 'unknown kind')
  t.ok(INDEX_FEIRA_AUTHOR_RE.test('/index/feira/autor/' + FA))
  t.ok(INDEX_FEIRA_AUTHOR_RE.test('/index/feira/autor/' + FA + '/' + FEIRA_CURSOR))
  t.absent(INDEX_FEIRA_AUTHOR_RE.test('/index/feira/autor/' + 'A'.repeat(64)), 'upper-case hex')
  t.ok(INDEX_FEIRA_RATINGS_RE.test('/index/feira/avaliacoes/' + FA))
  t.absent(INDEX_FEIRA_RATINGS_RE.test('/index/feira/avaliacoes/' + FA + '?'))
  t.ok(FEIRA_PAGE_RE.test('/f/' + FA + '/1'))
  t.absent(FEIRA_PAGE_RE.test('/f/' + 'A'.repeat(64) + '/1'), 'upper-case hex')
  t.absent(FEIRA_PAGE_RE.test('/f/' + FA + '/0'))
  t.absent(FEIRA_PAGE_RE.test('/f/' + FA + '/1?utm=x'), 'a query string')
  t.ok(FEIRA_FOTO_RE.test('/f/' + FA + '/1/foto/4'))
  t.absent(FEIRA_FOTO_RE.test('/f/' + FA + '/1/foto/5'), 'foto 5')
  t.absent(FEIRA_FOTO_RE.test('/f/' + FA + '/1/foto/0'))
  t.ok(FEIRA_CAPA_RE.test('/f/' + FA + '/1/capa'))
  t.ok(FEIRA_SITEMAP_RE.test('/f/sitemap.xml'))
  t.absent(FEIRA_SITEMAP_RE.test('/f/sitemap.xml?x'))
  t.ok(LISTING_MOD_RE.test('/moderation-listing/' + FA + '/1'))
  t.absent(LISTING_MOD_RE.test('/moderation-listing/' + FA + '/1?'))
  t.ok(FEIRA_LISTING_RE.test('/feira-listing/' + FA + '/1'))
  t.absent(FEIRA_LISTING_RE.test('/feira-listing/' + FA + '/0'))
})

test('startSeedWs Feira: publicOrigin is validated', (t) => {
  for (const publicOrigin of ['http://varanda.test', 'https://varanda.test/', 'https://Varanda.test', 7]) {
    let error = null
    try {
      startSeedWs({ port: 0, seeder: feiraSeeder(), publicOrigin })
    } catch (err) {
      error = err
    }
    t.ok(error instanceof TypeError && /publicOrigin/.test(error.message), String(publicOrigin))
  }
})

test('startSeedWs Feira: without publicOrigin every route is the generic 404', async (t) => {
  t.timeout(20000)
  const seeder = feiraSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  for (const url of ['/f/' + FA + '/1', '/f/sitemap.xml', '/f/' + FA + '/1/capa', '/index/feira/sp/sao-paulo/todos/todas', '/index/feira/autor/' + FA, '/index/feira/avaliacoes/' + FA]) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(0, 16))
    t.is(got.body.toString(), 'não encontrado\n')
  }
  t.alike(seeder.calls, [], 'the seeder is never asked')
})

test('startSeedWs Feira: index routes pass the parsed arguments; bad uf or key length are 404', async (t) => {
  t.timeout(20000)
  const seeder = feiraSeeder()
  const server = await startSeedWs({ port: 0, seeder, publicOrigin: FEIRA_ORIGIN })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/feira/sp/sao-paulo/procura/casa/bicicleta+aro/' + FEIRA_CURSOR)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(seeder.calls.pop(), ['indexFeira', 'SP', 'sao-paulo', 'procura', 'casa', 'bicicleta+aro', FEIRA_CURSOR])
  t.is((await mediaRequest(server.port, '/index/feira/sp/sao-paulo/todos/todas')).status, 200)
  t.alike(seeder.calls.pop(), ['indexFeira', 'SP', 'sao-paulo', 'todos', 'todas', null, null])
  t.is((await mediaRequest(server.port, '/index/feira/sp/sao-paulo/todos/todas', { method: 'HEAD' })).status, 200, 'HEAD works')
  seeder.calls.length = 0
  t.is((await mediaRequest(server.port, '/index/feira/xx/sao-paulo/todos/todas')).status, 404, 'not a uf')
  t.is((await mediaRequest(server.port, '/index/feira/sp/a/todos/todas')).status, 404, 'a 1-char key')
  t.is((await mediaRequest(server.port, '/index/feira/sp/' + 'a'.repeat(49) + '/todos/todas')).status, 404, 'a 49-char key')
  t.is((await mediaRequest(server.port, '/index/feira/sp/' + 'a'.repeat(48) + '/todos/todas')).status, 200, 'a 48-char key')
  seeder.calls.pop()
  t.is((await mediaRequest(server.port, '/index/feira/sp/sao-paulo/todos/todas?x=1')).status, 404, 'a query string')
  t.alike(seeder.calls, [], 'malformed paths never reach the seeder')

  t.is((await mediaRequest(server.port, '/index/feira/autor/' + FA)).status, 200)
  t.alike(seeder.calls.pop(), ['indexFeiraAuthor', FA, null])
  const rated = await mediaRequest(server.port, '/index/feira/avaliacoes/' + FA + '/' + FEIRA_CURSOR)
  t.is(rated.status, 200)
  t.alike(seeder.calls.pop(), ['indexFeiraRatings', FA, FEIRA_CURSOR])
  t.alike(JSON.parse(rated.body.toString()).items, [{ ref: FA + ':1' }], 'ratings answer refs only')
})

test('startSeedWs Feira: /f/ is GET|HEAD only (405 on POST), HEAD works, unknown listing is the 404 page', async (t) => {
  t.timeout(20000)
  const seeder = feiraSeeder()
  const server = await startSeedWs({ port: 0, seeder, publicOrigin: FEIRA_ORIGIN })
  t.teardown(() => server.close(), { force: true })
  const post = await mediaRequest(server.port, '/f/' + FA + '/1', { method: 'POST' })
  t.is(post.status, 405)
  t.is(post.headers.allow, 'GET, HEAD')
  t.is((await mediaRequest(server.port, '/f/sitemap.xml', { method: 'POST' })).status, 405)
  const page = await mediaRequest(server.port, '/f/' + FA + '/1')
  t.is(page.status, 200)
  t.is(page.headers['content-type'], 'text/html; charset=utf-8')
  t.is(page.headers['cache-control'], 'no-store')
  t.is(page.headers['referrer-policy'], 'no-referrer')
  t.is(page.headers['x-robots-tag'], undefined)
  t.ok(page.body.toString().includes('<link rel="canonical" href="' + FEIRA_ORIGIN + '/f/' + FA + '/1">'))
  t.ok(page.body.toString().includes('R$ 350,00'))
  const head = await mediaRequest(server.port, '/f/' + FA + '/1', { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.body.byteLength, 0)
  t.is(head.headers['content-length'], page.headers['content-length'])
  const missing = await mediaRequest(server.port, '/f/' + FA + '/2')
  t.is(missing.status, 404)
  t.is(missing.headers['content-type'], 'text/html; charset=utf-8')
  t.is((await mediaRequest(server.port, '/f/' + FA + '/1?x')).status, 404, 'a query string')
  t.is((await mediaRequest(server.port, '/f/' + FA + '/1/foto/5')).status, 404, 'foto 5')
  t.is((await mediaRequest(server.port, '/f/' + FA + '/1/foto/1')).status, 404, 'a listing without photos')
  const map = await mediaRequest(server.port, '/f/sitemap.xml')
  t.is(map.status, 200)
  t.is(map.headers['content-type'], 'application/xml; charset=utf-8')
  t.is(map.headers['cache-control'], 'public, max-age=600')
  t.ok(map.body.toString().includes('<loc>' + FEIRA_ORIGIN + '/f/' + FA + '/1</loc>'))
  t.is((await mediaRequest(server.port, '/f/sitemap.xml', { host: 'evil.test' })).status, 421, 'Host first')
})

test('GET /moderation-listing: the folded listing with the token, the generic 404 otherwise', async (t) => {
  t.timeout(20000)
  const seeder = feiraSeeder()
  const plain = await startSeedWs({ port: 0, seeder, publicOrigin: FEIRA_ORIGIN })
  t.teardown(() => plain.close(), { force: true })
  t.is((await groupPostRequest(plain.port, '/moderation-listing/' + FA + '/1')).status, 404, 'no token configured')
  const server = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN })
  t.teardown(() => server.close(), { force: true })
  t.is((await groupPostRequest(server.port, '/moderation-listing/' + FA + '/1', { token: null })).status, 404, 'without a token')
  t.is((await groupPostRequest(server.port, '/moderation-listing/' + FA + '/1', { token: 'ab'.repeat(32) })).status, 404, 'a wrong token')
  const got = await groupPostRequest(server.port, '/moderation-listing/' + FA + '/1')
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body), { title: 'Bicicleta', text: 'Pouco usada.', priceLabel: 'R$ 350,00', city: 'São Paulo', uf: 'SP', kind: 'produto', status: 'disponivel' })
  t.is((await groupPostRequest(server.port, '/moderation-listing/' + FA + '/2')).status, 404, 'not a live listing')
  t.is((await groupPostRequest(server.port, '/moderation-listing/' + FA + '/1', { method: 'HEAD' })).status, 405)
})

test('GET /feira-listing: { ok: true } for a live listing with the token, the generic 404 otherwise', async (t) => {
  t.timeout(20000)
  const seeder = feiraSeeder()
  const plain = await startSeedWs({ port: 0, seeder, publicOrigin: FEIRA_ORIGIN })
  t.teardown(() => plain.close(), { force: true })
  t.is((await groupPostRequest(plain.port, '/feira-listing/' + FA + '/1')).status, 404, 'no token configured')
  const server = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN })
  t.teardown(() => server.close(), { force: true })
  t.is((await groupPostRequest(server.port, '/feira-listing/' + FA + '/1', { token: null })).status, 404, 'without a token')
  t.is((await groupPostRequest(server.port, '/feira-listing/' + FA + '/1', { token: 'ab'.repeat(32) })).status, 404, 'a wrong token')
  const got = await groupPostRequest(server.port, '/feira-listing/' + FA + '/1')
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body), { ok: true }, 'nothing but ok')
  t.is(got.headers['cache-control'], 'no-store')
  t.is((await groupPostRequest(server.port, '/feira-listing/' + FA + '/2')).status, 404, 'not a live listing')
  t.is((await groupPostRequest(server.port, '/feira-listing/' + FA + '/1?x')).status, 404, 'a query string')
  t.is((await groupPostRequest(server.port, '/feira-listing/' + FA + '/1', { method: 'HEAD' })).status, 405)
})

test('GET /feira-listing: its own budget, so a flood never makes /moderation-post answer 503', async (t) => {
  t.timeout(20000)
  const seeder = feiraSeeder()
  seeder.moderationPost = async () => null
  const server = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN, feiraLimits: { listingRate: 0.001, listingBurst: 2 } })
  t.teardown(() => server.close(), { force: true })
  const statuses = []
  for (let i = 0; i < 6; i++) statuses.push((await groupPostRequest(server.port, '/feira-listing/' + FA + '/1')).status)
  t.alike(statuses.slice(0, 2), [200, 200], 'within its burst')
  t.ok(statuses.slice(2).every((s) => s === 503), 'beyond its burst, 503')
  for (let i = 0; i < 3; i++) {
    t.is((await groupPostRequest(server.port, '/moderation-post/' + FA + '/1')).status, 404, '/moderation-post keeps its own budget')
  }

  const defaults = await startSeedWs({ port: 0, seeder, triageToken: GP_TOKEN })
  t.teardown(() => defaults.close(), { force: true })
  const flood = await Promise.all(Array.from({ length: 24 }, () => groupPostRequest(defaults.port, '/feira-listing/' + FA + '/1')))
  t.ok(flood.some((r) => r.status === 503), 'the default Feira budget runs out')
  const mod = await groupPostRequest(defaults.port, '/moderation-post/' + FA + '/1')
  t.is(mod.status, 404, 'the moderation route still answers, never 503')
})

// --- /index/roda --------------------------------------------------------------

function rodaOf (ref) {
  return {
    ref,
    root: B + ':1',
    top: B + ':2',
    items: [{ ref: A + ':13', to: B + ':2' }, { ref, to: A + ':13' }],
    next: null,
    total: 2,
    authors: { [A]: { profileSeq: 1, usernameSeq: null }, [B]: { profileSeq: null, usernameSeq: 3 } },
    indexing: false,
    complete: true
  }
}

function rodaSeeder (answer = null) {
  const seeder = indexSeeder()
  seeder.indexRoda = async (author, seq, cursor) => {
    seeder.calls.push(['indexRoda', author, seq, cursor])
    if (answer !== null) return answer()
    return author === A ? rodaOf(author + ':' + seq) : null
  }
  return seeder
}

test('startSeedWs /index/roda: the regex is INDEX_POST_RE with roda in place of post', (t) => {
  t.is(INDEX_RODA_RE.source, INDEX_POST_RE.source.replace('\\/post\\/', '\\/roda\\/'))
  t.is(INDEX_RODA_RE.flags, INDEX_POST_RE.flags)
  t.ok(INDEX_RODA_RE.test('/index/roda/' + A + '/12'))
  t.ok(INDEX_RODA_RE.test('/index/roda/' + A + '/12/' + CURSOR))
  t.absent(INDEX_RODA_RE.test('/index/post/' + A + '/12'))
  t.absent(INDEX_POST_RE.test('/index/roda/' + A + '/12'))
})

test('startSeedWs /index/roda: GET answers JSON with the parsed arguments, HEAD sends the headers only, /index/post unchanged', async (t) => {
  t.timeout(20000)
  const seeder = rodaSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const roda = await mediaRequest(server.port, '/index/roda/' + A + '/12')
  t.is(roda.status, 200)
  jsonHeaders(t, roda)
  t.is(roda.headers['content-length'], String(roda.body.byteLength))
  t.is(roda.body.toString(), JSON.stringify(rodaOf(A + ':12')) + '\n')
  t.alike(seeder.calls[0], ['indexRoda', A, 12, null], 'no cursor -> null')

  const paged = await mediaRequest(server.port, '/index/roda/' + A + '/12/' + CURSOR)
  t.is(paged.status, 200)
  t.alike(seeder.calls[1], ['indexRoda', A, 12, CURSOR], 'the cursor is passed as a string')

  const maxSeq = await mediaRequest(server.port, '/index/roda/' + A + '/' + '9'.repeat(15))
  t.is(maxSeq.status, 200)
  t.is(seeder.calls[2][2], 999999999999999, '15 digits stay an exact safe integer')

  const head = await mediaRequest(server.port, '/index/roda/' + A + '/12', { method: 'HEAD' })
  t.is(head.status, 200)
  jsonHeaders(t, head)
  t.is(head.headers['content-length'], roda.headers['content-length'], 'HEAD announces the GET length')
  t.is(head.body.byteLength, 0, 'HEAD has no body')
  t.alike(seeder.calls[3], ['indexRoda', A, 12, null])

  t.is((await mediaRequest(server.port, '/index/roda/' + B + '/12')).status, 404, 'null -> 404')
  t.alike(seeder.calls[4], ['indexRoda', B, 12, null])

  const post = await mediaRequest(server.port, '/index/post/' + A + '/12')
  t.is(post.status, 200)
  t.is(post.body.toString(), JSON.stringify(pageOf(A + ':12')) + '\n', '/index/post answers byte for byte as before')
  t.alike(seeder.calls[5], ['indexPost', A, 12, null], '/index/post still reaches indexPost')
  t.is(seeder.calls.length, 6)
})

test('startSeedWs /index/roda: malformed, encoded, uppercase or query paths never reach the seeder and are the same 404', async (t) => {
  t.timeout(20000)
  const seeder = rodaSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const bad = [
    '/index/roda',
    '/index/roda/',
    '/index/roda/' + A,
    '/index/roda/' + A + '/',
    '/index/roda/' + A + '/12/',
    '/index/roda/' + A.toUpperCase() + '/12',
    '/index/Roda/' + A + '/12',
    '/index/rodas/' + A + '/12',
    '/index/roda/' + A.slice(1) + '/12',
    '/index/roda/' + A + 'c/12',
    '/index/roda/' + A + '/0',
    '/index/roda/' + A + '/01',
    '/index/roda/' + A + '/-1',
    '/index/roda/' + A + '/' + '9'.repeat(16),
    '/index/roda/' + A + '/12?x=1',
    '/index/roda/' + A + '/12?',
    '/index/roda/' + A + '/12/' + CURSOR + '?x=1',
    '/index/roda/' + A + '/%31',
    '/index/roda/' + A + '%2F12',
    '/index/%72oda/' + A + '/12',
    '/index/roda/' + A + '/12/' + CURSOR + '/',
    '/index/roda/' + A + '/12/' + CURSOR + '/x',
    '/index/roda/' + A + '/12/1700000000000.' + B,
    '/index/roda/' + A + '/12/1700000000000.' + B.toUpperCase() + '.7',
    '/index/roda/' + A + '/12/1700000000000.' + B + '.0',
    '/index/roda/' + A + '/12/1700000000000.' + B + '.07',
    '/index/roda/' + A + '/12/' + '1'.repeat(17) + '.' + B + '.7',
    '/index/roda/' + A + '/12/x.' + B + '.7'
  ]
  for (const url of bad) {
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, url.slice(0, 40) + '... -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
    t.is(got.headers['cache-control'], 'no-store')
    t.absent(got.body.toString().includes(A.slice(0, 8)), 'no key is echoed')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/roda: Host is checked first (421), other methods are 405 with Allow', async (t) => {
  t.timeout(20000)
  const seeder = rodaSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/roda/' + A + '/12'
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  t.is((await mediaRequest(server.port, url, { method: 'POST', host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const got = await mediaRequest(server.port, url, { method })
    t.is(got.status, 405, method + ' -> 405')
    t.is(got.headers.allow, 'GET, HEAD')
  }
  t.is(seeder.calls.length, 0, 'refused requests never reach the seeder')
})

test('startSeedWs /index/roda: shares the /index token bucket with the other routes', async (t) => {
  t.timeout(20000)
  const seeder = rodaSeeder()
  const server = await startSeedWs({ port: 0, seeder, index: { rate: 0.001, burst: 2 } })
  t.teardown(() => server.close(), { force: true })
  t.is((await mediaRequest(server.port, '/index/post/' + A + '/1')).status, 200)
  t.is((await mediaRequest(server.port, '/index/roda/' + A + '/1')).status, 200)
  const over = await mediaRequest(server.port, '/index/roda/' + A + '/1')
  t.is(over.status, 503, 'the bucket is shared')
  t.is(over.headers['retry-after'], '1')
  t.is(seeder.calls.length, 2, 'a refused request never reaches the seeder')
})

test('startSeedWs /index/roda: an answer off the exact shape is the generic 404, nothing echoed', async (t) => {
  t.timeout(30000)
  let answer = null
  const seeder = rodaSeeder(() => answer)
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/roda/' + A + '/12'
  const good = () => rodaOf(A + ':12')
  const row = (i) => ({ ref: A + ':' + (i + 1), to: B + ':2' })
  const cases = [
    ['an extra key', { ...good(), secret: 'x' }],
    ['the post answer\'s parent key', { ...good(), parent: null }],
    ['a missing key', (() => { const o = good(); delete o.total; return o })()],
    ['an extra item key', { ...good(), items: [{ ref: A + ':13', to: B + ':2', secret: 'x' }] }],
    ['an item without to', { ...good(), items: [{ ref: A + ':13' }] }],
    ['51 items', { ...good(), items: Array.from({ length: 51 }, (_, i) => row(i)) }],
    ['items not an array', { ...good(), items: { 0: row(0) } }],
    ['an item ref with a leading zero', { ...good(), items: [{ ref: A + ':013', to: B + ':2' }] }],
    ['an item ref with uppercase hex', { ...good(), items: [{ ref: A.toUpperCase() + ':13', to: B + ':2' }] }],
    ['an item to that is not a string', { ...good(), items: [{ ref: A + ':13', to: 2 }] }],
    ['an item that is an array', { ...good(), items: [[A + ':13', B + ':2']] }],
    ['an item with a class prototype', { ...good(), items: [Object.assign(Object.create({ x: 1 }), row(0))] }],
    ['a null root', { ...good(), root: null }],
    ['a top with seq 0', { ...good(), top: B + ':0' }],
    ['a ref that is a number', { ...good(), ref: 12 }],
    ['a next that names another row', { ...good(), next: '1700000000000.' + B + '.7' }],
    ['a next with no rows', { ...good(), items: [], next: '1700000000000.' + A + '.12' }],
    ['a malformed next', { ...good(), next: 'x.' + A + '.12' }],
    ['a next that is an object', { ...good(), next: { atMs: 1, author: A, seq: 12 } }],
    ['a negative total', { ...good(), total: -1 }],
    ['a fractional total', { ...good(), total: 1.5 }],
    ['a string total', { ...good(), total: '2' }],
    ['an unsafe total', { ...good(), total: 2 ** 53 }],
    ['an authors array', { ...good(), authors: [] }],
    ['an uppercase author key', { ...good(), authors: { [A.toUpperCase()]: { profileSeq: 1, usernameSeq: null } } }],
    ['an author key that is not a key', { ...good(), authors: { secret: { profileSeq: 1, usernameSeq: null } } }],
    ['an extra hint key', { ...good(), authors: { [A]: { profileSeq: 1, usernameSeq: null, secret: 'x' } } }],
    ['a missing hint key', { ...good(), authors: { [A]: { profileSeq: 1 } } }],
    ['a hint of 0', { ...good(), authors: { [A]: { profileSeq: 0, usernameSeq: null } } }],
    ['a string hint', { ...good(), authors: { [A]: { profileSeq: '1', usernameSeq: null } } }],
    ['54 author hints', { ...good(), authors: Object.fromEntries(Array.from({ length: 54 }, (_, i) => [i.toString(16).padStart(64, '0'), { profileSeq: 1, usernameSeq: null }])) }],
    ['a non-boolean indexing', { ...good(), indexing: 0 }],
    ['a non-boolean complete', { ...good(), complete: 'true' }]
  ]
  for (const [label, value] of cases) {
    answer = value
    const got = await mediaRequest(server.port, url)
    t.is(got.status, 404, label + ' -> 404')
    t.is(got.body.toString(), 'não encontrado\n')
  }
  answer = good()
  t.is((await mediaRequest(server.port, url)).status, 200, 'the exact shape still answers')
  answer = { ...good(), items: [{ ref: A + ':12', to: B + ':2' }], next: '1700000000000.' + A + '.12' }
  const next = await mediaRequest(server.port, url)
  t.is(next.status, 200, 'a next naming the last row answers')
  t.is(JSON.parse(next.body.toString()).next, '1700000000000.' + A + '.12')
  answer = Object.assign(Object.create(null), good())
  t.is((await mediaRequest(server.port, url)).status, 200, 'a null-prototype answer is plain data')
})

test('startSeedWs /index/roda: the worst-case answer stays within 64 KiB', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const seq = '9'.repeat(15)
  const big = Number(seq)
  // 50 rows with 15-digit seqs, each by its own author replying to another
  // new author, and hints for those 50 plus the asked post, root and top,
  // shaped as engagement-index hints() builds them.
  const items = Array.from({ length: 50 }, (_, i) => ({ ref: hex(i) + ':' + seq, to: hex(i + 100) + ':' + seq }))
  const authors = {}
  for (let i = 0; i < 53; i++) authors[hex(i)] = { profileSeq: big, usernameSeq: big }
  const worst = {
    ref: hex(50) + ':' + seq,
    root: hex(51) + ':' + seq,
    top: hex(52) + ':' + seq,
    items,
    next: '9'.repeat(16) + '.' + hex(49) + '.' + seq,
    total: Number.MAX_SAFE_INTEGER,
    authors,
    indexing: true,
    complete: false
  }
  const seeder = rodaSeeder(() => worst)
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const got = await mediaRequest(server.port, '/index/roda/' + A + '/' + seq)
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + got.body.byteLength + ' bytes <= ' + INDEX_MAX_BODY)
  t.comment('roda worst case: ' + got.body.byteLength + ' bytes')
  t.alike(JSON.parse(got.body.toString()), worst)
})

// /index/scraps/<owner>[/<cursor>] and /index/follow/<author>/<target>:
// pointers only, rebuilt field by field; a bad cursor is 400.
function scrapsSeeder () {
  const stub = indexSeeder()
  stub.indexScraps = async (owner, cursor) => {
    stub.calls.push(['indexScraps', owner, cursor])
    if (owner !== A) return null
    return {
      scraps: [{ author: B, seq: 4, followSeq: 2, text: 'segredo', at: '2026-01-01T00:00:00.000Z' }, { author: A.replace(/c/g, 'e'), seq: 1, followSeq: null }],
      hides: [9, 3],
      wall: 5,
      next: CURSOR,
      indexing: false,
      complete: true,
      extra: 'x'
    }
  }
  stub.indexFollowSeq = async (author, target) => {
    stub.calls.push(['indexFollowSeq', author, target])
    if (author !== A) return null
    return { seq: target === B ? 7 : null, indexing: true, at: 'x' }
  }
  return stub
}

test('startSeedWs /index/scraps and /index/follow: regexes, pointers only, HEAD, 404, 400 for a bad cursor, 421 and 405', async (t) => {
  t.timeout(20000)
  const { INDEX_SCRAPS_RE, INDEX_FOLLOW_RE } = require('../lib/seed-ws')
  t.is(INDEX_SCRAPS_RE.source, '^\\/index\\/scraps\\/([0-9a-f]{64})(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}\\.[1-9][0-9]{0,14}))?$')
  t.is(INDEX_FOLLOW_RE.source, '^\\/index\\/follow\\/([0-9a-f]{64})\\/([0-9a-f]{64})$')
  const seeder = scrapsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/scraps/' + A
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  const body = JSON.parse(got.body.toString())
  t.alike(body, { scraps: [{ author: B, seq: 4, followSeq: 2 }, { author: A.replace(/c/g, 'e'), seq: 1, followSeq: null }], hides: [9, 3], wall: 5, next: CURSOR, indexing: false, complete: true }, 'no text, date or extra field leaves')
  t.ok(/^[A-Za-z0-9._-]{1,128}$/.test(body.next), 'next fits the client cursor grammar')
  t.alike(seeder.calls.at(-1), ['indexScraps', A, null])
  t.is((await mediaRequest(server.port, url + '/' + CURSOR)).status, 200)
  t.alike(seeder.calls.at(-1), ['indexScraps', A, CURSOR], 'the cursor reaches the seeder as given')
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  t.is((await mediaRequest(server.port, '/index/scraps/' + 'f'.repeat(64))).status, 404, 'an unknown owner')

  const follow = await mediaRequest(server.port, '/index/follow/' + A + '/' + B)
  t.is(follow.status, 200)
  jsonHeaders(t, follow)
  t.alike(JSON.parse(follow.body.toString()), { seq: 7, indexing: true })
  t.alike(JSON.parse((await mediaRequest(server.port, '/index/follow/' + A + '/' + A)).body.toString()), { seq: null, indexing: true })
  t.is((await mediaRequest(server.port, '/index/follow/' + B + '/' + A)).status, 404, 'an unknown author')

  seeder.calls.length = 0
  const notFound = ['/index/scraps', '/index/scraps/', '/index/scraps/' + 'a'.repeat(63), '/index/scraps/' + 'A'.repeat(64), '/index/scraps/' + A + '?x=1',
    '/index/scraps/' + 'a'.repeat(65), '/index/follow', '/index/follow/' + A, '/index/follow/' + A + '/', '/index/follow/' + A + '/' + B + '/',
    '/index/follow/' + A + '/' + B.toUpperCase(), '/index/follow/' + A + '/' + B + '?x', '/index/follow/' + A + '/' + B + '/1']
  for (const u of notFound) {
    const r = await mediaRequest(server.port, u)
    t.is(r.status, 404, u + ' -> 404')
    t.is(r.body.toString(), 'não encontrado\n')
  }
  const badCursor = ['/', '/x', '/' + CURSOR + '/', '/' + CURSOR + '?x=1', '/1700000000000.' + B, '/1700000000000.' + B + '.0', '/1700000000000.' + B.toUpperCase() + '.7',
    '/' + '9'.repeat(16) + '.' + B + '.7', '/' + '1'.repeat(17) + '.' + B + '.7', '/1700000000000.' + B + '.' + '9'.repeat(16), '/-1.' + B + '.7', '/' + CURSOR + '/x']
  for (const suffix of badCursor) {
    const r = await mediaRequest(server.port, url + suffix)
    t.is(r.status, 400, suffix + ' -> 400')
    t.is(r.body.toString(), 'pedido inválido\n')
    t.is(r.headers['cache-control'], 'no-store')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    for (const u of [url, url + '/x', '/index/follow/' + A + '/' + B]) {
      const r = await mediaRequest(server.port, u, { method })
      t.is(r.status, 405, method + ' ' + u + ' -> 405')
      t.is(r.headers.allow, 'GET, HEAD')
    }
  }
  t.is(seeder.calls.length, 0)
})

test('startSeedWs /index/scraps and /index/follow: malformed answers are 404, the worst case fits, both spend the index bucket', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number.MAX_SAFE_INTEGER
  const worst = {
    scraps: Array.from({ length: 50 }, (_, i) => ({ author: hex(i), seq: big, followSeq: big })),
    hides: Array.from({ length: 1000 }, (_, i) => big - i),
    wall: big,
    next: '9007199254740991.' + 'f'.repeat(64) + '.' + '9'.repeat(15),
    indexing: true,
    complete: false
  }
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/scraps/' + A
  t.is((await mediaRequest(server.port, url)).status, 404, 'a seeder without the method')
  t.is((await mediaRequest(server.port, '/index/follow/' + A + '/' + B)).status, 404, 'a seeder without the method')
  seeder.indexScraps = async () => worst
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  t.ok(got.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + got.body.byteLength + ' bytes')
  t.alike(JSON.parse(got.body.toString()), worst)
  const row = { author: B, seq: 1, followSeq: null }
  const ok = { scraps: [row], hides: [], wall: null, next: null, indexing: false, complete: true }
  const answers = [
    { ...ok, scraps: [...worst.scraps, row] },
    { ...ok, hides: [...worst.hides, 1] },
    { ...ok, scraps: [row, row] },
    { ...ok, scraps: [{ ...row, seq: 0 }] },
    { ...ok, scraps: [{ ...row, author: B.toUpperCase() }] },
    { ...ok, scraps: [{ ...row, followSeq: 0 }] },
    { ...ok, scraps: [{ ...row, followSeq: '2' }] },
    { ...ok, hides: [1.5] },
    { ...ok, wall: 0 },
    { ...ok, next: 'x' },
    { ...ok, next: 7 },
    { ...ok, scraps: null }
  ]
  for (const answer of answers) {
    seeder.indexScraps = async () => answer
    t.is((await mediaRequest(server.port, url)).status, 404, JSON.stringify(answer).slice(0, 80))
  }
  seeder.indexScraps = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))
  for (const seq of [0, 1.5, '3', undefined]) {
    seeder.indexFollowSeq = async () => ({ seq, indexing: false })
    t.is((await mediaRequest(server.port, '/index/follow/' + A + '/' + B)).status, 404, 'follow seq ' + seq)
  }

  const s2 = await startSeedWs({ port: 0, seeder: scrapsSeeder(), index: { rate: 0, burst: 2 } })
  t.teardown(() => s2.close(), { force: true })
  t.is((await mediaRequest(s2.port, url)).status, 200, 'scraps spends a token')
  t.is((await mediaRequest(s2.port, '/index/follow/' + A + '/' + B)).status, 200, 'follow spends a token')
  const busy = await mediaRequest(s2.port, '/index/member/' + A)
  t.is(busy.status, 503, 'the shared index bucket is empty')
  t.is(busy.headers['retry-after'], '1')
})

// /index/garden/<owner> and /index/garden/<owner>/rua[/<key>]: Varandinha
// pointers, checked against the exact shape; a bad tail is 400.
const GARDEN_E = 'e'.repeat(64)
const gardenOf = () => ({ on: 3, state: 9, helps: [{ author: B, seq: 4, followSeq: 2 }, { author: GARDEN_E, seq: 1, followSeq: 6 }], given: [12, 8], indexing: false, complete: true })
const gardenStreetOf = () => ({ items: [{ key: B, on: 2, state: null }, { key: GARDEN_E, on: 5, state: 7 }], next: GARDEN_E, indexing: true, complete: false })

function gardenSeeder ({ garden = gardenOf, street = gardenStreetOf } = {}) {
  const stub = indexSeeder()
  stub.indexGarden = async (owner) => {
    stub.calls.push(['indexGarden', owner])
    return owner === A ? garden() : null
  }
  stub.indexGardenStreet = async (owner, cursor) => {
    stub.calls.push(['indexGardenStreet', owner, cursor])
    return owner === A ? street() : null
  }
  return stub
}

test('startSeedWs /index/garden: regexes, pointers, the street with a cursor, HEAD, 404, 400 for a bad tail, 421 and 405', async (t) => {
  t.timeout(20000)
  const { INDEX_GARDEN_RE, INDEX_GARDEN_STREET_RE } = require('../lib/seed-ws')
  t.is(INDEX_GARDEN_RE.source, '^\\/index\\/garden\\/([0-9a-f]{64})$')
  t.is(INDEX_GARDEN_STREET_RE.source, '^\\/index\\/garden\\/([0-9a-f]{64})\\/rua(?:\\/([0-9a-f]{64}))?$')
  const seeder = gardenSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/garden/' + A
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), gardenOf())
  t.alike(seeder.calls.at(-1), ['indexGarden', A])
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  t.is((await mediaRequest(server.port, '/index/garden/' + 'f'.repeat(64))).status, 404, 'an unknown owner')

  const street = await mediaRequest(server.port, url + '/rua')
  t.is(street.status, 200)
  jsonHeaders(t, street)
  t.alike(JSON.parse(street.body.toString()), gardenStreetOf())
  t.alike(seeder.calls.at(-1), ['indexGardenStreet', A, null])
  t.is((await mediaRequest(server.port, url + '/rua/' + B)).status, 200)
  t.alike(seeder.calls.at(-1), ['indexGardenStreet', A, B], 'the cursor reaches the seeder as given')
  t.is((await mediaRequest(server.port, '/index/garden/' + 'f'.repeat(64) + '/rua')).status, 404, 'an unknown owner on the street')

  seeder.calls.length = 0
  const notFound = ['/index/garden', '/index/garden/', '/index/garden/' + 'a'.repeat(63), '/index/garden/' + 'A'.repeat(64), '/index/garden/' + 'a'.repeat(65),
    url + '?x=1', '/index/garden/' + A.toUpperCase() + '/rua']
  for (const u of notFound) {
    const r = await mediaRequest(server.port, u)
    t.is(r.status, 404, u + ' -> 404')
    t.is(r.body.toString(), 'não encontrado\n')
  }
  const badTail = ['/', '/x', '/rua/', '/rua?x=1', '/Rua', '/ruas', '/rua/' + B.toUpperCase(), '/rua/' + 'b'.repeat(63), '/rua/' + 'b'.repeat(65),
    '/rua/' + B + '/', '/rua/' + B + '/x', '/rua/' + CURSOR, '/' + B]
  for (const suffix of badTail) {
    const r = await mediaRequest(server.port, url + suffix)
    t.is(r.status, 400, suffix + ' -> 400')
    t.is(r.body.toString(), 'pedido inválido\n')
    t.is(r.headers['cache-control'], 'no-store')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  t.is((await mediaRequest(server.port, url + '/rua', { host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    for (const u of [url, url + '/rua', url + '/rua/' + B, url + '/x']) {
      const r = await mediaRequest(server.port, u, { method })
      t.is(r.status, 405, method + ' ' + u + ' -> 405')
      t.is(r.headers.allow, 'GET, HEAD')
    }
  }
  t.is(seeder.calls.length, 0, 'refused requests never reach the seeder')
})

test('startSeedWs /index/garden: an answer off the exact shape is the generic 404, the worst case fits, both spend the index bucket', async (t) => {
  t.timeout(30000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number.MAX_SAFE_INTEGER
  let garden = null
  let street = null
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/garden/' + A
  t.is((await mediaRequest(server.port, url)).status, 404, 'a seeder without the method')
  t.is((await mediaRequest(server.port, url + '/rua')).status, 404, 'a seeder without the method')
  seeder.indexGarden = async () => garden
  seeder.indexGardenStreet = async () => street

  const worstGarden = { on: big, state: big, helps: Array.from({ length: 24 }, (_, i) => ({ author: hex(i), seq: big - i, followSeq: big })), given: Array.from({ length: 24 }, (_, i) => big - i), indexing: true, complete: false }
  garden = worstGarden
  const wg = await mediaRequest(server.port, url)
  t.is(wg.status, 200)
  t.ok(wg.body.byteLength <= INDEX_MAX_BODY, 'garden worst case is ' + wg.body.byteLength + ' bytes')
  t.alike(JSON.parse(wg.body.toString()), worstGarden)
  garden = { on: null, state: null, helps: [], given: [], indexing: true, complete: false }
  const pending = await mediaRequest(server.port, url)
  t.is(pending.status, 200, 'the pending answer passes')
  t.alike(JSON.parse(pending.body.toString()), garden)

  const worstStreet = { items: Array.from({ length: 20 }, (_, i) => ({ key: hex(i), on: big, state: big })), next: 'f'.repeat(64), indexing: true, complete: false }
  street = worstStreet
  const ws = await mediaRequest(server.port, url + '/rua')
  t.is(ws.status, 200)
  t.ok(ws.body.byteLength <= INDEX_MAX_BODY, 'street worst case is ' + ws.body.byteLength + ' bytes')
  t.alike(JSON.parse(ws.body.toString()), worstStreet)

  const help = { author: B, seq: 4, followSeq: 2 }
  const gardenCases = [
    ['an extra key', { ...gardenOf(), secret: 'x' }],
    ['a missing key', (() => { const o = gardenOf(); delete o.given; return o })()],
    ['an extra help key', { ...gardenOf(), helps: [{ ...help, at: '2026-01-01T00:00:00.000Z' }] }],
    ['a help without followSeq', { ...gardenOf(), helps: [{ author: B, seq: 4 }] }],
    ['a help with a null followSeq', { ...gardenOf(), helps: [{ ...help, followSeq: null }] }],
    ['a help from the owner', { ...gardenOf(), helps: [{ ...help, author: A }] }],
    ['a duplicate help', { ...gardenOf(), helps: [help, { ...help }] }],
    ['a help with seq 0', { ...gardenOf(), helps: [{ ...help, seq: 0 }] }],
    ['a help with a string seq', { ...gardenOf(), helps: [{ ...help, seq: '4' }] }],
    ['a help with an uppercase author', { ...gardenOf(), helps: [{ ...help, author: B.toUpperCase() }] }],
    ['a help that is an array', { ...gardenOf(), helps: [[B, 4, 2]] }],
    ['25 helps', { ...gardenOf(), helps: [...worstGarden.helps, { author: hex(99), seq: 1, followSeq: 1 }] }],
    ['helps not an array', { ...gardenOf(), helps: { 0: help } }],
    ['25 given', { ...gardenOf(), given: [...worstGarden.given, 1] }],
    ['a duplicate given', { ...gardenOf(), given: [8, 8] }],
    ['a given of 0', { ...gardenOf(), given: [0] }],
    ['a fractional given', { ...gardenOf(), given: [1.5] }],
    ['on 0', { ...gardenOf(), on: 0 }],
    ['on true', { ...gardenOf(), on: true }],
    ['a string state', { ...gardenOf(), state: '9' }],
    ['an unsafe state', { ...gardenOf(), state: 2 ** 53 }],
    ['a non-boolean indexing', { ...gardenOf(), indexing: 0 }],
    ['a non-boolean complete', { ...gardenOf(), complete: 'true' }]
  ]
  for (const [label, value] of gardenCases) {
    garden = value
    const r = await mediaRequest(server.port, url)
    t.is(r.status, 404, 'garden: ' + label + ' -> 404')
    t.is(r.body.toString(), 'não encontrado\n')
  }
  const item = { key: B, on: 2, state: null }
  const streetCases = [
    ['an extra key', { ...gardenStreetOf(), secret: 'x' }],
    ['a rows key', (() => { const o = gardenStreetOf(); o.rows = o.items; delete o.items; return o })()],
    ['an extra item key', { ...gardenStreetOf(), items: [{ ...item, name: 'segredo' }] }],
    ['an item without state', { ...gardenStreetOf(), items: [{ key: B, on: 2 }] }],
    ['an item with a null on', { ...gardenStreetOf(), items: [{ ...item, on: null }] }],
    ['an item with state 0', { ...gardenStreetOf(), items: [{ ...item, state: 0 }] }],
    ['a duplicate key', { ...gardenStreetOf(), items: [item, { ...item, on: 3 }] }],
    ['an uppercase key', { ...gardenStreetOf(), items: [{ ...item, key: B.toUpperCase() }] }],
    ['21 items', { ...gardenStreetOf(), items: [...worstStreet.items, { key: hex(99), on: 1, state: null }] }],
    ['items not an array', { ...gardenStreetOf(), items: null }],
    ['a malformed next', { ...gardenStreetOf(), next: CURSOR }],
    ['a numeric next', { ...gardenStreetOf(), next: 7 }],
    ['a non-boolean complete', { ...gardenStreetOf(), complete: 1 }]
  ]
  for (const [label, value] of streetCases) {
    street = value
    const r = await mediaRequest(server.port, url + '/rua')
    t.is(r.status, 404, 'street: ' + label + ' -> 404')
    t.is(r.body.toString(), 'não encontrado\n')
  }
  seeder.indexGarden = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))

  const s2 = await startSeedWs({ port: 0, seeder: gardenSeeder(), index: { rate: 0, burst: 2 } })
  t.teardown(() => s2.close(), { force: true })
  t.is((await mediaRequest(s2.port, url)).status, 200, 'garden spends a token')
  t.is((await mediaRequest(s2.port, url + '/rua')).status, 200, 'the street spends a token')
  const busy = await mediaRequest(s2.port, '/index/member/' + A)
  t.is(busy.status, 503, 'the shared index bucket is empty')
  t.is(busy.headers['retry-after'], '1')
})

// /index/garden/<owner>/mimos: the Barraquinha and Enfeites pointers, a
// route of its own so the closed /index/garden body never grows a key.
const mimosOf = () => ({ decor: 7, pending: [{ author: B, seq: 4, followSeq: 2 }, { author: GARDEN_E, seq: 1, followSeq: 6 }], shelf: [{ seq: 11, from: B, gseq: 3 }, { seq: 10, from: GARDEN_E, gseq: 2 }], indexing: false, complete: true })

function mimosSeeder ({ mimos = mimosOf } = {}) {
  const stub = gardenSeeder()
  stub.indexGardenStall = async (owner) => {
    stub.calls.push(['indexGardenStall', owner])
    return owner === A ? mimos() : null
  }
  return stub
}

test('startSeedWs /index/garden/<owner>/mimos: regex, exact body, HEAD, 404, 400 for a bad tail, 421 and 405', async (t) => {
  t.timeout(20000)
  const { INDEX_GARDEN_MIMOS_RE } = require('../lib/seed-ws')
  t.is(INDEX_GARDEN_MIMOS_RE.source, '^\\/index\\/garden\\/([0-9a-f]{64})\\/mimos$')
  const seeder = mimosSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/garden/' + A + '/mimos'
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.is(got.body.toString(), JSON.stringify(mimosOf()) + '\n', 'the exact body, key order included')
  t.alike(seeder.calls.at(-1), ['indexGardenStall', A])
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  const unknown = await mediaRequest(server.port, '/index/garden/' + 'f'.repeat(64) + '/mimos')
  t.is(unknown.status, 404, 'an unserved or held owner (the seeder answers null)')
  t.is(unknown.body.toString(), 'não encontrado\n')
  t.alike(JSON.parse((await mediaRequest(server.port, '/index/garden/' + A)).body.toString()), gardenOf(), 'the balcony route is unchanged')
  t.alike(seeder.calls.at(-1), ['indexGarden', A])

  seeder.calls.length = 0
  t.is((await mediaRequest(server.port, '/index/garden/' + A.toUpperCase() + '/mimos')).status, 404, 'an uppercase owner')
  for (const suffix of ['/mimos/', '/mimos/x', '/mimos/' + B, '/Mimos', '/mimo', '/mimoss', '/mimos?x=1', '/mimos/rua', '/rua/mimos', '/feira', '/barraca']) {
    const r = await mediaRequest(server.port, '/index/garden/' + A + suffix)
    t.is(r.status, 400, suffix + ' -> 400')
    t.is(r.body.toString(), 'pedido inválido\n')
    t.is(r.headers['cache-control'], 'no-store')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    for (const u of [url, url + '/x']) {
      const r = await mediaRequest(server.port, u, { method })
      t.is(r.status, 405, method + ' ' + u + ' -> 405')
      t.is(r.headers.allow, 'GET, HEAD')
    }
  }
  t.is(seeder.calls.length, 0, 'refused requests never reach the seeder')
})

test('startSeedWs /index/garden/<owner>/mimos: an answer off the exact shape is the generic 404, the worst case fits, it spends the index bucket', async (t) => {
  t.timeout(30000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number.MAX_SAFE_INTEGER
  let mimos = null
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/garden/' + A + '/mimos'
  t.is((await mediaRequest(server.port, url)).status, 404, 'a seeder without the method')
  seeder.indexGardenStall = async () => mimos

  const worst = { decor: big, pending: Array.from({ length: 12 }, (_, i) => ({ author: hex(i), seq: big - i, followSeq: big })), shelf: Array.from({ length: 8 }, (_, i) => ({ seq: big - i, from: hex(i), gseq: big })), indexing: true, complete: false }
  mimos = worst
  const w = await mediaRequest(server.port, url)
  t.is(w.status, 200)
  t.ok(w.body.byteLength <= INDEX_MAX_BODY, 'mimos worst case is ' + w.body.byteLength + ' bytes')
  t.alike(JSON.parse(w.body.toString()), worst)
  mimos = { decor: null, pending: [], shelf: [], indexing: true, complete: false }
  const pending = await mediaRequest(server.port, url)
  t.is(pending.status, 200, 'the fail-closed pending answer passes')
  t.is(pending.body.toString(), JSON.stringify(mimos) + '\n')

  const gift = { author: B, seq: 4, followSeq: 2 }
  const take = { seq: 11, from: B, gseq: 3 }
  const cases = [
    ['an extra key', { ...mimosOf(), gave: [] }],
    ['a missing key', (() => { const o = mimosOf(); delete o.shelf; return o })()],
    ['decor 0', { ...mimosOf(), decor: 0 }],
    ['a string decor', { ...mimosOf(), decor: '7' }],
    ['an unsafe decor', { ...mimosOf(), decor: 2 ** 53 }],
    ['an extra pending key', { ...mimosOf(), pending: [{ ...gift, pot: 1 }] }],
    ['a pending row without followSeq', { ...mimosOf(), pending: [{ author: B, seq: 4 }] }],
    ['a pending row with a null followSeq', { ...mimosOf(), pending: [{ ...gift, followSeq: null }] }],
    ['a pending row from the owner', { ...mimosOf(), pending: [{ ...gift, author: A }] }],
    ['a duplicate pending row', { ...mimosOf(), pending: [gift, { ...gift, followSeq: 9 }] }],
    ['a pending row with seq 0', { ...mimosOf(), pending: [{ ...gift, seq: 0 }] }],
    ['a pending row with an uppercase author', { ...mimosOf(), pending: [{ ...gift, author: B.toUpperCase() }] }],
    ['a pending row that is an array', { ...mimosOf(), pending: [[B, 4, 2]] }],
    ['13 pending rows', { ...mimosOf(), pending: [...worst.pending, { author: hex(99), seq: 1, followSeq: 1 }] }],
    ['pending not an array', { ...mimosOf(), pending: { 0: gift } }],
    ['an extra shelf key', { ...mimosOf(), shelf: [{ ...take, plant: 'x' }] }],
    ['a shelf row without gseq', { ...mimosOf(), shelf: [{ seq: 11, from: B }] }],
    ['a shelf row from the owner', { ...mimosOf(), shelf: [{ ...take, from: A }] }],
    ['a duplicate shelf seq', { ...mimosOf(), shelf: [take, { ...take, from: GARDEN_E }] }],
    ['a shelf row with gseq 0', { ...mimosOf(), shelf: [{ ...take, gseq: 0 }] }],
    ['a shelf row with a fractional seq', { ...mimosOf(), shelf: [{ ...take, seq: 1.5 }] }],
    ['9 shelf rows', { ...mimosOf(), shelf: [...worst.shelf, { seq: 1, from: hex(99), gseq: 1 }] }],
    ['shelf not an array', { ...mimosOf(), shelf: null }],
    ['a non-boolean indexing', { ...mimosOf(), indexing: 0 }],
    ['a non-boolean complete', { ...mimosOf(), complete: 'true' }],
    ['null', null]
  ]
  for (const [label, value] of cases) {
    mimos = value
    const r = await mediaRequest(server.port, url)
    t.is(r.status, 404, 'mimos: ' + label + ' -> 404')
    t.is(r.body.toString(), 'não encontrado\n')
  }
  seeder.indexGardenStall = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))

  const s2 = await startSeedWs({ port: 0, seeder: mimosSeeder(), index: { rate: 0, burst: 2 } })
  t.teardown(() => s2.close(), { force: true })
  t.is((await mediaRequest(s2.port, url)).status, 200, 'mimos spends a token')
  t.is((await mediaRequest(s2.port, '/index/garden/' + A)).status, 200, 'the balcony spends a token')
  const busy = await mediaRequest(s2.port, url)
  t.is(busy.status, 503, 'the shared index bucket is empty')
  t.is(busy.headers['retry-after'], '1')
})

// /index/profile/<author>: the perfil rico pointers, rebuilt key by key.
test('startSeedWs /index/profile: regex, pointers only, HEAD, 404, 421, 405 and the index bucket', async (t) => {
  t.timeout(20000)
  const { INDEX_PROFILE_RE } = require('../lib/seed-ws')
  t.is(INDEX_PROFILE_RE.source, '^\\/index\\/profile\\/([0-9a-f]{64})$')
  const seeder = indexSeeder()
  seeder.indexProfile = async (author) => {
    seeder.calls.push(['indexProfile', author])
    if (author !== A) return null
    return { about: 3, mood: null, indexing: false, text: 'segredo', extra: 'x' }
  }
  const server = await startSeedWs({ port: 0, seeder, index: { rate: 0, burst: 4 } })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/profile/' + A
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), { about: 3, mood: null, fans: null, top: null, visits: null, garden: null, indexing: false, complete: false }, 'only the known keys leave')
  t.alike(seeder.calls.at(-1), ['indexProfile', A])
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.body.byteLength, 0)
  t.is((await mediaRequest(server.port, '/index/profile/' + 'f'.repeat(64))).status, 404, 'an unknown author')
  seeder.calls.length = 0
  for (const u of ['/index/profile', '/index/profile/', '/index/profile/' + 'a'.repeat(63), '/index/profile/' + 'A'.repeat(64), url + '/', url + '/1', url + '?x=1']) {
    const r = await mediaRequest(server.port, u)
    t.is(r.status, 404, u + ' -> 404')
  }
  t.is(seeder.calls.length, 0, 'malformed paths never reach the seeder')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await mediaRequest(server.port, url, { method })
    t.is(r.status, 405, method + ' -> 405')
    t.is(r.headers.allow, 'GET, HEAD')
  }
})

test('startSeedWs /index/profile: a malformed answer, a throw or a missing method are 404; it spends the index bucket', async (t) => {
  t.timeout(20000)
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/profile/' + A
  t.is((await mediaRequest(server.port, url)).status, 404, 'a seeder without the method')
  const big = Number.MAX_SAFE_INTEGER
  seeder.indexProfile = async () => ({ about: big, mood: big, indexing: true })
  const worst = await mediaRequest(server.port, url)
  t.is(worst.status, 200)
  t.alike(JSON.parse(worst.body.toString()), { about: big, mood: big, fans: null, top: null, visits: null, garden: null, indexing: true, complete: false })
  for (const answer of [{ about: 0, mood: null, indexing: false }, { about: null, mood: 1.5, indexing: false }, { about: '3', mood: null, indexing: false },
    { about: undefined, mood: null, indexing: false }, { about: -1, mood: null, indexing: false }]) {
    seeder.indexProfile = async () => answer
    t.is((await mediaRequest(server.port, url)).status, 404, JSON.stringify(answer))
  }
  seeder.indexProfile = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))

  const s2 = await startSeedWs({ port: 0, seeder: Object.assign(indexSeeder(), { indexProfile: async () => ({ about: null, mood: null, indexing: false }) }), index: { rate: 0, burst: 1 } })
  t.teardown(() => s2.close(), { force: true })
  t.is((await mediaRequest(s2.port, url)).status, 200, 'profile spends a token')
  const busy = await mediaRequest(s2.port, '/index/member/' + A)
  t.is(busy.status, 503, 'the shared index bucket is empty')
})

// Fas e Melhores amigos: the profile's fans and top pointers, rebuilt key by
// key, and /index/fans/<author>[/<atMs>.<key>].
test('startSeedWs /index/profile: fans and top are rebuilt key by key; a malformed one is 404; the worst case fits', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number.MAX_SAFE_INTEGER
  const seeder = indexSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/profile/' + A
  seeder.indexProfile = async () => ({ about: 1, mood: null, fans: { count: 2, indexing: true, extra: 'x' }, top: { seq: 4, back: { [B]: 7, [hex(3)]: null }, keys: ['segredo'] }, visits: 6, garden: 5, indexing: false, complete: true })
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body.toString()), { about: 1, mood: null, fans: { count: 2, indexing: true }, top: { seq: 4, back: { [B]: 7, [hex(3)]: null } }, visits: 6, garden: 5, indexing: false, complete: true }, 'only the known keys leave')
  const back = {}
  for (let i = 0; i < 8; i++) back[hex(i)] = big
  const worst = { about: big, mood: big, fans: { count: big, indexing: true }, top: { seq: big, back }, visits: big, garden: big, indexing: true, complete: false }
  seeder.indexProfile = async () => worst
  const w = await mediaRequest(server.port, url)
  t.is(w.status, 200)
  t.ok(w.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + w.body.byteLength + ' bytes')
  t.alike(JSON.parse(w.body.toString()), worst)
  const nine = { ...back, [hex(8)]: 1 }
  for (const bad of [
    { fans: { count: -1, indexing: false } }, { fans: { count: 1.5, indexing: false } }, { fans: { count: '2', indexing: false } }, { fans: 3 },
    { top: { seq: 0, back: {} } }, { top: { seq: 1 } }, { top: { seq: 1, back: null } }, { top: { seq: 1, back: { x: 1 } } },
    { visits: 0 }, { visits: 1.5 }, { visits: '3' }, { visits: -1 },
    { garden: 0 }, { garden: 1.5 }, { garden: '3' }, { garden: -1 }, { garden: true },
    { top: { seq: 1, back: { [B]: 0 } } }, { top: { seq: 1, back: { [B]: '3' } } }, { top: { seq: 1, back: { [B.toUpperCase()]: 1 } } }, { top: { seq: 1, back: nine } }, { top: 'x' }
  ]) {
    seeder.indexProfile = async () => ({ about: null, mood: null, indexing: false, complete: true, ...bad })
    t.is((await mediaRequest(server.port, url)).status, 404, JSON.stringify(bad).slice(0, 60))
  }
})

function fansSeeder () {
  const stub = indexSeeder()
  stub.indexFans = async (author, cursor) => {
    stub.calls.push(['indexFans', author, cursor])
    return author === A ? fansOf() : null
  }
  return stub
}

function fansOf () {
  return { author: A, items: [{ key: B, seq: 3, at: '2026-03-01T12:00:00.000Z' }], next: null, total: 1, authors: { [B]: { profileSeq: 1, usernameSeq: null } }, indexing: false, complete: true }
}

test('startSeedWs /index/fans: regex, parsed arguments, HEAD, malformed paths, 421, 405 and the index bucket', async (t) => {
  t.timeout(20000)
  const { INDEX_FANS_RE } = require('../lib/seed-ws')
  t.is(INDEX_FANS_RE.source, '^\\/index\\/fans\\/([0-9a-f]{64})(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}))?$')
  const seeder = fansSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/fans/' + A
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), fansOf())
  t.alike(seeder.calls.at(-1), ['indexFans', A, null], 'no cursor -> null')
  const cursor = '1700000000000.' + B
  t.is((await mediaRequest(server.port, url + '/' + cursor)).status, 200)
  t.alike(seeder.calls.at(-1), ['indexFans', A, cursor], 'the cursor is passed as the raw string')
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  t.is((await mediaRequest(server.port, '/index/fans/' + 'f'.repeat(64))).status, 404, 'an unknown author')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  t.is((await mediaRequest(server.port, url, { method: 'POST' })).status, 405)
  const s1 = await startSeedWs({ port: 0, seeder: fansSeeder(), index: { rate: 0, burst: 1 } })
  t.teardown(() => s1.close(), { force: true })
  t.is((await mediaRequest(s1.port, url)).status, 200, 'fans spends a token')
  t.is((await mediaRequest(s1.port, '/index/member/' + A)).status, 503, 'the shared index bucket is empty')

  const quiet = fansSeeder()
  const s2 = await startSeedWs({ port: 0, seeder: quiet })
  t.teardown(() => s2.close(), { force: true })
  for (const u of ['/index/fans', '/index/fans/', '/index/fans/' + A.toUpperCase(), '/index/fans/' + A.slice(1), url + '/', url + '?x=1',
    url + '/' + '9'.repeat(17) + '.' + B, url + '/1700000000000' + B, url + '/1700000000000.' + B.toUpperCase(), url + '/1700000000000.' + B + '.7', url + '/.' + B]) {
    t.is((await mediaRequest(s2.port, u)).status, 404, u.slice(11, 60) + ' -> 404')
  }
  t.is(quiet.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/fans: rows are rebuilt field by field, a malformed answer is 404, the worst case fits', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number('9'.repeat(15))
  const seeder = fansSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/fans/' + A
  seeder.indexFans = async () => ({ ...fansOf(), kind: 'x', items: [{ key: B, seq: 3, at: '2026-03-01T12:00:00.000Z', text: 'segredo' }], authors: { [B]: { profileSeq: 1, usernameSeq: null, name: 'segredo' } } })
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body.toString()), fansOf(), 'only the known fields leave')
  const items = []
  const authors = {}
  for (let i = 0; i < 20; i++) {
    items.push({ key: hex(i + 1), seq: big, at: '+275760-09-13T00:00:00.000Z' })
    authors[hex(i + 1)] = { profileSeq: big, usernameSeq: big }
  }
  const worst = { author: A, items, next: { atMs: big, key: hex(20) }, total: big, authors, indexing: true, complete: false }
  seeder.indexFans = async () => worst
  const w = await mediaRequest(server.port, url)
  t.is(w.status, 200)
  t.ok(w.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + w.body.byteLength + ' bytes')
  t.alike(JSON.parse(w.body.toString()), worst)
  const row = fansOf().items[0]
  for (const bad of [
    { items: [{ ...row, key: A }] }, { items: [row, row] }, { items: [{ ...row, seq: 0 }] }, { items: [{ ...row, at: 1700000000000 }] },
    { items: [...items, { ...row, key: hex(99) }] }, { total: 0 }, { authors: {} }, { authors: { [B]: { profileSeq: 0, usernameSeq: null } } },
    { next: '1.' + B }, { next: { atMs: -1, key: B } }, { author: 'x' }, { items: 'x' }
  ]) {
    seeder.indexFans = async () => ({ ...fansOf(), ...bad })
    t.is((await mediaRequest(server.port, url)).status, 404, JSON.stringify(bad).slice(0, 60))
  }
  seeder.indexFans = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))
})

// Enquetes: /index/poll/<author>/<seq> and
// /index/poll/<author>/<seq>/<pick>[/<atMs>.<key>].
function pollSeeder () {
  const stub = indexSeeder()
  stub.indexPoll = async (author, seq) => {
    stub.calls.push(['indexPoll', author, seq])
    return author === A ? { totals: [2, 0, 1], indexing: false, complete: true } : null
  }
  stub.indexPollVoters = async (author, seq, pick, cursor) => {
    stub.calls.push(['indexPollVoters', author, seq, pick, cursor])
    return author === A ? votersOf() : null
  }
  return stub
}

function votersOf () {
  return { items: [{ key: B, seq: 3, at: '2026-03-01T12:00:00.000Z' }], next: null, total: 1, authors: { [B]: { profileSeq: 1, usernameSeq: null } }, indexing: false, complete: true }
}

test('startSeedWs /index/poll: regexes, parsed arguments, HEAD, malformed paths, 421, 405 and the index bucket', async (t) => {
  t.timeout(20000)
  const { INDEX_POLL_RE, INDEX_POLL_VOTERS_RE } = require('../lib/seed-ws')
  t.is(INDEX_POLL_RE.source, '^\\/index\\/poll\\/([0-9a-f]{64})\\/([1-9][0-9]{0,14})$')
  t.is(INDEX_POLL_VOTERS_RE.source, '^\\/index\\/poll\\/([0-9a-f]{64})\\/([1-9][0-9]{0,14})\\/([0-3])(?:\\/([0-9]{1,16}\\.[0-9a-f]{64}))?$')
  const seeder = pollSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/poll/' + A + '/7'
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), { totals: [2, 0, 1], indexing: false, complete: true })
  t.alike(seeder.calls.at(-1), ['indexPoll', A, 7], 'the seq is a number')
  const rows = await mediaRequest(server.port, url + '/1')
  t.is(rows.status, 200)
  t.alike(JSON.parse(rows.body.toString()), votersOf())
  t.alike(seeder.calls.at(-1), ['indexPollVoters', A, 7, 1, null], 'no cursor -> null, the pick is a number')
  const cursor = '1700000000000.' + B
  t.is((await mediaRequest(server.port, url + '/3/' + cursor)).status, 200)
  t.alike(seeder.calls.at(-1), ['indexPollVoters', A, 7, 3, cursor], 'the cursor is passed as the raw string')
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  t.is((await mediaRequest(server.port, '/index/poll/' + 'f'.repeat(64) + '/7')).status, 404, 'an unknown author')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  t.is((await mediaRequest(server.port, url, { method: 'POST' })).status, 405)
  const s1 = await startSeedWs({ port: 0, seeder: pollSeeder(), index: { rate: 0, burst: 1 } })
  t.teardown(() => s1.close(), { force: true })
  t.is((await mediaRequest(s1.port, url)).status, 200, 'poll spends a token')
  t.is((await mediaRequest(s1.port, '/index/member/' + A)).status, 503, 'the shared index bucket is empty')

  const quiet = pollSeeder()
  const s2 = await startSeedWs({ port: 0, seeder: quiet })
  t.teardown(() => s2.close(), { force: true })
  for (const u of ['/index/poll', '/index/poll/', '/index/poll/' + A, '/index/poll/' + A + '/', '/index/poll/' + A.toUpperCase() + '/7', '/index/poll/' + A.slice(1) + '/7',
    url + '/', url + '?x=1', '/index/poll/' + A + '/0', '/index/poll/' + A + '/07', '/index/poll/' + A + '/1.5', '/index/poll/' + A + '/' + '9'.repeat(16),
    url + '/4', url + '/-1', url + '/01', url + '/10', url + '/x', url + '/1/', url + '/1/x', url + '/1/' + '9'.repeat(17) + '.' + B, url + '/1/1700000000000' + B,
    url + '/1/1700000000000.' + B.toUpperCase(), url + '/1/1700000000000.' + B + '.7', url + '/1/.' + B, url + '/1/' + cursor + '/', url + '/1/' + cursor + '?x=1']) {
    t.is((await mediaRequest(s2.port, u)).status, 404, u.slice(11, 70) + ' -> 404')
  }
  t.is(quiet.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/poll: totals and rows are rebuilt field by field, a malformed answer is 404, the worst case fits', async (t) => {
  t.timeout(20000)
  const hex = (i) => i.toString(16).padStart(64, '0')
  const big = Number('9'.repeat(15))
  const seeder = pollSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/poll/' + A + '/7'
  seeder.indexPoll = async () => ({ totals: [1, 2], indexing: 'yes', complete: 1, extra: 'segredo', voters: [B] })
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body.toString()), { totals: [1, 2], indexing: false, complete: false }, 'only the known fields leave')
  seeder.indexPoll = async () => ({ totals: [], indexing: true, complete: false })
  t.alike(JSON.parse((await mediaRequest(server.port, url)).body.toString()), { totals: [], indexing: true, complete: false }, 'no totals while the author is pending')
  seeder.indexPoll = async () => ({ totals: [big, big, big, big], indexing: true, complete: false })
  const worstTotals = await mediaRequest(server.port, url)
  t.is(worstTotals.status, 200)
  t.ok(worstTotals.body.byteLength <= INDEX_MAX_BODY)
  for (const totals of [[1, 2, 3, 4, 5], [-1], [1.5], ['1'], [null], 'x', null, { 0: 1 }, [Number.MAX_SAFE_INTEGER + 1]]) {
    seeder.indexPoll = async () => ({ totals, indexing: false, complete: true })
    t.is((await mediaRequest(server.port, url)).status, 404, 'totals ' + JSON.stringify(totals))
  }

  const rowsUrl = url + '/2'
  seeder.indexPollVoters = async () => ({ ...votersOf(), author: A, kind: 'x', items: [{ key: B, seq: 3, at: '2026-03-01T12:00:00.000Z', text: 'segredo' }], authors: { [B]: { profileSeq: 1, usernameSeq: null, name: 'segredo' } } })
  const rows = await mediaRequest(server.port, rowsUrl)
  t.is(rows.status, 200)
  t.alike(JSON.parse(rows.body.toString()), votersOf(), 'only the known fields leave')
  const items = []
  const authors = {}
  for (let i = 0; i < 20; i++) {
    items.push({ key: hex(i + 1), seq: big, at: '+275760-09-13T00:00:00.000Z' })
    authors[hex(i + 1)] = { profileSeq: big, usernameSeq: big }
  }
  const worst = { items, next: { atMs: big, key: hex(20) }, total: big, authors, indexing: true, complete: false }
  seeder.indexPollVoters = async () => worst
  const w = await mediaRequest(server.port, rowsUrl)
  t.is(w.status, 200)
  t.ok(w.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + w.body.byteLength + ' bytes')
  t.alike(JSON.parse(w.body.toString()), worst)
  const row = votersOf().items[0]
  for (const bad of [
    { items: [row, row] }, { items: [{ ...row, seq: 0 }] }, { items: [{ ...row, at: 1700000000000 }] }, { items: [{ ...row, key: 'x' }] },
    { items: [...items, { ...row, key: hex(99) }] }, { total: 0 }, { authors: {} }, { authors: { [B]: { profileSeq: 0, usernameSeq: null } } },
    { next: '1.' + B }, { next: { atMs: -1, key: B } }, { items: 'x' }
  ]) {
    seeder.indexPollVoters = async () => ({ ...votersOf(), ...bad })
    t.is((await mediaRequest(server.port, rowsUrl)).status, 404, JSON.stringify(bad).slice(0, 60))
  }
  seeder.indexPoll = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))
})

// Eventos: /index/events/<author>[/<before>].
function eventsSeeder () {
  const stub = indexSeeder()
  stub.indexEvents = async (author, before) => {
    stub.calls.push(['indexEvents', author, before])
    return author === A ? { posts: [9, 4, 2], next: null, total: 3, indexing: false, complete: true } : null
  }
  return stub
}

test('startSeedWs /index/events: regex, parsed arguments, HEAD, malformed paths, 421, 405 and the index bucket', async (t) => {
  t.timeout(20000)
  const { INDEX_EVENTS_RE } = require('../lib/seed-ws')
  t.is(INDEX_EVENTS_RE.source, '^\\/index\\/events\\/([0-9a-f]{64})(?:\\/([1-9][0-9]{0,14}))?$')
  const seeder = eventsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/events/' + A
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  jsonHeaders(t, got)
  t.alike(JSON.parse(got.body.toString()), { posts: [9, 4, 2], next: null, total: 3, indexing: false, complete: true })
  t.alike(seeder.calls.at(-1), ['indexEvents', A, null], 'no cursor -> null')
  t.is((await mediaRequest(server.port, url + '/9')).status, 200)
  t.alike(seeder.calls.at(-1), ['indexEvents', A, 9], 'the cursor is a number')
  const head = await mediaRequest(server.port, url, { method: 'HEAD' })
  t.is(head.status, 200)
  t.is(head.headers['content-length'], got.headers['content-length'])
  t.is(head.body.byteLength, 0)
  t.is((await mediaRequest(server.port, '/index/events/' + 'f'.repeat(64))).status, 404, 'an unknown author')
  t.is((await mediaRequest(server.port, url, { host: 'evil.example:' + server.port })).status, 421)
  t.is((await mediaRequest(server.port, url, { method: 'POST' })).status, 405)
  const s1 = await startSeedWs({ port: 0, seeder: eventsSeeder(), index: { rate: 0, burst: 1 } })
  t.teardown(() => s1.close(), { force: true })
  t.is((await mediaRequest(s1.port, url)).status, 200, 'events spends a token')
  t.is((await mediaRequest(s1.port, url)).status, 503, 'the shared index bucket is empty')

  const quiet = eventsSeeder()
  const s2 = await startSeedWs({ port: 0, seeder: quiet })
  t.teardown(() => s2.close(), { force: true })
  for (const u of ['/index/events', '/index/events/', '/index/events/' + A.toUpperCase(), '/index/events/' + A.slice(1), url + '/', url + '?x=1',
    url + '/0', url + '/07', url + '/1.5', url + '/-1', url + '/x', url + '/' + '9'.repeat(16), url + '/9/', url + '/9/1', url + '/9?x=1']) {
    t.is((await mediaRequest(s2.port, u)).status, 404, u.slice(13, 70) + ' -> 404')
  }
  t.is(quiet.calls.length, 0, 'malformed paths never reach the seeder')
})

test('startSeedWs /index/events: pointers are rebuilt field by field, a malformed answer is 404, the worst case fits', async (t) => {
  t.timeout(20000)
  const big = Number('9'.repeat(15))
  const seeder = eventsSeeder()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })
  const url = '/index/events/' + A
  seeder.indexEvents = async () => ({ posts: [5, 3], next: 3, total: 9, indexing: 'yes', complete: 1, title: 'segredo', items: [{ title: 'segredo' }] })
  const got = await mediaRequest(server.port, url)
  t.is(got.status, 200)
  t.alike(JSON.parse(got.body.toString()), { posts: [5, 3], next: 3, total: 9, indexing: false, complete: false }, 'only the known fields leave')
  seeder.indexEvents = async () => ({ posts: [], next: null, total: 0, indexing: true, complete: false })
  t.is((await mediaRequest(server.port, url)).status, 200, 'an empty page while the author is pending')
  const posts = Array.from({ length: 30 }, (_, i) => big - i)
  const worst = { posts, next: posts[29], total: big, indexing: true, complete: false }
  seeder.indexEvents = async () => worst
  const w = await mediaRequest(server.port, url)
  t.is(w.status, 200)
  t.ok(w.body.byteLength <= INDEX_MAX_BODY, 'worst case is ' + w.body.byteLength + ' bytes')
  t.alike(JSON.parse(w.body.toString()), worst)
  for (const bad of [
    { posts: [...posts, 1], next: null }, { posts: [3, 5] }, { posts: [3, 3] }, { posts: [0] }, { posts: [1.5] }, { posts: ['3'] }, { posts: [null] },
    { posts: 'x' }, { posts: null }, { total: 1, posts: [5, 3] }, { total: -1 }, { total: 1.5 }, { next: 5, posts: [5, 3] }, { next: 3, posts: [] },
    { next: '3', posts: [5, 3] }, { next: 0, posts: [5, 3] }
  ]) {
    seeder.indexEvents = async () => ({ posts: [5, 3], next: null, total: 9, indexing: false, complete: true, ...bad })
    t.is((await mediaRequest(server.port, url)).status, 404, JSON.stringify(bad).slice(0, 60))
  }
  seeder.indexEvents = async () => { throw new Error('segredo') }
  const thrown = await mediaRequest(server.port, url)
  t.is(thrown.status, 404)
  t.absent(thrown.body.toString().includes('segredo'))
})

test('startSeedWs /index/members: batch of authors in order, duplicates collapse, one token and slot, body cap', async (t) => {
  t.timeout(30000)
  const hexOf = (i) => i.toString(16).padStart(64, '0')
  const authors = Array.from({ length: 17 }, (_, i) => hexOf(i + 1))
  const make = (big = 0) => {
    const stub = stubSeeder('ok')
    stub.calls = []
    stub.indexMember = async (author, before) => {
      stub.calls.push(['indexMember', author, before])
      if (author === authors[3]) return null
      return { length: 9, profileSeq: 1, usernameSeq: null, posts: [8, 5, 2], postsTotal: 3, indexing: false, complete: true, pad: 'x'.repeat(big) }
    }
    return stub
  }

  const seeder = make()
  const server = await startSeedWs({ port: 0, seeder })
  t.teardown(() => server.close(), { force: true })

  const ok = await mediaRequest(server.port, '/index/members/' + authors.slice(0, 16).join(','))
  t.is(ok.status, 200)
  jsonHeaders(t, ok)
  const body = JSON.parse(ok.body.toString())
  t.is(body.members.length, 16, '16 authors answer in order')
  t.is(body.members[3], null, 'a non-visible author is null')
  t.is(body.members[0].length, 9)
  t.alike(seeder.calls.map((c) => c[1]), authors.slice(0, 16))
  t.ok(seeder.calls.every((c) => c[2] === null), 'first page only')

  t.is((await mediaRequest(server.port, '/index/members/' + authors.join(','))).status, 400, '17 distinct authors are refused')
  t.is((await mediaRequest(server.port, '/index/members/' + authors[0] + ',')).status, 404, 'trailing comma')
  t.is((await mediaRequest(server.port, '/index/members/' + 'a'.repeat(63))).status, 404, 'malformed author')

  seeder.calls.length = 0
  const dup = await mediaRequest(server.port, '/index/members/' + [authors[0], authors[1], authors[0]].join(','))
  t.is(dup.status, 200, 'duplicates collapse, never a 400')
  t.is(JSON.parse(dup.body.toString()).members.length, 3, 'answered at every position')
  t.alike(seeder.calls.map((c) => c[1]), [authors[0], authors[1]], 'seeder asked once per distinct author')

  // One index token per request, not per author.
  const s2 = await startSeedWs({ port: 0, seeder: make(), index: { rate: 0.001, burst: 2 } })
  t.teardown(() => s2.close(), { force: true })
  const url = '/index/members/' + authors.slice(0, 10).join(',')
  t.is((await mediaRequest(s2.port, url)).status, 200)
  t.is((await mediaRequest(s2.port, url)).status, 200)
  t.is((await mediaRequest(s2.port, url)).status, 503, 'two requests drained the two tokens, whatever their author count')

  // The body cap shortens the list and never cuts an entry.
  const s3 = await startSeedWs({ port: 0, seeder: make(20000), index: {} })
  t.teardown(() => s3.close(), { force: true })
  const big = await mediaRequest(s3.port, '/index/members/' + authors.slice(0, 10).join(','))
  t.is(big.status, 200)
  t.ok(big.body.byteLength <= 65536, 'within INDEX_MAX_BODY')
  const bigBody = JSON.parse(big.body.toString())
  t.ok(bigBody.members.length >= 1 && bigBody.members.length < 10, 'the list is shortened')
  t.ok(bigBody.members.every((m) => m === null || m.pad.length === 20000), 'no entry is truncated')
  t.alike(bigBody.members.map((m) => m === null), authors.slice(0, bigBody.members.length).map((a) => a === authors[3]), 'leading authors in order')
})

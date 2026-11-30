'use strict'

// apps/cli/lib/commands/mod.js and apps/cli/lib/mod-publish.js: the
// moderation key on the operator's machine, the signed blocklist chain it
// builds (and the hidden-posts list, #225), and publishing to the
// association's seeder (a certified stand-in on the loopback hyperdht
// testnet), never to an echoing or foreign peer. `mod publish --file` sends
// the association-signed list of revoked seeders (#68) on channel 3.

const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const Corestore = require('corestore')
const assoc = require('@varanda/core/lib/assoc')
const { verifySnapshot, acceptSnapshot, verifyHiddenList, acceptHiddenList, createBlocklistState, compareSnapshots } = require('@varanda/core/lib/blocklist')
const { attachBlocklist, PROTOCOL_HIDDEN, PROTOCOL_REVOKED_SEEDERS } = require('@varanda/core/lib/blocklist-net')
const { createRevokedSeeders, createRevokedSeedersState, compareRevokedSeeders } = require('@varanda/core/lib/seeder-revocations')
const { loadAssociationKeyPair, createSeederCert } = require('@varanda/core/lib/cert')
const { createSwarm, topicFor, attachAdmission, joinAndFlush, generateNoiseKeyPair } = require('@varanda/core/lib/net')
const { testnet, tmpDir, localSwarmOptions, bootstrapFlags } = require('./helpers/net')

const BIN = path.join(__dirname, '..', 'bin', 'varanda.js')
const A = 'aa'.repeat(32)
const B = 'bb'.repeat(32)
const C = 'cc'.repeat(32)
const ISSUER = 'dd'.repeat(32)

const cleanEnv = {}
for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('VARANDA_')) cleanEnv[k] = v

function cli (args) {
  return spawnSync(process.execPath, [BIN, ...args], { env: cleanEnv, encoding: 'utf8', timeout: 60000 })
}

function cliAsync (args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: cleanEnv })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function secretOf (file) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).secretKey
}

function readList (modDir) {
  return JSON.parse(fs.readFileSync(path.join(modDir, 'blocklist.json'), 'utf8')).snapshot
}

function readHidden (modDir) {
  return JSON.parse(fs.readFileSync(path.join(modDir, 'hidden-posts.json'), 'utf8')).list
}

// An association, a moderation dir with its key and a certificate from that association.
function setup (t) {
  const root = tmpDir(t)
  const assocDir = path.join(root, 'assoc')
  const modDir = path.join(root, 'mod')
  const { publicKey: association } = assoc.initAssociation(assocDir)
  const init = cli(['mod', 'init', '--association', association, '--data', modDir])
  t.is(init.status, 0, init.stderr)
  const match = /^chave da moderação: ([0-9a-f]{64})\n$/.exec(init.stdout)
  t.ok(match, 'init prints the public key')
  const moderator = match[1]
  const certFile = path.join(root, 'moderator-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(assoc.issueModeratorCertificate(assocDir, { moderator })))
  const added = cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', modDir])
  t.is(added.status, 0, added.stderr)
  t.is(added.stdout, 'certificado da moderação gravado\n')
  return { root, assocDir, modDir, association, moderator }
}

test('mod init, cert add, block, unblock and revoke build a verified chain', async (t) => {
  await testnet(t)
  const { assocDir, modDir, association, moderator } = setup(t)
  const keyFile = path.join(modDir, 'moderator.json')
  const secret = secretOf(keyFile)
  t.is(fs.statSync(keyFile).mode & 0o777, 0o600)
  t.is(JSON.parse(fs.readFileSync(path.join(modDir, 'config.json'), 'utf8')).role, 'moderator')

  // A second init keeps the key (no clobber) and prints the same public key.
  const before = fs.readFileSync(keyFile, 'utf8')
  const again = cli(['mod', 'init', '--data', modDir])
  t.is(again.status, 0)
  t.is(again.stdout, 'chave da moderação: ' + moderator + '\n')
  t.is(fs.readFileSync(keyFile, 'utf8'), before)

  const empty = cli(['mod', 'show', '--data', modDir])
  t.is(empty.status, 0)
  t.ok(empty.stdout.includes('certificado: válido'))
  t.ok(empty.stdout.endsWith('lista vazia\npublicações ocultas: nenhuma lista\n'))

  const chain = []
  const step = (args, lines) => {
    const res = cli(['mod', ...args, '--no-publish', '--data', modDir])
    t.is(res.status, 0, res.stderr)
    t.is(res.stdout, lines.join('\n') + '\n')
    t.absent(res.stdout.includes(secret) || res.stderr.includes(secret))
    chain.push(readList(modDir))
  }
  step(['block', A.toUpperCase(), '--new-list'], ['conta bloqueada: ' + A, 'lista seq 1 gravada', 'lista não publicada (--no-publish)'])
  step(['block', B], ['conta bloqueada: ' + B, 'lista seq 2 gravada', 'lista não publicada (--no-publish)'])
  step(['unblock', A], ['conta desbloqueada: ' + A, 'lista seq 3 gravada', 'lista não publicada (--no-publish)'])
  step(['unblock', C], ['não estava bloqueada: ' + C, 'lista seq 4 gravada', 'lista não publicada (--no-publish)'])
  step(['block', B], ['já estava bloqueada: ' + B, 'lista seq 5 gravada', 'lista não publicada (--no-publish)'])
  step(['revoke-issuer', ISSUER], ['emissor revogado: ' + ISSUER, 'lista seq 6 gravada', 'lista não publicada (--no-publish)'])
  step(['unrevoke-issuer', ISSUER], ['revogação desfeita: ' + ISSUER, 'lista seq 7 gravada', 'lista não publicada (--no-publish)'])
  step(['revoke-issuer', ISSUER], ['emissor revogado: ' + ISSUER, 'lista seq 8 gravada', 'lista não publicada (--no-publish)'])

  let previous = null
  for (const snapshot of chain) {
    t.alike(verifySnapshot(snapshot, association), { ok: true })
    t.alike(acceptSnapshot(previous, snapshot, association), { ok: true }, 'seq ' + snapshot.seq + ' accepted')
    t.is(snapshot.moderator, moderator)
    previous = snapshot
  }
  t.alike(chain[2].blocked, [B])
  t.alike(chain[0].blocked, [A])
  t.alike(chain[1].blocked, [A, B])
  const last = chain[chain.length - 1]
  t.alike(last.blocked, [B])
  t.alike(last.revokedIssuers, [ISSUER])
  t.is(fs.statSync(path.join(modDir, 'blocklist.json')).mode & 0o777, 0o600)

  const logFile = path.join(modDir, 'moderation.jsonl')
  t.is(fs.statSync(logFile).mode & 0o777, 0o600)
  const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  t.is(lines.length, chain.length)
  t.alike(lines[0], { op: 'block', member: A, seq: 1, date: chain[0].date, source: 'operacao' })
  t.alike(lines[3], { op: 'unblock', member: C, seq: 4, date: chain[3].date, source: 'operacao' })
  t.alike(lines[5], { op: 'revoke-issuer', issuer: ISSUER, seq: 6, date: chain[5].date, source: 'operacao' })
  t.alike(lines[6], { op: 'unrevoke-issuer', issuer: ISSUER, seq: 7, date: chain[6].date, source: 'operacao' })
  for (const line of lines) t.absent('signature' in line)
  t.absent(fs.readFileSync(logFile, 'utf8').includes(secret))

  const shown = cli(['mod', 'show', '--data', modDir])
  t.is(shown.stdout, [
    'associação: ' + association,
    'chave da moderação: ' + moderator,
    'certificado: válido',
    'lista seq 8 de ' + last.date + ': 1 contas bloqueadas, 1 emissores revogados',
    'publicações ocultas: nenhuma lista'
  ].join('\n') + '\n')
  const shownJson = cli(['mod', 'show', '--json', '--data', modDir])
  t.alike(JSON.parse(shownJson.stdout), { association, publicKey: moderator, certificate: 'ok', snapshot: last, hiddenList: null })
  t.absent(fs.existsSync(path.join(modDir, 'hidden-posts.json')), 'no block writes a hidden-posts list')
  t.absent(shownJson.stdout.includes(secret))

  const blockedJson = cli(['mod', 'block', C, '--no-publish', '--json', '--data', modDir])
  t.is(blockedJson.status, 0)
  const result = JSON.parse(blockedJson.stdout.trim().split('\n').pop())
  t.is(result.published, false)
  t.is(result.snapshot.seq, 9)
  t.alike(result.snapshot, readList(modDir))
  t.absent(blockedJson.stdout.includes(secret))

  // Usage errors.
  const missing = cli(['mod', 'block', '--no-publish', '--data', modDir])
  t.is(missing.status, 2)
  t.ok(missing.stderr.includes('informe a chave'))
  const bad = cli(['mod', 'block', 'a'.repeat(63), '--no-publish', '--data', modDir])
  t.is(bad.status, 2)
  t.ok(bad.stderr.includes('chave inválida'))
  t.is(readList(modDir).seq, 9, 'a refused command signs nothing')

  // The association secret never reaches the moderation dir.
  const assocSecret = secretOf(path.join(assocDir, 'association.json'))
  for (const name of fs.readdirSync(modDir)) {
    const file = path.join(modDir, name)
    if (fs.statSync(file).isFile()) t.absent(fs.readFileSync(file, 'utf8').includes(assocSecret), name)
  }
})

test('mod hide and unhide sign a hidden-posts list of their own, with audit lines', async (t) => {
  await testnet(t)
  const { modDir, association, moderator } = setup(t)
  const run = (args) => cli(['mod', ...args, '--no-publish', '--data', modDir])
  const hiddenFile = path.join(modDir, 'hidden-posts.json')
  t.is(run(['block', A, '--new-list']).status, 0)
  const blocklist = readList(modDir)

  // The first hide of a dir needs --new-list, as the first block does.
  const first = run(['hide', B, '7'])
  t.is(first.status, 1)
  t.ok(first.stderr.startsWith('erro: este diretório não tem lista de publicações ocultas;'), first.stderr)
  t.absent(fs.existsSync(hiddenFile), 'nothing signed')

  const chain = []
  const step = (args, lines) => {
    const res = run(args)
    t.is(res.status, 0, res.stderr)
    t.is(res.stdout, lines.join('\n') + '\n')
    chain.push(readHidden(modDir))
  }
  const done = (seq) => ['lista de publicações ocultas seq ' + seq + ' gravada', 'lista não publicada (--no-publish)']
  step(['hide', B.toUpperCase(), '7', '--new-list'], ['publicação oculta: ' + B + ':7', ...done(1)])
  step(['hide', B, '7'], ['publicação já estava oculta: ' + B + ':7', ...done(2)])
  step(['hide', C, '12'], ['publicação oculta: ' + C + ':12', ...done(3)])
  step(['unhide', B, '7'], ['publicação de volta: ' + B + ':7', ...done(4)])
  step(['unhide', B, '7'], ['publicação não estava oculta: ' + B + ':7', ...done(5)])

  let previous = null
  for (const list of chain) {
    t.alike(verifyHiddenList(list, association), { ok: true })
    t.alike(acceptHiddenList(previous, list, association), { ok: true }, 'seq ' + list.seq + ' accepted')
    t.is(list.moderator, moderator)
    previous = list
  }
  t.alike(chain[0].hiddenPosts, [B + ':7'])
  t.alike(chain[2].hiddenPosts, [B + ':7', C + ':12'])
  t.alike(chain[4].hiddenPosts, [C + ':12'])
  t.is(fs.statSync(hiddenFile).mode & 0o777, 0o600)
  t.alike(readList(modDir), blocklist, 'blocklist.json is untouched')

  // A block leaves the hidden-posts list as it is.
  t.is(run(['block', C]).status, 0)
  t.is(readList(modDir).seq, 2)
  t.alike(readHidden(modDir), chain[4])

  const hideLines = auditLines(modDir).map((l) => JSON.parse(l)).filter((l) => l.op === 'hide' || l.op === 'unhide')
  t.alike(hideLines, [
    { op: 'hide', post: B + ':7', seq: 1, date: chain[0].date, source: 'operacao' },
    { op: 'hide', post: B + ':7', seq: 2, date: chain[1].date, source: 'operacao' },
    { op: 'hide', post: C + ':12', seq: 3, date: chain[2].date, source: 'operacao' },
    { op: 'unhide', post: B + ':7', seq: 4, date: chain[3].date, source: 'operacao' },
    { op: 'unhide', post: B + ':7', seq: 5, date: chain[4].date, source: 'operacao' }
  ])

  const shown = cli(['mod', 'show', '--data', modDir])
  t.ok(shown.stdout.endsWith('publicações ocultas: lista seq 5 de ' + chain[4].date + ': 1 publicações\n'), shown.stdout)
  t.alike(JSON.parse(cli(['mod', 'show', '--json', '--data', modDir]).stdout).hiddenList, chain[4])

  const json = cli(['mod', 'hide', B, '9', '--no-publish', '--json', '--data', modDir])
  t.is(json.status, 0, json.stderr)
  const result = JSON.parse(json.stdout.trim().split('\n').pop())
  t.alike(result, { op: 'hide', post: B + ':9', changed: true, published: false, list: readHidden(modDir) })
  t.is(result.list.seq, 6)

  const again = run(['hide', A, '1', '--new-list'])
  t.is(again.status, 1)
  t.is(again.stderr, 'erro: este diretório já tem uma lista de publicações ocultas\n')

  // Usage errors, and nothing signed.
  const missing = run(['hide', B])
  t.is(missing.status, 2)
  t.ok(missing.stderr.includes('informe o número (seq) da publicação'))
  for (const seq of ['0', '01', '1.5', 'x', '12345678901234567']) {
    const bad = run(['hide', B, seq])
    t.is(bad.status, 2, 'seq ' + seq)
    t.ok(bad.stderr.includes('número (seq) da publicação inválido'), 'seq ' + seq)
  }
  t.ok(run(['hide', 'b'.repeat(63), '1']).stderr.includes('chave inválida'))
  t.is(run(['unhide', B, '9', 'extra']).status, 2)
  t.is(readHidden(modDir).seq, 6, 'a refused command signs nothing')

  // A damaged list is an error, never a restart at seq 1.
  fs.writeFileSync(hiddenFile, '{"v":1,"li')
  const damaged = run(['hide', B, '3'])
  t.is(damaged.status, 1)
  t.is(damaged.stderr, 'erro: lista de publicações ocultas gravada inválida\n')
})

test('after a rotation the stored list of the other kind is re-signed under the new certificate', async (t) => {
  await testnet(t)
  const { root, assocDir, modDir, association } = setup(t)
  const run = (dir, args) => cli(['mod', ...args, '--no-publish', '--data', dir])
  t.is(run(modDir, ['block', A, '--new-list']).status, 0)
  t.is(run(modDir, ['hide', B, '7', '--new-list']).status, 0)
  const oldSnapshot = readList(modDir)
  const oldHidden = readHidden(modDir)

  const newDir = path.join(root, 'mod2')
  const init = cli(['mod', 'init', '--association', association, '--data', newDir])
  t.is(init.status, 0, init.stderr)
  const moderator = /([0-9a-f]{64})/.exec(init.stdout)[1]
  const certFile = path.join(root, 'moderator2-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(assoc.issueModeratorCertificate(assocDir, { moderator })))
  t.is(cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', newDir]).status, 0)
  fs.copyFileSync(path.join(modDir, 'blocklist.json'), path.join(newDir, 'blocklist.json'))
  fs.copyFileSync(path.join(modDir, 'hidden-posts.json'), path.join(newDir, 'hidden-posts.json'))

  // mod hide signs the hidden-posts list and re-signs the snapshot, unchanged
  const hid = run(newDir, ['hide', C, '3'])
  t.is(hid.status, 0, hid.stderr)
  t.is(hid.stdout, ['publicação oculta: ' + C + ':3', 'lista de publicações ocultas seq 2 gravada', 'lista de bloqueio reassinada com o certificado atual, seq 2', 'lista não publicada (--no-publish)'].join('\n') + '\n')
  const snapshot = readList(newDir)
  t.is(snapshot.moderator, moderator)
  t.alike(snapshot.blocked, oldSnapshot.blocked)
  t.alike(snapshot.revokedIssuers, oldSnapshot.revokedIssuers)
  t.alike(acceptSnapshot(oldSnapshot, snapshot, association), { ok: true })
  t.alike(auditLines(newDir).map((l) => JSON.parse(l).op), ['hide'], 'no audit line for the re-signed snapshot')

  // a node holding the new hidden-posts list adopts the re-signed snapshot
  const state = createBlocklistState({ association, save () {}, loadHidden: () => null, saveHidden () {} })
  await state.ready()
  t.is((await state.offer(oldSnapshot)).adopted, true)
  t.is((await state.offerHidden(readHidden(newDir))).adopted, true)
  t.is((await state.offer(oldSnapshot)).reason, 'same')
  t.is((await state.offer(snapshot)).adopted, true)

  // both lists now carry the new certificate: the next change re-signs nothing
  const blocked = run(newDir, ['block', B])
  t.is(blocked.status, 0, blocked.stderr)
  t.absent(blocked.stdout.includes('reassinada'))
  t.is(readHidden(newDir).seq, 2)

  // the other way round: mod block in a rotated dir re-signs the hidden list
  const thirdDir = path.join(root, 'mod3')
  const init3 = cli(['mod', 'init', '--association', association, '--data', thirdDir])
  const moderator3 = /([0-9a-f]{64})/.exec(init3.stdout)[1]
  const certFile3 = path.join(root, 'moderator3-cert.json')
  fs.writeFileSync(certFile3, JSON.stringify(assoc.issueModeratorCertificate(assocDir, { moderator: moderator3 })))
  t.is(cli(['mod', 'cert', 'add', '--cert-file', certFile3, '--data', thirdDir]).status, 0)
  fs.copyFileSync(path.join(modDir, 'blocklist.json'), path.join(thirdDir, 'blocklist.json'))
  fs.copyFileSync(path.join(modDir, 'hidden-posts.json'), path.join(thirdDir, 'hidden-posts.json'))
  const json = cli(['mod', 'block', C, '--no-publish', '--json', '--data', thirdDir])
  t.is(json.status, 0, json.stderr)
  const out = JSON.parse(json.stdout)
  t.is(out.hiddenList.moderator, moderator3)
  t.alike(out.hiddenList, readHidden(thirdDir))
  t.alike(out.hiddenList.hiddenPosts, oldHidden.hiddenPosts)
  t.alike(acceptHiddenList(oldHidden, out.hiddenList, association), { ok: true })
})

test('applyHidden signs panel hides with source painel, and hideSources tells them apart', async (t) => {
  await testnet(t)
  const { root, assocDir, modDir, association, moderator } = setup(t)
  const { applyHidden, hideSources, NO_HIDDEN_LIST } = require('../lib/commands/mod')
  const hiddenFile = path.join(modDir, 'hidden-posts.json')
  const opts = (extra) => ({ association, now: () => new Date('2026-11-29T12:00:00.000Z'), ...extra })
  t.is(cli(['mod', 'block', A, '--new-list', '--no-publish', '--data', modDir]).status, 0)
  const blocklist = fs.readFileSync(path.join(modDir, 'blocklist.json'), 'utf8')
  const linesBefore = auditLines(modDir).length

  // No list yet: refused without newList, nothing written.
  t.exception(() => applyHidden(modDir, { hide: [B + ':7'] }, opts()), new RegExp('^Error: ' + NO_HIDDEN_LIST + '$'))
  t.absent(fs.existsSync(hiddenFile))
  t.is(auditLines(modDir).length, linesBefore)

  const first = applyHidden(modDir, { hide: [B + ':7'] }, opts({ newList: true }))
  t.is(first.list.seq, 1)
  t.is(first.list.moderator, moderator)
  t.alike(first.list.hiddenPosts, [B + ':7'])
  t.is(first.snapshot, null, 'the blocklist certificate is current: no companion')
  t.alike(verifyHiddenList(first.list, association), { ok: true })
  t.alike(readHidden(modDir), first.list)
  t.is(fs.readFileSync(path.join(modDir, 'blocklist.json'), 'utf8'), blocklist, 'blocklist.json is untouched')

  t.exception(() => applyHidden(modDir, {}, opts({ newList: true })), /^Error: este diretório já tem uma lista de publicações ocultas$/)
  t.is(readHidden(modDir).seq, 1)

  // Hides before unhides: B:7 is hidden again and then given back.
  const second = applyHidden(modDir, { hide: [C + ':12', B + ':7'], unhide: [B + ':7'] }, opts())
  t.is(second.list.seq, 2)
  t.alike(second.list.hiddenPosts, [C + ':12'])
  t.is(second.snapshot, null)
  t.alike(acceptHiddenList(first.list, second.list, association), { ok: true })
  const date = '2026-11-29T12:00:00.000Z'
  t.alike(auditLines(modDir).slice(linesBefore).map((l) => JSON.parse(l)), [
    { op: 'hide', post: B + ':7', seq: 1, date, source: 'painel' },
    { op: 'hide', post: C + ':12', seq: 2, date, source: 'painel' },
    { op: 'hide', post: B + ':7', seq: 2, date, source: 'painel' },
    { op: 'unhide', post: B + ':7', seq: 2, date, source: 'painel' }
  ])

  // Empty edits still re-sign, at seq + 1, with no audit line.
  const lines = auditLines(modDir).length
  const empty = applyHidden(modDir, {}, opts())
  t.is(empty.list.seq, 3)
  t.alike(empty.list.hiddenPosts, [C + ':12'])
  t.is(auditLines(modDir).length, lines)

  // Only canonical refs, checked before anything is signed.
  for (const bad of [B.toUpperCase() + ':7', B + ':07', B + ':0', B + ':7 ', B, 7, null, { author: B, seq: 7 }]) {
    t.exception.all(() => applyHidden(modDir, { hide: [bad] }, opts()), TypeError, 'hide ' + JSON.stringify(bad))
    t.exception.all(() => applyHidden(modDir, { unhide: [C + ':12', bad] }, opts()), TypeError, 'unhide ' + JSON.stringify(bad))
  }
  t.is(readHidden(modDir).seq, 3, 'a bad ref signs nothing')
  t.is(auditLines(modDir).length, lines)

  // 512 posts fit, a 513th is refused and nothing is written. Only the final
  // set counts: a full list with an unhide and a replacement hide fits.
  const refs = []
  for (let i = 1; i < 512; i++) refs.push(A + ':' + i)
  t.is(applyHidden(modDir, { hide: refs }, opts()).list.hiddenPosts.length, 512)
  const full = fs.readFileSync(hiddenFile, 'utf8')
  const fullLines = auditLines(modDir).length
  t.exception(() => applyHidden(modDir, { hide: [A + ':999'] }, opts()), /^Error: lista cheia \(máximo 512\)$/)
  t.is(fs.readFileSync(hiddenFile, 'utf8'), full)
  t.is(auditLines(modDir).length, fullLines)
  const swapped = applyHidden(modDir, { hide: [A + ':999'], unhide: [A + ':1'] }, opts())
  t.is(swapped.list.hiddenPosts.length, 512)
  t.ok(swapped.list.hiddenPosts.includes(A + ':999'))
  t.is(applyHidden(modDir, { unhide: [A + ':510', A + ':511'] }, opts()).list.hiddenPosts.length, 510)

  // hideSources: the last 'hide' line of each ref decides; mod hide is
  // 'operacao', and so is a line written before the source field existed.
  t.is(cli(['mod', 'hide', B, '9', '--no-publish', '--data', modDir]).status, 0)
  t.is(cli(['mod', 'hide', C, '12', '--no-publish', '--data', modDir]).status, 0)
  fs.appendFileSync(path.join(modDir, 'moderation.jsonl'), JSON.stringify({ op: 'hide', post: A + ':2', seq: 1, date }) + '\n')
  const sources = hideSources(modDir, [A + ':3', A + ':2', B + ':7', B + ':9', C + ':12', B + ':1'])
  t.alike([...sources], [
    [A + ':3', 'painel'],
    [A + ':2', 'operacao'],
    [B + ':7', 'painel'],
    [B + ':9', 'operacao'],
    [C + ':12', 'operacao'],
    [B + ':1', 'operacao']
  ])
  t.is(hideSources(modDir, []).size, 0)
  t.alike([...hideSources(path.join(root, 'nowhere'), [A + ':3'])], [[A + ':3', 'operacao']])

  // After a rotation the stored blocklist is re-signed and returned, never published.
  const newDir = path.join(root, 'mod2')
  const init = cli(['mod', 'init', '--association', association, '--data', newDir])
  t.is(init.status, 0, init.stderr)
  const moderator2 = /([0-9a-f]{64})/.exec(init.stdout)[1]
  const certFile = path.join(root, 'moderator2-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(assoc.issueModeratorCertificate(assocDir, { moderator: moderator2 })))
  t.is(cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', newDir]).status, 0)
  fs.copyFileSync(path.join(modDir, 'blocklist.json'), path.join(newDir, 'blocklist.json'))
  fs.copyFileSync(hiddenFile, path.join(newDir, 'hidden-posts.json'))
  const oldSnapshot = readList(modDir)
  const rotated = applyHidden(newDir, {}, opts())
  t.is(rotated.list.moderator, moderator2)
  t.ok(rotated.snapshot, 'the older blocklist is re-signed')
  t.is(rotated.snapshot.moderator, moderator2)
  t.is(rotated.snapshot.seq, oldSnapshot.seq + 1)
  t.alike(rotated.snapshot.blocked, oldSnapshot.blocked)
  t.alike(readList(newDir), rotated.snapshot)
  t.alike(acceptSnapshot(oldSnapshot, rotated.snapshot, association), { ok: true })
})

test('mod refuses foreign dirs, foreign certificates and a damaged list', async (t) => {
  await testnet(t)
  const { root, assocDir, modDir, association } = setup(t)

  const memberDir = path.join(root, 'member')
  fs.mkdirSync(memberDir)
  fs.writeFileSync(path.join(memberDir, 'config.json'), JSON.stringify({ v: 1, role: 'member', association }))
  for (const args of [['init'], ['show'], ['block', A, '--no-publish']]) {
    const res = cli(['mod', ...args, '--association', association, '--data', memberDir])
    t.is(res.status, 1)
    t.is(res.stderr, 'erro: diretório não é da moderação\n')
  }
  const refusedAssoc = cli(['mod', 'init', '--association', association, '--data', assocDir])
  t.is(refusedAssoc.stderr, 'erro: diretório não é da moderação\n')
  t.absent(fs.existsSync(path.join(assocDir, 'moderator.json')))
  const other = cli(['mod', 'show', '--association', 'ef'.repeat(32), '--data', modDir])
  t.is(other.stderr, 'erro: associação diferente da configurada\n')

  // A certificate for another key, and one from another association.
  const otherKey = assoc.issueModeratorCertificate(assocDir, { moderator: '12'.repeat(32) })
  const otherAssocDir = path.join(root, 'assoc2')
  assoc.initAssociation(otherAssocDir)
  const ownKey = cli(['mod', 'show', '--json', '--data', modDir])
  const foreign = assoc.issueModeratorCertificate(otherAssocDir, { moderator: JSON.parse(ownKey.stdout).publicKey })
  const certFile = path.join(root, 'bad-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(otherKey))
  t.is(cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', modDir]).stderr, 'erro: certificado da moderação é de outra chave\n')
  fs.writeFileSync(certFile, JSON.stringify(foreign))
  t.is(cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', modDir]).stderr, 'erro: certificado da moderação inválido (untrusted-association)\n')

  // A damaged list is an error, never a restart at seq 1.
  t.is(cli(['mod', 'block', A, '--no-publish', '--new-list', '--data', modDir]).status, 0)
  fs.writeFileSync(path.join(modDir, 'blocklist.json'), '{"v":1,"snap')
  const damaged = cli(['mod', 'block', B, '--no-publish', '--data', modDir])
  t.is(damaged.status, 1)
  t.is(damaged.stderr, 'erro: lista gravada inválida\n')
  // A parsed null is damaged too, not an absent list.
  fs.writeFileSync(path.join(modDir, 'blocklist.json'), 'null')
  const nulled = cli(['mod', 'block', B, '--no-publish', '--data', modDir])
  t.is(nulled.status, 1)
  t.is(nulled.stderr, 'erro: lista gravada inválida\n')
})

test('--no-publish never calls the network', async (t) => {
  await testnet(t)
  const { modDir, association } = setup(t)
  const modPublish = require('../lib/mod-publish')
  const original = modPublish.publish
  let calls = 0
  modPublish.publish = async () => { calls++; return { delivered: true, peers: 0 } }
  t.teardown(() => { modPublish.publish = original }, { force: true })
  const { commands } = require('../lib/commands/mod')
  const { parseArgs } = require('../lib/cli')
  const flags = parseArgs(['mod', 'block', A, '--no-publish', '--new-list', '--json', '--data', modDir, '--association', association], {}, modDir)
  const write = process.stdout.write
  let out = ''
  process.stdout.write = (chunk) => { out += chunk; return true }
  let code
  try {
    code = await commands.mod.run(flags)
  } finally {
    process.stdout.write = write
  }
  t.is(code, 0)
  t.is(calls, 0)
  t.is(JSON.parse(out).published, false)

  const published = parseArgs(['mod', 'block', B, '--json', '--seeder', C, '--data', modDir], {}, modDir)
  process.stdout.write = (chunk) => { out += chunk; return true }
  try {
    code = await commands.mod.run(published)
  } finally {
    process.stdout.write = write
  }
  t.is(code, 0)
  t.is(calls, 1, 'without the flag the publisher is called')
})

test('two concurrent writes on one dir: the second is refused, nothing is lost', async (t) => {
  await testnet(t)
  const { modDir, association } = setup(t)
  t.is(cli(['mod', 'block', C, '--no-publish', '--new-list', '--data', modDir]).status, 0)
  const base = readList(modDir).seq

  // The first `mod block` holds the lock through its publish (held open here
  // by a stub that waits on a gate), so the second one is certain to run
  // while the first is between its read and its last write.
  const modPublish = require('../lib/mod-publish')
  const original = modPublish.publish
  let entered
  const inPublish = new Promise((resolve) => { entered = resolve })
  let open
  const gate = new Promise((resolve) => { open = resolve })
  modPublish.publish = async () => { entered(); await gate; return { delivered: true, peers: 1 } }
  t.teardown(() => { modPublish.publish = original }, { force: true })
  const { commands } = require('../lib/commands/mod')
  const { parseArgs } = require('../lib/cli')
  const write = process.stdout.write
  let out = ''
  process.stdout.write = (chunk) => { out += chunk; return true }
  let first
  try {
    first = commands.mod.run(parseArgs(['mod', 'block', A, '--seeder', C, '--data', modDir, '--association', association], {}, modDir))
    await inPublish
  } finally {
    process.stdout.write = write
  }

  const second = await cliAsync(['mod', 'block', B, '--no-publish', '--data', modDir])
  t.is(second.status, 1)
  t.is(second.stdout, '')
  t.is(second.stderr, 'erro: outra operação de moderação em andamento\n')
  const cert = cli(['mod', 'cert', 'add', '--cert-file', path.join(modDir, 'moderator-cert.json'), '--data', modDir])
  t.is(cert.stderr, 'erro: outra operação de moderação em andamento\n', 'cert add takes the lock too')
  const shown = cli(['mod', 'show', '--data', modDir])
  t.is(shown.status, 0, 'show is read-only and takes no lock')

  process.stdout.write = (chunk) => { out += chunk; return true }
  let code
  try {
    open()
    code = await first
  } finally {
    process.stdout.write = write
  }
  t.is(code, 0)
  t.is(out, 'conta bloqueada: ' + A + '\nlista seq ' + (base + 1) + ' gravada\nlista publicada\n')
  const after = readList(modDir)
  t.is(after.seq, base + 1)
  t.alike(after.blocked, [A, C].sort(), 'only the successful key')
  t.absent(fs.existsSync(path.join(modDir, '.varanda-lock')), 'the lock is released')
  const logLines = fs.readFileSync(path.join(modDir, 'moderation.jsonl'), 'utf8').split('\n').filter(Boolean)
  t.is(logLines.length, 2, 'the refused command logged nothing')

  const retry = cli(['mod', 'block', B, '--no-publish', '--data', modDir])
  t.is(retry.status, 0, retry.stderr)
  const last = readList(modDir)
  t.is(last.seq, base + 2)
  t.alike(last.blocked, [A, B, C].sort())
  t.alike(acceptSnapshot(after, last, association), { ok: true })
})

function hexOf (buf) {
  return buf.toString('hex')
}

function readConfigFile (modDir) {
  return JSON.parse(fs.readFileSync(path.join(modDir, 'config.json'), 'utf8'))
}

function auditLines (modDir) {
  const file = path.join(modDir, 'moderation.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
}

async function refuseOffer () {
  return { adopted: false, reason: 'stale', added: new Set(), removed: new Set(), revokedAdded: new Set(), revokedRemoved: new Set() }
}

// A raw node reachable by its Noise key (swarm.listen, never a topic): an
// empty corestore for the mux, the blocklist channel, then its admission
// hello (the order the nodes use, C2). certFor(ownKey) gives the seeder
// certificate its hello carries (null: a member hello). With echo, the
// channel never adopts anything and answers the first `have` it receives
// with the same (moderatorDate, seq): all an attacker needs to fake "I hold
// your list" if have values were trusted from anyone. `holding` lists
// snapshots the peer adopts before it listens (the list it already holds).
// It speaks channel 2 (the hidden-posts list, #225) beside channel 1 unless
// `hidden` is false (a seeder from before it); `hiddenAdopted` records the
// seqs adopted there as `adopted` does for channel 1.
async function listeningPeer (t, bootstrap, association, { certFor = () => null, echo = false, holding = [], hidden = true } = {}) {
  const dir = tmpDir(t)
  const store = new Corestore(path.join(dir, 'store'))
  await store.ready()
  const state = createBlocklistState({ association, load: () => null, save: () => {}, saveHidden: () => {} })
  await state.ready()
  for (const snapshot of holding) t.ok((await state.offer(snapshot)).adopted, 'held: seq ' + snapshot.seq)
  // Seqs this peer adopted, recorded as each offer() resolves: blocklist-net.js
  // (offerPending) sends the `have` that tells the publisher "delivered" only
  // after offer() adopted, so once the CLI exits 0 the adoption is already here.
  const adopted = []
  const offer = async (snapshot) => {
    const result = await state.offer(snapshot)
    if (result.adopted) adopted.push(snapshot.seq)
    return result
  }
  const hiddenAdopted = []
  const offerHidden = async (list) => {
    const result = await state.offerHidden(list)
    if (result.adopted) hiddenAdopted.push(list.seq)
    return result
  }
  const swarm = createSwarm({ ...localSwarmOptions(bootstrap), keyPair: generateNoiseKeyPair() })
  t.teardown(() => swarm.destroy(), { force: true })
  t.teardown(() => store.close(), { order: 1, force: true })
  const key = hexOf(swarm.keyPair.publicKey)
  const cert = certFor(key)
  const seen = { connections: 0, echoed: 0 }
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    seen.connections++
    store.replicate(socket)
    if (echo) {
      let echoed = null
      attachBlocklist(socket, {
        current: () => echoed,
        offer: refuseOffer,
        compare: compareSnapshots,
        onhave: (have, handle) => {
          if (echoed !== null || have.seq === 0) return
          echoed = { moderatorDate: have.moderatorDate, seq: have.seq }
          seen.echoed++
          handle.announce()
        }
      })
    } else {
      attachBlocklist(socket, { current: state.current, offer, compare: compareSnapshots })
      if (hidden) attachBlocklist(socket, { protocol: PROTOCOL_HIDDEN, current: state.currentHidden, offer: offerHidden, compare: compareSnapshots })
    }
    attachAdmission(socket, cert ? { role: 'seeder', cert, have: [] } : { role: 'member', have: [] })
  })
  await swarm.listen()
  await swarm.flush()
  return { key, state, adopted, hiddenAdopted, seen, swarm }
}

// A peer on the association's public topic only: it must never hear from the publisher.
async function topicListener (t, bootstrap, association) {
  const swarm = createSwarm(localSwarmOptions(bootstrap))
  t.teardown(() => swarm.destroy(), { force: true })
  const seen = { connections: 0 }
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    seen.connections++
  })
  await joinAndFlush(swarm, [topicFor(association)])
  return seen
}

const PUBLISH_FAILED = 'erro: não foi possível publicar a lista\na lista ficou gravada; rode mod publish quando o semeador estiver no ar\n'

test('publish delivers to the certified seeder by its key, never through the topic', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { assocDir, modDir, association } = setup(t)
  const seeder = await listeningPeer(t, bootstrap, association, {
    certFor: (key) => assoc.issueSeederCertificate(assocDir, { seeder: key })
  })
  const onTopic = await topicListener(t, bootstrap, association)

  // The seeder key is stored once by `mod init --seeder` on the existing dir.
  const before = readConfigFile(modDir)
  const stored = cli(['mod', 'init', '--seeder', seeder.key, '--data', modDir])
  t.is(stored.status, 0, stored.stderr)
  t.alike(readConfigFile(modDir), { ...before, seeder: seeder.key }, 'only the seeder field changes')

  const res = await cliAsync(['mod', 'block', A, '--new-list', '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(res.status, 0, res.stderr)
  t.is(res.stdout, 'conta bloqueada: ' + A + '\nlista seq 1 gravada\nlista publicada\n')
  t.absent(/\d+\.\d+\.\d+\.\d+:\d+/.test(res.stdout + res.stderr), 'no peer address printed')
  // No polling: delivery (exit 0) is the seeder's post-adoption `have`.
  t.alike(seeder.adopted, [1], 'adopted before the CLI reported delivery')
  t.alike(seeder.state.current(), readList(modDir))
  t.alike([...seeder.state.blocked()], [A])

  // `mod publish` re-sends the stored list: no seq bump, no audit line.
  const listBefore = fs.readFileSync(path.join(modDir, 'blocklist.json'), 'utf8')
  const again = await cliAsync(['mod', 'publish', '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(again.status, 0, again.stderr)
  t.is(again.stdout, 'lista seq 1 publicada\n')
  t.is(fs.readFileSync(path.join(modDir, 'blocklist.json'), 'utf8'), listBefore, 'the list is unchanged')
  t.is(auditLines(modDir).length, 1, 'no moderation.jsonl line')
  t.alike(seeder.adopted, [1])

  const second = await cliAsync(['mod', 'block', B, '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(second.status, 0, second.stderr)
  t.alike(seeder.adopted, [1, 2])
  t.alike([...seeder.state.blocked()].sort(), [A, B])

  // The topic is never joined. Two checks: a peer that only listens on the
  // association topic got no connection from the three CLI publishes above
  // (end to end, in the child processes), and an in-process publish with
  // Hyperswarm.prototype.join spied never calls it (the direct proof: the
  // listener alone could miss a join whose lookup was slow).
  t.is(onTopic.connections, 0, 'no connection through the public topic')
  const Hyperswarm = require('hyperswarm')
  const join = Hyperswarm.prototype.join
  let joins = 0
  Hyperswarm.prototype.join = function (...args) { joins++; return join.apply(this, args) }
  t.teardown(() => { Hyperswarm.prototype.join = join }, { force: true })
  const modPublish = require('../lib/mod-publish')
  let result
  try {
    result = await modPublish.publish({ snapshot: readList(modDir), association, seeder: seeder.key, bootstrap, host: '127.0.0.1', timeoutMs: 60000 })
  } finally {
    Hyperswarm.prototype.join = join
  }
  t.is(result.delivered, true)
  t.is(joins, 0, 'swarm.join never called')
})

test('mod hide publishes the hidden-posts list on channel 2, and mod publish sends both lists', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { assocDir, modDir, association } = setup(t)
  const seeder = await listeningPeer(t, bootstrap, association, {
    certFor: (key) => assoc.issueSeederCertificate(assocDir, { seeder: key })
  })
  t.is(cli(['mod', 'init', '--seeder', seeder.key, '--data', modDir]).status, 0)
  const net = ['--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)]

  const hid = await cliAsync(['mod', 'hide', B, '4', '--new-list', ...net])
  t.is(hid.status, 0, hid.stderr)
  t.is(hid.stdout, 'publicação oculta: ' + B + ':4\nlista de publicações ocultas seq 1 gravada\nlista publicada\n')
  // No polling: delivery (exit 0) is the seeder's post-adoption `have`.
  t.alike(seeder.hiddenAdopted, [1], 'adopted on channel 2 before the CLI reported delivery')
  t.alike(seeder.state.currentHidden(), readHidden(modDir))
  t.alike([...seeder.state.hiddenPosts().get(B)], [4])
  t.is(seeder.state.current(), null, 'channel 1 untouched')

  // `mod publish` re-sends both stored lists: no seq bump, no audit line.
  t.is(cli(['mod', 'block', A, '--new-list', '--no-publish', '--data', modDir]).status, 0)
  const both = await cliAsync(['mod', 'publish', ...net])
  t.is(both.status, 0, both.stderr)
  t.is(both.stdout, 'lista seq 1 publicada\nlista de publicações ocultas seq 1 publicada\n')
  t.alike(seeder.adopted, [1])
  t.alike(seeder.hiddenAdopted, [1], 'the stored hidden list is not adopted twice')
  t.is(auditLines(modDir).length, 2, 'one line for the hide, one for the block')
  const json = await cliAsync(['mod', 'publish', '--json', ...net])
  t.is(json.status, 0, json.stderr)
  t.alike(JSON.parse(json.stdout.trim().split('\n').pop()), { op: 'publish', published: true, snapshot: readList(modDir), hiddenList: readHidden(modDir) })
})

test('a seeder without the hidden-posts channel: mod hide keeps the list and says the seeder must update', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { assocDir, modDir, association } = setup(t)
  const seeder = await listeningPeer(t, bootstrap, association, {
    certFor: (key) => assoc.issueSeederCertificate(assocDir, { seeder: key }),
    hidden: false
  })
  t.is(cli(['mod', 'init', '--seeder', seeder.key, '--data', modDir]).status, 0)
  const res = await cliAsync(['mod', 'hide', B, '4', '--new-list', '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(res.status, 1)
  t.is(res.stdout, 'publicação oculta: ' + B + ':4\nlista de publicações ocultas seq 1 gravada\n')
  t.is(res.stderr, 'erro: o semeador ainda não recebe a lista de publicações ocultas\na lista ficou gravada; rode mod publish depois de atualizar o semeador\n')
  t.is(readHidden(modDir).seq, 1, 'the list stays stored')
  t.is(seeder.state.currentHidden(), null)
})

test('an echoing peer or a seeder certificate for another key never counts as delivery', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { assocDir, modDir, association } = setup(t)
  t.is(cli(['mod', 'block', A, '--no-publish', '--new-list', '--data', modDir]).status, 0)

  // An uncertified (member hello) echo attacker, dialed as if it were the seeder.
  const attacker = await listeningPeer(t, bootstrap, association, { echo: true })
  const res = await cliAsync(['mod', 'publish', '--seeder', attacker.key, '--data', modDir, '--timeout-ms', '6000', ...bootstrapFlags(bootstrap)])
  t.is(res.status, 1)
  t.is(res.stdout, '')
  t.is(res.stderr, PUBLISH_FAILED)
  t.ok(attacker.seen.connections > 0, 'the attacker was reached')
  t.ok(attacker.seen.echoed > 0, 'and echoed the publisher\'s have')

  // A seeder hello carrying a valid association certificate, but for another Noise key.
  const foreign = await listeningPeer(t, bootstrap, association, {
    echo: true,
    certFor: () => assoc.issueSeederCertificate(assocDir, { seeder: 'ef'.repeat(32) })
  })
  const res2 = await cliAsync(['mod', 'block', B, '--seeder', foreign.key, '--data', modDir, '--timeout-ms', '6000', ...bootstrapFlags(bootstrap)])
  t.is(res2.status, 1)
  t.is(res2.stdout, 'conta bloqueada: ' + B + '\nlista seq 2 gravada\n')
  t.is(res2.stderr, PUBLISH_FAILED)
  t.ok(foreign.seen.connections > 0 && foreign.seen.echoed > 0, 'the foreign seeder was reached and echoed')
  t.is(readList(modDir).seq, 2, 'the signed list stays written')
})

const PUBLISH_CONFLICT = 'erro: o semeador já tem outra lista com o mesmo número (seq 2); isto acontece ao restaurar uma cópia antiga da moderação\n' +
  'faça uma nova alteração (ela recebe um número maior) ou rode mod publish depois de recuperar a lista mais recente\n'

test('a certified seeder holding another list with the same seq is a conflict, not a delivery', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { assocDir, modDir, association } = setup(t)
  const listFile = path.join(modDir, 'blocklist.json')
  t.is(cli(['mod', 'block', A, '--no-publish', '--new-list', '--data', modDir]).status, 0)
  const backup = fs.readFileSync(listFile, 'utf8') // seq 1
  t.is(cli(['mod', 'block', B, '--no-publish', '--data', modDir]).status, 0)
  const held = readList(modDir) // seq 2: [A, B], what the seeder holds

  const seeder = await listeningPeer(t, bootstrap, association, {
    certFor: (key) => assoc.issueSeederCertificate(assocDir, { seeder: key }),
    holding: [JSON.parse(backup).snapshot, held]
  })

  // The operator restores the seq 1 backup and signs a DIFFERENT seq 2.
  fs.writeFileSync(listFile, backup)
  const started = Date.now()
  const res = await cliAsync(['mod', 'block', C, '--seeder', seeder.key, '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(res.status, 1)
  t.is(res.stdout, 'conta bloqueada: ' + C + '\nlista seq 2 gravada\n', 'no lista publicada')
  t.is(res.stderr, PUBLISH_CONFLICT)
  t.ok(Date.now() - started < 45000, 'stops at once, not on the timeout')
  const ours = readList(modDir)
  t.is(ours.seq, 2, 'the signed list stays written')
  t.alike(ours.blocked, [A, C].sort())
  t.not(ours.signature, held.signature)
  t.alike(seeder.state.current(), held, 'the seeder keeps its own list')

  // `mod publish` of the same conflicting list: the same answer.
  const again = await cliAsync(['mod', 'publish', '--seeder', seeder.key, '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(again.status, 1)
  t.is(again.stdout, '')
  t.is(again.stderr, PUBLISH_CONFLICT)

  // A new change gets a higher seq and is delivered normally.
  const next = await cliAsync(['mod', 'block', B, '--seeder', seeder.key, '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(next.status, 0, next.stderr)
  t.is(next.stdout, 'conta bloqueada: ' + B + '\nlista seq 3 gravada\nlista publicada\n')
  t.alike(seeder.adopted, [3])
  t.alike(seeder.state.current(), readList(modDir))
})

test('publish with no reachable seeder times out, exits 1 and keeps the signed list', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await testnet(t)
  const { modDir } = setup(t)
  const started = Date.now()
  const res = await cliAsync(['mod', 'block', A, '--new-list', '--seeder', C, '--data', modDir, '--timeout-ms', '1500', ...bootstrapFlags(bootstrap)])
  t.is(res.status, 1)
  t.is(res.stdout, 'conta bloqueada: ' + A + '\nlista seq 1 gravada\n')
  t.is(res.stderr, PUBLISH_FAILED)
  t.ok(Date.now() - started < 30000)
  t.is(readList(modDir).seq, 1)
  t.alike(readList(modDir).blocked, [A])
})

test('a missing seeder key or a missing/extra --new-list refuses before signing', async (t) => {
  await testnet(t)
  const { root, assocDir, modDir, association } = setup(t)
  const listFile = path.join(modDir, 'blocklist.json')

  // No --seeder and none stored: nothing signed, for every publishing command.
  for (const args of [['block', A, '--new-list'], ['unblock', A, '--new-list'], ['revoke-issuer', ISSUER, '--new-list'], ['unrevoke-issuer', ISSUER, '--new-list'], ['publish']]) {
    const res = cli(['mod', ...args, '--data', modDir])
    t.is(res.status, 1, args[0])
    t.is(res.stderr, 'erro: informe --seeder <chave do semeador> (seed status a mostra) ou use --no-publish\n')
    t.absent(fs.existsSync(listFile), 'nothing signed')
  }
  t.is(auditLines(modDir).length, 0)

  // No previous list: refused without --new-list (F2), nothing signed.
  const first = cli(['mod', 'block', A, '--no-publish', '--data', modDir])
  t.is(first.status, 1)
  t.is(first.stderr, 'erro: este diretório não tem lista anterior; copie o blocklist.json da moderação anterior para cá ou, se é a primeira lista da associação, use --new-list\n')
  t.absent(fs.existsSync(listFile))
  const withSeeder = cli(['mod', 'revoke-issuer', ISSUER, '--seeder', C, '--data', modDir])
  t.is(withSeeder.status, 1)
  t.ok(withSeeder.stderr.startsWith('erro: este diretório não tem lista anterior'))
  t.absent(fs.existsSync(listFile))

  // `mod publish` of a dir without a list.
  const empty = cli(['mod', 'publish', '--seeder', C, '--data', modDir])
  t.is(empty.status, 1)
  t.is(empty.stderr, 'erro: nenhuma lista para publicar\n')
  t.is(cli(['mod', 'publish', '--no-publish', '--data', modDir]).status, 2, '--no-publish makes no sense here')

  t.is(cli(['mod', 'block', A, '--no-publish', '--new-list', '--data', modDir]).status, 0)
  const listed = fs.readFileSync(listFile, 'utf8')
  const extra = cli(['mod', 'block', B, '--no-publish', '--new-list', '--data', modDir])
  t.is(extra.status, 1)
  t.is(extra.stderr, 'erro: este diretório já tem uma lista\n')
  t.is(fs.readFileSync(listFile, 'utf8'), listed, 'the existing list is untouched')

  // With a list, a missing seeder still refuses before signing.
  const noSeeder = cli(['mod', 'block', B, '--data', modDir])
  t.is(noSeeder.status, 1)
  t.is(fs.readFileSync(listFile, 'utf8'), listed)
  t.is(auditLines(modDir).length, 1)

  // A rotation: a fresh dir (newer moderator certificate) continues from a
  // copied blocklist.json, no --new-list, and keeps the earlier block.
  const newDir = path.join(root, 'mod2')
  const init = cli(['mod', 'init', '--association', association, '--seeder', C, '--data', newDir])
  t.is(init.status, 0, init.stderr)
  t.is(readConfigFile(newDir).seeder, C)
  const moderator = /([0-9a-f]{64})/.exec(init.stdout)[1]
  const certFile = path.join(root, 'moderator2-cert.json')
  fs.writeFileSync(certFile, JSON.stringify(assoc.issueModeratorCertificate(assocDir, { moderator })))
  t.is(cli(['mod', 'cert', 'add', '--cert-file', certFile, '--data', newDir]).status, 0)
  fs.copyFileSync(listFile, path.join(newDir, 'blocklist.json'))
  const rotated = cli(['mod', 'block', B, '--no-publish', '--data', newDir])
  t.is(rotated.status, 0, rotated.stderr)
  const next = readList(newDir)
  t.is(next.seq, 2)
  t.alike(next.blocked, [A, B].sort(), 'the earlier block survives the rotation')
  t.alike(acceptSnapshot(readList(modDir), next, association), { ok: true })
})

// `mod publish --file` (#68): the list `assoc revoke-seeder` writes, built
// here directly with the association key so these tests do not depend on
// that command.
function revokedSeedersFile (root, assocDir, { seq = 1, revokedSeeders = [], name = 'revoked-seeders.json' } = {}) {
  const kp = loadAssociationKeyPair(path.join(assocDir, 'association.json'))
  const list = createRevokedSeeders({ seq, revokedSeeders }, kp)
  const file = path.join(root, name)
  fs.writeFileSync(file, JSON.stringify({ v: 1, list }))
  return { file, list }
}

// Every file of the (flat) mod dir with its contents, mode and mtime.
function dirState (dir) {
  const out = {}
  for (const name of fs.readdirSync(dir).sort()) {
    const st = fs.statSync(path.join(dir, name))
    out[name] = st.isFile() ? [fs.readFileSync(path.join(dir, name), 'utf8'), st.mode & 0o777, st.mtimeMs] : 'dir'
  }
  return out
}

// One stand-in publisher for the whole test (a second stub would be
// restored in the wrong order); `answer` may change between runs.
function stubPublish (t) {
  const modPublish = require('../lib/mod-publish')
  const original = modPublish.publish
  const stub = { calls: [], answer: { delivered: true, conflict: false, unsupported: false, peers: 1 } }
  modPublish.publish = async (opts) => { stub.calls.push(opts); return stub.answer }
  t.teardown(() => { modPublish.publish = original }, { force: true })
  return stub
}

// A parse failure is an assertion failure, not a crash of the whole file.
function jsonOf (text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// `mod` in this process, with stdout and stderr captured.
async function runMod (argv, cwd) {
  const { commands } = require('../lib/commands/mod')
  const { parseArgs } = require('../lib/cli')
  const write = process.stdout.write
  const writeErr = process.stderr.write
  const res = { code: null, out: '', err: '', error: null }
  try {
    const flags = parseArgs(argv, {}, cwd)
    process.stdout.write = (chunk) => { res.out += chunk; return true }
    process.stderr.write = (chunk) => { res.err += chunk; return true }
    res.code = await commands.mod.run(flags)
  } catch (err) {
    res.error = err
  } finally {
    process.stdout.write = write
    process.stderr.write = writeErr
  }
  return res
}

test('mod publish --file sends the association-signed list on channel 3, with no moderator key and no write', async (t) => {
  const { root, assocDir, modDir, association } = setup(t)
  const { file, list } = revokedSeedersFile(root, assocDir, { seq: 3, revokedSeeders: [C] })
  // Not needed on this path: without them the moderator key cannot be read.
  fs.unlinkSync(path.join(modDir, 'moderator.json'))
  fs.unlinkSync(path.join(modDir, 'moderator-cert.json'))
  const before = dirState(modDir)
  const stub = stubPublish(t)

  const res = await runMod(['mod', 'publish', '--file', file, '--seeder', B, '--data', modDir], modDir)
  t.is(res.error, null, res.error && res.error.message)
  t.is(res.code, 0)
  t.is(res.out, 'lista de semeadores revogados seq 3 publicada\n')
  t.is(res.err, '')
  t.is(stub.calls.length, 1, 'one send, no retry')
  const call = stub.calls[0] || {}
  t.is(call.protocol, 'varanda/blocklist/3')
  t.is(call.protocol, PROTOCOL_REVOKED_SEEDERS)
  t.is(call.compare, compareRevokedSeeders, 'the seq-only order')
  t.alike(call.snapshot, list)
  t.is(call.association, association)
  t.is(call.seeder, B)

  const json = await runMod(['mod', 'publish', '--file', file, '--seeder', B, '--json', '--data', modDir], modDir)
  t.is(json.code, 0)
  t.alike(jsonOf(json.out), { op: 'publish', published: true, revokedSeeders: list })
  t.is(stub.calls.length, 2)

  t.alike(dirState(modDir), before, 'no file in the mod dir changes')
  t.absent(fs.existsSync(path.join(modDir, 'moderation.jsonl')), 'no audit line')
})

test('mod publish --file refuses a foreign, tampered, malformed or missing list before any send', async (t) => {
  const { bootstrap } = await testnet(t)
  const { root, assocDir, modDir } = setup(t)
  const stub = stubPublish(t)
  const before = dirState(modDir)
  const net = ['--seeder', B, '--data', modDir, '--timeout-ms', '1500', ...bootstrapFlags(bootstrap)]

  const otherDir = path.join(root, 'assoc2')
  assoc.initAssociation(otherDir)
  const foreign = revokedSeedersFile(root, otherDir, { name: 'foreign.json', revokedSeeders: [C] })

  const good = revokedSeedersFile(root, assocDir, { name: 'good.json', revokedSeeders: [C] })
  const tamperedFile = path.join(root, 'tampered.json')
  fs.writeFileSync(tamperedFile, JSON.stringify({ v: 1, list: { ...good.list, revokedSeeders: [] } }))
  const bareFile = path.join(root, 'bare.json')
  fs.writeFileSync(bareFile, JSON.stringify(good.list))
  const garbageFile = path.join(root, 'garbage.json')
  fs.writeFileSync(garbageFile, '{not json')
  const missingFile = path.join(root, 'missing.json')
  const linkFile = path.join(root, 'link.json')
  fs.symlinkSync(good.file, linkFile)
  // A FIFO with no writer: a blocking read would hang the command.
  const fifoFile = path.join(root, 'fifo.json')
  t.is(spawnSync('mkfifo', [fifoFile]).status, 0)

  const cases = [
    [foreign.file, 'erro: lista de semeadores revogados inválida (untrusted-association)\n'],
    [tamperedFile, 'erro: lista de semeadores revogados inválida (bad-signature)\n'],
    [bareFile, 'erro: lista de semeadores revogados inválida (malformed)\n'],
    [garbageFile, 'erro: lista de semeadores revogados inválida (malformed)\n'],
    [missingFile, 'erro: arquivo não encontrado: ' + missingFile + '\n'],
    [linkFile, 'erro: não é um arquivo comum: ' + linkFile + '\n'],
    [fifoFile, 'erro: não é um arquivo comum: ' + fifoFile + '\n']
  ]
  for (const [file, message] of cases) {
    const res = cli(['mod', 'publish', '--file', file, ...net])
    t.is(res.status, 1, path.basename(file))
    t.is(res.stdout, '')
    t.is(res.stderr, message)
    const inProcess = await runMod(['mod', 'publish', '--file', file, ...net], modDir)
    t.ok(inProcess.error, 'refused in process too')
    t.is('erro: ' + (inProcess.error && inProcess.error.message) + '\n', message)
  }
  t.is(stub.calls.length, 0, 'never sent')

  // Two lists in one command is a usage error.
  const two = cli(['mod', 'publish', '--file', good.file, '--file', foreign.file, ...net])
  t.is(two.status, 2)
  t.ok(two.stderr.startsWith('uso: node bin/varanda.js mod '), two.stderr)
  const twoIn = await runMod(['mod', 'publish', '--file', good.file, '--file', good.file, ...net], modDir)
  t.is(twoIn.error && twoIn.error.code, 'USAGE')
  // --no-publish stays refused with --file.
  t.is(cli(['mod', 'publish', '--file', good.file, '--no-publish', '--data', modDir]).status, 2)
  t.is(stub.calls.length, 0)
  t.alike(dirState(modDir), before, 'no file in the mod dir changes')
})

test('mod publish --file: unsupported, conflict and timeout exit 1 with their own message', async (t) => {
  const { root, assocDir, modDir } = setup(t)
  const { file, list } = revokedSeedersFile(root, assocDir, { seq: 2, revokedSeeders: [C] })
  const stub = stubPublish(t)
  const before = dirState(modDir)
  const args = ['mod', 'publish', '--file', file, '--seeder', B, '--data', modDir]

  const answers = [
    [{ delivered: false, conflict: false, unsupported: true, peers: 1 },
      'erro: o semeador ainda não recebe a lista de semeadores revogados\natualize o semeador e rode mod publish --file de novo\n'],
    [{ delivered: false, conflict: true, unsupported: false, newer: false, newerSeq: null, peers: 1 },
      'erro: o semeador já tem outra lista de semeadores revogados com o mesmo número (seq 2)\n' +
      'gere a próxima com assoc revoke-seeder (ela recebe um número maior) e publique essa\n'],
    [{ delivered: false, conflict: false, unsupported: false, newer: true, newerSeq: 5, peers: 1 },
      'erro: o semeador já tem uma lista de semeadores revogados mais nova (seq 5, esta é seq 2)\n' +
      'publique a lista mais recente ou gere a próxima com assoc revoke-seeder\n'],
    [{ delivered: false, conflict: false, unsupported: false, peers: 0 },
      'erro: não foi possível publicar a lista\nrode mod publish --file de novo quando o semeador estiver no ar\n']
  ]
  for (const [answer, message] of answers) {
    stub.answer = answer
    const calls = stub.calls.length
    const res = await runMod(args, modDir)
    t.is(res.error, null, res.error && res.error.message)
    t.is(res.code, 1)
    t.is(res.out, '', 'no publicada line')
    t.is(res.err, message)
    t.is(stub.calls.length, calls + 1, 'one send, never retried')
    t.is(stub.calls[stub.calls.length - 1].stopOnNewer, true, 'stops on a newer list')
  }

  const json = await runMod([...args, '--json'], modDir)
  t.is(json.code, 1)
  t.alike(jsonOf(json.out), { op: 'publish', published: false, revokedSeeders: list })
  const reasons = [
    [answers[0][0], { reason: 'unsupported' }],
    [answers[1][0], { reason: 'conflict' }],
    [answers[2][0], { reason: 'newer', seederSeq: 5 }]
  ]
  for (const [answer, extra] of reasons) {
    stub.answer = answer
    const res = await runMod([...args, '--json'], modDir)
    t.is(res.code, 1)
    t.alike(jsonOf(res.out), { op: 'publish', published: false, revokedSeeders: list, ...extra })
  }
  t.alike(dirState(modDir), before, 'no file in the mod dir changes')
})

// A rogue revoked seeder (or a clone with its stolen key) can confirm the
// list and relay it to nobody: the send stays allowed, the operator is warned.
function targetRevokedWarning (file) {
  return 'aviso: esta lista revoga o próprio semeador de destino; a confirmação dele não prova que ela chegue aos outros\n' +
    'publique também por um semeador que a lista não revoga (mod publish --file ' + file + ' --seeder <chave>)\n'
}

test('mod publish --file warns when the list revokes its own target seeder, whatever the outcome', async (t) => {
  const { root, assocDir, modDir } = setup(t)
  const stub = stubPublish(t)
  const own = revokedSeedersFile(root, assocDir, { seq: 4, revokedSeeders: [B, C], name: 'own.json' })
  const other = revokedSeedersFile(root, assocDir, { seq: 4, revokedSeeders: [C], name: 'other.json' })

  // An upper case --seeder names the same key.
  const res = await runMod(['mod', 'publish', '--file', own.file, '--seeder', B.toUpperCase(), '--data', modDir], modDir)
  t.is(res.error, null, res.error && res.error.message)
  t.is(res.code, 0, 'still sent and delivered')
  t.is(res.out, 'lista de semeadores revogados seq 4 publicada\n')
  t.is(res.err, targetRevokedWarning(own.file))
  t.is(stub.calls.length, 1, 'never refused')

  const json = await runMod(['mod', 'publish', '--file', own.file, '--seeder', B, '--json', '--data', modDir], modDir)
  t.is(json.code, 0)
  t.alike(jsonOf(json.out), { op: 'publish', published: true, revokedSeeders: own.list, targetRevoked: true })
  t.is(json.err, targetRevokedWarning(own.file))

  stub.answer = { delivered: false, conflict: false, unsupported: true, peers: 1 }
  const failed = await runMod(['mod', 'publish', '--file', own.file, '--seeder', B, '--json', '--data', modDir], modDir)
  t.is(failed.code, 1, 'exit code unchanged')
  t.alike(jsonOf(failed.out), { op: 'publish', published: false, revokedSeeders: own.list, targetRevoked: true, reason: 'unsupported' })
  t.ok(failed.err.startsWith(targetRevokedWarning(own.file)), 'warned on a failure too')

  // A timeout (an unreachable or silent target) and a claimed newer list
  // are outcomes the revoked target can fake as well: warned the same way.
  stub.answer = { delivered: false, conflict: false, unsupported: false, peers: 0 }
  const timedOut = await runMod(['mod', 'publish', '--file', own.file, '--seeder', B, '--data', modDir], modDir)
  t.is(timedOut.code, 1)
  t.is(timedOut.out, '')
  t.is(timedOut.err, targetRevokedWarning(own.file) +
    'erro: não foi possível publicar a lista\nrode mod publish --file de novo quando o semeador estiver no ar\n')
  const timedOutJson = await runMod(['mod', 'publish', '--file', own.file, '--seeder', B, '--json', '--data', modDir], modDir)
  t.is(timedOutJson.code, 1)
  t.alike(jsonOf(timedOutJson.out), { op: 'publish', published: false, revokedSeeders: own.list, targetRevoked: true })
  t.is(timedOutJson.err, targetRevokedWarning(own.file) +
    'erro: não foi possível publicar a lista\nrode mod publish --file de novo quando o semeador estiver no ar\n')
  stub.answer = { delivered: false, conflict: false, unsupported: false, newer: true, newerSeq: 9, peers: 1 }
  const newer = await runMod(['mod', 'publish', '--file', own.file, '--seeder', B, '--json', '--data', modDir], modDir)
  t.is(newer.code, 1)
  t.alike(jsonOf(newer.out), { op: 'publish', published: false, revokedSeeders: own.list, targetRevoked: true, reason: 'newer', seederSeq: 9 })
  t.ok(newer.err.startsWith(targetRevokedWarning(own.file)))

  stub.answer = { delivered: true, conflict: false, unsupported: false, peers: 1 }
  const clean = await runMod(['mod', 'publish', '--file', other.file, '--seeder', B, '--data', modDir], modDir)
  t.is(clean.code, 0)
  t.is(clean.err, '', 'no warning when the target is not revoked')
  const cleanJson = await runMod(['mod', 'publish', '--file', other.file, '--seeder', B, '--json', '--data', modDir], modDir)
  t.alike(jsonOf(cleanJson.out), { op: 'publish', published: true, revokedSeeders: other.list })
  t.is(cleanJson.err, '')
})

test('mod publish without --file still sends the stored lists on channels 1 and 2', async (t) => {
  const { modDir, association } = setup(t)
  t.is(cli(['mod', 'block', A, '--no-publish', '--new-list', '--data', modDir]).status, 0)
  t.is(cli(['mod', 'hide', B, '4', '--no-publish', '--new-list', '--data', modDir]).status, 0)
  const stub = stubPublish(t)
  const res = await runMod(['mod', 'publish', '--seeder', C, '--data', modDir], modDir)
  t.is(res.code, 0, res.error && res.error.message)
  t.is(res.out, 'lista seq 1 publicada\nlista de publicações ocultas seq 1 publicada\n')
  t.is(stub.calls.length, 2)
  t.is(stub.calls[0].protocol, undefined)
  t.is(stub.calls[0].compare, undefined, 'publish keeps its default order')
  t.absent('stopOnNewer' in stub.calls[0], 'channels 1 and 2 keep waiting')
  t.absent('stopOnNewer' in stub.calls[1])
  t.alike(stub.calls[0].snapshot, readList(modDir))
  t.is(stub.calls[1].protocol, PROTOCOL_HIDDEN)
  t.is(stub.calls[1].compare, undefined)
  t.alike(stub.calls[1].snapshot, readHidden(modDir))
  t.is(stub.calls[0].association, association)
})

// A stand-in seeder that speaks channel 3 (the real Seeder gets it in
// another change): reachable by its Noise key, it holds a revoked-seeders
// state and sends a seeder hello with certFor(ownKey). `adopted` records the
// seqs it adopted, as listeningPeer does.
async function revokedSeedersPeer (t, bootstrap, association, certFor) {
  const dir = tmpDir(t)
  const store = new Corestore(path.join(dir, 'store'))
  await store.ready()
  const state = createRevokedSeedersState({ association, load: () => null, save: () => {} })
  await state.ready()
  const adopted = []
  const offer = async (list) => {
    const result = await state.offer(list)
    if (result.adopted) adopted.push(list.seq)
    return result
  }
  const swarm = createSwarm({ ...localSwarmOptions(bootstrap), keyPair: generateNoiseKeyPair() })
  t.teardown(() => swarm.destroy(), { force: true })
  t.teardown(() => store.close(), { order: 1, force: true })
  const key = hexOf(swarm.keyPair.publicKey)
  const cert = certFor(key)
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    store.replicate(socket)
    attachBlocklist(socket, { protocol: PROTOCOL_REVOKED_SEEDERS, current: state.current, offer })
    attachAdmission(socket, { role: 'seeder', cert, have: [] })
  })
  await swarm.listen()
  await swarm.flush()
  return { key, state, adopted }
}

test('mod publish --file delivers on channel 3, and an un-revoke still reaches the revoked seeder', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { root, assocDir, modDir, association } = setup(t)
  const seeder = await revokedSeedersPeer(t, bootstrap, association, (key) => assoc.issueSeederCertificate(assocDir, { seeder: key }))
  t.is(cli(['mod', 'init', '--seeder', seeder.key, '--data', modDir]).status, 0)
  const before = dirState(modDir)
  const net = ['--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)]

  // The seeder's own key is revoked by seq 1...
  const revoke = revokedSeedersFile(root, assocDir, { seq: 1, revokedSeeders: [seeder.key], name: 'seq1.json' })
  const first = await cliAsync(['mod', 'publish', '--file', revoke.file, ...net])
  t.is(first.status, 0, first.stderr)
  t.is(first.stdout, 'lista de semeadores revogados seq 1 publicada\n')
  t.is(first.stderr, targetRevokedWarning(revoke.file), 'the target revokes itself')
  // No polling: delivery (exit 0) is the seeder's post-adoption `have`.
  t.alike(seeder.adopted, [1])
  t.ok(seeder.state.revoked().has(seeder.key))

  // ...and seq 2 un-revokes it: its hello is checked with no revoked set.
  const undo = revokedSeedersFile(root, assocDir, { seq: 2, revokedSeeders: [], name: 'seq2.json' })
  const second = await cliAsync(['mod', 'publish', '--file', undo.file, ...net])
  t.is(second.status, 0, second.stderr)
  t.is(second.stdout, 'lista de semeadores revogados seq 2 publicada\n')
  t.is(second.stderr, '', 'the un-revoke does not name it')
  t.alike(seeder.adopted, [1, 2])
  t.alike(seeder.state.current(), undo.list)
  t.is(seeder.state.revoked().size, 0)
  t.absent(/\d+\.\d+\.\d+\.\d+:\d+/.test(first.stdout + first.stderr + second.stdout + second.stderr), 'no peer address printed')

  // The seeder now holds seq 2: seq 1 again stops at once, not on the timeout.
  const started = Date.now()
  const stale = await cliAsync(['mod', 'publish', '--file', revoke.file, ...net])
  t.is(stale.status, 1)
  t.is(stale.stdout, '')
  t.is(stale.stderr, targetRevokedWarning(revoke.file) +
    'erro: o semeador já tem uma lista de semeadores revogados mais nova (seq 2, esta é seq 1)\n' +
    'publique a lista mais recente ou gere a próxima com assoc revoke-seeder\n')
  t.ok(Date.now() - started < 45000, 'stops at once')
  t.alike(seeder.adopted, [1, 2])
  t.alike(dirState(modDir), before, 'no file in the mod dir changes')
})

test('mod publish --file: a seeder without channel 3 is unsupported, an expired seeder never counts', async (t) => {
  t.timeout(150000)
  const { bootstrap } = await testnet(t)
  const { root, assocDir, modDir, association } = setup(t)
  const { file } = revokedSeedersFile(root, assocDir, { seq: 1, revokedSeeders: [C] })

  // A certified seeder speaking only channels 1 and 2.
  const old = await listeningPeer(t, bootstrap, association, {
    certFor: (key) => assoc.issueSeederCertificate(assocDir, { seeder: key })
  })
  const started = Date.now()
  const res = await cliAsync(['mod', 'publish', '--file', file, '--seeder', old.key, '--data', modDir, '--timeout-ms', '60000', ...bootstrapFlags(bootstrap)])
  t.is(res.status, 1)
  t.is(res.stdout, '')
  t.is(res.stderr, 'erro: o semeador ainda não recebe a lista de semeadores revogados\natualize o semeador e rode mod publish --file de novo\n')
  t.ok(Date.now() - started < 45000, 'stops at once, not on the timeout')

  // A seeder whose v2 certificate expired a day ago: it may take the list,
  // but its hello does not verify by this machine's clock.
  const kp = loadAssociationKeyPair(path.join(assocDir, 'association.json'))
  const now = Date.now()
  const expired = await revokedSeedersPeer(t, bootstrap, association, (key) => createSeederCert({
    seeder: key,
    date: new Date(now - 10 * 86400000).toISOString(),
    expires: new Date(now - 86400000).toISOString()
  }, kp))
  const late = await cliAsync(['mod', 'publish', '--file', file, '--seeder', expired.key, '--data', modDir, '--timeout-ms', '6000', ...bootstrapFlags(bootstrap)])
  t.is(late.status, 1)
  t.is(late.stdout, '')
  t.is(late.stderr, 'erro: não foi possível publicar a lista\nrode mod publish --file de novo quando o semeador estiver no ar\n')
})

const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const test = require('brittle')
const { testnet, tmpDir } = require('./helpers/net')
const assoc = require('@varanda/core/lib/assoc')
const cert = require('@varanda/core/lib/cert')
const revocations = require('@varanda/core/lib/seeder-revocations')

const MEMBER = 'ab'.repeat(32)
const ISSUER = 'cd'.repeat(32)
const SEEDER = 'ef'.repeat(32)
const MODERATOR = '12'.repeat(32)

function secretHex (dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'association.json'), 'utf8')).secretKey
}

test('init then show returns the same public key', async (t) => {
  await testnet(t)
  const dir = path.join(tmpDir(t), 'assoc')
  const created = assoc.initAssociation(dir)
  t.is(created.publicKey.length, 64)
  t.alike(assoc.showAssociation(dir), created)
  t.is(fs.statSync(path.join(dir, 'association.json')).mode & 0o077, 0)
})

test('second init and show on an empty dir fail with codes', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const empty = tmpDir(t)
  assoc.initAssociation(dir)
  t.exception(() => assoc.initAssociation(dir), /associação já existe/)
  try {
    assoc.initAssociation(dir)
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'ALREADY_INITIALIZED')
  }
  try {
    assoc.showAssociation(empty)
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'NOT_INITIALIZED')
    t.is(err.message, 'associação não inicializada')
  }
  try {
    assoc.issueCertificate(empty, { member: MEMBER })
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'NOT_INITIALIZED')
  }
  try {
    assoc.issueSeederCertificate(empty, { seeder: SEEDER })
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'NOT_INITIALIZED')
  }
})

test('issueCertificate verifies and stores only public data', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const issued = assoc.issueCertificate(dir, { member: MEMBER })
  t.alike(cert.verifyCert(issued, publicKey), { ok: true })
  t.alike(cert.certForKey(issued, MEMBER, publicKey), { ok: true })
  const text = fs.readFileSync(path.join(dir, 'members.jsonl'), 'utf8')
  t.ok(text.endsWith('\n'))
  const lines = text.split('\n').filter(Boolean)
  t.is(lines.length, 1)
  const entry = JSON.parse(lines[0])
  t.alike(Object.keys(entry).sort(), ['ageBand', 'date', 'member', 'method'])
  t.is(entry.member, MEMBER)
  t.is(entry.date, issued.date)
  const secret = secretHex(dir)
  t.absent(JSON.stringify(issued).includes(secret))
  t.absent(text.includes(secret))
  t.absent(text.includes(issued.signature))
})

test('issueSeederCertificate verifies and stores only seeder and date', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const issued = assoc.issueSeederCertificate(dir, { seeder: SEEDER.toUpperCase() })
  t.alike(cert.verifySeederCert(issued, publicKey), { ok: true })
  t.alike(cert.seederCertForKey(issued, SEEDER, publicKey), { ok: true })
  assoc.issueSeederCertificate(dir, { seeder: SEEDER })
  const text = fs.readFileSync(path.join(dir, 'seeders.jsonl'), 'utf8')
  t.ok(text.endsWith('\n'))
  const lines = text.split('\n').filter(Boolean)
  t.is(lines.length, 2)
  const entry = JSON.parse(lines[0])
  t.alike(Object.keys(entry).sort(), ['date', 'seeder'])
  t.is(entry.seeder, SEEDER)
  t.is(entry.date, issued.date)
  const secret = secretHex(dir)
  t.absent(JSON.stringify(issued).includes(secret))
  t.absent(text.includes(secret))
  t.absent(text.includes(issued.signature))
  t.exception.all(() => assoc.issueSeederCertificate(dir, { seeder: 'abc' }), TypeError)
  t.absent(fs.existsSync(path.join(dir, 'members.jsonl')))
})

test('association dir and audit logs are private', async (t) => {
  await testnet(t)
  const dir = path.join(tmpDir(t), 'assoc')
  fs.mkdirSync(dir, { mode: 0o755 })
  fs.chmodSync(dir, 0o755)
  assoc.initAssociation(dir)
  assoc.issueCertificate(dir, { member: MEMBER })
  assoc.issueSeederCertificate(dir, { seeder: SEEDER })
  t.is(fs.statSync(dir).mode & 0o077, 0)
  t.is(fs.statSync(path.join(dir, 'association.json')).mode & 0o077, 0)
  t.is(fs.statSync(path.join(dir, 'members.jsonl')).mode & 0o077, 0)
  t.is(fs.statSync(path.join(dir, 'seeders.jsonl')).mode & 0o077, 0)
  t.alike(fs.readdirSync(dir).sort(), ['association.json', 'members.jsonl', 'seeders.jsonl'])
})

test('planted symlinks at the audit logs, the key file and the dir are refused', async (t) => {
  await testnet(t)
  const outside = tmpDir(t)

  // audit logs: never appended through a symlink
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  for (const [name, issue] of [
    ['members.jsonl', () => assoc.issueCertificate(dir, { member: MEMBER })],
    ['seeders.jsonl', () => assoc.issueSeederCertificate(dir, { seeder: SEEDER })]
  ]) {
    const target = path.join(outside, 'stolen-' + name)
    fs.writeFileSync(target, 'antes\n', { mode: 0o644 })
    fs.chmodSync(target, 0o644)
    fs.symlinkSync(target, path.join(dir, name))
    t.exception(issue, /link simbólico/)
    t.is(fs.readFileSync(target, 'utf8'), 'antes\n', name + ' target untouched')
    t.is(fs.statSync(target).mode & 0o777, 0o644, name + ' target mode untouched')
    // a dangling link is refused too and never creates its target
    const dangling = path.join(outside, 'dangling-' + name)
    fs.unlinkSync(path.join(dir, name))
    fs.symlinkSync(dangling, path.join(dir, name))
    t.exception(issue, /link simbólico/)
    t.absent(fs.existsSync(dangling))
  }

  // association.json as a symlink to a real key: never read through the link
  const realDir = tmpDir(t)
  assoc.initAssociation(realDir)
  const realKey = path.join(realDir, 'association.json')
  const before = fs.readFileSync(realKey, 'utf8')
  const dir2 = tmpDir(t)
  fs.symlinkSync(realKey, path.join(dir2, 'association.json'))
  t.exception(() => assoc.showAssociation(dir2), /chave da associação inválida/)
  t.exception(() => assoc.issueCertificate(dir2, { member: MEMBER }), /chave da associação inválida/)
  t.absent(fs.existsSync(path.join(dir2, 'members.jsonl')))
  t.is(fs.readFileSync(realKey, 'utf8'), before)

  // the association dir itself as a symlink
  fs.chmodSync(realDir, 0o755)
  const linkDir = path.join(tmpDir(t), 'assoc')
  fs.symlinkSync(realDir, linkDir)
  t.exception(() => assoc.initAssociation(linkDir), /diretório é um link simbólico/)
  t.exception(() => assoc.showAssociation(linkDir), /diretório é um link simbólico/)
  t.exception(() => assoc.issueCertificate(linkDir, { member: MEMBER }), /diretório é um link simbólico/)
  t.exception(() => assoc.issueSeederCertificate(linkDir, { seeder: SEEDER }), /diretório é um link simbólico/)
  t.alike(fs.readdirSync(realDir), ['association.json'], 'nothing written in the target dir')
  t.is(fs.statSync(realDir).mode & 0o777, 0o755, 'target dir mode untouched')
  t.is(fs.readFileSync(realKey, 'utf8'), before)
})

test('a FIFO at an audit log is rejected at once and never written', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const fifo = path.join(dir, 'members.jsonl')
  const made = spawnSync('mkfifo', [fifo])
  if (made.error || made.status !== 0) {
    t.comment('mkfifo unavailable: FIFO test skipped')
    t.pass('skipped')
    return
  }
  // Nobody ever reads the FIFO: without O_NONBLOCK the open would hang.
  const started = Date.now()
  t.exception(() => assoc.issueCertificate(dir, { member: MEMBER }), /registro de auditoria inválido/)
  t.ok(Date.now() - started < 2000, 'rejected immediately')
  t.ok(fs.lstatSync(fifo).isFIFO(), 'FIFO untouched')
})

test('concurrent inits: exactly one wins and its key survives', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const results = await Promise.allSettled([
    Promise.resolve().then(() => assoc.initAssociation(dir)),
    Promise.resolve().then(() => assoc.initAssociation(dir))
  ])
  const ok = results.filter((r) => r.status === 'fulfilled')
  const failed = results.filter((r) => r.status === 'rejected')
  t.is(ok.length, 1)
  t.is(failed.length, 1)
  t.is(failed[0].reason.code, 'ALREADY_INITIALIZED')
  t.is(assoc.showAssociation(dir).publicKey, ok[0].value.publicKey)
})

test('concurrent inits across processes: exactly one wins', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const script = 'const a = require(' + JSON.stringify(require.resolve('@varanda/core/lib/assoc')) + ');' +
    'try { process.stdout.write(JSON.stringify({ ok: a.initAssociation(process.argv[1]).publicKey })) }' +
    ' catch (err) { process.stdout.write(JSON.stringify({ code: err.code })) }'
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, dir])
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('error', reject)
    child.on('close', () => resolve(JSON.parse(out)))
  })
  const results = await Promise.all([run(), run(), run(), run()])
  const winners = results.filter((r) => r.ok)
  t.is(winners.length, 1)
  t.is(results.filter((r) => r.code === 'ALREADY_INITIALIZED').length, 3)
  t.is(assoc.showAssociation(dir).publicKey, winners[0].ok)
  t.alike(fs.readdirSync(dir), ['association.json'])
})

test('planted symlinks never redirect the key write', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const outside = tmpDir(t)
  const tmpTarget = path.join(outside, 'stolen-tmp')
  fs.symlinkSync(tmpTarget, path.join(dir, 'association.json.tmp'))
  const { publicKey } = assoc.initAssociation(dir)
  t.absent(fs.existsSync(tmpTarget))
  t.ok(fs.lstatSync(path.join(dir, 'association.json')).isFile())
  t.is(assoc.showAssociation(dir).publicKey, publicKey)

  const dir2 = tmpDir(t)
  const destTarget = path.join(outside, 'stolen-dest')
  fs.symlinkSync(destTarget, path.join(dir2, 'association.json'))
  try {
    assoc.initAssociation(dir2)
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'ALREADY_INITIALIZED')
  }
  t.absent(fs.existsSync(destTarget))
  t.alike(fs.readdirSync(dir2), ['association.json'])
})

test('issueIssuerCertificate verifies and stores only issuer and date, 0o600', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const issued = assoc.issueIssuerCertificate(dir, { issuer: ISSUER.toUpperCase() })
  t.alike(cert.verifyIssuerCert(issued, publicKey), { ok: true })
  const file = path.join(dir, 'issuers.jsonl')
  const text = fs.readFileSync(file, 'utf8')
  t.ok(text.endsWith('\n'))
  const lines = text.split('\n').filter(Boolean)
  t.is(lines.length, 1)
  const entry = JSON.parse(lines[0])
  t.alike(Object.keys(entry).sort(), ['date', 'issuer'])
  t.is(entry.issuer, ISSUER)
  t.is(entry.date, issued.date)
  t.is(fs.statSync(file).mode & 0o777, 0o600)
  t.absent(text.includes(secretHex(dir)))
  t.absent(text.includes(issued.signature))
  t.alike(fs.readdirSync(dir).sort(), ['association.json', 'issuers.jsonl'], 'no key generated')
})

test('issueIssuerCertificate refuses the association key, bad input and a missing association', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  t.exception.all(() => assoc.issueIssuerCertificate(dir, { issuer: publicKey }), /differ/)
  t.exception.all(() => assoc.issueIssuerCertificate(dir, { issuer: 'abc' }), TypeError)
  t.absent(fs.existsSync(path.join(dir, 'issuers.jsonl')))
  try {
    assoc.issueIssuerCertificate(tmpDir(t), { issuer: ISSUER })
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'NOT_INITIALIZED')
  }
})

test('assoc certify-issuer CLI: file and stdout carry no secret, missing --issuer is exit 2', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const run = (...args) => spawnSync(process.execPath, [bin, 'assoc', ...args, '--data', dir], { encoding: 'utf8' })
  // A signature is 128 hex by design, so the check is for the secret key itself.
  const secret = secretHex(dir)

  const missing = run('certify-issuer')
  t.is(missing.status, 2)
  t.ok(missing.stderr.includes('informe --issuer <hex>'))

  const out = path.join(tmpDir(t), 'issuer-cert.json')
  const filed = run('certify-issuer', '--issuer', ISSUER, '--out', out, '--json')
  t.is(filed.status, 0)
  t.absent(filed.stdout.includes(secret))
  const fileText = fs.readFileSync(out, 'utf8')
  t.ok(fileText.endsWith('}\n'))
  t.ok(fileText.includes('\n  "issuer"'), 'pretty JSON')
  t.absent(fileText.includes(secret))
  t.alike(cert.verifyIssuerCert(JSON.parse(fileText), publicKey), { ok: true })

  const plain = run('certify-issuer', '--issuer', ISSUER)
  t.is(plain.status, 0)
  t.is(plain.stdout.split('\n').filter(Boolean).length, 1)
  t.alike(cert.verifyIssuerCert(JSON.parse(plain.stdout), publicKey), { ok: true })
  t.absent(plain.stdout.includes(secret))

  t.not(run('certify-issuer', '--issuer', publicKey).status, 0)
})

test('issueModeratorCertificate verifies and stores only moderator and date, 0o600', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const issued = assoc.issueModeratorCertificate(dir, { moderator: MODERATOR.toUpperCase() })
  t.is(issued.moderator, MODERATOR)
  t.alike(cert.verifyModeratorCert(issued, publicKey), { ok: true })
  const file = path.join(dir, 'moderators.jsonl')
  const text = fs.readFileSync(file, 'utf8')
  t.ok(text.endsWith('\n'))
  const lines = text.split('\n').filter(Boolean)
  t.is(lines.length, 1)
  const entry = JSON.parse(lines[0])
  t.alike(Object.keys(entry).sort(), ['date', 'moderator'])
  t.is(entry.moderator, MODERATOR)
  t.is(entry.date, issued.date)
  t.is(fs.statSync(file).mode & 0o777, 0o600)
  t.absent(text.includes(secretHex(dir)))
  t.absent(text.includes(issued.signature))
  t.alike(fs.readdirSync(dir).sort(), ['association.json', 'moderators.jsonl'], 'no key generated')
})

test('issueModeratorCertificate refuses the association key, bad input and a missing association', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  t.exception.all(() => assoc.issueModeratorCertificate(dir, { moderator: publicKey }), /differ/)
  t.exception.all(() => assoc.issueModeratorCertificate(dir, { moderator: publicKey.toUpperCase() }), /differ/)
  t.exception.all(() => assoc.issueModeratorCertificate(dir, { moderator: 'abc' }), TypeError)
  t.absent(fs.existsSync(path.join(dir, 'moderators.jsonl')))
  try {
    assoc.issueModeratorCertificate(tmpDir(t), { moderator: MODERATOR })
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'NOT_INITIALIZED')
  }
})

test('assoc certify-moderator CLI: file and stdout carry no secret, missing --moderator is exit 2', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const run = (...args) => spawnSync(process.execPath, [bin, 'assoc', ...args, '--data', dir], { encoding: 'utf8' })
  const secret = secretHex(dir)

  const missing = run('certify-moderator')
  t.is(missing.status, 2)
  t.ok(missing.stderr.includes('informe --moderator <hex>'))

  const out = path.join(tmpDir(t), 'moderator-cert.json')
  const filed = run('certify-moderator', '--moderator', MODERATOR, '--out', out, '--json')
  t.is(filed.status, 0)
  t.absent(filed.stdout.includes(secret))
  const fileText = fs.readFileSync(out, 'utf8')
  t.ok(fileText.includes('\n  "moderator"'), 'pretty JSON')
  t.absent(fileText.includes(secret))
  t.alike(cert.verifyModeratorCert(JSON.parse(fileText), publicKey), { ok: true })

  const plain = run('certify-moderator', '--moderator', MODERATOR)
  t.is(plain.status, 0)
  t.is(plain.stdout.split('\n').filter(Boolean).length, 1)
  t.alike(cert.verifyModeratorCert(JSON.parse(plain.stdout), publicKey), { ok: true })
  t.absent(plain.stdout.includes(secret))

  t.not(run('certify-moderator', '--moderator', publicKey).status, 0)
})

test('assoc certify* --out writes a new file and refuses an existing file or a symlink', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const run = (...args) => spawnSync(process.execPath, [bin, 'assoc', ...args, '--data', dir], { encoding: 'utf8' })
  const out = tmpDir(t)

  for (const [sub, flag, value] of [
    ['certify', '--member', MEMBER],
    ['certify-seeder', '--seeder', SEEDER],
    ['certify-issuer', '--issuer', ISSUER],
    ['certify-moderator', '--moderator', MODERATOR]
  ]) {
    const file = path.join(out, sub + '.json')
    t.is(run(sub, flag, value, '--out', file).status, 0, sub + ' writes a new file')
    const written = fs.readFileSync(file, 'utf8')

    const again = run(sub, flag, value, '--out', file)
    t.is(again.status, 1, sub + ' refuses an existing file')
    t.ok(again.stderr.includes('o arquivo de saída já existe'), sub + ' says why')
    t.is(fs.readFileSync(file, 'utf8'), written, sub + ' leaves the file as it was')

    const target = path.join(out, sub + '-target.json')
    fs.writeFileSync(target, 'keep')
    const link = path.join(out, sub + '-link.json')
    fs.symlinkSync(target, link)
    const linked = run(sub, flag, value, '--out', link)
    t.is(linked.status, 1, sub + ' refuses a symlink')
    t.ok(linked.stderr.includes('link simbólico'), sub + ' says it is a symlink')
    t.is(fs.readFileSync(target, 'utf8'), 'keep', sub + ' never writes through the symlink')

    const nowhere = path.join(out, sub + '-nowhere.json')
    const dangling = path.join(out, sub + '-dangling.json')
    fs.symlinkSync(nowhere, dangling)
    t.is(run(sub, flag, value, '--out', dangling).status, 1, sub + ' refuses a dangling symlink')
    t.absent(fs.existsSync(nowhere), sub + ' never creates the symlink target')
  }
  t.alike(fs.readdirSync(out).filter(name => name.endsWith('.tmp')), [], 'no temp file left')
})

test('assoc certify-seeder: v1 by default, v2 with --valid-days 90', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const run = (...args) => spawnSync(process.execPath, [bin, 'assoc', ...args, '--data', dir], { encoding: 'utf8' })
  const secret = secretHex(dir)
  const log = () => fs.readFileSync(path.join(dir, 'seeders.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

  const plain = run('certify-seeder', '--seeder', SEEDER)
  t.is(plain.status, 0)
  t.is(plain.stdout.split('\n').filter(Boolean).length, 1)
  const v1 = JSON.parse(plain.stdout)
  t.is(v1.v, 1)
  t.alike(Object.keys(v1).sort(), ['association', 'date', 'seeder', 'signature', 'v'])
  t.alike(cert.seederCertForKey(v1, SEEDER, publicKey), { ok: true })
  t.alike(log()[0], { seeder: SEEDER, date: v1.date })
  t.alike(Object.keys(log()[0]), ['seeder', 'date'])

  const timed = run('certify-seeder', '--seeder', SEEDER, '--valid-days', '90')
  t.is(timed.status, 0)
  const v2 = JSON.parse(timed.stdout)
  t.is(v2.v, 2)
  t.is(Date.parse(v2.expires) - Date.parse(v2.date), 90 * 86400000)
  t.is(new Date(Date.parse(v2.date) + 90 * 86400000).toISOString(), v2.expires)
  t.alike(cert.seederCertForKey(v2, SEEDER, publicKey), { ok: true })
  t.alike(log()[1], { seeder: SEEDER, date: v2.date, expires: v2.expires })
  const text = fs.readFileSync(path.join(dir, 'seeders.jsonl'), 'utf8')
  t.absent(text.includes(secret))
  t.absent(text.includes(v2.signature))
  t.absent(timed.stdout.includes(secret))

  t.is(run('certify-seeder', '--seeder', SEEDER, '--valid-days', '401').status, 2, '401 days is a usage error')
  t.is(log().length, 2, 'a refused certificate is not logged')
})

test('issueSeederCertificate: validDays bounds and the default stays v1', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  t.is(assoc.issueSeederCertificate(dir, { seeder: SEEDER, validDays: null }).v, 1)
  const one = assoc.issueSeederCertificate(dir, { seeder: SEEDER, validDays: 1 })
  t.is(Date.parse(one.expires) - Date.parse(one.date), 86400000)
  const max = assoc.issueSeederCertificate(dir, { seeder: SEEDER, validDays: 400 })
  t.is(Date.parse(max.expires) - Date.parse(max.date), 400 * 86400000)
  t.alike(cert.verifySeederCert(max, publicKey), { ok: true })
  for (const bad of [0, 401, 1.5, -1, '90', NaN, Infinity]) {
    t.exception.all(() => assoc.issueSeederCertificate(dir, { seeder: SEEDER, validDays: bad }), TypeError)
  }
  const lines = fs.readFileSync(path.join(dir, 'seeders.jsonl'), 'utf8').split('\n').filter(Boolean)
  t.is(lines.length, 3, 'refused calls append nothing')
})

test('assoc revoke-seeder: seq moves only when the list changes, files private', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  const { publicKey } = assoc.initAssociation(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const run = (...args) => spawnSync(process.execPath, [bin, 'assoc', ...args, '--data', dir], { encoding: 'utf8' })
  const secret = secretHex(dir)
  const file = path.join(dir, 'revoked-seeders.json')
  const logFile = path.join(dir, 'revoked-seeders.jsonl')
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const log = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const OTHER = '0a'.repeat(32)

  const missing = run('revoke-seeder')
  t.is(missing.status, 2)
  t.ok(missing.stderr.includes('informe --seeder <hex>'))

  const first = run('revoke-seeder', '--seeder', SEEDER.toUpperCase())
  t.is(first.status, 0)
  t.alike(first.stdout.split('\n').filter(Boolean), [
    'semeador revogado: ' + SEEDER,
    'lista de semeadores revogados seq 1 gravada em ' + file,
    'publique com: mod publish --file ' + file
  ])
  t.alike(Object.keys(stored()).sort(), ['list', 'v'])
  t.is(stored().v, 1)
  t.is(stored().list.seq, 1)
  t.alike(stored().list.revokedSeeders, [SEEDER])
  t.alike(revocations.verifyRevokedSeeders(stored().list, publicKey), { ok: true })

  const second = run('revoke-seeder', '--seeder', OTHER, '--json')
  t.is(second.status, 0)
  const out = JSON.parse(second.stdout)
  t.alike(Object.keys(out).sort(), ['changed', 'file', 'list', 'op', 'seeder'])
  t.is(out.op, 'revoke')
  t.is(out.changed, true)
  t.is(out.file, file)
  t.is(out.list.seq, 2)
  t.alike(out.list.revokedSeeders, [OTHER, SEEDER], 'keys sorted')
  t.alike(stored().list, out.list)

  const before = fs.readFileSync(file, 'utf8')
  const again = run('revoke-seeder', '--seeder', SEEDER)
  t.is(again.status, 0)
  t.alike(again.stdout.split('\n').filter(Boolean), [
    'semeador já estava revogado: ' + SEEDER,
    'lista de semeadores revogados seq 2 gravada em ' + file,
    'publique com: mod publish --file ' + file
  ], 'the publish step is shown even when nothing changed')
  t.is(fs.readFileSync(file, 'utf8'), before, 'nothing signed or written')
  t.is(log().length, 2, 'nothing logged')

  const undone = run('revoke-seeder', '--seeder', SEEDER, '--undo')
  t.is(undone.status, 0)
  t.is(undone.stdout.split('\n')[0], 'revogação desfeita: ' + SEEDER)
  t.is(stored().list.seq, 3)
  t.alike(stored().list.revokedSeeders, [OTHER])
  t.alike(revocations.verifyRevokedSeeders(stored().list, publicKey), { ok: true })

  const notRevoked = run('revoke-seeder', '--seeder', SEEDER, '--undo', '--json')
  t.is(notRevoked.status, 0)
  const nr = JSON.parse(notRevoked.stdout)
  t.is(nr.op, 'unrevoke')
  t.is(nr.changed, false)
  t.is(nr.list.seq, 3)

  t.alike(log().map((e) => [e.op, e.seeder, e.seq]), [
    ['revoke', SEEDER, 1], ['revoke', OTHER, 2], ['unrevoke', SEEDER, 3]
  ])
  for (const e of log()) {
    t.alike(Object.keys(e).sort(), ['date', 'op', 'seeder', 'seq'])
    t.ok(cert.isCanonicalIso(e.date))
  }
  t.is(log()[2].date, stored().list.date)

  t.is(fs.statSync(file).mode & 0o777, 0o600)
  t.is(fs.statSync(logFile).mode & 0o777, 0o600)
  t.absent(fs.readFileSync(file, 'utf8').includes(secret))
  t.absent(fs.readFileSync(logFile, 'utf8').includes(secret))
  t.absent(fs.readFileSync(logFile, 'utf8').includes(stored().list.signature))
  t.alike(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temp file left')
})

test('revokeSeeder: an undo with no list writes nothing', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const r = await assoc.revokeSeeder(dir, { seeder: SEEDER, undo: true })
  t.is(r.list, null)
  t.is(r.changed, false)
  t.is(r.file, path.join(dir, 'revoked-seeders.json'))
  t.alike(fs.readdirSync(dir), ['association.json'])
  await t.exception.all(assoc.revokeSeeder(dir, { seeder: 'abc' }), TypeError)
  try {
    await assoc.revokeSeeder(tmpDir(t), { seeder: SEEDER })
    t.fail('should throw')
  } catch (err) {
    t.is(err.code, 'NOT_INITIALIZED')
  }
})

test('revokeSeeder: a torn, foreign or linked list is an error and is left as is', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const file = path.join(dir, 'revoked-seeders.json')
  await assoc.revokeSeeder(dir, { seeder: SEEDER })
  const good = fs.readFileSync(file, 'utf8')

  const torn = good.slice(0, Math.floor(good.length / 2))
  fs.writeFileSync(file, torn)
  await t.exception(assoc.revokeSeeder(dir, { seeder: '0a'.repeat(32) }), /lista de semeadores revogados gravada inválida/)
  t.is(fs.readFileSync(file, 'utf8'), torn, 'torn file untouched')

  const wrapped = JSON.parse(good)
  wrapped.list.revokedSeeders = []
  fs.writeFileSync(file, JSON.stringify(wrapped))
  await t.exception(assoc.revokeSeeder(dir, { seeder: SEEDER, undo: true }), /gravada inválida/, 'tampered list')

  const foreign = tmpDir(t)
  assoc.initAssociation(foreign)
  await assoc.revokeSeeder(foreign, { seeder: SEEDER })
  const foreignText = fs.readFileSync(path.join(foreign, 'revoked-seeders.json'), 'utf8')
  fs.writeFileSync(file, foreignText)
  await t.exception(assoc.revokeSeeder(dir, { seeder: '0a'.repeat(32) }), /gravada inválida/, 'other association')
  t.is(fs.readFileSync(file, 'utf8'), foreignText)

  fs.writeFileSync(file, JSON.stringify({ v: 1, snapshot: JSON.parse(good).list }))
  await t.exception(assoc.revokeSeeder(dir, { seeder: '0a'.repeat(32) }), /gravada inválida/, 'wrong wrapper')

  fs.unlinkSync(file)
  const target = path.join(tmpDir(t), 'target.json')
  fs.writeFileSync(target, good)
  fs.symlinkSync(target, file)
  await t.exception(assoc.revokeSeeder(dir, { seeder: '0a'.repeat(32) }), /gravada inválida/, 'symlink')
  t.is(fs.readFileSync(target, 'utf8'), good, 'link target untouched')
  t.ok(fs.lstatSync(file).isSymbolicLink())
  t.is(fs.readFileSync(path.join(dir, 'revoked-seeders.jsonl'), 'utf8').split('\n').filter(Boolean).length, 1, 'only the first change logged')
})

test('revokeSeeder: a full list refuses one more key but still un-revokes', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const kp = cert.loadAssociationKeyPair(path.join(dir, 'association.json'))
  const keys = []
  for (let i = 0; i < revocations.MAX_REVOKED_SEEDERS; i++) keys.push(i.toString(16).padStart(64, '0'))
  const list = revocations.createRevokedSeeders({ seq: 7, revokedSeeders: keys }, kp)
  const file = path.join(dir, 'revoked-seeders.json')
  fs.writeFileSync(file, JSON.stringify({ v: 1, list }), { mode: 0o600 })
  await t.exception(assoc.revokeSeeder(dir, { seeder: SEEDER }), /lista cheia \(máximo 256\)/)
  t.is(JSON.parse(fs.readFileSync(file, 'utf8')).list.seq, 7)
  t.is((await assoc.revokeSeeder(dir, { seeder: keys[0] })).changed, false, 'an already revoked key is not "full"')
  const r = await assoc.revokeSeeder(dir, { seeder: keys[0], undo: true })
  t.is(r.list.seq, 8)
  t.is(r.list.revokedSeeders.length, revocations.MAX_REVOKED_SEEDERS - 1)
})

test('revokeSeeder: holds the data-dir lock, so a concurrent revoke never signs the same seq', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const { lockDataDir } = require('@varanda/core/lib/store')
  const file = path.join(dir, 'revoked-seeders.json')
  const OTHER = '0a'.repeat(32)

  // Another process holding the dir: refused before reading or signing.
  const release = await lockDataDir(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const res = spawnSync(process.execPath, [bin, 'assoc', 'revoke-seeder', '--seeder', SEEDER, '--data', dir], { encoding: 'utf8' })
  t.is(res.status, 1)
  t.ok(res.stderr.includes('diretório de dados em uso'), res.stderr)
  t.absent(fs.existsSync(file), 'nothing signed under a held lock')
  release()

  // Two at once in this process: exactly one signs, the other is LOCKED.
  const both = await Promise.allSettled([
    assoc.revokeSeeder(dir, { seeder: SEEDER }),
    assoc.revokeSeeder(dir, { seeder: OTHER })
  ])
  t.alike(both.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
  const rejected = both.find((r) => r.status === 'rejected')
  t.is(rejected && rejected.reason.code, 'LOCKED')
  t.is(JSON.parse(fs.readFileSync(file, 'utf8')).list.seq, 1)
  t.alike(fs.readdirSync(dir).filter((name) => name.startsWith('.varanda-lock')), [], 'lock released')
  t.is(spawnSync(process.execPath, [bin, 'assoc', 'show', '--data', dir], { encoding: 'utf8' }).status, 0, 'show still works')
})

test('assoc revoke-seeder: a retry after a crash before the audit line adds it and shows the publish step', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const bin = path.join(__dirname, '../bin/varanda.js')
  const run = (...args) => spawnSync(process.execPath, [bin, 'assoc', ...args, '--data', dir], { encoding: 'utf8' })
  const file = path.join(dir, 'revoked-seeders.json')
  const logFile = path.join(dir, 'revoked-seeders.jsonl')
  const lines = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
  const log = () => lines().slice(1).map((l) => JSON.parse(l))

  t.is(run('revoke-seeder', '--seeder', SEEDER).status, 0)
  // The process died after the rename, before (or halfway through) its audit line.
  fs.writeFileSync(logFile, '{"op":"rev')
  const retry = run('revoke-seeder', '--seeder', SEEDER)
  t.is(retry.status, 0, retry.stderr)
  t.alike(retry.stdout.split('\n').filter(Boolean), [
    'semeador já estava revogado: ' + SEEDER,
    'lista de semeadores revogados seq 1 gravada em ' + file,
    'publique com: mod publish --file ' + file
  ])
  const list = JSON.parse(fs.readFileSync(file, 'utf8')).list
  t.alike(log(), [{ op: 'revoke', seeder: SEEDER, seq: 1, date: list.date }])
  t.is(run('revoke-seeder', '--seeder', SEEDER).status, 0)
  t.is(log().length, 1, 'logged once per seq')
  t.is(lines()[0], '{"op":"rev', 'the torn line stays on its own')
})

test('revokeSeeder: a failed directory fsync is an error, a platform without one is not', async (t) => {
  await testnet(t)
  const dir = tmpDir(t)
  assoc.initAssociation(dir)
  const original = fs.fsyncSync
  let code = 'EIO'
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory()) {
      const err = new Error('fsync failed')
      err.code = code
      throw err
    }
    return original(fd)
  }
  t.teardown(() => { fs.fsyncSync = original }, { force: true })
  await t.exception(assoc.revokeSeeder(dir, { seeder: SEEDER }), /fsync failed/)
  code = 'EINVAL'
  const r = await assoc.revokeSeeder(dir, { seeder: '0a'.repeat(32) })
  t.is(r.changed, true)
  fs.fsyncSync = original
})

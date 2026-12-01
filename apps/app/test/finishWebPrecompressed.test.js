'use strict'

// finish-web.js writes .br and .gz copies of the large text bundles under
// /_expo/static/ for Caddy's precompressed file_server, without changing the
// release id or the precache list (the server's second run sees the copies).
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { finishWeb, listAssets } = require('../scripts/finish-web')

delete process.env.VARANDA_MEDIA_ORIGIN

const ROOT = process.env.VARANDA_TEST_TMPDIR || fs.mkdtempSync(path.join(os.tmpdir(), 'varanda-precompressed-'))
const CADDYFILE = path.join(__dirname, '..', '..', '..', 'deploy', 'seeder', 'Caddyfile')

const BUNDLE = '_expo/static/js/web/index-0123456789abcdef0123456789abcdef.js'
const CSS = '_expo/static/css/app-0123456789abcdef.css'
const JSON_FILE = '_expo/static/js/web/data.json'
const SVG = '_expo/static/media/logo.svg'
const SMALL = '_expo/static/js/web/small.js'
const EXACT = '_expo/static/js/web/exact.js'
const IMAGE = '_expo/static/media/photo.png'
const OUTSIDE = 'assets/big.js'
const TEXT = (n, seed) => Array.from({ length: n }, (_, i) => seed + ' linha ' + i + ';\n').join('')

const quiet = (fn) => {
  const log = console.log
  console.log = () => {}
  try { return fn() } finally { console.log = log }
}

let count = 0
function makeDist () {
  const dir = path.join(ROOT, 'dist-' + count++)
  const big = TEXT(400, 'x')
  const files = {
    'index.html': '<!DOCTYPE html><html><head><title>Varanda</title></head><body>' + big + '<script src="/' + BUNDLE + '"></script></body></html>',
    'varanda-node.js': TEXT(400, 'module.exports'),
    'manifest.webmanifest': '{"name":"Varanda"}',
    [BUNDLE]: TEXT(800, 'console.log("varanda")'),
    [BUNDLE + '.map']: TEXT(400, '{}'),
    [CSS]: TEXT(300, 'body{color:red}'),
    [JSON_FILE]: '{"k":"' + TEXT(200, 'v').replace(/\n/g, ' ') + '"}',
    [SVG]: '<svg xmlns="http://www.w3.org/2000/svg">' + TEXT(100, '<g/>') + '</svg>',
    [SMALL]: 'console.log(1)\n',
    [EXACT]: 'a'.repeat(1024),
    [IMAGE]: Buffer.alloc(4096, 7),
    [OUTSIDE]: TEXT(300, 'outside')
  }
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content)
  }
  return dir
}

const allFiles = (dir) => {
  const out = {}
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = rel ? rel + '/' + ent.name : ent.name
      if (ent.isDirectory()) walk(path.join(d, ent.name), p)
      else out[p] = fs.readFileSync(path.join(d, ent.name))
    }
  }
  walk(dir, '')
  return out
}

const COMPRESSED = [BUNDLE, CSS, JSON_FILE, SVG]

test('large text bundles under /_expo/static/ get .br and .gz copies that decode to the source', (t) => {
  const dist = makeDist()
  quiet(() => finishWeb(dist))
  for (const rel of COMPRESSED) {
    const source = fs.readFileSync(path.join(dist, rel))
    const written = fs.existsSync(path.join(dist, rel + '.br')) && fs.existsSync(path.join(dist, rel + '.gz'))
    t.ok(written, rel + ': .br and .gz written')
    if (!written) continue
    const br = fs.readFileSync(path.join(dist, rel + '.br'))
    const gz = fs.readFileSync(path.join(dist, rel + '.gz'))
    t.ok(br.length < source.length && gz.length < source.length, rel + ': both copies are smaller')
    t.ok(zlib.brotliDecompressSync(br).equals(source), rel + '.br decodes to the source')
    t.ok(zlib.gunzipSync(gz).equals(source), rel + '.gz decodes to the source')
  }
})

test('no copy for small, non-text or outside files, nor for index.html, sw.js and the node copies', (t) => {
  const dist = makeDist()
  const { version } = quiet(() => finishWeb(dist))
  const files = Object.keys(allFiles(dist))
  const copies = files.filter((f) => /\.(br|gz)(\.tmp)?$/.test(f)).sort()
  t.alike(copies, COMPRESSED.flatMap((f) => [f + '.br', f + '.gz']).sort(), 'only the four large text bundles have copies')
  for (const rel of [SMALL, EXACT, IMAGE, OUTSIDE, BUNDLE + '.map', 'index.html', 'sw.js', 'varanda-node.js', 'varanda-node-' + version + '.js']) {
    t.ok(fs.statSync(path.join(dist, rel)).size > 0, rel + ' exists')
    t.absent(fs.existsSync(path.join(dist, rel + '.br')) || fs.existsSync(path.join(dist, rel + '.gz')), 'no copy of ' + rel)
  }
  t.ok(fs.statSync(path.join(dist, 'index.html')).size > 1024, 'index.html is large enough to be compressed if it were eligible')
  t.ok(fs.statSync(path.join(dist, 'sw.js')).size > 1024, 'sw.js is large enough to be compressed if it were eligible')
})

test('release id, precache list and sw.js are the same with and without copies in dist', (t) => {
  const plain = makeDist()
  const first = quiet(() => finishWeb(plain))
  const firstWorker = fs.readFileSync(path.join(plain, 'sw.js'))
  t.ok(fs.existsSync(path.join(plain, BUNDLE + '.br')), 'the first run wrote copies')
  t.absent(listAssets(plain).some((u) => /\.(br|gz)$/.test(u)), 'listAssets skips the copies')

  // The server's second run starts from a dist that already has them, plus a
  // temporary name an interrupted write could leave behind.
  fs.writeFileSync(path.join(plain, BUNDLE + '.br.tmp'), 'torn')
  const second = quiet(() => finishWeb(plain))
  t.is(second.version, first.version, 'same release id')
  t.alike(second.entries, first.entries, 'same precache entries')
  t.ok(fs.readFileSync(path.join(plain, 'sw.js')).equals(firstWorker), 'sw.js byte for byte')

  const fresh = makeDist()
  const other = quiet(() => finishWeb(fresh))
  t.is(other.version, first.version, 'a dist that never had copies gets the same release id')
  t.alike(other.entries, first.entries, 'and the same precache entries')
})

test('copies already in dist are never listed nor hashed', (t) => {
  const clean = makeDist()
  const expected = quiet(() => finishWeb(clean))
  const planted = makeDist()
  for (const rel of COMPRESSED) {
    const source = fs.readFileSync(path.join(planted, rel))
    fs.writeFileSync(path.join(planted, rel + '.br'), zlib.brotliCompressSync(source))
    fs.writeFileSync(path.join(planted, rel + '.gz'), zlib.gzipSync(source))
  }
  fs.writeFileSync(path.join(planted, BUNDLE + '.gz.tmp'), 'torn')
  const got = quiet(() => finishWeb(planted))
  t.is(got.version, expected.version, 'same release id')
  t.alike(got.entries, expected.entries, 'same precache entries')
  t.ok(fs.readFileSync(path.join(planted, 'sw.js')).equals(fs.readFileSync(path.join(clean, 'sw.js'))), 'same sw.js')
})

test('a .gz with no eligible source is an ordinary asset', (t) => {
  const dist = makeDist()
  fs.writeFileSync(path.join(dist, '_expo/static/media/pack.gz'), Buffer.from([0x1f, 0x8b, 8, 0]))
  fs.writeFileSync(path.join(dist, SMALL + '.gz'), Buffer.from([0x1f, 0x8b, 8, 1]))
  const assets = listAssets(dist)
  t.ok(assets.includes('/_expo/static/media/pack.gz'), 'no source at all')
  t.ok(assets.includes('/' + SMALL + '.gz'), 'its source is too small to be compressed')
})

test('every precached url is still in dist after the copies are written', (t) => {
  const dist = makeDist()
  fs.writeFileSync(path.join(dist, SMALL + '.br'), Buffer.from([1, 2, 3]))
  fs.writeFileSync(path.join(dist, SMALL + '.gz'), Buffer.from([0x1f, 0x8b, 8, 1]))
  const { entries } = quiet(() => finishWeb(dist))
  t.ok(entries.some((e) => e.url === '/' + SMALL + '.br'), 'a copy of a small source is precached as an asset')
  const missing = entries.filter((e) => !fs.existsSync(path.join(dist, e.url)))
  t.alike(missing.map((e) => e.url), [], 'no precached url was removed')
})

test('a rerun rewrites the copies with the same bytes', (t) => {
  const dist = makeDist()
  quiet(() => finishWeb(dist))
  const before = allFiles(dist)
  fs.writeFileSync(path.join(dist, CSS + '.gz'), 'stale')
  fs.writeFileSync(path.join(dist, BUNDLE + '.br'), 'stale')
  quiet(() => finishWeb(dist))
  const after = allFiles(dist)
  t.alike(Object.keys(after).sort(), Object.keys(before).sort(), 'the same files')
  for (const [name, bytes] of Object.entries(before)) {
    t.ok(after[name].equals(bytes), name + ' byte for byte')
  }
})

test('Caddyfile: only the SPA file_server serves precompressed br then gzip', (t) => {
  const lines = fs.readFileSync(CADDYFILE, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l))
  const pre = lines.map((l, i) => [l.trim(), i]).filter(([l]) => l.startsWith('precompressed'))
  t.is(pre.length, 1, 'one precompressed line')
  t.is(pre[0][0], 'precompressed br gzip', 'br first, then gzip')
  t.is(lines[pre[0][1] - 1].trim(), 'file_server {', 'inside a file_server block')
  const spa = lines.findIndex((l) => l === '\thandle {')
  const spaEnd = lines.findIndex((l, i) => i > spa && l === '\t}')
  t.ok(spa !== -1 && pre[0][1] > spa && pre[0][1] < spaEnd, 'in the SPA handle')
  t.ok(lines.some((l) => l.trim() === 'encode zstd gzip'), 'on-the-fly encode stays for everything else')
})

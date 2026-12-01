'use strict'

// Finishes the web export after `expo export --platform web`: renders the
// service worker template (scripts/sw.js) into dist/sw.js with this release's
// id and precache list, and marks dist/index.html with the same release id
// (<meta name="varanda-release">) so the worker can refuse an index.html
// from another release while it installs. It also copies varanda-node.js to
// varanda-node-<release>.js, the name the page loads (src/client/browser.js
// nodeScriptUrl): a page, cached shell included, then only ever runs the node
// of its own release, and that copy, not varanda-node.js, is precached.
// The page preloads that copy from its head, before the main bundle runs.
// When the deploy sets VARANDA_MEDIA_ORIGIN (an https origin the media CDN
// answers from), it is validated here and written into the worker, which adds
// it to connect-src of the offline shell CSP (only that directive); it is
// also part of the release id, so a new origin is a new release. The
// published web image is built without one: on servers that install it
// (deploy/seeder/update.sh, aplicar_origem_midia), the seeder image of the
// same release runs this file again on a copy of that app with the server's
// origin, so it must keep needing only Node's built-ins.
// Last, it writes a brotli (.br) and a gzip (.gz) copy next to each large
// text bundle under /_expo/static/, which Caddy serves as they are instead of
// compressing every response. Only there: update.sh copies back just
// index.html, sw.js and varanda-node-<release>.js from the server's run, so a
// copy of one of those would go stale. Those copies are never listed, so
// they change neither the release id nor the precache list.
// Usage: node scripts/finish-web.js [dist] -> prints one summary line, exit 0/1.
// Running it twice on the same dist yields byte-identical files.

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const zlib = require('zlib')

const VERSION_TOKEN = '__VARANDA_VERSION__'
const PRECACHE_TOKEN = '__VARANDA_PRECACHE__'
const MEDIA_ORIGIN_TOKEN = '__VARANDA_MEDIA_ORIGIN__'
const RELEASE_META_RE = /<meta name="varanda-release" content="[^"]*">/g
const NODE_PRELOAD_RE = /<link rel="preload" as="script" href="\/varanda-node-[0-9a-f]{16}\.js">/g
const EXCLUDED = new Set(['/metadata.json', '/sw.js', '/version.json'])
const NODE_FILE = '/varanda-node.js'
// A release copy left by an earlier run: never listed, so a second run hashes
// the same files, and replaced by this run's copy.
const RELEASE_NODE_RE = /^\/varanda-node-[0-9a-f]{16}\.js$/
const releaseNodePath = (version) => '/varanda-node-' + version + '.js'

// The prefix is what keeps index.html, sw.js and the node copies, all at the
// root, from ever getting a compressed copy. Below 1 KiB a copy saves less
// than it costs to look up.
const PRECOMPRESS_PREFIX = '/_expo/static/'
const PRECOMPRESS_EXT_RE = /\.(js|css|json|svg)$/
const PRECOMPRESS_MIN_BYTES = 1024
// A compressed copy, or the temporary name it is written under first (left
// behind if the process dies mid-write).
const COPY_RE = /\.(br|gz)(\.tmp)?$/

const precompressible = (relPath, size) =>
  relPath.startsWith(PRECOMPRESS_PREFIX) && PRECOMPRESS_EXT_RE.test(relPath) && size > PRECOMPRESS_MIN_BYTES

// True for a copy this script writes (or its temporary name): the source is
// a regular file it would compress. A .gz with no such source is an asset.
function isCompressedCopy (distDir, relPath) {
  const m = relPath.match(COPY_RE)
  if (!m || !relPath.startsWith(PRECOMPRESS_PREFIX)) return false
  const source = relPath.slice(0, -m[0].length)
  let st
  try {
    st = fs.lstatSync(path.join(distDir, source))
  } catch {
    return false
  }
  return st.isFile() && precompressible(source, st.size)
}

// https://host[:port] and nothing else: lowercase DNS labels, no path (not even
// a trailing slash), query, fragment, userinfo, wildcard or IP literal in
// brackets. scripts/sw.js checks the same shape again before using it.
const MEDIA_ORIGIN_RE = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/

// '' (or undefined) means no media origin; anything else must be a valid one.
function validateMediaOrigin (value) {
  if (value === undefined || value === '') return ''
  const port = typeof value === 'string' ? value.match(/:([0-9]+)$/) : null
  if (typeof value !== 'string' || !MEDIA_ORIGIN_RE.test(value) || (port && (Number(port[1]) < 1 || Number(port[1]) > 65535))) {
    throw new Error('VARANDA_MEDIA_ORIGIN inválido: use só https://host[:porta] em minúsculas, sem caminho, barra final, consulta, fragmento, usuário nem curinga (recebido: ' + JSON.stringify(value) + ')')
  }
  return value
}

const sha256hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

// Every regular file under distDir as a sorted root-relative POSIX path,
// except Expo's metadata.json, the worker itself and source maps. A
// version.json left in dist by build-web.sh is neither precached nor part of
// the release hash, so the same source yields the same release id whatever
// commit is stamped there. The messenger preview images under /og/ are only
// fetched by link-preview crawlers, so no install downloads them. The
// compressed copies are left out too: the server's second run finds them in
// dist and must hash the same files as the build did.
function listAssets (distDir) {
  const out = []
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel + '/' + ent.name
      if (ent.isDirectory()) {
        walk(path.join(dir, ent.name), relPath)
      } else if (ent.isFile() && !EXCLUDED.has(relPath) && !RELEASE_NODE_RE.test(relPath) && !ent.name.endsWith('.map') && !relPath.startsWith('/og/') && !isCompressedCopy(distDir, relPath)) {
        out.push(relPath)
      }
    }
  }
  walk(distDir, '')
  return out.sort()
}

// Fills the template's three tokens. The leading `/* global ... */` line names
// them for the linter only; they are dropped from it so the comment does not
// receive the precache list.
function renderWorker (template, { version, assets, mediaOrigin = '' }) {
  let text = template
  const firstLine = text.slice(0, text.indexOf('\n') + 1)
  if (firstLine.startsWith('/* global')) {
    const cleaned = firstLine.replace(/,\s*__VARANDA_(VERSION|PRECACHE|MEDIA_ORIGIN)__/g, '')
    text = cleaned + text.slice(firstLine.length)
  }
  for (const token of [VERSION_TOKEN, PRECACHE_TOKEN, MEDIA_ORIGIN_TOKEN]) {
    if (!text.includes(token)) throw new Error('sw.js template is missing ' + token)
  }
  return text
    .split(VERSION_TOKEN).join(JSON.stringify(version))
    .split(PRECACHE_TOKEN).join(JSON.stringify(assets))
    .split(MEDIA_ORIGIN_TOKEN).join(JSON.stringify(validateMediaOrigin(mediaOrigin)))
}

function requireFiles (distDir) {
  for (const name of ['index.html', 'varanda-node.js', 'manifest.webmanifest']) {
    if (!fs.existsSync(path.join(distDir, name))) {
      throw new Error('exportação web incompleta: falta ' + name + ' em ' + distDir)
    }
  }
  const bundleDir = path.join(distDir, '_expo', 'static', 'js', 'web')
  const bundles = fs.existsSync(bundleDir) ? fs.readdirSync(bundleDir).filter((n) => n.endsWith('.js')) : []
  if (bundles.length === 0) {
    throw new Error('exportação web incompleta: nenhum _expo/static/js/web/*.js em ' + distDir)
  }
}

// Each copy goes to a temporary name in the same directory and is renamed
// into place, so a reader never sees a torn copy; a rerun replaces it.
function writeAtomic (file, bytes) {
  const tmp = file + '.tmp'
  try {
    fs.writeFileSync(tmp, bytes)
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

function writeCompressedCopies (distDir, assets) {
  // Only the sources this run compresses: a .br or .gz next to any other file
  // is an ordinary asset (isCompressedCopy), already precached as one.
  const sources = assets.filter((url) => precompressible(url, fs.lstatSync(path.join(distDir, url)).size))
  // Copies from an earlier run go first, so that if this run stops halfway
  // every copy left in dist matches its source byte for byte.
  for (const url of sources) {
    for (const ext of ['.br', '.gz']) fs.rmSync(path.join(distDir, url + ext), { force: true })
  }
  for (const url of sources) {
    const file = path.join(distDir, url)
    const bytes = fs.readFileSync(file)
    writeAtomic(file + '.br', zlib.brotliCompressSync(bytes, {
      params: {
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: bytes.length
      }
    }))
    writeAtomic(file + '.gz', zlib.gzipSync(bytes, { level: 9 }))
  }
}

function finishWeb (distDir, templateFile = path.join(__dirname, 'sw.js'), { mediaOrigin = process.env.VARANDA_MEDIA_ORIGIN } = {}) {
  const origin = validateMediaOrigin(mediaOrigin)
  requireFiles(distDir)
  const template = fs.readFileSync(templateFile)
  const indexFile = path.join(distDir, 'index.html')
  // Strip generated release tags so a second run hashes the same bytes.
  const index = fs.readFileSync(indexFile, 'utf8').replace(RELEASE_META_RE, '').replace(NODE_PRELOAD_RE, '')

  const assets = listAssets(distDir)
  const hash = crypto.createHash('sha256')
  hash.update(sha256hex(template) + '\n')
  // Only when set, so a deploy without an origin keeps its release id.
  if (origin) hash.update('media-origin\n' + origin + '\n')
  const entries = []
  for (const url of assets) {
    const bytes = url === '/index.html' ? Buffer.from(index, 'utf8') : fs.readFileSync(path.join(distDir, url))
    const digest = sha256hex(bytes)
    hash.update(url + '\n' + digest + '\n')
    // /index.html gets its final hash below, once the release tags are in.
    entries.push({ url, sha256: url === '/index.html' ? null : digest })
  }
  const version = hash.digest('hex').slice(0, 16)

  if (!index.includes('</head>')) throw new Error('exportação web inválida: index.html sem </head>')
  const nodePath = releaseNodePath(version)
  // Match loadNode's script attributes so the browser reuses the preload.
  const preload = '<link rel="preload" as="script" href="' + nodePath + '">'
  const marked = index.replace('</head>', '<meta name="varanda-release" content="' + version + '">' + preload + '</head>')
  // The worker also checks the final index.html byte for byte: a copy torn by
  // an in-place deploy can already carry the release meta. The version does
  // not depend on sw.js, so this hash can go into it.
  const indexEntry = entries.find((e) => e.url === '/index.html')
  if (indexEntry) indexEntry.sha256 = sha256hex(Buffer.from(marked, 'utf8'))
  // The release copy has the same bytes, so the same hash; the version
  // covers varanda-node.js under its plain name.
  // requireFiles only checks that the name exists: a directory or a link
  // there is not listed.
  const nodeEntry = entries.find((e) => e.url === NODE_FILE)
  if (!nodeEntry) throw new Error('exportação web inválida: varanda-node.js não é um arquivo comum em ' + distDir)
  nodeEntry.url = nodePath
  const worker = renderWorker(template.toString('utf8'), { version, assets: entries, mediaOrigin: origin })
  for (const name of fs.readdirSync(distDir)) {
    if (RELEASE_NODE_RE.test('/' + name) && '/' + name !== nodePath) fs.rmSync(path.join(distDir, name))
  }
  fs.copyFileSync(path.join(distDir, NODE_FILE), path.join(distDir, nodePath))
  fs.writeFileSync(indexFile, marked)
  fs.writeFileSync(path.join(distDir, 'sw.js'), worker)
  // After the release is complete: a failure here leaves a working release
  // with fewer copies, which Caddy answers by compressing on the fly.
  writeCompressedCopies(distDir, assets)

  const bytes = Buffer.byteLength(worker)
  console.log('sw.js: ' + bytes + ' bytes, ' + entries.length + ' arquivos, versão ' + version)
  return { version, bytes, entries }
}

function main () {
  const distDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..', 'dist')
  try {
    finishWeb(distDir)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}

if (require.main === module) main()

module.exports = { listAssets, renderWorker, finishWeb, releaseNodePath, validateMediaOrigin }

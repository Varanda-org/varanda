const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const repoRoot = path.resolve(__dirname, '../../..')
const CADDYFILE = path.join(repoRoot, 'deploy/seeder/Caddyfile')

// The production Caddyfile, checked with line and string rules (no Caddy in
// the test run). Comment lines are dropped so prose cannot satisfy or trip a rule.
const lines = fs.readFileSync(CADDYFILE, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l))
const code = lines.join('\n')

const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' wss://{$VARANDA_DOMAIN}; " +
  'frame-src https://www.youtube-nocookie.com https://w.soundcloud.com https://open.spotify.com https://embed.music.apple.com; ' +
  "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; " +
  "object-src 'none'"

// With VARANDA_MEDIA_ORIGIN set, the origin goes at the END of connect-src
// only, after a space (the edge is reached through fetch() and the verified
// bytes are shown as blob: URLs). The app's service worker builds its shell
// CSP the same way, so the two match byte for byte.
const MEDIA = '{$VARANDA_MEDIA_ORIGIN:}'
const CSP_MEDIA = CSP.split('; ').map((d) => /^connect-src /.test(d) ? d + ' ' + MEDIA : d).join('; ')

function count (s) {
  return code.split(s).length - 1
}

// The lines of the block opened by the first line equal to `head` (trimmed),
// up to its closing brace at the same indentation.
function block (head) {
  const start = lines.findIndex((l) => l.trim() === head)
  if (start === -1) return []
  const indent = lines[start].match(/^\s*/)[0]
  const end = lines.findIndex((l, i) => i > start && l === indent + '}')
  return lines.slice(start, end === -1 ? lines.length : end + 1)
}

// The Bunny pre-check route inside handle /media/* (/media/precheck-* with
// X-Varanda-Precheck: 1) only echoes what the limit reads; counts of who reads
// an address header leave it out.
const PRECHECK = 'handle @conferencia {'

function countOutsidePrecheck (s) {
  const start = lines.findIndex((l) => l.trim() === PRECHECK)
  const len = block(PRECHECK).length
  const rest = start === -1 ? code : lines.filter((l, i) => i < start || i >= start + len).join('\n')
  return rest.split(s).length - 1
}

test('Caddyfile: CSP unchanged, scripts only from self', (t) => {
  const csp = lines.filter((l) => /^\s*(header @\w+ >?)?Content-Security-Policy\s/.test(l)).map((l) => l.trim())
  t.is(csp.length, 2, 'two Content-Security-Policy lines, one per matcher')
  t.is(csp[0], 'header @semMidia >Content-Security-Policy "' + CSP + '"', 'unset: the CSP is the same as ever, byte for byte')
  t.is(csp[1], 'header @comMidia >Content-Security-Policy "' + CSP_MEDIA + '"', 'set: the media origin is appended to connect-src only')
  t.is(CSP_MEDIA.split('; ').filter((d, i) => d !== CSP.split('; ')[i]).length, 1, 'exactly one directive differs')
  t.ok(CSP_MEDIA.includes("img-src 'self' data: blob:;") && CSP_MEDIA.includes("media-src 'self' blob:;"), 'img-src and media-src are unchanged')
  t.ok(CSP_MEDIA.includes('connect-src \'self\' wss://{$VARANDA_DOMAIN} {$VARANDA_MEDIA_ORIGIN:};'), 'connect-src ends with the media origin')
  t.is(lines.filter((l) => l.trim() === '@semMidia expression {env.VARANDA_MEDIA_ORIGIN} == ""').length, 1, '@semMidia defined once, in the site block')
  t.is(lines.filter((l) => l.trim() === '@comMidia expression {env.VARANDA_MEDIA_ORIGIN} != ""').length, 1, '@comMidia defined once, in the site block')
  const scriptSrc = CSP.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src'))
  t.ok(CSP.includes("script-src 'self' 'wasm-unsafe-eval'"), 'script-src self and wasm only')
  t.absent(scriptSrc.includes("'unsafe-inline'"), "no 'unsafe-inline' for scripts")
  const directive = (name) => CSP.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' '))
  t.ok(directive('img-src').split(/\s+/).includes('blob:'), 'img-src allows blob: (decrypted chat photos)')
  t.is(directive('media-src'), "media-src 'self' blob:", 'media-src: self and blob: only (voice playback from local copies)')
})

// The security headers live in one snippet, imported by the site block and
// by handle_errors: Caddy defers the header block (it deletes Server) until
// the response is written, and an error (file_server 404, rate_limit 429,
// proxy 502) is answered without that writer, so without handle_errors those
// responses would go out with no CSP, nosniff or frame-ancestors.
test('Caddyfile: security headers in one snippet, imported by the site and by handle_errors', (t) => {
  const snippet = block('(cabecalhos_seguranca) {')
  t.ok(snippet.length > 0, 'snippet (cabecalhos_seguranca)')
  t.is(lines.filter((l) => l.trim() === '(cabecalhos_seguranca) {').length, 1, 'defined once')
  t.is(snippet[0], '(cabecalhos_seguranca) {', 'top-level snippet, outside the site block')
  const text = snippet.map((l) => l.trim())
  t.ok(text.includes('header @semMidia >Content-Security-Policy "' + CSP + '"'), 'the CSP is in the snippet')
  t.ok(text.includes('header @comMidia >Content-Security-Policy "' + CSP_MEDIA + '"'), 'the CSP with the media origin is in the snippet')
  t.ok(text.includes('X-Content-Type-Options "nosniff"'), 'nosniff is in the snippet')
  t.ok(text.includes('X-Frame-Options "DENY"'), 'X-Frame-Options is in the snippet')
  t.ok(text.includes('Strict-Transport-Security "max-age=31536000"'), 'HSTS is in the snippet')
  t.ok(text.includes('Referrer-Policy "no-referrer"'), 'Referrer-Policy is in the snippet')
  t.ok(text.includes('Permissions-Policy "camera=(), microphone=(self), geolocation=()"'), 'Permissions-Policy is in the snippet')
  t.ok(text.includes('-Server'), 'Server removed in the snippet')
  t.is(lines.filter((l) => /^\s*header @\w+ >?Content-Security-Policy\s/.test(l)).length, 2, 'the CSP is set only in the two matcher lines')
  // Deferred (the '>' prefix) like '-Server': the CSP is SET when the response is written and replaces
  // the CSP an upstream sends, as on main; an immediate header would be Added next to it (two policies).
  t.is(lines.filter((l) => /^\s*header @\w+ Content-Security-Policy\s/.test(l)).length, 0, 'no CSP line is an immediate header: both are deferred with >')
  for (const h of ['X-Content-Type-Options', 'X-Frame-Options', 'Strict-Transport-Security', 'Referrer-Policy', 'Permissions-Policy']) {
    t.is(lines.filter((l) => new RegExp('^\\s*' + h + '\\s').test(l)).length, 1, h + ' set only once in the file')
  }
  const siteStart = lines.findIndex((l) => l.startsWith('{$VARANDA_DOMAIN}'))
  t.ok(siteStart > lines.indexOf('(cabecalhos_seguranca) {'), 'snippet defined before the site block')
  const imports = lines.map((l, i) => [l, i]).filter(([l]) => l.trim() === 'import cabecalhos_seguranca')
  t.is(imports.length, 2, 'imported exactly twice')
  t.ok(imports.some(([l, i]) => l === '\timport cabecalhos_seguranca' && i > siteStart), 'imported at the top level of the site block')
  t.is(count('handle_errors'), 1, 'one handle_errors')
  const errors = block('handle_errors {')
  t.is(errors[0], '\thandle_errors {', 'site-level handle_errors')
  t.alike(errors.slice(1, -1).map((l) => l.trim()), ['import cabecalhos_seguranca', '@erroMidia path /media/*', 'header @erroMidia Cache-Control "no-store"'],
    'handle_errors imports the security headers and makes the errors of /media/* no-store, nothing else')
  t.ok(siteStart !== -1 && lines.indexOf('\thandle_errors {') > siteStart, 'handle_errors inside the site block')
  // The 404 no-store is set before the error and stays on the response.
  t.ok(lines.some((l) => l.trim() === 'header @ausenteArquivo Cache-Control "no-store"'), 'missing file 404 keeps no-store')
  t.ok(lines.some((l) => l.trim() === 'header @ausenteApp Cache-Control "no-store"'), 'missing index.html 404 keeps no-store')
})

test('Caddyfile: camera off, microphone only for self', (t) => {
  t.is(count('camera=()'), 1, 'camera=() exactly once')
  t.is(count('camera=('), 1, 'no other camera allowlist')
  const pp = lines.filter((l) => /^\s*Permissions-Policy\s/.test(l))
  t.is(count('microphone=('), 1, 'one microphone allowlist')
  t.is(pp.length, 1, 'one Permissions-Policy line')
  t.is(pp[0].trim(), 'Permissions-Policy "camera=(), microphone=(self), geolocation=()"', 'Permissions-Policy string')
})

test('Caddyfile: existing blocks kept', (t) => {
  t.ok(lines.some((l) => l.trim() === 'admin off'), 'admin off')
  t.ok(block('handle /seeder {').length > 0, 'handle /seeder')
  const json = block('handle /varanda.json {')
  t.ok(json.length > 0, 'handle /varanda.json')
  t.ok(json.some((l) => l.trim() === 'header Cache-Control "no-store"'), '/varanda.json is no-store')
})

// The /seeder and account proxies hold the dial for up to 5 s while a deploy
// restarts or hands off the service. The other ws-port handles get no retry: a
// held HTTP request would only meet the seeder's 503 until it is ready.
test('Caddyfile: /seeder and account proxies retry the dial for 5 s', (t) => {
  const seeder = block('handle /seeder {')
  const seederStart = lines.indexOf(seeder[0])
  const wsProxy = 'reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'
  const accountProxy = 'reverse_proxy 127.0.0.1:{$VARANDA_ACCOUNT_PORT} {'
  t.is(seeder.filter((l) => l.trim() === wsProxy).length, 1, 'one WebSocket proxy in handle /seeder')
  t.is(lines.filter((l) => l.trim() === accountProxy).length, 6, 'six account proxies')

  const retry = ['lb_try_duration 5s', 'lb_try_interval 250ms']
  for (const [open, line] of lines.entries()) {
    const head = line.trim()
    if (head !== wsProxy && head !== accountProxy) continue
    const indent = line.match(/^\s*/)[0]
    const close = lines.findIndex((l, i) => i > open && l === indent + '}')
    const inSeeder = open > seederStart && open < seederStart + seeder.length - 1
    const label = inSeeder ? '/seeder proxy' : head
    t.ok(close > open, label + ' closes')
    const settings = lines.slice(open + 1, close).map((l) => l.trim()).filter((l) => l.startsWith('lb_try_'))
    t.alike(settings.sort(), head === accountProxy || inSeeder ? retry : [], label + ' dial retry settings')
  }
  t.is(lines.filter((l) => l.includes('lb_try_')).length, 14, 'lb_try_ only in the 7 expected proxies')
  const heads = lines.map((l) => l.trim()).filter((l) => l.startsWith('reverse_proxy'))
  t.ok(heads.every((h) => h === wsProxy || h === accountProxy), 'every reverse_proxy is a known form')
  t.absent(lines.some((l) => /^\s*lb_retries(?:\s|$)/.test(l)), 'no lb_retries anywhere')
})

// The seeder shares its connection slots by client address and reads it from
// X-Forwarded-For only on a loopback connection. Caddy must set the header to
// the address it saw, replacing whatever the client sent.
test('Caddyfile: /seeder sets X-Forwarded-For to the client address inside its reverse_proxy', (t) => {
  const seeder = block('handle /seeder {')
  const open = seeder.findIndex((l) => l.trim() === 'reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {')
  t.ok(open !== -1, 'reverse_proxy to VARANDA_WS_PORT')
  const indent = seeder[open].match(/^\s*/)[0]
  const close = seeder.findIndex((l, i) => i > open && l === indent + '}')
  const proxy = seeder.slice(open, close + 1)
  // The connection address, never {client_ip}: /seeder is not behind the CDN, so a forwarded
  // X-Forwarded-For (another tenant of the same CDN can send one) must not choose the slot.
  t.is(proxy.filter((l) => l.trim() === 'header_up X-Forwarded-For {remote_host}').length, 1, 'X-Forwarded-For set to {remote_host}')
  t.absent(seeder.some((l) => l.includes('{client_ip}')), '/seeder never reads {client_ip}')
  t.is(seeder.filter((l) => /x-forwarded-for/i.test(l)).length, 1, 'no other X-Forwarded-For rule in handle /seeder')
})

// A CDN in front adds its own client-address headers, and a client behind none
// can send them too: no upstream ever receives one.
test('Caddyfile: every reverse_proxy strips the client address headers a CDN adds, besides X-Real-Ip', (t) => {
  const strip = ['X-Real-Ip', 'Forwarded', 'CF-Connecting-IP', 'True-Client-IP', 'Fastly-Client-IP', 'X-Client-IP']
  const proxies = lines.map((l, i) => [l, i]).filter(([l]) => l.trim().startsWith('reverse_proxy '))
  t.is(proxies.length, 13, 'the 13 reverse_proxy blocks')
  for (const [head, i] of proxies) {
    const indent = head.match(/^\s*/)[0]
    const close = lines.findIndex((l, j) => j > i && l === indent + '}')
    const body = lines.slice(i + 1, close).map((l) => l.trim())
    for (const h of strip) t.ok(body.includes('header_up -' + h), 'proxy at line ' + (i + 1) + ' strips ' + h)
  }
  // The ones that stripped X-Forwarded-For before still do (the /seeder one sets it).
  t.is(count('header_up -X-Forwarded-For'), 12, 'X-Forwarded-For still stripped by the 12 other proxies')
  t.is(count('header_up -Forwarded\n'), 13, 'Forwarded stripped by all 13')
})

// The CDN secret (X-Varanda-Edge) never reaches the seeder: the /media/*
// proxy, the only route the CDN reaches, strips it.
test('Caddyfile: the /media/* proxy strips the CDN secret header', (t) => {
  const media = block('handle /media/* {')
  const open = media.findIndex((l) => l.trim() === 'reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {')
  t.ok(open !== -1, 'the /media/* reverse_proxy')
  const indent = media[open].match(/^\s*/)[0]
  const close = media.findIndex((l, i) => i > open && l === indent + '}')
  const body = media.slice(open + 1, close).map((l) => l.trim())
  t.ok(body.includes('header_up -X-Varanda-Edge'), 'header_up -X-Varanda-Edge inside the /media/* proxy')
  t.is(count('header_up -X-Varanda-Edge'), 1, 'and only there (any other route answers 403 to the header first)')
})

// An error from /media/* (the rate limit's 429, a 502 from the proxy) never
// gets cached by a CDN: no-store, with the security headers of any error.
test('Caddyfile: errors from /media/* are no-store', (t) => {
  const h = block('handle_errors {').map((l) => l.trim())
  t.ok(h.includes('import cabecalhos_seguranca'), 'handle_errors keeps the security headers')
  t.ok(h.includes('@erroMidia path /media/*'), 'a matcher for /media/*')
  t.ok(h.includes('header @erroMidia Cache-Control "no-store"'), 'no-store on its errors')
  t.is(h.filter((l) => /Cache-Control/.test(l)).length, 1, 'and only there')
})

// The AI triage route on the seeder is loopback-only (the account service
// calls it directly on 127.0.0.1): Caddy never exposes it.
test('Caddyfile: the triage route is not exposed', (t) => {
  t.absent(lines.some((l) => /^\s*handle\s+\/moderation-post/.test(l)), 'no handle /moderation-post')
  t.is(count('moderation-post'), 0, 'moderation-post never mentioned outside comments')
  t.absent(lines.some((l) => /^\s*handle\s+\/moderation-group-post/.test(l)), 'no handle /moderation-group-post')
  t.is(count('moderation-group-post'), 0, 'moderation-group-post never mentioned outside comments')
  t.absent(lines.some((l) => /^\s*handle\s+\/moderation/.test(l)), 'no handle for any /moderation route')
})

// The push relay route on the account service is loopback-only (the seeder
// calls it directly on 127.0.0.1), and the VAPID key file never leaves the
// account volume: Caddy exposes neither.
test('Caddyfile: the push relay route is not exposed', (t) => {
  t.absent(lines.some((l) => /^\s*handle\s+\S*push-event/.test(l)), 'no handle for push-event')
  t.is(count('push-event'), 0, 'push-event never mentioned outside comments')
  t.is(count('push-vapid'), 0, 'push-vapid never mentioned outside comments')
})

test('Caddyfile: cache headers', (t) => {
  // Hashed files never change: one year, immutable. The deploy installs
  // each file by copy and atomic rename, so a torn file is never served.
  const imutavel = 'Cache-Control "public, max-age=31536000, immutable"'
  t.is(count('immutable'), 3, 'immutable only on the two hashed matchers and on the /media s-maxage match')
  // Only a file that exists gets the year: /assets/nodot would be the app's
  // index.html (a path without a dot is an app route) and sit a year in cache.
  const hp = block('@hashedPath {').map((l) => l.trim())
  t.ok(hp.includes('path /_expo/static/* /assets/*'), '@hashedPath is /_expo/static/* and /assets/*')
  t.ok(hp.includes('file {') && hp.includes('root /srv/web'), '@hashedPath only matches an existing file in /srv/web, like the file_server')
  // Caddy's file matcher also accepts an existing directory when the path ends
  // in '/': /_expo/static/js/web/ would be the app's index.html, a year in cache.
  t.ok(hp.includes('not path */'), '@hashedPath needs a real file name: a path ending in / (a directory) is never immutable')
  t.ok(lines.some((l) => l.trim() === 'header @hashedPath ' + imutavel), '@hashedPath is immutable')
  t.ok(lines.some((l) => l.trim() === '@hashedNode path_regexp ^/varanda-node-[0-9a-f]+\\.js$'), '@hashedNode is /varanda-node-<hex>.js')
  t.ok(lines.some((l) => l.trim() === 'header @hashedNode ' + imutavel), '@hashedNode is immutable')
  // The only other max-age is the HSTS one.
  t.absent(lines.some((l) => l.includes('max-age') && !l.includes('immutable') && !/^\s*Strict-Transport-Security\s/.test(l)),
    'no other max-age outside Strict-Transport-Security')
  const m = block('@mutavel {')
  t.ok(m.some((l) => l.trim() === 'not path /_expo/static/* /assets/*') && m.some((l) => l.trim() === 'not path_regexp ^/varanda-node-[0-9a-f]+\\.js$'), '@mutavel leaves the hashed files out')
  // ...so a hashed path that is not a file (/assets/nodot, rewritten to the
  // app's index.html) needs its own no-cache, and must come before the no-store of the 404s.
  const ha = block('@hashedAusente {').map((l) => l.trim())
  // The exact complement of @hashedPath inside the two prefixes: not (a file AND not ending in /),
  // so /_expo/static/js/web/ and /assets/ (directories) are no-cache too.
  t.ok(ha.includes('path /_expo/static/* /assets/*') && ha.includes('not {') && ha.includes('file {') && ha.includes('root /srv/web') && ha.includes('not path */'),
    '@hashedAusente is a hashed path that is not (a file not ending in /)')
  t.ok(ha.indexOf('not {') < ha.indexOf('file {') && ha.indexOf('file {') < ha.indexOf('not path */'), '@hashedAusente nests the file matcher and not path */ in one not')
  const hai = lines.findIndex((l) => l.trim() === 'header @hashedAusente Cache-Control "no-cache"')
  t.ok(hai !== -1 && hai < lines.findIndex((l) => l.trim() === 'header @ausenteArquivo Cache-Control "no-store"'), 'a hashed path that is not a file is no-cache, never immutable')
  // Caddy's `not` takes matcher modules, never a named matcher: `not @x` fails to adapt.
  t.absent(lines.some((l) => /^not @/.test(l.trim())), 'no named matcher inside a not')

  // Everything else served from /srv/web (index.html, sw.js, manifest) is no-cache.
  t.ok(lines.some((l) => l.trim() === 'header @mutavel Cache-Control "no-cache"'), '@mutavel is no-cache')
  const mutavel = block('@mutavel {').filter((l) => /^\s*not path\s/.test(l) && l.trim() !== 'not path /_expo/static/* /assets/*')
  t.is(mutavel.length, 1, 'one not path line in @mutavel')
  t.alike(mutavel[0].trim().split(/\s+/).slice(2).sort(), ['/.well-known/*', '/account/*', '/blob/*', '/f/*', '/index/*', '/media/*', '/p/*', '/seeder', '/varanda.json'],
    '@mutavel excludes exactly /varanda.json, /.well-known/*, /seeder, /account/*, /media/*, /blob/*, /index/*, /f/* and /p/*')

  // Every 404 is no-store: a missing file with an extension, or a missing
  // index.html behind an app route.
  const arquivo = block('@ausenteArquivo {')
  t.ok(arquivo.some((l) => l.trim() === 'path *.*'), '@ausenteArquivo covers paths with an extension')
  t.ok(arquivo.some((l) => l.trim() === 'not file {'), '@ausenteArquivo is a missing file')
  const app = block('@ausenteApp {')
  t.ok(app.some((l) => l.trim() === 'not path *.*'), '@ausenteApp covers app routes')
  t.ok(app.some((l) => /^\s*not path\s/.test(l) && l.trim().split(/\s+/).includes('/account/*')),
    '@ausenteApp leaves /account/* alone')
  t.ok(app.some((l) => /^\s*not path\s/.test(l) && l.trim().split(/\s+/).includes('/media/*')),
    '@ausenteApp leaves /media/* alone')
  t.ok(app.some((l) => /^\s*not path\s/.test(l) && l.trim().split(/\s+/).includes('/blob/*')),
    '@ausenteApp leaves /blob/* alone')
  t.ok(app.some((l) => /^\s*not path\s/.test(l) && l.trim().split(/\s+/).includes('/index/*')),
    '@ausenteApp leaves /index/* alone')
  const appPaths = app.filter((l) => /^\s*not path\s/.test(l) && !l.includes('*.*'))
  t.is(appPaths.length, 1, 'one not path list of routes in @ausenteApp')
  t.alike(appPaths[0].trim().split(/\s+/).slice(2).sort(), ['/.well-known/*', '/account/*', '/blob/*', '/f/*', '/index/*', '/media/*', '/p/*', '/seeder'],
    '@ausenteApp excludes exactly /.well-known/*, /seeder, /account/*, /media/*, /blob/*, /index/*, /f/* and /p/*')
  t.ok(app.some((l) => l.trim() === 'not file /index.html {'), '@ausenteApp is a missing index.html')
  t.ok(lines.some((l) => l.trim() === 'header @ausenteArquivo Cache-Control "no-store"'), 'missing file -> no-store')
  t.ok(lines.some((l) => l.trim() === 'header @ausenteApp Cache-Control "no-store"'), 'missing index.html -> no-store')
  const mut = lines.findIndex((l) => l.trim() === 'header @mutavel Cache-Control "no-cache"')
  const aus = lines.findIndex((l) => l.trim() === 'header @ausenteArquivo Cache-Control "no-store"')
  t.ok(mut !== -1 && aus > mut, 'no-store comes after no-cache, so it wins')

  t.ok(lines.some((l) => l.trim() === 'header /manifest.webmanifest >Content-Type "application/manifest+json"'),
    'web manifest type pinned')
})

// The account service (Google link, @username) answers /account/* from
// 127.0.0.1, before the SPA catch-all, without the client address and with
// its own Cache-Control (no-store): nothing from the app's cache rules.
test('Caddyfile: /account/* goes to the account service, before the SPA handle', (t) => {
  const account = block('handle /account/* {')
  t.ok(account.length > 0, 'handle /account/*')
  t.ok(account.some((l) => l.trim() === 'reverse_proxy 127.0.0.1:{$VARANDA_ACCOUNT_PORT} {'),
    'reverse proxy to VARANDA_ACCOUNT_PORT on loopback')
  t.ok(account.some((l) => l.trim() === 'header_up Host {upstream_hostport}'), 'Host rewritten to the upstream')
  t.ok(account.some((l) => l.trim() === 'header_up -X-Forwarded-For'), 'X-Forwarded-For stripped')
  t.ok(account.some((l) => l.trim() === 'header_up -X-Real-Ip'), 'X-Real-Ip stripped')
  t.absent(account.some((l) => /Cache-Control/.test(l)), 'no Cache-Control set by Caddy for /account/*')
  const start = lines.findIndex((l) => l.trim() === 'handle /account/* {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(start !== -1 && spa > start, 'handle /account/* comes before the catch-all handle')
})

// Post media is served by the seeder on the WebSocket port, before the SPA
// catch-all, without the client address; Cache-Control comes from upstream.
test('Caddyfile: /media/* goes to the seeder, before the SPA handle', (t) => {
  const media = block('handle /media/* {')
  t.ok(media.length > 0, 'handle /media/*')
  t.ok(media.some((l) => l.trim() === 'reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'),
    'reverse proxy to VARANDA_WS_PORT on loopback')
  t.ok(media.some((l) => l.trim() === 'header_up Host {upstream_hostport}'), 'Host rewritten to the upstream')
  t.ok(media.some((l) => l.trim() === 'header_up -X-Forwarded-For'), 'X-Forwarded-For stripped')
  t.ok(media.some((l) => l.trim() === 'header_up -X-Real-Ip'), 'X-Real-Ip stripped')
  // The pre-check route answers no-store itself and never reaches the seeder.
  const pre = media.findIndex((l) => l.trim() === PRECHECK)
  const served = pre === -1 ? media : media.filter((l, i) => i < pre || i >= pre + block(PRECHECK).length)
  t.absent(served.some((l) => /Cache-Control/.test(l) && !/^header @comMidia >Cache-Control /.test(l.trim())), 'no Cache-Control set by Caddy for /media/* beyond the s-maxage line')
  const start = lines.findIndex((l) => l.trim() === 'handle /media/* {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(start !== -1 && spa > start, 'handle /media/* comes before the catch-all handle')
})

// Chat attachment chunks are served by the seeder on the WebSocket port exactly
// like /media/*: before the SPA catch-all, without the client address, with
// Cache-Control (and the query-string 404) from upstream.
test('Caddyfile: /blob/* goes to the seeder like /media/*, before the SPA handle', (t) => {
  const blob = block('handle /blob/* {')
  t.ok(blob.length > 0, 'handle /blob/*')
  t.is(count('handle /blob/* {'), 1, 'exactly one /blob/* handle')
  const media = block('handle /media/* {')
  // The proxy is the same, apart from the CDN secret that /media/* strips; the
  // limits differ (/media/* has one zone per CDN case, see the CDN secret test).
  const proxy = (b) => {
    const text = b.map((l) => l.trim())
    const open = text.indexOf('reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {')
    return text.slice(open).filter((l) => l !== 'header_up -X-Varanda-Edge')
  }
  t.alike(proxy(blob), proxy(media), 'same proxy as /media/* apart from the CDN secret strip')
  t.alike(blob.slice(1, blob.findIndex((l) => l.trim().startsWith('reverse_proxy '))).map((l) => l.trim()),
    ['rate_limit {', 'zone blob {', 'key {remote_host}', 'events 300', 'window 10s', '}', '}'], 'one zone of its own before the proxy')
  t.ok(blob.some((l) => l.trim() === 'events 300'), 'one full attachment (257 chunk requests) fits the window')
  t.ok(blob.some((l) => l.trim() === 'reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'),
    'reverse proxy to VARANDA_WS_PORT on loopback')
  t.ok(blob.some((l) => l.trim() === 'header_up Host {upstream_hostport}'), 'Host rewritten to the upstream')
  t.ok(blob.some((l) => l.trim() === 'header_up -X-Forwarded-For'), 'X-Forwarded-For stripped')
  t.ok(blob.some((l) => l.trim() === 'header_up -X-Real-Ip'), 'X-Real-Ip stripped')
  t.absent(blob.some((l) => /Cache-Control/.test(l)), 'no Cache-Control set by Caddy for /blob/*')
  t.absent(blob.some((l) => /moderation/.test(l)), 'no moderation path inside')
  const start = lines.findIndex((l) => l.trim() === 'handle /blob/* {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(start !== -1 && spa > start, 'handle /blob/* comes before the catch-all handle')
})

// The engagement index is served by the seeder on the WebSocket port, before
// the SPA catch-all, without the client address; Cache-Control (no-store)
// comes from upstream and the CSP is unchanged (same-origin fetch).
test('Caddyfile: /index/* goes to the seeder, before the SPA handle', (t) => {
  const index = block('handle /index/* {')
  t.ok(index.length > 0, 'handle /index/*')
  t.ok(index.some((l) => l.trim() === 'reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'),
    'reverse proxy to VARANDA_WS_PORT on loopback')
  t.ok(index.some((l) => l.trim() === 'header_up Host {upstream_hostport}'), 'Host rewritten to the upstream')
  t.ok(index.some((l) => l.trim() === 'header_up -X-Forwarded-For'), 'X-Forwarded-For stripped')
  t.ok(index.some((l) => l.trim() === 'header_up -X-Real-Ip'), 'X-Real-Ip stripped')
  t.absent(index.some((l) => /Cache-Control/.test(l)), 'no Cache-Control set by Caddy for /index/*')
  const start = lines.findIndex((l) => l.trim() === 'handle /index/* {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(start !== -1 && spa > start, 'handle /index/* comes before the catch-all handle')
  t.is(count('handle /index/* {'), 1, 'exactly one /index/* handle')
})

// Per-client rate limit (caddy-ratelimit, built by Dockerfile.caddy) on the
// three public seeder routes, keyed on the client address, which lives only in
// Caddy's memory: never logged, never sent upstream.
test('Caddyfile: /index/*, /media/* and /blob/* have a per-client rate limit', (t) => {
  t.ok(lines.some((l) => l.trim() === 'order rate_limit before reverse_proxy'), 'order rate_limit before reverse_proxy')
  t.is(lines.filter((l) => /^rate_limit (@\w+ )?\{$/.test(l.trim())).length, 16,
    'exactly sixteen rate_limit blocks (each Feira entry handle and the SMS deletion send have two, /media/* has four)')
  const limits = {
    'handle /index/* {': ['index', '60', '10s'],
    'handle /media/* {': ['media', '480', '10s'],
    'handle /blob/* {': ['blob', '300', '10s'],
    'handle /f/* {': ['feira', '30', '10s'],
    'handle /p/* {': ['publicacao', '30', '10s'],
    'handle @previaLink {': ['previa-link', '30', '10s'],
    'handle /account/feira/* {': ['feira-entrada', '5', '60s']
  }
  {
    const text = block('handle /account/feira/* {').map((l) => l.trim())
    t.ok(text.includes('zone feira-entrada-total {') && text.includes('key static') && text.includes('events 60'), 'the Feira entry also has a global ceiling')
  }
  for (const [head, [zone, events, window]] of Object.entries(limits)) {
    const b = block(head)
    const text = b.map((l) => l.trim())
    const rateLimit = head === 'handle /media/* {' ? 'rate_limit @semCdn {' : 'rate_limit {'
    t.ok(text.includes(rateLimit), head + ' has ' + rateLimit)
    t.ok(text.includes('zone ' + zone + ' {'), head + ' zone ' + zone)
    // Only /media/* is behind the CDN, so only its zone reads the forwarded address.
    const key = head === 'handle /media/* {' ? 'key {client_ip}' : 'key {remote_host}'
    t.ok(text.includes(key), head + ' keyed exactly on ' + key.slice(4))
    t.ok(text.includes('events ' + events), head + ' events ' + events)
    t.ok(text.includes('window ' + window), head + ' window ' + window)
    // The Feira entry adds one global zone (key static) for IPv6 rotation, and
    // /media/* one zone per CDN case plus the ceiling of the CDN path.
    const allowed = head === 'handle /account/feira/* {'
      ? [key, 'key static']
      : head === 'handle /media/* {' ? [key, 'key {header.X-Real-Ip}', 'key {remote_host}', 'key static'] : [key]
    t.absent(text.some((l) => /^key\s/.test(l) && !allowed.includes(l)), head + ' has no other key')
    const rl = text.findIndex((l) => /^rate_limit (@\w+ )?\{$/.test(l))
    const rp = text.findIndex((l) => l.startsWith('reverse_proxy '))
    t.ok(rl !== -1 && rp > rl, head + ' rate_limit comes before reverse_proxy')
    t.ok(text.includes('header_up -X-Forwarded-For') && text.includes('header_up -X-Real-Ip'), head + ' still strips client address headers')
  }
  t.absent(lines.some((l) => /^\s*log_key\b/.test(l)), 'log_key is never enabled')
})

// The Feira entry needs no account, so its per-client limit sits at the edge,
// before the generic /account/* handle, with the same upstream.
test('Caddyfile: /account/feira/* has its own handle before /account/*, to the account service', (t) => {
  t.is(count('handle /account/feira/* {'), 1, 'exactly one /account/feira/* handle')
  const feira = lines.findIndex((l) => l.trim() === 'handle /account/feira/* {')
  const account = lines.findIndex((l) => l.trim() === 'handle /account/* {')
  t.ok(feira !== -1 && account > feira, 'before the generic /account/* handle')
  const text = block('handle /account/feira/* {').map((l) => l.trim())
  t.ok(text.includes('reverse_proxy 127.0.0.1:{$VARANDA_ACCOUNT_PORT} {'), 'to the account service')
  t.ok(text.includes('header_up Host {upstream_hostport}'), 'Host of the upstream')
})

// The paid Feira age session (POST /account/feira/idade) has its own, stricter
// zones: the account service never reads an address, so the per-address limit
// lives here; the rest of /account/feira/* keeps feira-entrada.
test('Caddyfile: /account/feira/idade has its own per-address zone and global ceiling', (t) => {
  const outer = block('handle /account/feira/* {').map((l) => l.trim())
  // Only a JSON POST reaches the age zones: a cross-site page cannot send that
  // type without a CORS preflight, so it cannot spend a victim's allowance.
  t.alike(block('@feiraIdade {').map((l) => l.trim()), ['@feiraIdade {', 'path /account/feira/idade', 'method POST', 'header Content-Type application/json*', '}'], 'matcher: the path, POST and a JSON Content-Type')
  t.alike(block('@feiraIdadeOutro {').map((l) => l.trim()), ['@feiraIdadeOutro {', 'path /account/feira/idade', 'not {', 'method POST', 'header Content-Type application/json*', '}', '}'], 'every other request to the path')
  const outro = block('handle @feiraIdadeOutro {').map((l) => l.trim())
  t.alike(outro, ['handle @feiraIdadeOutro {', 'respond 405', '}'], 'answered at the edge: no rate_limit, no reverse_proxy')
  t.is(count('handle @feiraIdadeOutro {'), 1)
  t.ok(outer.indexOf('handle @feiraIdadeOutro {') < outer.indexOf('handle @feiraEntrada {'), 'before the entry handle')
  t.ok(outer.includes('@feiraEntrada not path /account/feira/idade'), 'every other Feira path')
  const idade = block('handle @feiraIdade {').map((l) => l.trim())
  const entrada = block('handle @feiraEntrada {').map((l) => l.trim())
  t.is(count('handle @feiraIdade {'), 1, 'one Feira age handle')
  t.is(count('handle @feiraEntrada {'), 1, 'one Feira entry handle')
  t.ok(idade.length > 0 && entrada.length > 0, 'both inside /account/feira/*')
  const zone = (b, name) => {
    const i = b.indexOf('zone ' + name + ' {')
    return i === -1 ? [] : b.slice(i, b.indexOf('}', i) + 1)
  }
  t.alike(zone(idade, 'feira-idade'), ['zone feira-idade {', 'key {remote_host}', 'events 2', 'window 1h', '}'], 'feira-idade: 2 per hour per address')
  t.alike(zone(idade, 'feira-idade-total'), ['zone feira-idade-total {', 'key static', 'events 50', 'window 1h', '}'], 'feira-idade-total: 50 per hour in all')
  t.absent(idade.includes('zone feira-entrada {'), 'the age route is not in the entry zone')
  t.alike(zone(entrada, 'feira-entrada'), ['zone feira-entrada {', 'key {remote_host}', 'events 5', 'window 60s', '}'])
  t.alike(zone(entrada, 'feira-entrada-total'), ['zone feira-entrada-total {', 'key static', 'events 60', 'window 60s', '}'])
  t.absent(entrada.includes('zone feira-idade {'), 'the entry is not in the age zone')
  // Each ceiling is its own rate_limit directive, in order, inside a route:
  // the plugin reserves every zone of one directive without rollback, so a
  // request refused per address must never reach the global zone.
  for (const [name, b, total] of [['feira-idade', idade, 'feira-idade-total'], ['feira-entrada', entrada, 'feira-entrada-total']]) {
    t.is(b[1], 'route {', name + ': the handle holds a route block')
    const route = b.slice(1)
    const directives = route.map((l, i) => [l, i]).filter(([l]) => l === 'rate_limit {').map(([, i]) => i)
    t.is(directives.length, 2, name + ': two rate_limit directives')
    const addr = route.indexOf('zone ' + name + ' {')
    const glob = route.indexOf('zone ' + total + ' {')
    const rp = route.indexOf('reverse_proxy 127.0.0.1:{$VARANDA_ACCOUNT_PORT} {')
    t.ok(directives[0] < addr && addr < directives[1], name + ': the per-address zone alone in the first directive')
    t.ok(directives[1] < glob && glob < rp, name + ': the global zone alone in the second, before the proxy')
    t.ok(b.includes('header_up Host {upstream_hostport}'), name + ': Host of the upstream')
    t.ok(b.includes('header_up -X-Forwarded-For'), name + ': X-Forwarded-For stripped')
    t.ok(b.includes('header_up -X-Real-Ip'), name + ': X-Real-Ip stripped')
  }
  for (const z of ['feira-idade', 'feira-idade-total']) t.is(code.split('zone ' + z + ' {').length - 1, 1, z + ' only in the POST route')
  t.ok(idade.includes('zone feira-idade {') && idade.includes('zone feira-idade-total {'), 'both age zones in the POST handle')
  t.is(outer.filter((l) => l.startsWith('reverse_proxy ')).length, 2, 'no proxy outside the two inner handles')
})

// No access log. The only log block is the global one that EXCLUDES the
// rate_limit logger (it prints remote_ip on every 429); it must not set an
// output or any other option, and no site block has a log directive.
// The Feira public pages and robots.txt, both before the SPA catch-all. The
// '*' group is the one every search engine reads; the group before it names
// only the link-preview crawlers that @previaLink routes, so they may fetch
// the /g/ and /c/ share links (noindex pages) and nobody else gains a path.
const ROBOTS_STAR = ['User-agent: *', 'Allow: /f/', 'Allow: /p/', 'Allow: /og/', 'Disallow: /', 'Sitemap: https://{$VARANDA_DOMAIN}/f/sitemap.xml']
const ROBOTS_PREVIEW_AGENTS = ['facebookexternalhit', 'Facebot', 'WhatsApp', 'TelegramBot', 'Twitterbot', 'Slackbot', 'Discordbot', 'LinkedInBot', 'SkypeUriPreview', 'Applebot']
const ROBOTS_PREVIEW_RULES = ['Allow: /g/', 'Allow: /c/', 'Allow: /f/', 'Allow: /p/', 'Allow: /og/', 'Disallow: /']

test('Caddyfile: /f/* goes to the seeder and /robots.txt allows /f/, /p/ and /og/, plus /g/ and /c/ for preview crawlers only, before the SPA handle', (t) => {
  const feira = block('handle /f/* {').map((l) => l.trim())
  t.ok(feira.length > 0, 'handle /f/*')
  t.is(count('handle /f/* {'), 1, 'exactly one /f/* handle')
  t.ok(feira.includes('reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'), 'proxied to the seeder WebSocket port')
  t.ok(feira.includes('header_up Host {upstream_hostport}'), 'Host rewritten to the upstream')
  t.ok(feira.includes('header_up -X-Forwarded-For') && feira.includes('header_up -X-Real-Ip'), 'client address headers stripped')
  t.absent(feira.some((l) => /Cache-Control/.test(l)), 'no Cache-Control set by Caddy for /f/*')
  const spa = lines.findIndex((l) => l === '\thandle {')
  const robots = block('handle /robots.txt {')
  t.ok(robots.length > 0, 'handle /robots.txt')
  t.is(count('handle /robots.txt {'), 1, 'exactly one /robots.txt handle')
  const start = lines.findIndex((l) => l.trim() === 'handle /f/* {')
  const rstart = lines.findIndex((l) => l.trim() === 'handle /robots.txt {')
  t.ok(start !== -1 && spa > start && rstart !== -1 && spa > rstart, 'both come before the catch-all handle')
  const raw = robots.slice(robots.findIndex((l) => l.trim() === 'body <<ROBOTS') + 1, -2)
  const body = raw.map((l) => l.trim())
  t.alike(body, [
    ...ROBOTS_PREVIEW_AGENTS.map((a) => 'User-agent: ' + a), ...ROBOTS_PREVIEW_RULES,
    ...ROBOTS_STAR, 'ROBOTS'
  ], 'robots body')
  const indent = raw[raw.length - 1].match(/^\s*/)[0]
  t.ok(indent.length > 0 && raw.every((l) => l === indent + l.trim()), 'every heredoc line has the closing marker indentation and no trailing space')
  const star = body.indexOf('User-agent: *')
  t.alike(body.slice(star, -1), ROBOTS_STAR, "the '*' group and the Sitemap line are unchanged and last")
  t.is(count('User-agent: *'), 1, "one '*' group")
  const ua = (block('@previaLink {')[2] || '').trim().match(/^header_regexp User-Agent \(\?i\)\(([a-z|]+)\)$/)
  t.ok(ua, '@previaLink names its crawlers in one case-insensitive alternation')
  const agents = body.slice(0, star).filter((l) => l.startsWith('User-agent: ')).map((l) => l.slice('User-agent: '.length))
  t.alike(agents.map((a) => a.toLowerCase()), ua ? ua[1].split('|') : null, 'the preview group names exactly the @previaLink crawlers')
  t.alike(body.slice(agents.length, star), ROBOTS_PREVIEW_RULES, 'the preview group adds only /g/ and /c/ to the three allows of the * group')
  t.is(count('Sitemap:'), 1, 'one sitemap, the Feira one: /p/ has none')
  t.ok(robots.some((l) => l.trim() === 'header Content-Type "text/plain; charset=utf-8"'), 'robots is text/plain')
  t.absent(lines.some((l) => /^\s*handle\s+\/moderation-listing/.test(l)), 'no handle /moderation-listing')
  t.is(count('moderation-listing'), 0, 'moderation-listing never mentioned outside comments')
})

// The public post pages: the same proxy as /f/*, in their own zone so one
// surface cannot exhaust the other's budget, right after /f/* and before the
// SPA catch-all.
test('Caddyfile: /p/* goes to the seeder like /f/*, in its own zone, before the SPA handle', (t) => {
  const posts = block('handle /p/* {').map((l) => l.trim())
  t.ok(posts.length > 0, 'handle /p/*')
  t.is(count('handle /p/* {'), 1, 'exactly one /p/* handle')
  t.ok(posts.includes('reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'), 'proxied to the seeder WebSocket port')
  t.ok(posts.includes('header_up Host {upstream_hostport}'), 'Host rewritten to the upstream')
  t.ok(posts.includes('header_up -X-Forwarded-For') && posts.includes('header_up -X-Real-Ip'), 'client address headers stripped')
  t.absent(posts.some((l) => /Cache-Control/.test(l)), 'no Cache-Control set by Caddy for /p/*')
  const body = (b) => b.slice(1).map((l) => l.trim()).filter((l) => !/^zone\s/.test(l))
  t.alike(body(block('handle /p/* {')), body(block('handle /f/* {')), 'same body as /f/* apart from the zone name')
  t.is(count('zone publicacao {'), 1, 'the publicacao zone is used once')
  const f = lines.findIndex((l) => l.trim() === 'handle /f/* {')
  const fEnd = f + block('handle /f/* {').length
  const p = lines.findIndex((l) => l.trim() === 'handle /p/* {')
  const spa = lines.findIndex((l) => l === '\thandle {')
  t.ok(f !== -1 && p > f && spa > p, 'after /f/* and before the catch-all handle')
  t.ok(lines.slice(fEnd, p).every((l) => l.trim() === ''), 'right after the /f/* handle')
})

test('Caddyfile: no access log, and the rate_limit logger (client IP) is excluded', (t) => {
  const logLines = lines.map((l, i) => [l, i]).filter(([l]) => /^\s*log(\s|$)/.test(l))
  t.is(logLines.length, 1, 'exactly one log block in the file')
  t.is(logLines[0][0], '\tlog {', 'it is the global-options log block (one tab deep)')
  const b = block('log {')
  t.alike(b.slice(1, -1).map((l) => l.trim()), ['exclude http.handlers.rate_limit', 'format filter {', 'wrap json', 'request>headers>X-Varanda-Edge delete', '}'],
    'it excludes http.handlers.rate_limit and deletes the CDN secret header from every entry, still in JSON')
  const siteStart = lines.findIndex((l) => l.startsWith('{$VARANDA_DOMAIN}'))
  t.ok(siteStart > logLines[0][1], 'it sits in the global options, before the site block')
  t.absent(/\baccess\b|log_name|output\s/.test(code), 'no access log or log output')
})

test('Caddyfile: SPA only for paths without an extension, real 404s otherwise', (t) => {
  t.ok(block('@semExtensao {').some((l) => l.trim() === 'not path *.*'), '@semExtensao is not path *.*')
  t.ok(lines.some((l) => l.trim() === 'rewrite @semExtensao /index.html'), 'rewrite @semExtensao /index.html')
  t.is(count('file_server'), 2, 'two file_server: the SPA and /.well-known/*')
  const spa = block('handle {')
  t.ok(spa.some((l) => l.trim() === 'root * /srv/web'), 'SPA root * /srv/web')
  const fsBlock = spa.findIndex((l) => l.trim() === 'file_server {')
  t.ok(fsBlock !== -1, 'SPA file_server')
  t.is(spa[fsBlock + 1] && spa[fsBlock + 1].trim(), 'precompressed br gzip', 'SPA file_server serves the build-time .br, then .gz copies')
  t.ok(block('handle /.well-known/* {').every((l) => !l.includes('precompressed')), 'no precompressed in /.well-known/*')
  t.absent(fs.readFileSync(CADDYFILE, 'utf8').includes('try_files'), 'no try_files anywhere')
})

// Native passkeys (rpId = this host): Android reads assetlinks.json and iOS
// the extensionless apple-app-site-association. Both come from the same web
// root through their own file_server, before the SPA catch-all, so a missing
// file is a real 404 and never index.html.
test('Caddyfile: /.well-known/* is served as JSON, no-store, before the SPA handle', (t) => {
  const wk = block('handle /.well-known/* {')
  t.ok(wk.length > 0, 'handle /.well-known/*')
  t.is(count('handle /.well-known/* {'), 1, 'exactly one /.well-known/* handle')
  const text = wk.map((l) => l.trim())
  t.ok(text.includes('root * /srv/web'), 'same web root as the SPA')
  t.ok(text.includes('header Cache-Control "no-store"'), 'no-store')
  t.ok(text.includes('header >Content-Type "application/json"'), 'JSON type, applied after file_server')
  t.ok(text.includes('file_server'), 'own file_server')
  t.absent(text.some((l) => l.startsWith('rewrite') || l.startsWith('try_files')), 'no SPA fallback inside')
  const start = lines.findIndex((l) => l.trim() === 'handle /.well-known/* {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(start !== -1 && spa > start, 'handle /.well-known/* comes before the catch-all handle')
  const json = lines.findIndex((l) => l.trim() === 'handle /varanda.json {')
  t.ok(json !== -1 && start > json, 'next to the /varanda.json handle')
  t.ok(lines.filter((l) => /^\s*Strict-Transport-Security\s/.test(l)).length === 1, 'security headers kept')
  t.ok(lines.some((l) => l.trim() === 'X-Content-Type-Options "nosniff"'), 'nosniff kept')
})

// Link-preview crawlers on /convite/<code> get the account service's og page
// (GET|HEAD /account/og/convite/<code>?c=N); everyone else keeps index.html.
// The pair (path, User-Agent) is the same in the matcher and in the two
// exclusions, so a crawler response carries only the service's no-store.
const PREVIEW_PATH = 'path /convite/*'
const PREVIEW_UA = 'header_regexp User-Agent (?i)(facebookexternalhit|facebot|whatsapp|telegrambot|twitterbot|slackbot|discordbot|linkedinbot|skypeuripreview|applebot)'

test('Caddyfile: invite link previews go to the account service, only for crawlers on /convite/*', (t) => {
  const matcher = block('@previaConvite {')
  t.ok(matcher.length > 0, '@previaConvite matcher')
  t.is(lines.filter((l) => l.trim() === '@previaConvite {').length, 1, 'exactly one @previaConvite matcher')
  t.alike(matcher.slice(1, -1).map((l) => l.trim()), [PREVIEW_PATH, PREVIEW_UA], 'matches only /convite/* with a known crawler User-Agent')
  for (const bot of ['facebookexternalhit', 'facebot', 'whatsapp', 'telegrambot', 'twitterbot', 'slackbot', 'discordbot', 'linkedinbot', 'skypeuripreview', 'applebot']) {
    t.ok(PREVIEW_UA.includes(bot), bot + ' listed')
  }
  const re = new RegExp(PREVIEW_UA.split(' ').pop().replace('(?i)', ''), 'i')
  t.ok(re.test('WhatsApp/2.23.20.0 A'), 'case-insensitive: WhatsApp')
  t.ok(re.test('facebookexternalhit/1.1'), 'facebookexternalhit')
  t.absent(re.test('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'), 'a browser is not a crawler')

  const handle = block('handle @previaConvite {')
  t.ok(handle.length > 0, 'handle @previaConvite')
  t.is(count('handle @previaConvite {'), 1, 'exactly one handle @previaConvite')
  const text = handle.map((l) => l.trim())
  t.ok(text.includes('rewrite * /account/og{path}'), 'rewrite to /account/og + path, no ? so the query (c=N) is kept')
  t.absent(text.some((l) => l.startsWith('rewrite') && l.includes('?')), 'rewrite never replaces the query')
  const rw = text.findIndex((l) => l.startsWith('rewrite '))
  const rp = text.findIndex((l) => l.startsWith('reverse_proxy '))
  t.ok(rw !== -1 && rp > rw, 'rewrite before reverse_proxy')
  const proxy = (b) => b.map((l) => l.trim()).filter((l) => l.startsWith('reverse_proxy ') || l.startsWith('header_up '))
  t.alike(proxy(handle), proxy(block('handle /account/* {')), 'same proxy target and header_up lines as /account/*')
  t.ok(text.includes('reverse_proxy 127.0.0.1:{$VARANDA_ACCOUNT_PORT} {'), 'account service on loopback')
  t.absent(text.some((l) => /Cache-Control|file_server|^root\s/.test(l)), 'no Cache-Control, no web root: the service answers')

  const m = lines.findIndex((l) => l.trim() === '@previaConvite {')
  const h = lines.findIndex((l) => l.trim() === 'handle @previaConvite {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(m !== -1 && h > m && spa > h, 'matcher and handle come before the catch-all handle')
  t.is(count('/convite/'), 3, '/convite/ appears only in the matcher and its two exclusions')
})

test('Caddyfile: the crawler case gets no no-cache, humans on /convite/* keep it', (t) => {
  for (const head of ['@mutavel {', '@ausenteApp {']) {
    const b = block(head).map((l) => l.trim())
    const start = b.indexOf('not {')
    t.ok(start !== -1, head + ' has a not block')
    t.alike(b.slice(start + 1, start + 3), [PREVIEW_PATH, PREVIEW_UA], head + ' excludes exactly the crawler pair')
    t.is(b[start + 3], '}', head + ' not block holds only the pair (AND), so humans on /convite/* still match')
    t.absent(b.some((l) => /^not path\s/.test(l) && l.includes('/convite')), head + ' never excludes /convite/* by path alone')
  }
  t.ok(lines.some((l) => l.trim() === 'header @mutavel Cache-Control "no-cache"'), '@mutavel still stamps no-cache')
  t.ok(block('handle {').some((l) => l.trim() === 'rewrite @semExtensao /index.html'), 'humans still get index.html')
})

const SHARE_PATH = 'path_regexp ^(/(g|c|m)/[a-f0-9]{64}|/@[A-Za-z0-9_]{3,20})$'

test('Caddyfile: share previews match complete paths and the invite crawler expression', (t) => {
  const matcher = block('@previaLink {').map((l) => l.trim())
  t.is(count('@previaLink {'), 2, 'one matcher and one handle')
  t.alike(matcher.slice(1, -1), [SHARE_PATH, PREVIEW_UA], 'only the path and crawler pair')
  t.is(matcher[2], block('@previaConvite {')[2].trim(), 'same User-Agent expression as invites')
  const re = new RegExp((matcher[1] || '').replace('path_regexp ', ''))
  // Lowercase only, as the seeder's link route: an upper-case key goes to the app.
  const hex = 'ab09'.repeat(16)
  const valid = ['/g/' + hex, '/c/' + hex, '/m/' + hex, '/@Ab_', '/@' + 'a'.repeat(20)]
  for (const value of valid) {
    t.ok(re.test(value), 'accepts ' + value)
    t.absent(re.test(value + '/extra'), 'rejects a longer path ' + value)
    t.absent(re.test(value + '/'), 'rejects a trailing slash ' + value)
    t.absent(re.test('/prefix' + value), 'rejects a prefixed path ' + value)
  }
  for (const value of [
    '/g/' + hex.slice(1), '/c/' + hex + 'a', '/m/' + 'z'.repeat(64), '/m/' + 'aB09'.repeat(16),
    '/G/' + hex, '/x/' + hex, '/@ab', '/@' + 'a'.repeat(21), '/@a-b', '/@ação',
    '/p/g/' + hex, '/f/' + hex, '/media/' + hex, '/account/' + hex, '/og/' + hex,
    '/convite/' + hex, '/g', '/c', '/m', '/@'
  ]) t.absent(re.test(value), 'rejects ' + value)
})

test('Caddyfile: share crawlers rewrite to the seeder before the app, with the public page limits', (t) => {
  const handle = block('handle @previaLink {').map((l) => l.trim())
  t.is(count('handle @previaLink {'), 1, 'one share preview handle')
  t.ok(handle.includes('rewrite * /p{path}'), 'prefixes the path with /p and keeps the query')
  const body = (b) => b.slice(1, -1).map((l) => l.trim()).filter((l) => !l.startsWith('rewrite ')).map((l) => l.replace('zone previa-link {', 'zone publicacao {'))
  t.alike(body(handle), body(block('handle /p/* {')), 'same limits, proxy port and stripped client headers as /p/*')
  t.ok(handle.indexOf('rewrite * /p{path}') < handle.indexOf('reverse_proxy 127.0.0.1:{$VARANDA_WS_PORT} {'), 'rewrite before proxy')
  const m = lines.findIndex((l) => l.trim() === '@previaLink {')
  const h = lines.findIndex((l) => l.trim() === 'handle @previaLink {')
  const spa = lines.findIndex((l) => l.trim() === 'handle {')
  t.ok(m !== -1 && h > m && spa > h, 'matcher and handle before the app')
})

test('Caddyfile: share crawler exclusions use the original path and leave humans in the app', (t) => {
  t.is(count(SHARE_PATH), 3, 'path expression appears only in the matcher and two exclusions')
  for (const head of ['@mutavel {', '@ausenteApp {']) {
    const b = block(head).map((l) => l.trim())
    const start = b.indexOf(SHARE_PATH)
    t.ok(start > 0, head + ' has the original path matcher')
    t.alike(b.slice(start - 1, start + 3), ['not {', SHARE_PATH, PREVIEW_UA, '}'], head + ' excludes only the path and crawler pair')
    t.is(b.filter((l) => l === 'not {').length, 2, head + ' retains the invite exclusion separately')
  }
  t.ok(block('handle {').some((l) => l.trim() === 'rewrite @semExtensao /index.html'), 'people still get index.html')
})

// Excluir conta sem a passkey: every matched send is a paid SMS and the
// account service never reads an address, so the per-address limits live at
// the edge, before the generic /account/* handle.
test('Caddyfile: /account/delete/sms/* has per-address zones, a global send ceiling and a 405 for the rest', (t) => {
  t.is(count('handle /account/delete/sms/* {'), 1, 'exactly one /account/delete/sms/* handle')
  const sms = lines.findIndex((l) => l.trim() === 'handle /account/delete/sms/* {')
  const account = lines.findIndex((l) => l.trim() === 'handle /account/* {')
  t.ok(sms !== -1 && account > sms, 'before the generic /account/* handle')
  const outer = block('handle /account/delete/sms/* {').map((l) => l.trim())
  t.alike(block('@exclusaoSmsEnvio {').map((l) => l.trim()), ['@exclusaoSmsEnvio {', 'path /account/delete/sms/send', 'method POST', 'header Content-Type application/json*', '}'], 'send matcher: the path, POST and a JSON Content-Type')
  t.alike(block('@exclusaoSmsCodigo {').map((l) => l.trim()), ['@exclusaoSmsCodigo {', 'path /account/delete/sms/check', 'method POST', 'header Content-Type application/json*', '}'], 'check matcher: the path, POST and a JSON Content-Type')
  const zone = (b, name) => {
    const i = b.indexOf('zone ' + name + ' {')
    return i === -1 ? [] : b.slice(i, b.indexOf('}', i) + 1)
  }
  const envio = block('handle @exclusaoSmsEnvio {').map((l) => l.trim())
  const codigo = block('handle @exclusaoSmsCodigo {').map((l) => l.trim())
  t.alike(zone(envio, 'exclusao-sms'), ['zone exclusao-sms {', 'key {remote_host}', 'events 3', 'window 1h', '}'], 'send: 3 per hour per address')
  t.alike(zone(envio, 'exclusao-sms-total'), ['zone exclusao-sms-total {', 'key static', 'events 30', 'window 1h', '}'], 'send: 30 per hour in all')
  t.ok(envio.indexOf('zone exclusao-sms {') < envio.indexOf('zone exclusao-sms-total {'), 'per address first')
  t.is(envio.filter((l) => l === 'rate_limit {').length, 2, 'each ceiling in its own rate_limit')
  t.alike(zone(codigo, 'exclusao-codigo'), ['zone exclusao-codigo {', 'key {remote_host}', 'events 20', 'window 1h', '}'], 'check: 20 per hour per address')
  t.is(codigo.filter((l) => l === 'rate_limit {').length, 1)
  for (const [name, b] of [['send', envio], ['check', codigo]]) {
    t.is(b[1], 'route {', name + ': the handle holds a route block')
    const rp = b.findIndex((l) => l.startsWith('reverse_proxy '))
    t.ok(rp > b.indexOf('rate_limit {'), name + ': rate_limit before reverse_proxy')
    t.is(b[rp], 'reverse_proxy 127.0.0.1:{$VARANDA_ACCOUNT_PORT} {', name + ': to the account service')
    t.ok(b.includes('header_up -X-Forwarded-For') && b.includes('header_up -X-Real-Ip'), name + ': strips client address headers')
  }
  t.alike(block('@exclusaoSmsOutro {').map((l) => l.trim()), ['@exclusaoSmsOutro {', 'not {', 'path /account/delete/sms/send /account/delete/sms/check', 'method POST', 'header Content-Type application/json*', '}', '}'], 'every other request to these paths')
  t.alike(block('handle @exclusaoSmsOutro {').map((l) => l.trim()), ['handle @exclusaoSmsOutro {', 'respond 405', '}'], 'answered at the edge: no rate_limit, no reverse_proxy')
  t.absent(outer.includes('handle {'), 'no bare handle inside: the SPA catch-all stays the only one')
})

// All off unless set: with the variables empty the file behaves as before. The
// edge (a CDN in front of /media) is opt-in through two variables.
test('Caddyfile: VARANDA_TRUSTED_PROXIES feeds trusted_proxies, empty by default', (t) => {
  const servers = block('servers {').map((l) => l.trim())
  t.alike(servers.slice(1, -1), ['trusted_proxies static {$VARANDA_TRUSTED_PROXIES:}', 'trusted_proxies_strict'],
    'static list from the variable, empty by default; strict (rightmost untrusted address)')
  t.is(count('servers {'), 1, 'one servers block')
  const global = lines.findIndex((l) => l === '{')
  t.ok(global !== -1 && lines.indexOf('\tservers {') > global && lines.indexOf('\tservers {') < lines.indexOf('}'), 'servers is a global option')
  // Only /media/* is behind the CDN, so only its zone reads the forwarded address
  // ({client_ip}); every other per-address zone and the /seeder header use the
  // connection address, which a CDN tenant cannot choose.
  t.is(count('key {client_ip}'), 1, 'one per-address key on {client_ip}')
  t.is(countOutsidePrecheck('{header.X-Real-Ip}'), 5, 'X-Real-Ip read only by the two CDN matchers (twice each) and the media-cdn key (and echoed by the pre-check)')
  t.is(countOutsidePrecheck('{header.X-Forwarded-For}'), 2, 'X-Forwarded-For read only to compare with X-Real-Ip in the two CDN matchers (and echoed by the pre-check)')
  t.is(count('key {header.X-Forwarded-For}'), 0, 'X-Forwarded-For is never a key')
  t.alike(block('zone media {').map((l) => l.trim()).slice(0, 2), ['zone media {', 'key {client_ip}'], 'and it is the zone media')
  t.is(count('key {remote_host}'), 10, 'ten per-address keys on {remote_host} (one is media-cdn-borda)')
  t.is(countOutsidePrecheck('{client_ip}'), 1, '{client_ip} is used nowhere else in the rules (the pre-check only echoes it)')
  t.is(count('header_up X-Forwarded-For {remote_host}'), 1, '/seeder sets X-Forwarded-For from {remote_host}')
  t.is(count('key static'), 4, 'four global ceilings, which no address reaches')
  t.is(lines.filter((l) => /^rate_limit (@\w+ )?\{$/.test(l.trim())).length, 16, 'twelve keyed zones plus four global ones')
})

test('Caddyfile: VARANDA_MEDIA_ORIGIN adds "media" to /varanda.json, and only then', (t) => {
  const json = block('handle /varanda.json {').map((l) => l.trim())
  t.ok(json.includes('respond @semMidia `{"v":1,"association":"{$VARANDA_ASSOCIATION}"}` 200'), 'unset: the body is the same as ever')
  t.ok(json.includes('respond `{"v":1,"association":"{$VARANDA_ASSOCIATION}","media":"{$VARANDA_MEDIA_ORIGIN:}"}` 200'), 'set: "media" follows "association"')
  t.ok(json.indexOf('respond @semMidia `{"v":1,"association":"{$VARANDA_ASSOCIATION}"}` 200') < json.findIndex((l) => l.includes('"media"')), 'the unset body is tried first')
  t.ok(json.includes('header Cache-Control "no-store"'), 'still no-store')
  t.absent(json.some((l) => /s-maxage/.test(l)), 'no shared-cache header')
})

test('Caddyfile: only /media/* gets s-maxage and CORS, and only with VARANDA_MEDIA_ORIGIN', (t) => {
  const media = block('handle /media/* {').map((l) => l.trim())
  t.ok(media.includes('header @comMidia Access-Control-Allow-Origin "https://{$VARANDA_DOMAIN}"'), 'CORS for the installation origin only')
  t.ok(media.includes('header @comMidia >Cache-Control "^(public, max-age=31536000, immutable)$" "$1, s-maxage=60"'),
    'the seeder immutable header gains s-maxage=60 (deferred, so it sees the upstream value), nothing else is rewritten')
  t.is(lines.filter((l) => /Access-Control-Allow-Origin/.test(l)).length, 1, 'one CORS line in the file')
  t.absent(lines.some((l) => /Access-Control-Allow-Origin\s+"?\*/.test(l)), 'never *')
  t.absent(lines.some((l) => /Access-Control-Allow-(Credentials|Headers|Methods)/.test(l)), 'no other CORS header')
  t.is(lines.filter((l) => /s-maxage/.test(l)).length, 1, 's-maxage appears once in the file')
  t.is(lines.filter((l) => /s-maxage/.test(l))[0].trim() === media.find((l) => /s-maxage/.test(l)), true, 'and it is in handle /media/*')
  for (const head of ['handle /seeder {', 'handle /account/* {', 'handle /account/feira/* {', 'handle /account/delete/sms/* {', 'handle /index/* {', 'handle /blob/* {', 'handle /varanda.json {']) {
    const b = block(head)
    t.ok(b.length > 0 && !b.some((l) => /s-maxage|Access-Control|@comMidia/.test(l)), head + ' has no shared-cache or CORS line')
  }
  t.absent(lines.some((l) => /s-maxage/.test(l) && !/^\s*header @comMidia >Cache-Control /.test(l)), 's-maxage only in the guarded /media line')
})

// VARANDA_CDN_SECRET (a CDN whose servers cannot be pinned by address range,
// like Bunny): another customer of the same CDN can send any X-Real-Ip, but
// not the secret the CDN puts in X-Varanda-Edge. The three /media/* matchers
// are evaluated here over every case (Caddy runs them as CEL; with strings,
// these operators and this anchored pattern, CEL's RE2 and JS agree).
const CDN_VARS = {
  '{env.VARANDA_CDN_SECRET}': 'secret',
  '{header.X-Varanda-Edge}': 'edge'
}
// X-Real-Ip becomes a key only with the shape of one address (a list or any
// other text never does) and only when X-Forwarded-For, whose visitor value
// the CDN discards, says the same.
const ONE_ADDRESS = '{header.X-Real-Ip}.matches("^[0-9A-Fa-f:.]{2,45}$") && {header.X-Real-Ip} == {header.X-Forwarded-For}'
const ONE_ADDRESS_RE = /^[0-9A-Fa-f:.]{2,45}$/

function cdnMatcher (name) {
  const line = block('handle /media/* {').map((l) => l.trim()).find((l) => l.startsWith(name + ' expression '))
  if (!line) return null
  let expr = line.slice((name + ' expression ').length).split(ONE_ADDRESS).join('oneAddress')
  for (const [ph, v] of Object.entries(CDN_VARS)) expr = expr.split(ph).join(v)
  // Only the two variables, the one-address check, "", parentheses, and the
  // comparison and boolean operators.
  if (!/^(\s|secret|edge|oneAddress|""|==|!=|!|&&|\|\||\(|\))+$/.test(expr)) return null
  const js = expr.replace(/!=/g, '!==').replace(/==/g, '===').replace(/!===/g, '!==')
  return (secret, edge, realIp, xff) => vm.runInNewContext(js, { secret, edge, oneAddress: ONE_ADDRESS_RE.test(realIp) && realIp === xff })
}

const SECRET = 'ab'.repeat(32)

test('Caddyfile: /media/* reads X-Real-Ip only with the CDN secret and one address that X-Forwarded-For confirms, and the three cases are exclusive', (t) => {
  const viaCdn = cdnMatcher('@viaCdn')
  const semEndereco = cdnMatcher('@viaCdnSemEndereco')
  const semCdn = cdnMatcher('@semCdn')
  t.ok(viaCdn && semEndereco && semCdn, 'three expression matchers in handle /media/*, only over the secret, the CDN header and the one-address check')
  if (!viaCdn || !semEndereco || !semCdn) return
  const pick = (s, e, x, f) => [viaCdn(s, e, x, f), semEndereco(s, e, x, f), semCdn(s, e, x, f)]
  const LIST = '198.51.100.1, 203.0.113.7'
  for (const secret of ['', SECRET]) {
    for (const edge of ['', SECRET, 'cd'.repeat(32), SECRET + 'x']) {
      for (const realIp of ['', '203.0.113.7', '2001:db8::7', LIST, 'forjado', 'f'.repeat(46)]) {
        for (const xff of ['', realIp, '198.51.100.9', '198.51.100.1, ' + realIp]) {
          const m = pick(secret, edge, realIp, xff)
          t.is(m.filter(Boolean).length, 1, 'exactly one case for secret=' + (secret ? 'set' : 'empty') + ' edge=' + (edge || 'none') + ' realIp=' + (realIp || 'none') + ' xff=' + (xff || 'none'))
        }
      }
    }
  }
  t.alike(pick(SECRET, SECRET, '203.0.113.7', '203.0.113.7'), [true, false, false], 'the right secret and the same IPv4 address in both headers: @viaCdn')
  t.alike(pick(SECRET, SECRET, '2001:db8::7', '2001:db8::7'), [true, false, false], 'the right secret and the same IPv6 address in both headers: @viaCdn')
  t.alike(pick(SECRET, SECRET, '203.0.113.7', '198.51.100.9'), [false, true, false], 'an X-Real-Ip that X-Forwarded-For contradicts (a visitor value) never becomes the key: @viaCdnSemEndereco')
  t.alike(pick(SECRET, SECRET, '203.0.113.7', ''), [false, true, false], 'X-Real-Ip without X-Forwarded-For: @viaCdnSemEndereco')
  t.alike(pick(SECRET, SECRET, '203.0.113.7', '198.51.100.1, 203.0.113.7'), [false, true, false], 'X-Forwarded-For a list: @viaCdnSemEndereco')
  t.alike(pick(SECRET, SECRET, '', ''), [false, true, false], 'the right secret and no address: @viaCdnSemEndereco')
  t.alike(pick(SECRET, SECRET, LIST, LIST), [false, true, false], 'a list in both headers never becomes the key: @viaCdnSemEndereco')
  t.alike(pick(SECRET, SECRET, 'forjado', 'forjado'), [false, true, false], 'anything but an address: @viaCdnSemEndereco')
  t.alike(pick(SECRET, SECRET, 'f'.repeat(46), 'f'.repeat(46)), [false, true, false], 'longer than any address: @viaCdnSemEndereco')
  t.is(count(ONE_ADDRESS), 2, 'the same one-address check in @viaCdn and, negated, in @viaCdnSemEndereco')
  t.alike(pick(SECRET, 'cd'.repeat(32), '203.0.113.7', '203.0.113.7'), [false, false, true], 'a wrong secret with a forged address: @semCdn')
  t.alike(pick(SECRET, '', '203.0.113.7', '203.0.113.7'), [false, false, true], 'no secret header with a forged address: @semCdn')
  // Empty variable: the request is never trusted, even with an empty header
  // (which equals the empty secret) or any header value.
  t.alike(pick('', '', '203.0.113.7', '203.0.113.7'), [false, false, true], 'empty variable, no header: @semCdn, as before')
  t.alike(pick('', 'cd'.repeat(32), '203.0.113.7', '203.0.113.7'), [false, false, true], 'empty variable, any header: @semCdn, as before')

  const media = block('handle /media/* {').map((l) => l.trim())
  const zone = (name) => {
    const i = media.indexOf('zone ' + name + ' {')
    return i === -1 ? [] : media.slice(i - 1, media.indexOf('}', i) + 1)
  }
  t.alike(zone('media-cdn'), ['rate_limit @viaCdn {', 'zone media-cdn {', 'key {header.X-Real-Ip}', 'events 480', 'window 10s', '}'],
    '@viaCdn: keyed on the one address the CDN forwards')
  t.alike(zone('media-cdn-total'), ['rate_limit @viaCdn {', 'zone media-cdn-total {', 'key static', 'events 2560', 'window 10s', '}'],
    '@viaCdn: one ceiling for the whole CDN path, the hosted seeder media rate (256 x 10)')
  t.ok(media.indexOf('zone media-cdn {') !== -1 && media.indexOf('zone media-cdn {') < media.indexOf('zone media-cdn-total {'),
    'the per-address zone runs first, so a request it refuses never spends the shared ceiling')
  t.alike(zone('media-cdn-borda'), ['rate_limit @viaCdnSemEndereco {', 'zone media-cdn-borda {', 'key {remote_host}', 'events 480', 'window 10s', '}'],
    '@viaCdnSemEndereco: keyed on the connection (a CDN server)')
  t.alike(zone('media'), ['rate_limit @semCdn {', 'zone media {', 'key {client_ip}', 'events 480', 'window 10s', '}'],
    '@semCdn: the zone media of before, unchanged')
  const rp = media.findIndex((l) => l.startsWith('reverse_proxy '))
  t.ok(media.filter((l) => l.startsWith('rate_limit ')).every((l) => media.indexOf(l) < rp), 'every zone before the proxy')
  t.is(count('{env.VARANDA_CDN_SECRET}'), 7, 'the secret is read only by the three /media/* matchers (twice each) and @bordaFora')
  t.absent(code.includes('{$VARANDA_CDN_SECRET'), 'never inlined when the file is loaded: read from the environment per request')
})

test('Caddyfile: with the CDN secret, a CDN request outside /media/* gets 403 before any handle', (t) => {
  t.alike(block('@bordaFora {').map((l) => l.trim()), [
    '@bordaFora {',
    'expression {env.VARANDA_CDN_SECRET} != "" && {header.X-Varanda-Edge} != ""',
    'not path /media/*',
    '}'
  ], 'any request carrying the CDN header outside /media/*, only when the secret is set')
  const expr = block('@bordaFora {')[1].trim().slice('expression '.length)
  const js = expr.split('{env.VARANDA_CDN_SECRET}').join('secret').split('{header.X-Varanda-Edge}').join('edge').replace(/!=/g, '!==')
  const run = (secret, edge) => vm.runInNewContext(js, { secret, edge })
  t.absent(run('', SECRET), 'empty variable: the rule never applies')
  t.absent(run(SECRET, ''), 'no CDN header: the rule does not apply')
  t.ok(run(SECRET, SECRET), 'the CDN header with the secret set: 403 outside /media/*')
  t.ok(run(SECRET, 'x'), 'any value of the header: 403 outside /media/*')
  // Caddy 2.11.6 keeps only the first directive of a named route body (seen
  // in `caddy adapt`: the header without the respond), so both go in a route.
  t.alike(block('&(borda_recusada) {').map((l) => l.trim()), ['&(borda_recusada) {', 'route {', 'header Cache-Control "no-store"', 'respond 403', '}', '}'],
    'a named route that only answers 403, no-store (a respond skips handle_errors, so the CDN must not keep it), inside one route')
  t.is(block('&(borda_recusada) {')[0], '&(borda_recusada) {', 'defined at the top level')
  const site = lines.findIndex((l) => l.startsWith('{$VARANDA_DOMAIN}'))
  const invoke = lines.findIndex((l) => l === '\tinvoke @bordaFora borda_recusada')
  t.ok(site !== -1 && invoke > site, 'invoked at the top level of the site block (invoke sorts before every handle)')
  t.is(lines.filter((l) => /^\s*invoke\s/.test(l)).length, 1, 'one invoke')
  t.is(count('{header.X-Varanda-Edge}'), 4, 'the CDN header read only by the three /media/* matchers and @bordaFora')
})

// The Bunny pre-check (scripts/bunny-precheck.js, docs/cdn.md): Caddy answers
// /media/precheck-* itself, through the same three /media/* matchers, with the
// zone and key the limit uses. The body format is the script's contract.
// Each respond is a heredoc: "respond [@matcher] <<TXT", body lines, "TXT 200".
function precheckResponds (b) {
  const t = b.map((l) => l.trim())
  const out = []
  for (let i = 0; i < t.length; i++) {
    const m = t[i].match(/^respond (?:(@\w+) )?<<(\w+)$/)
    if (!m) continue
    const close = t.findIndex((l, j) => j > i && (l === m[2] || l.startsWith(m[2] + ' ')))
    if (close === -1) break
    const body = t.slice(i + 1, close).map((l) => {
      const at = l.indexOf(': ')
      return at === -1 ? [l, ''] : [l.slice(0, at), l.slice(at + 2)]
    })
    out.push({ matcher: m[1] || null, status: t[close].slice(m[2].length).trim(), body })
    i = close
  }
  return out
}

test('Caddyfile: /media/precheck-* answers the zone and key of the /media/* limit, from Caddy itself', (t) => {
  const pre = block(PRECHECK)
  t.ok(pre.length > 0, 'handle @conferencia (/media/precheck-*)')
  if (pre.length === 0) return
  const media = block('handle /media/* {')
  const at = media.findIndex((l) => l.trim() === PRECHECK)
  t.ok(at !== -1 && media[at].match(/^\s*/)[0] === media[0].match(/^\s*/)[0] + '\t', 'nested directly inside handle /media/*, so it sees its matchers')
  t.is(count(PRECHECK), 1, 'one pre-check route')
  // A link, an image or another site's page cannot send the header, so a
  // lured visitor's address never lands in an answer the CDN keeps.
  t.alike(block('@conferencia {').map((l) => l.trim()), ['@conferencia {', 'path /media/precheck-*', 'header X-Varanda-Precheck 1', '}'], 'only /media/precheck-* with X-Varanda-Precheck: 1')
  t.ok(media.some((l) => l.trim() === '@conferencia {'), 'the matcher is defined inside handle /media/*')
  t.is(count('@conferencia'), 2, '@conferencia defined once and used only by the pre-check handle')
  const text = pre.map((l) => l.trim())
  const outside = []
  for (let i = 0, end = null; i < text.length; i++) {
    if (end) {
      if (text[i] === end || text[i].startsWith(end + ' ')) end = null
      continue
    }
    const m = text[i].match(/<<(\w+)$/)
    if (m) end = m[1]
    outside.push(text[i])
  }
  t.alike(outside, [
    PRECHECK,
    'header Cache-Control "no-store"',
    'header Content-Type "text/plain; charset=utf-8"',
    'respond @viaCdn <<TXT',
    'respond @viaCdnSemEndereco <<TXT',
    'respond <<TXT',
    '}'
  ], 'nothing else in the block: the two headers and the three heredoc responds')
  t.ok(text.includes('header Cache-Control "no-store"'), 'no-store: neither the CDN nor the browser keeps an answer')
  t.ok(text.includes('header Content-Type "text/plain; charset=utf-8"'), 'plain text')
  t.absent(text.some((l) => /^reverse_proxy\b/.test(l)), 'no reverse_proxy: the seeder never sees it')
  t.absent(text.some((l) => /^log\b/.test(l)), 'no log')
  t.absent(text.slice(1).some((l) => /^(route|invoke|handle)\b/.test(l) || /^&\(/.test(l)), 'a plain handle: no route, named route or nested handle')
  t.absent(pre.join('\n').includes('X-Varanda-Edge'), 'the CDN header is never echoed')
  t.absent(pre.join('\n').includes('VARANDA_CDN_SECRET'), 'the secret is never echoed')

  const responds = precheckResponds(pre)
  t.is(text.filter((l) => /^respond\b/.test(l)).length, 3, 'three respond')
  t.alike(responds.map((r) => r.matcher), ['@viaCdn', '@viaCdnSemEndereco', null], '@viaCdn, then @viaCdnSemEndereco, then the rest')
  t.alike(responds.map((r) => r.status), ['200', '200', '200'], 'all 200')
  t.alike(responds.map((r) => r.body.map(([k]) => k)), [
    ['zona', 'chave', 'x-real-ip', 'x-forwarded-for'],
    ['zona', 'chave', 'x-real-ip', 'x-forwarded-for'],
    ['zona', 'chave']
  ], 'the body lines of the contract, in order')

  // Each zone's matcher and key, read from the rate_limit lines of /media/*.
  const lim = media.map((l) => l.trim())
  const zone = (name) => {
    const i = lim.indexOf('zone ' + name + ' {')
    if (i === -1) return null
    const head = lim[i - 1].match(/^rate_limit (@\w+) \{$/)
    const key = lim.slice(i + 1).find((l) => l.startsWith('key '))
    return { matcher: head && head[1], key: key && key.slice('key '.length) }
  }
  const semCdn = zone('media')
  t.is(semCdn && semCdn.matcher, '@semCdn', 'the zone media is the @semCdn case, the complement of the two CDN ones')
  for (const r of responds) {
    const field = Object.fromEntries(r.body)
    const z = zone(field.zona)
    t.ok(z, (r.matcher || 'unmatched') + ': zona ' + field.zona + ' is a /media/* zone')
    if (!z) continue
    t.is(z.matcher, r.matcher || '@semCdn', (r.matcher || 'unmatched') + ': the zone of the same case')
    t.is(field.chave, z.key, (r.matcher || 'unmatched') + ': chave is the key of zone ' + field.zona)
    if (r.matcher) {
      t.is(field['x-real-ip'], '{header.X-Real-Ip}', r.matcher + ': X-Real-Ip as it arrived')
      t.is(field['x-forwarded-for'], '{header.X-Forwarded-For}', r.matcher + ': X-Forwarded-For as it arrived')
    } else {
      t.absent(r.body.some(([, v]) => v.includes('{header.')), 'without the secret no request header is echoed')
    }
  }
})

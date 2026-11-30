const path = require('node:path')
const { UsageError } = require('@varanda/core/lib/errors')
const { validBootstrap } = require('@varanda/core/lib/config')

const HELP = `varanda — protótipo de rede social P2P (fase 0)
Uso: node bin/varanda.js <comando> [subcomando] [opções]
Comandos:
  assoc init|show|certify    chave da associação de teste e certificados de membro
  assoc certify-seeder       certifica a chave de um semeador (--seeder, --valid-days)
  assoc revoke-seeder        revoga a chave de um semeador (--seeder, --undo desfaz)
  assoc certify-issuer       certifica a chave do emissor do serviço de conta (--issuer)
  assoc certify-moderator    certifica a chave da moderação (--moderator)
  id create|show             identidade (chave pública do diário)
  cert add                   grava o certificado como bloco 0 do diário
  profile set                define nome e bio
  post                       publica um texto (--text)
  reply                      responde a uma publicação (--to <chave>:<seq> --text)
  delete                     apaga uma publicação ou versão do perfil (--to <chave>:<seq>)
  follow|unfollow|follows    segue ou deixa de seguir uma chave pública
  log                        mostra os blocos locais de um diário
  feed                       feed com as publicações dos diários seguidos
  sync                       sincroniza com pares e com o semeador (--once, --timeout-ms)
  seed                       semeador sempre ligado (--health-port, --ws-port)
  seed key|cert add          chave do semeador e seu certificado (--cert-file)
  seed list|status           diários admitidos e estado do semeador
  seed drop <chave>          apaga um diário do semeador parado
  account                    serviço de contas (celular, @nome, convites, denúncias) (--account-port, --account-host); páginas com VARANDA_PAGE_KEYS e VARANDA_SEEDER_WS, busca de GIF com VARANDA_GIF_API_URL e VARANDA_GIF_API_KEY (desligadas por padrão), prévia de links desligada com VARANDA_PREVIEW=0, música do Audius com VARANDA_AUDIUS_API_KEY (desligada por padrão)
  account key                chave do emissor do serviço de conta (imprime só a pública)
  account cert add           grava o certificado do emissor (--cert-file <f>)
  account push-key           chave dos avisos push da versão web (imprime só a pública)
  account status             estado do serviço de conta
  account export             exporta os vínculos de conta do serviço parado
  account reports            exporta as denúncias com os e-mails do vínculo (--member)
  account phone              mostra o celular verificado de um membro, para pedido judicial (--member)
  account phone --release    libera o celular de um membro por ordem judicial, com o serviço parado (--member)
  account phone --username   acha a conta que teve o nome, atual ou passada, e mostra o celular (página: dona, sem número)
  account phone --waiting    lista as chaves com idade confirmada e ainda sem vínculo, para achar a conta de revisão
  account review             cria uma conta de revisão da associação, sem aparelho, com o serviço parado (--username)
  account delete             mostra a exclusão que seria agendada para um membro (--member ou --username)
  account delete --yes       agenda a exclusão da conta em 7 dias, com o serviço parado (--undo cancela)
  mod init|show              chave da moderação e estado da lista de bloqueio
  mod cert add               grava o certificado da moderação (--cert-file <f>)
  mod block|unblock <chave>  bloqueia ou desbloqueia uma conta e publica a lista
  mod revoke-issuer <chave>  revoga a chave de um emissor e publica a lista
  mod unrevoke-issuer        desfaz a revogação de um emissor (<chave>)
  mod hide|unhide <ch> <seq> oculta ou traz de volta uma publicação e publica a lista
  mod publish                reenvia a lista gravada ao semeador (--seeder)
  mod publish --file <f>     publica a lista de semeadores revogados da associação
  mod apply                  revisa as decisões do painel, assina e publica (--server, --yes)
  group create               cria um grupo, numa comunidade (--community) ou sem comunidade (--name, --join open|approval, --private cifrado)
  group join|leave <chave>   entra no grupo (ou pede entrada) e sai dele (--community ou --standalone se o grupo ainda não chegou)
  group post <chave>         publica no grupo (--text)
  group read <chave>         lê o grupo, das mais novas (--limit, --before <at>,<escritor>,<seq>)
  group list                 grupos dos quais você participa
  group info|members|requests <chave>  dados do grupo, membros e pedidos de entrada
  group admit|ban|admin <chave>        modera um membro (--member, --undo desfaz)
  group hide <chave>         oculta uma mensagem (--to <escritor>:<seq>, --undo)
  group meta <chave>         muda nome ou entrada do grupo (--name, --join)
  group rekey <chave>        gera uma nova chave do grupo privado
  community create           cria uma comunidade com o grupo Geral (--name, --join open|approval)
  community join|leave <chave>         entra na comunidade (e no Geral) e sai dela
  community leave <chave> --force      quem criou sai sem esperar os grupos que ainda não chegaram
  community info|list        dados da comunidade e seus grupos; suas comunidades
  community members|requests <chave>   membros e pedidos de entrada da comunidade
  community admit|ban|admin <chave>    modera um membro da comunidade (--member, --undo)
  community meta <chave>     muda nome ou entrada da comunidade (--name, --join)
  community remove-group <chave> <grupo>  tira um grupo da lista da comunidade (quem criou, de volta após sair; --undo devolve)
  page register              registra o delegado de página deste nó (imprime só a chave pública)
  page terms                 aceita os Termos para o delegado no serviço de conta
  page create                cria uma página (--username, --name, --bio)
  page list                  páginas que você tem ou administra, convites e ofertas
  page post|reply            publica ou responde como a página (--page, --text, --to, --file até 10)
  page photo                 foto da página (--page, --file, --name, --bio)
  page follow|unfollow       a página segue ou deixa de seguir uma chave (--page, --key)
  page notices               avisos da página (--page, --limit)
  page close|move            encerra a página ou muda a sua chave (--page)
  page join|leave            a página entra ou sai (--page, --community ou --group)
  page group-post            a página publica num grupo (--page, --group, --text)
  page dm-list <página>      conversas da página neste aparelho, depois de buscar as novas
  page dm-read <página> <conversa>     lê a conversa; com --save <dir> grava as mídias recebidas (0600)
  page dm-reply <página> <conversa> <texto>  responde como a página (só texto)
  report <motivo>            denuncia uma publicação (--to <chave>:<seq>) ou uma conta (--member) à moderação; motivo: spam, assedio, ilegal ou outro (--text)
  secrets key                chave X25519 deste servidor para os segredos (--out; imprime só a pública)
  secrets signing-key        chave Ed25519 de quem sela (--out; imprime só a pública)
  secrets seal               sela e assina as credenciais compartilhadas (--file, --recipients, --signing-key, --seq, --out)
  secrets open               confere a assinatura e abre os segredos deste servidor (--key-file, --file, --signers, --out; sai com 3 se não for destinatário)
  secrets verify             confere a assinatura de um arquivo selado, sem chave secreta (--file, --signers)
  help                       esta ajuda
Opções globais:
  --data <dir>               diretório de dados (ou VARANDA_DATA, padrão ./data)
  --association <hex>        chave pública da associação (ou VARANDA_ASSOCIATION)
  --bootstrap <host:porta>   repetível (ou VARANDA_BOOTSTRAP, separado por vírgula)
  --dht-host <ip>            endereço local da DHT (ou VARANDA_DHT_HOST)
  --json                     saída JSON na última linha
  page e report: VARANDA_ACCOUNT_ORIGIN ou --account-origin, origem https do serviço de conta
Opções dos comandos:
  --member --seeder --age-band --method --out --cert-file --name --bio --text
  --to --author --limit --before --once --timeout-ms --health-port --health-host --ws-port --ws-host
  --ws-origin --issuer --account-port --account-host --moderator --no-publish --new-list --server --yes
  --join --undo --private --community --standalone --force --no-dm --page --key --username --group --file --blob-bytes --release --waiting
  --recipients --key-file --signing-key --signers --seq --save --account-origin --valid-days
  --timeout-ms vai até 2147483647 ms. No assoc certify*, --out recusa arquivo existente e link simbólico.
  --blob-bytes: teto do conjunto de mídia das conversas no seed (bytes, padrão 4294967296).
  --valid-days: validade do certificado do semeador em dias (1 a 400); sem ela o certificado sai no formato v1, sem validade.`

const booleanFlags = new Set(['--json', '--once', '--no-publish', '--no-dm', '--new-list', '--yes', '--undo', '--private', '--force', '--release', '--waiting', '--standalone', '--help', '-h'])
const stringFlags = new Set([
  '--data', '--association', '--timeout-ms', '--member', '--community', '--seeder',
  '--age-band', '--method', '--out', '--cert-file', '--name', '--bio',
  '--text', '--to', '--author', '--limit', '--before', '--bootstrap', '--dht-host',
  '--health-port', '--health-host', '--ws-port', '--ws-host', '--ws-origin',
  '--issuer', '--account-port', '--account-host', '--moderator', '--server', '--join',
  '--page', '--key', '--username', '--group', '--file', '--blob-bytes',
  '--recipients', '--key-file', '--signing-key', '--signers', '--seq', '--save', '--account-origin',
  '--valid-days'
])

function key (value, message = 'chave inválida') {
  if (value == null) return null
  if (value.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(value)) throw new UsageError(message)
  return value.toLowerCase()
}

// setTimeout runs a delay above this at 1 ms, so --timeout-ms stops here.
const MAX_TIMEOUT_MS = 2147483647

function integer (value, name, max = Infinity) {
  if (value == null) return null
  const number = Number(value)
  if (!/^[0-9]+$/.test(value) || !Number.isInteger(number) || number < 1) {
    throw new UsageError(name + ' inválido')
  }
  if (number > max) throw new UsageError(name + ' acima do máximo de ' + max)
  return number
}

// Read through a constant: a compose literal for the update handoff, not an
// operator limit, so the env-file table checks in deploy.test.js and
// update.test.js (which match the literal call) leave it out.
const START_WAIT_ENV = 'VARANDA_START_WAIT'

// An optional integer setting read from the environment only (the seeder's
// web limits): null when the variable is absent or empty after trim (compose
// forwards an unset "${X:-}" as ''), else a canonical integer in min..max.
// The message never carries the value.
function optionalEnvInteger (env, name, min, max) {
  const raw = env[name]
  if (raw === undefined || raw === null) return null
  const value = String(raw).trim()
  if (value === '') return null
  const number = integer(value, name)
  if (String(number) !== value || number < min || number > max) throw new UsageError(name + ' inválido')
  return number
}

// The seeder's blob pool cap: at least one chunk (BLOB_CHUNK_BYTES, a literal
// so parsing stays cheap), at most 1 TiB, canonical decimal.
function blobBytes (value) {
  const number = integer(value, 'blob-bytes', 1099511627776)
  if (number === null) return null
  if (String(number) !== value || number < 32768) throw new UsageError('blob-bytes inválido')
  return number
}

// A TCP port, 0 (the system picks a free one) to 65535, canonical decimal.
function port (value, name) {
  if (value == null) return null
  if (!/^(0|[1-9][0-9]{0,4})$/.test(value) || Number(value) > 65535) throw new UsageError(name + ' inválido')
  return Number(value)
}

function bootstrapList (rawValues) {
  const entries = []
  for (const raw of rawValues) {
    for (const piece of raw.split(',')) {
      const entry = piece.trim()
      if (!entry) continue
      if (!validBootstrap(entry)) throw new UsageError('bootstrap inválido ' + entry)
      entries.push(entry)
    }
  }
  return entries
}

// Browser origins allowed on the seeder's WebSocket entry: each one exactly
// as a browser sends it (scheme http or https, host, optional port; no path,
// no trailing slash). Values may also be comma-separated.
function originList (rawValues) {
  const origins = []
  for (const raw of rawValues) {
    for (const piece of raw.split(',')) {
      const value = piece.trim()
      if (!value) continue
      let url = null
      try {
        url = new URL(value)
      } catch {}
      if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== value) {
        throw new UsageError('ws-origin inválido ' + value)
      }
      origins.push(value)
    }
  }
  return origins
}

// Seq is canonical decimal (no leading zeros) and a safe integer >= 1.
// Block 0 is the member certificate, so it is not a reply target.
function replyTo (value) {
  if (value == null) return null
  const match = /^([0-9a-fA-F]{64}):([1-9][0-9]*)$/.exec(value)
  if (!match) throw new UsageError('referência inválida')
  const seq = Number(match[2])
  if (!Number.isSafeInteger(seq) || String(seq) !== match[2]) throw new UsageError('referência inválida')
  return { author: match[1].toLowerCase(), seq }
}

function parseArgs (argv, env = process.env, cwd = process.cwd()) {
  const values = new Map()
  const positionals = []
  const bootstraps = []
  const wsOriginFlags = []
  const files = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (booleanFlags.has(token)) {
      values.set(token === '-h' ? '--help' : token, true)
    } else if (stringFlags.has(token)) {
      // The next token is the value even when it starts with "-".
      // Only a missing token is "falta o valor".
      const value = argv[i + 1]
      if (value === undefined) throw new UsageError('falta o valor de ' + token)
      i++
      if (token === '--bootstrap') bootstraps.push(value)
      else if (token === '--ws-origin') wsOriginFlags.push(value)
      else if (token === '--file') files.push(path.resolve(cwd, value))
      else values.set(token, value)
    } else if (token.startsWith('-')) {
      throw new UsageError('opção desconhecida ' + token)
    } else {
      positionals.push(token)
    }
  }

  const get = (name) => values.get('--' + name) ?? null
  // Any --bootstrap flag wins over VARANDA_BOOTSTRAP. A bootstrap source that is
  // present but yields no entry (empty string, only commas or spaces) is a usage
  // error: silently falling back to the public DHT would move private-network
  // traffic onto the internet. Only an absent flag and an unset variable mean
  // "public DHT".
  const source = bootstraps.length ? bootstraps : (env.VARANDA_BOOTSTRAP !== undefined ? [env.VARANDA_BOOTSTRAP] : [])
  const bootstrap = bootstrapList(source)
  if (source.length > 0 && bootstrap.length === 0) throw new UsageError('bootstrap inválido (vazio)')

  const dhtHost = get('dht-host') ?? env.VARANDA_DHT_HOST ?? null
  if (dhtHost !== null && (!dhtHost || /\s/.test(dhtHost))) throw new UsageError('dht-host inválido')

  const healthHost = get('health-host') ?? env.VARANDA_HEALTH_HOST ?? null
  if (healthHost !== null && (!healthHost || /\s/.test(healthHost))) throw new UsageError('health-host inválido')

  const accountHost = get('account-host') ?? env.VARANDA_ACCOUNT_HOST ?? null
  if (accountHost !== null && (!accountHost || /\s/.test(accountHost))) throw new UsageError('account-host inválido')

  const wsHost = get('ws-host') ?? env.VARANDA_WS_HOST ?? null
  if (wsHost !== null && (!wsHost || /\s/.test(wsHost))) throw new UsageError('ws-host inválido')

  // Any --ws-origin flag wins over VARANDA_WS_ORIGIN; a source that is present
  // but yields no origin is a usage error (it would silently fall back to the
  // loopback-only default).
  const originSource = wsOriginFlags.length ? wsOriginFlags : (env.VARANDA_WS_ORIGIN !== undefined ? [env.VARANDA_WS_ORIGIN] : [])
  const wsOrigins = originList(originSource)
  if (originSource.length > 0 && wsOrigins.length === 0) throw new UsageError('ws-origin inválido (vazio)')

  // Secret of the seeder's loopback /moderation-post route (seed-ws.js),
  // shared with the account service. Environment only: a flag would show up
  // in `ps` and shell history. Unset or empty disables the route; anything
  // else must be 64 lower-case hex, and the error never echoes the value.
  const triageToken = env.VARANDA_TRIAGE_TOKEN === undefined || env.VARANDA_TRIAGE_TOKEN === '' ? null : env.VARANDA_TRIAGE_TOKEN
  if (triageToken !== null && !/^[0-9a-f]{64}$/.test(triageToken)) throw new UsageError('VARANDA_TRIAGE_TOKEN inválido')

  const pushToken = env.VARANDA_PUSH_TOKEN === undefined || env.VARANDA_PUSH_TOKEN === '' ? null : env.VARANDA_PUSH_TOKEN
  if (pushToken !== null && !/^[0-9a-f]{64}$/.test(pushToken)) throw new UsageError('VARANDA_PUSH_TOKEN inválido')

  // The https origin of the Feira's public pages (/f/*, /index/feira/*) on the
  // seeder. Environment only, optional: unset or empty leaves those routes off.
  // Only `seed` reads it, so only `seed` refuses a bad value: the account
  // service reads its own VARANDA_PUBLIC_ORIGIN under its own rule.
  let publicOrigin = env.VARANDA_PUBLIC_ORIGIN === undefined || env.VARANDA_PUBLIC_ORIGIN === '' ? null : env.VARANDA_PUBLIC_ORIGIN
  if (publicOrigin !== null && !/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[1-9][0-9]{0,4})?$/.test(publicOrigin)) {
    if (positionals[0] === 'seed') throw new UsageError('VARANDA_PUBLIC_ORIGIN inválido')
    publicOrigin = null
  }

  // The https origin of the seeder's public post pages (/p/*). Same rule as
  // VARANDA_PUBLIC_ORIGIN and independent of it: a Feira origin never turns
  // these pages on, and this one never turns the Feira on.
  let postsOrigin = env.VARANDA_POSTS_ORIGIN === undefined || env.VARANDA_POSTS_ORIGIN === '' ? null : env.VARANDA_POSTS_ORIGIN
  if (postsOrigin !== null && !/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[1-9][0-9]{0,4})?$/.test(postsOrigin)) {
    if (positionals[0] === 'seed') throw new UsageError('VARANDA_POSTS_ORIGIN inválido')
    postsOrigin = null
  }

  const accountHttp = env.VARANDA_ACCOUNT_HTTP === undefined || env.VARANDA_ACCOUNT_HTTP === '' ? 'http://127.0.0.1:8790' : env.VARANDA_ACCOUNT_HTTP
  const accountHttpMatch = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/.exec(accountHttp)
  if (!accountHttpMatch || Number(accountHttpMatch[2]) < 1 || Number(accountHttpMatch[2]) > 65535) throw new UsageError('VARANDA_ACCOUNT_HTTP inválido')

  return {
    command: positionals.shift() ?? null,
    positionals,
    help: get('help') === true,
    json: get('json') === true,
    once: get('once') === true,
    noPublish: get('no-publish') === true,
    noDm: get('no-dm') === true,
    blobBytes: blobBytes(get('blob-bytes')),
    newList: get('new-list') === true,
    yes: get('yes') === true,
    undo: get('undo') === true,
    private: get('private') === true,
    standalone: get('standalone') === true,
    force: get('force') === true,
    release: get('release') === true,
    waiting: get('waiting') === true,
    dataDir: path.resolve(cwd, get('data') || env.VARANDA_DATA || './data'),
    association: key(get('association') || env.VARANDA_ASSOCIATION || null, 'chave da associação inválida'),
    bootstrap: bootstrap.length ? bootstrap : undefined,
    timeoutMs: integer(get('timeout-ms'), 'timeout-ms', MAX_TIMEOUT_MS),
    member: key(get('member')),
    community: key(get('community')),
    seeder: key(get('seeder')),
    validDays: integer(get('valid-days'), 'valid-days', 400),
    issuer: key(get('issuer')),
    moderator: key(get('moderator')),
    page: key(get('page'), 'chave da página inválida'),
    key: key(get('key')),
    group: key(get('group'), 'chave do grupo inválida'),
    username: get('username'),
    files,
    // Raw: only the page and report commands read it (commands/page.js accountOrigin).
    accountOrigin: get('account-origin') ?? (env.VARANDA_ACCOUNT_ORIGIN === undefined ? null : env.VARANDA_ACCOUNT_ORIGIN),
    dhtHost,
    healthPort: port(get('health-port') ?? env.VARANDA_HEALTH_PORT ?? null, 'health-port'),
    healthHost,
    wsPort: port(get('ws-port') ?? env.VARANDA_WS_PORT ?? null, 'ws-port'),
    wsHost,
    wsOrigins: wsOrigins.length ? wsOrigins : null,
    triageToken,
    pushToken,
    publicOrigin,
    postsOrigin,
    accountHttp: accountHttp.replace(/\/$/, ''),
    accountPort: port(get('account-port') ?? env.VARANDA_ACCOUNT_PORT ?? null, 'account-port'),
    accountHost,
    // The seeder's web limits, environment only (README, "Variáveis de ambiente").
    maxExternal: optionalEnvInteger(env, 'VARANDA_MAX_EXTERNAL', 1, 4096),
    // Seconds a second `seed` waits in standby for the ports of the first.
    startWait: optionalEnvInteger(env, START_WAIT_ENV, 1, 600),
    maxSockets: optionalEnvInteger(env, 'VARANDA_MAX_SOCKETS', 1, 8192),
    // Minimum 8454144 = MAX_EXTERNAL_FRAME (@varanda/core/lib/seeder): a
    // smaller budget could never reserve one legal frame. A literal, not a
    // require, so parsing stays cheap and deploy.test.js can compare it.
    frameMemory: optionalEnvInteger(env, 'VARANDA_FRAME_MEMORY', 8454144, 1073741824),
    // 1 GiB to 1 PiB: 1 PiB = 2^50 stays a safe integer, and deploy.sh checks
    // the same 16-digit range with 64-bit bash arithmetic.
    storageBytes: optionalEnvInteger(env, 'VARANDA_STORAGE_BYTES', 1073741824, 1125899906842624),
    media: {
      maxInFlight: optionalEnvInteger(env, 'VARANDA_MEDIA_MAX_IN_FLIGHT', 1, 1024),
      rate: optionalEnvInteger(env, 'VARANDA_MEDIA_RATE', 1, 100000),
      burst: optionalEnvInteger(env, 'VARANDA_MEDIA_BURST', 1, 100000)
    },
    index: {
      maxInFlight: optionalEnvInteger(env, 'VARANDA_INDEX_MAX_IN_FLIGHT', 1, 1024),
      rate: optionalEnvInteger(env, 'VARANDA_INDEX_RATE', 1, 100000),
      burst: optionalEnvInteger(env, 'VARANDA_INDEX_BURST', 1, 100000)
    },
    ageBand: get('age-band'),
    method: get('method'),
    out: get('out') === null ? null : path.resolve(cwd, get('out')),
    certFile: get('cert-file') === null ? null : path.resolve(cwd, get('cert-file')),
    recipients: get('recipients') === null ? null : path.resolve(cwd, get('recipients')),
    keyFile: get('key-file') === null ? null : path.resolve(cwd, get('key-file')),
    signingKey: get('signing-key') === null ? null : path.resolve(cwd, get('signing-key')),
    signers: get('signers') === null ? null : path.resolve(cwd, get('signers')),
    save: get('save') === null ? null : path.resolve(cwd, get('save')),
    // Raw: `secrets seal` validates it (commands/secrets.js).
    seq: get('seq'),
    name: get('name'),
    join: get('join'),
    bio: get('bio'),
    text: get('text'),
    to: replyTo(get('to')),
    author: key(get('author')),
    limit: integer(get('limit'), 'limit'),
    // Raw: `log` reads a block seq and `feed` a cursor (commands/member.js).
    before: get('before'),
    // Raw: `mod apply` checks it is an origin (mod-apply.js).
    server: get('server'),
    cwd
  }
}

module.exports = { parseArgs, HELP, UsageError }

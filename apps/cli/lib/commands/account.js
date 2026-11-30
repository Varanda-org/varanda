'use strict'

const fs = require('node:fs')
const path = require('node:path')
const nodeCrypto = require('node:crypto')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { UsageError } = require('../cli')
const { readConfig, writeConfig, writeJsonAtomic } = require('@varanda/core/lib/store')
const { loadKeyPairFile, saveKeyPairFile, refuseSymlinkDir, isCanonicalIso } = require('@varanda/core/lib/cert')
const { safe, jsonLine } = require('@varanda/core/lib/safe')
const clock = require('@varanda/core/lib/clock')
const { createGoogle } = require('../account/google')
const { openAccountStore } = require('../account/store')
const { openTermsStore } = require('../account/terms-store')
const { openRecoveryStore } = require('../account/recovery-store')
const { openPasskeyStore, countedKeys } = require('../account/passkey-store')
const { openDeletionRequests } = require('../account/deletion-requests')
const { parseAndroidCerts } = require('../account/webauthn')
const { openInvitesStore } = require('../account/invites-store')
const { pairInvites } = require('../account/invites-pair')
const { createListingReader } = require('../account/feira-read')
const { createPostReader } = require('../account/ai/read-post')
const { openInviteDrops, startInviteDropLoop } = require('../account/invite-drops')
const { openPushStore } = require('../account/push-store')
const { openPushCapsStore } = require('../account/push-caps-store')
const { openPushDeviceStore } = require('../account/push-device-store')
const { createApns } = require('../account/apns')
const { createFcm } = require('../account/fcm')
const { openSeenStore } = require('../account/seen-store')
const { openPageKeys } = require('../account/page-keys')
const { openPagesStore } = require('../account/pages-store')
const { createAccountRevokedSeeders } = require('../account/revoked-seeders')
const { openAgeStore } = require('../account/age-store')
const { createReviewAccount } = require('../account/review-account')
const { startAgeCheck, settleAgeCheck, directoryFloor, retryingFloor } = require('../account/age-check-state')
const { createDidit } = require('../account/didit')
const { createPhoneClient } = require('../account/phone-client')
const { openPhoneStore, FILE: PHONE_FILE } = require('../account/phone-store')
const { parseGifConfig } = require('../account/gif-routes')
const { parseAudiusConfig } = require('../account/audius-provider')
const { removeWalletFiles } = require('../account/wallet-cleanup')
const { generateVapidKeys } = require('../account/web-push')
const { loadOrCreateWakeKey } = require('../account/push-wake-key')
const { openModerationStore, FILE: MODERATION_FILE } = require('../account/moderation-store')
const { parseModEmails } = require('../account/mod-routes')
const { revokedIssuerSet } = require('@varanda/core/lib/blocklist')
const { FILE: EXEMPLARS_FILE } = require('../account/ai/exemplar-store')
const { createTriageForget } = require('../account/ai/forget')
const { createUsageStats } = require('../account/usage-stats')
const { createSeederHealthReader, parseSeederHealthUrl } = require('../account/seeder-health')
const { createGroupCheck } = require('../account/group-check')
const { localDay } = require('@varanda/core/lib/activity')
const { WAIT_MS } = require('../account/delete-routes')
const { ownsLivePage } = require('../account/live-page')
const { readNotices, queueNotice, dropNotice, drainNotices } = require('../account/deletion-notices')
const { dateOf } = require('../post-page')
const {
  DEFAULT_HOST,
  DEFAULT_PORT,
  KEY_FILE,
  CERT_FILE,
  ORIGIN_RE,
  createAccountServer,
  loadIssuer,
  checkIssuerCert,
  takeLock,
  lockHeld,
  LOCK_HEARTBEAT_MS
} = require('../account/server')

// `account`: the Google account-link service (README "Vínculo de conta Google
// e @nome"). Its data dir holds config.json { v: 1, role: 'account',
// association }, the issuer key pair (issuer-key.json, 0o600), the issuer
// certificate the association signed (issuer-cert.json) and the directory
// (apps/cli/lib/account/store.js). A member or seeder dir is refused.
//
// The ceremony order is fixed by the first deploy (C10): the service boots
// before any issuer exists, answering health and 503 'indisponivel' on the
// link routes, then `account key`, `assoc certify-issuer` on the operator's
// machine, `account cert add` and a restart make it configured.
//
// The same dir holds the moderation desk (moderation.json,
// apps/cli/lib/account/moderation-store.js): reports from the app, the
// moderators' decisions and the pending blocklist changes. The panel's
// sign-in is open only to the e-mails in VARANDA_MODERATOR_EMAILS (empty:
// disabled); its sessions live in memory, so a restart signs every
// moderator out.
//
// It also holds usage.json, the daily history of the anonymous usage
// statistics (apps/cli/lib/account/usage-stats.js: member count and the
// local seeder's /health counts) shown on the panel's stats tab to the
// e-mails in VARANDA_STATS_EMAILS (a subset of the moderators). Without stats
// e-mails nothing is sampled, the seeder is never fetched and usage.json is
// never written.
//
// Web Push for the hosted PWA (apps/cli/lib/account/push-routes.js) is on
// once `account push-key` wrote push-vapid.json (the VAPID key pair, 0o600);
// the browser subscriptions live in push.json (./push-store.js). The seeder
// relays notices to POST /push-event only when both services share
// VARANDA_PUSH_TOKEN.
const USAGE = 'node bin/varanda.js account [key|push-key|cert add|status|export|reports [--member <hex>]|phone [--release] --member <hex>|phone --username <nome>|phone --waiting|review --username <nome>|delete (--member <hex>|--username <nome>) [--yes|--undo]]'
const PUSH_VAPID_FILE = 'push-vapid.json'
const B64U_RE = /^[A-Za-z0-9_-]+$/
const HEX64_RE = /^[0-9a-f]{64}$/
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,200}$/
const MAX_SECRET = 256
// VARANDA_AI: unset or '' (off), 'sombra' (suggestions only) or '1' (the
// worker's 'auto' mode: it may decide within its daily caps).
const AI_MODES = { sombra: 'sombra', 1: 'auto' }
// How long shutdown waits for the embedder to finish an inference.
const EMBEDDER_CLOSE_MS = 5000
const DEFAULT_SEEDER_HTTP = 'http://127.0.0.1:8789'
// The seeder's loopback route only: http, a loopback host, an explicit
// port and no path (the reader, ../account/ai/read-post.js, refuses
// anything else too).
const SEEDER_HTTP_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/
const AI_MODEL_DIR = 'ai-model'
// Optional capacity knobs: name -> [option, min, max]. Absent or blank keeps
// the store/server default; '0' is invalid, never "unlimited".
const LIMIT_ENV = Object.freeze({
  VARANDA_MAX_MEMBERS: ['maxMembers', 1, 4096],
  VARANDA_ACCOUNT_MAX_PENDING: ['maxPending', 1, 100000],
  VARANDA_ACCOUNT_MAX_CONNECTIONS: ['maxConnections', 1, 4096],
  VARANDA_ACCOUNT_RATE: ['ratePerSecond', 1, 10000],
  VARANDA_ACCOUNT_BURST: ['burst', 1, 100000],
  // Unset is open signup; set, a new member needs an invite. There is no
  // "off" value: removing the feature is unsetting the variable.
  VARANDA_INVITES_PER_WEEK: ['invitesPerWeek', 1, 100],
  // Surprise drops: unset or blank is off, '1' spreads the weekly invites
  // over drawn minutes instead of opening them all on Monday.
  VARANDA_INVITE_DROPS: ['inviteDrops', 1, 1],
  // The Feira entry: each owner's weekly count of sign-ups through a shared
  // listing link. Needs the member invites and the seeder token.
  VARANDA_FEIRA_INVITES_PER_WEEK: ['feiraInvitesPerWeek', 1, 100]
})
// The Feira's one-hour sign-up codes (../account/invites-store.js options).
const FEIRA_INVITES = Object.freeze({ file: 'feira-invites.json', ttlMs: 3600 * 1000, capOn: 'use', maxRows: 20000, pruneUnused: true })
const CANONICAL_INT_RE = /^[1-9][0-9]{0,8}$/
const START_WAIT_MAX = 600
const START_WAIT_RETRY_MS = 250
const DIDIT_KEY_RE = /^[\x21-\x7e]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DIDIT_DAILY_DEFAULT = 200
const DIDIT_DAILY_MAX = 100000
const PHONE_DAILY_DEFAULT = 200
const PHONE_DAILY_MAX = 100000
const PHONE_KEY_INVALID = 'VARANDA_PHONE_KEY inválida: use 64 caracteres hexadecimais minúsculos'
// Review accounts belong to the association, for the app stores' reviewers;
// a short list keeps the exemption from becoming a way around the phone check.
const PHONE_REVIEW_MAX = 4
const PHONE_REVIEW_INVALID = 'VARANDA_PHONE_REVIEW inválida: use até ' + PHONE_REVIEW_MAX + ' chaves de membro diferentes (64 caracteres hexadecimais minúsculos) separadas por vírgula'
// `account phone --waiting` prints at most this many keys.
const WAITING_MAX = 10

function print (flags, result, line) {
  process.stdout.write((flags.json ? jsonLine(result) : line) + '\n')
}

function notAccountDir () {
  return new Error('diretório não é do serviço de conta')
}

function configuredAssociation (config, given) {
  if (config === null || typeof config !== 'object' || config.role !== 'account') throw notAccountDir()
  if (typeof config.association !== 'string' || !HEX64_RE.test(config.association)) throw notAccountDir()
  if (given !== null && given !== config.association) throw new Error('associação diferente da configurada')
  return config.association
}

// key, cert add and the service itself: the first of them fixes the trust
// root in config.json (as Seeder.ensureConfig does for a seeder dir).
function ensureConfig (dataDir, given) {
  refuseSymlinkDir(dataDir)
  const config = readConfig(dataDir)
  if (config !== null) return configuredAssociation(config, given)
  if (given === null) throw new UsageError('informe --association ou VARANDA_ASSOCIATION')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  writeConfig(dataDir, { v: 1, role: 'account', association: given })
  return given
}

// status and export never write: a missing config is not an account dir.
function checkConfig (dataDir, given) {
  refuseSymlinkDir(dataDir)
  const config = readConfig(dataDir)
  if (config === null) throw notAccountDir()
  return configuredAssociation(config, given)
}

// The public key hex of the issuer key file, or null when there is none.
function issuerPublicKey (dataDir) {
  try {
    return b4a.toString(loadKeyPairFile(path.join(dataDir, KEY_FILE)).publicKey, 'hex')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

// Idempotent: an existing key is kept and only its public half is printed.
function createKey (dataDir) {
  const file = path.join(dataDir, KEY_FILE)
  const existing = issuerPublicKey(dataDir)
  if (existing !== null) return existing
  const kp = crypto.keyPair()
  try {
    saveKeyPairFile(file, kp)
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    return issuerPublicKey(dataDir)
  }
  return b4a.toString(kp.publicKey, 'hex')
}

function readCertFile (file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('arquivo não encontrado: ' + safe(file))
    throw new Error('certificado do emissor inválido (malformed)')
  }
}

function addCert (dataDir, certFile, association) {
  const cert = readCertFile(certFile)
  let keyPair
  try {
    keyPair = loadKeyPairFile(path.join(dataDir, KEY_FILE))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('chave do emissor ausente (use account key)')
    throw err
  }
  const reason = checkIssuerCert(cert, keyPair, association)
  if (reason === 'issuer-mismatch') throw new Error('certificado do emissor é de outra chave')
  if (reason !== null) throw new Error('certificado do emissor inválido (' + reason + ')')
  writeJsonAtomic(path.join(dataDir, CERT_FILE), cert, 0o600)
  return { issuer: cert.issuer }
}

// Unpadded, canonical base64url of exactly `bytes` bytes, or null.
function b64uBytes (value, bytes) {
  if (typeof value !== 'string' || !B64U_RE.test(value)) return null
  const buf = Buffer.from(value, 'base64url')
  return buf.length === bytes && buf.toString('base64url') === value ? buf : null
}

// Refused while the service runs (it would keep serving the old key) and
// when a key exists: a new key silently orphans every browser subscription.
function createPushKey (dataDir) {
  if (lockHeld(dataDir)) throw new Error('serviço de conta em execução')
  const file = path.join(dataDir, PUSH_VAPID_FILE)
  if (fs.existsSync(file)) throw new Error('chave de push já existe')
  const { publicKey, privateKey } = generateVapidKeys()
  try {
    writeJsonExclusive(file, { v: 1, publicKey, privateKey }, 0o600)
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('chave de push já existe')
    throw err
  }
  return publicKey
}

// Like writeJsonAtomic, but publishing with link() instead of rename(): link
// fails with EEXIST rather than replacing, so of two concurrent runs past the
// existence check only the first key is kept.
function writeJsonExclusive (file, obj, mode) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + nodeCrypto.randomBytes(6).toString('hex') + '.tmp')
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode)
  try {
    try {
      fs.fchmodSync(fd, mode)
      fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.linkSync(tmp, file)
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

// { publicKey, privateKey } of push-vapid.json, null when there is none, or
// 'malformed' when it is not a pair this command would have written (the
// private half must derive the public one).
function loadVapid (dataDir) {
  let obj
  try {
    obj = JSON.parse(fs.readFileSync(path.join(dataDir, PUSH_VAPID_FILE), 'utf8'))
  } catch (err) {
    return err.code === 'ENOENT' ? null : 'malformed'
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return 'malformed'
  const keys = Object.keys(obj).sort()
  if (keys.join(',') !== 'privateKey,publicKey,v' || obj.v !== 1) return 'malformed'
  const pub = b64uBytes(obj.publicKey, 65)
  const priv = b64uBytes(obj.privateKey, 32)
  if (pub === null || priv === null || pub[0] !== 0x04) return 'malformed'
  try {
    const ecdh = nodeCrypto.createECDH('prime256v1')
    ecdh.setPrivateKey(priv)
    if (!ecdh.getPublicKey().equals(pub)) return 'malformed'
  } catch {
    return 'malformed'
  }
  return { publicKey: obj.publicKey, privateKey: obj.privateKey }
}

function loadNativePush (env) {
  const required = ['VARANDA_APNS_KEY_FILE', 'VARANDA_APNS_KEY_ID', 'VARANDA_APNS_TEAM_ID', 'VARANDA_APNS_TOPIC']
  const enabled = [...required, 'VARANDA_APNS_SANDBOX'].some((name) => env[name] !== undefined && env[name] !== '')
  let apns = null
  let fcm = null
  if (enabled) {
    for (const name of required) {
      if (typeof env[name] !== 'string' || !env[name].trim() || /[\r\n\0]/.test(env[name])) throw new Error(name + ' inválida ou ausente')
    }
    if (env.VARANDA_APNS_SANDBOX !== undefined && env.VARANDA_APNS_SANDBOX !== '' && env.VARANDA_APNS_SANDBOX !== '1') throw new Error('VARANDA_APNS_SANDBOX inválida')
    try {
      apns = createApns({
        key: fs.readFileSync(env.VARANDA_APNS_KEY_FILE, 'utf8'),
        keyId: env.VARANDA_APNS_KEY_ID,
        teamId: env.VARANDA_APNS_TEAM_ID,
        topic: env.VARANDA_APNS_TOPIC,
        sandbox: env.VARANDA_APNS_SANDBOX === '1'
      })
    } catch {
      throw new Error('VARANDA_APNS_KEY_FILE inválida ou ilegível')
    }
  }
  if (env.VARANDA_FCM_ACCOUNT_FILE !== undefined && env.VARANDA_FCM_ACCOUNT_FILE !== '') {
    try {
      fcm = createFcm({ account: JSON.parse(fs.readFileSync(env.VARANDA_FCM_ACCOUNT_FILE, 'utf8')) })
    } catch {
      throw new Error('VARANDA_FCM_ACCOUNT_FILE inválida ou ilegível')
    }
  }
  return { apns, fcm }
}

// { enabled, devices }: devices is the number of stored browser
// subscriptions, or 'indisponivel' when push.json cannot be read. Counts
// only: never an endpoint.
function pushStatus (dataDir) {
  const vapid = loadVapid(dataDir)
  const store = openPushStore(dataDir, { readOnly: true })
  return { enabled: vapid !== null && vapid !== 'malformed', devices: store.available() ? store.count() : 'indisponivel' }
}

function pushLine (push) {
  if (push.devices === 'indisponivel') return 'avisos push: indisponível (push.json inválido)'
  if (!push.enabled) return 'avisos push: desligados'
  return 'avisos push: ligados (' + push.devices + ' aparelhos)'
}

// 'ok', 'missing' or the reason the certificate fails for this key and association.
function certificateState (dataDir, association) {
  let cert
  try {
    cert = JSON.parse(fs.readFileSync(path.join(dataDir, CERT_FILE), 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return 'missing'
    return 'malformed'
  }
  let keyPair
  try {
    keyPair = loadKeyPairFile(path.join(dataDir, KEY_FILE))
  } catch (err) {
    if (err.code === 'ENOENT') return 'issuer-mismatch'
    throw err
  }
  return checkIssuerCert(cert, keyPair, association) ?? 'ok'
}

// The moderation store of an existing moderation.json, or null when there is
// none yet (the service creates it at start): the read-only commands never
// create the file. Opening an existing one writes no file (it only
// re-applies the 0o700 mode of the data dir, as the service does).
function existingModeration (dataDir, association) {
  if (!fs.existsSync(path.join(dataDir, MODERATION_FILE))) return null
  return openModerationStore(dataDir, { association })
}

// { open, pending, publishedSeq } of the desk; zeros before the first start;
// null when moderation.json cannot be read (the store answers 'indisponivel').
function moderationStatus (dataDir, association) {
  try {
    const moderation = existingModeration(dataDir, association)
    if (moderation === null) return { open: 0, pending: 0, publishedSeq: null }
    const { open, pending, publishedSeq } = moderation.stats()
    return { open, pending, publishedSeq }
  } catch {
    return null
  }
}

// { exemplars } of the AI triage's precedents (exemplars.json), or null when
// the file does not exist (the triage never ran here); 'indisponivel' when
// it cannot be read. Read-only: the file is parsed, never opened through
// the store (which would create or chmod), as existingModeration does.
function triageStatus (dataDir) {
  let raw
  try {
    raw = fs.readFileSync(path.join(dataDir, EXEMPLARS_FILE), 'utf8')
  } catch (err) {
    return err.code === 'ENOENT' ? null : 'indisponivel'
  }
  try {
    const obj = JSON.parse(raw)
    if (obj === null || typeof obj !== 'object' || !Array.isArray(obj.items)) return 'indisponivel'
    return { exemplars: obj.items.length }
  } catch {
    return 'indisponivel'
  }
}

function status (dataDir, given) {
  const association = checkConfig(dataDir, given)
  const publicKey = issuerPublicKey(dataDir)
  const certificate = certificateState(dataDir, association)
  const accounts = openAccountStore(dataDir, { readOnly: true })
  const links = accounts.exportLinks().length
  const moderation = moderationStatus(dataDir, association)
  const triage = triageStatus(dataDir)
  const terms = termsCount(dataDir)
  const invites = invitesCount(dataDir)
  const push = pushStatus(dataDir)
  return { association, publicKey, certificate, configured: publicKey !== null && certificate === 'ok', links, restored: accounts.restored, moderation, triage, terms, invites, push, running: lockHeld(dataDir) }
}

// The number of members with a recorded acceptance of the terms, or
// 'indisponivel' when terms.json is not one the store would have written.
function termsCount (dataDir) {
  const terms = openTermsStore(dataDir, { readOnly: true })
  return terms.available() ? terms.count() : 'indisponivel'
}

// { total, used } over invites.json (a missing file is no invite yet), or
// 'indisponivel' when it is not one the store would have written. Never a
// code or an inviter key; the weekly allowance is environment, not file
// state, so it is not reported here.
function invitesCount (dataDir) {
  const invites = openInvitesStore(dataDir, { readOnly: true })
  return invites.available() ? invites.count() : 'indisponivel'
}

function invitesLine (count) {
  if (count === 'indisponivel') return 'convites: indisponível (invites.json inválido)'
  return 'convites: ' + count.total + ' (' + count.used + ' usados)'
}

function termsLine (count) {
  if (count === 'indisponivel') return 'aceites dos termos: indisponível (terms.json inválido)'
  return 'aceites dos termos: ' + count
}

function triageLine (triage) {
  if (triage === null) return 'Triagem IA: desligada'
  if (triage === 'indisponivel') return 'Triagem IA: indisponível (exemplars.json inválido)'
  return 'Triagem IA: ' + triage.exemplars + ' precedentes'
}

// The directory ends below its high-water mark (directory.hwm): a snapshot
// and journal restored from an older backup, which the service refuses to
// open (store.js, "Restore"). Read-only commands still read it and say so;
// the operator who meant it removes directory.hwm (README).
const RESTORED_LINE = 'aviso: diretório de contas restaurado de uma cópia antiga; confira o backup'

function warnRestored (accounts) {
  if (accounts.restored) process.stderr.write(RESTORED_LINE + '\n')
}

function certificateLine (certificate) {
  if (certificate === 'ok') return 'certificado: válido'
  if (certificate === 'missing') return 'certificado: ausente (use account cert add)'
  return 'certificado: inválido (' + safe(certificate) + ')'
}

function statusLines (s) {
  const lines = [
    'associação: ' + s.association,
    'chave do emissor: ' + (s.publicKey === null ? 'ausente (use account key)' : s.publicKey),
    certificateLine(s.certificate)
  ]
  if (!s.configured) lines.push('emissor não certificado')
  lines.push('vínculos: ' + s.links)
  if (s.restored) lines.push(RESTORED_LINE)
  if (s.moderation === null) {
    lines.push('moderação: indisponível (moderation.json inválido)')
  } else {
    lines.push(
      'denúncias abertas: ' + s.moderation.open,
      'mudanças pendentes: ' + s.moderation.pending,
      'lista publicada: ' + (s.moderation.publishedSeq === null ? 'nenhuma' : 'seq ' + s.moderation.publishedSeq)
    )
  }
  lines.push(triageLine(s.triage))
  lines.push(termsLine(s.terms))
  lines.push(invitesLine(s.invites))
  lines.push(pushLine(s.push))
  lines.push('estado: ' + (s.running ? 'em execução' : 'parado'))
  return lines.join('\n')
}

// The AI report triage's settings, or null when VARANDA_AI is unset or ''
// (off). Validated by shape only and never printed. VARANDA_TRIAGE_TOKEN is
// the Bearer token of the seeder's loopback post route: the seeder service
// reads the SAME variable (deploy/seeder/*.env), so both must be given the
// same 64-hex value.
// The seeder's loopback HTTP listener (default DEFAULT_SEEDER_HTTP), without
// a trailing slash. Read even with the AI off: a group block is confirmed
// against its public /index/group route (../account/group-check.js).
function readSeederHttp (env) {
  const seederHttp = env.VARANDA_SEEDER_HTTP === undefined || env.VARANDA_SEEDER_HTTP === '' ? DEFAULT_SEEDER_HTTP : env.VARANDA_SEEDER_HTTP
  const m = typeof seederHttp === 'string' ? SEEDER_HTTP_RE.exec(seederHttp) : null
  const port = m === null ? 0 : Number(m[2])
  if (port < 1 || port > 65535) throw new UsageError('VARANDA_SEEDER_HTTP inválido')
  return seederHttp.replace(/\/$/, '')
}

function readTriageEnv (env, dataDir) {
  const ai = env.VARANDA_AI
  if (ai === undefined || ai === '') return null
  if (typeof ai !== 'string' || !Object.hasOwn(AI_MODES, ai)) throw new UsageError('VARANDA_AI inválido')
  const token = env.VARANDA_TRIAGE_TOKEN
  if (typeof token !== 'string' || !HEX64_RE.test(token)) throw new UsageError('VARANDA_TRIAGE_TOKEN inválido')
  const seederHttp = readSeederHttp(env)
  let modelDir = env.VARANDA_AI_MODEL_DIR
  if (modelDir === undefined || modelDir === '') {
    modelDir = typeof dataDir === 'string' ? path.join(dataDir, AI_MODEL_DIR) : null
  }
  if (modelDir !== null && typeof modelDir !== 'string') throw new UsageError('VARANDA_AI_MODEL_DIR inválido')
  return { mode: AI_MODES[ai], token, seederHttp, modelDir }
}

// The hosted pages (business and project diaries), off unless VARANDA_PAGE_KEYS
// is set. The key's shape is checked here, before the lock is taken, and again
// by openPageKeys; no value is ever echoed. The writer module loads only when
// pages are on.
function readPagesEnv (env) {
  const key = env.VARANDA_PAGE_KEYS
  if (key === undefined || key === '') return null
  if (typeof key !== 'string' || !HEX64_RE.test(key)) {
    throw new UsageError('VARANDA_PAGE_KEYS inválida: use 64 caracteres hexadecimais minúsculos')
  }
  const { parseSeederWs } = require('../account/pages-writer')
  if (parseSeederWs(env.VARANDA_SEEDER_WS) === null) throw new UsageError('VARANDA_SEEDER_WS inválido')
  return { seederWs: env.VARANDA_SEEDER_WS }
}

// Read once, validated by shape only; no value is ever printed.
function readEnv (env, dataDir) {
  const origin = env.VARANDA_PUBLIC_ORIGIN
  if (typeof origin !== 'string' || !ORIGIN_RE.test(origin)) throw new UsageError('VARANDA_PUBLIC_ORIGIN inválido')
  const clientId = env.VARANDA_GOOGLE_CLIENT_ID
  if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) throw new UsageError('VARANDA_GOOGLE_CLIENT_ID inválido')
  const clientSecret = env.VARANDA_GOOGLE_CLIENT_SECRET
  if (typeof clientSecret !== 'string' || clientSecret.length === 0 || clientSecret.length > MAX_SECRET) {
    throw new UsageError('VARANDA_GOOGLE_CLIENT_SECRET inválido')
  }
  const modEmails = parseModEmails(env.VARANDA_MODERATOR_EMAILS)
  // Not a usage error (exit 1), and never the value.
  if (modEmails === null) throw new Error('VARANDA_MODERATOR_EMAILS inválido')
  // Stats admins are a subset of the moderators: the stats tab lives inside
  // the moderation panel, whose sign-in only moderators pass. Like the list
  // above, an error exit 1 that never carries the value.
  const statsEmails = parseModEmails(env.VARANDA_STATS_EMAILS)
  if (statsEmails === null || statsEmails.some((e) => !modEmails.includes(e))) throw new Error('VARANDA_STATS_EMAILS inválido')
  // Ignored while stats are off, so a leftover value never stops a service
  // that does not use it.
  let seederHealth = null
  if (statsEmails.length > 0) {
    seederHealth = parseSeederHealthUrl(env.VARANDA_SEEDER_HEALTH)
    if (seederHealth === null) throw new UsageError('VARANDA_SEEDER_HEALTH inválido')
  }
  const triage = readTriageEnv(env, dataDir)
  const seederHttp = readSeederHttp(env)
  // Read even with the AI off: a block of a group report needs the reported
  // message, read through the seeder's token-gated loopback route
  // (../account/group-check.js). Unset or '' leaves group blocks refused.
  const tokenEnv = env.VARANDA_TRIAGE_TOKEN
  let groupToken = null
  if (tokenEnv !== undefined && tokenEnv !== '') {
    if (typeof tokenEnv !== 'string' || !HEX64_RE.test(tokenEnv)) throw new UsageError('VARANDA_TRIAGE_TOKEN inválido')
    groupToken = tokenEnv
  }
  const didit = readDiditEnv(env)
  const limits = readLimits(env)
  if (limits.inviteDrops !== undefined && limits.invitesPerWeek === undefined) {
    throw new UsageError('VARANDA_INVITE_DROPS exige VARANDA_INVITES_PER_WEEK')
  }
  if (limits.feiraInvitesPerWeek !== undefined) {
    if (limits.invitesPerWeek === undefined) throw new UsageError('VARANDA_FEIRA_INVITES_PER_WEEK exige VARANDA_INVITES_PER_WEEK')
    if (groupToken === null) throw new UsageError('VARANDA_FEIRA_INVITES_PER_WEEK exige VARANDA_TRIAGE_TOKEN')
  }
  return { origin, clientId, clientSecret, modEmails, statsEmails, seederHealth, seederHttp, groupToken, limits, triage, didit, ageSince: readAgeSinceEnv(env, didit), phone: readPhoneEnv(env, didit), gif: readGifEnv(env), audius: readAudiusEnv(env), preview: readPreviewEnv(env), androidCertSha256: readAndroidCertEnv(env) }
}

// VARANDA_ANDROID_CERT_SHA256: the Android app's signing certificates, 1 to 4
// separated by a comma, the same value deploy/seeder/well-known.sh publishes
// in assetlinks.json: Play's app signing certificate (Play Console) and, while
// preview APK checks continue, the EAS keystore's. The public debug key never
// goes in. Here each one adds an 'android:apk-key-hash:' origin to the ones a
// passkey assertion may report at Excluir conta (../account/webauthn.js).
// Unset or '' leaves only the public origin (a deletion from the Android app
// then waits its 7 days). Never echoed.
function readAndroidCertEnv (env) {
  const raw = env.VARANDA_ANDROID_CERT_SHA256
  if (raw === undefined || raw === '') return ''
  try {
    parseAndroidCerts(raw)
  } catch {
    throw new UsageError('VARANDA_ANDROID_CERT_SHA256 inválido')
  }
  return raw
}

// Hosted age verification: both variables set is on, both unset or empty is
// off, one alone is a mistake the operator must see. No value is ever echoed.
function readDiditEnv (env) {
  const apiKey = env.VARANDA_DIDIT_API_KEY
  const workflowId = env.VARANDA_DIDIT_WORKFLOW_ID
  const hasKey = apiKey !== undefined && apiKey !== ''
  const hasWorkflow = workflowId !== undefined && workflowId !== ''
  if (!hasKey && !hasWorkflow) return null
  if (hasKey !== hasWorkflow) throw new UsageError('VARANDA_DIDIT_API_KEY e VARANDA_DIDIT_WORKFLOW_ID vêm juntas')
  if (typeof apiKey !== 'string' || apiKey.length > MAX_SECRET || !DIDIT_KEY_RE.test(apiKey)) {
    throw new UsageError('VARANDA_DIDIT_API_KEY inválido')
  }
  if (typeof workflowId !== 'string' || !UUID_RE.test(workflowId)) throw new UsageError('VARANDA_DIDIT_WORKFLOW_ID inválido')
  let dailyLimit = DIDIT_DAILY_DEFAULT
  const raw = env.VARANDA_DIDIT_DAILY_LIMIT
  const text = typeof raw === 'string' ? raw.trim() : null
  if (raw !== undefined && text !== '') {
    const value = text !== null && CANONICAL_INT_RE.test(text) ? Number(text) : NaN
    if (!(value >= 1 && value <= DIDIT_DAILY_MAX)) throw new UsageError('VARANDA_DIDIT_DAILY_LIMIT inválido')
    dailyLimit = value
  }
  return { apiKey, workflowId, dailyLimit }
}

// Hosted phone verification: VARANDA_PHONE_KEY unset or '' is off. Set, it
// seals and indexes the numbers in phone.json, so a malformed key refuses
// to start instead of reading as off. The code goes through the same Didit
// API key, so the age pair must be on: the age band is also the brake on the
// paid sends. VARANDA_PHONE_REVIEW (optional, read only when on) lists the
// member keys of the association's review accounts, separated by commas,
// which pass the phone gate with no number. No value is ever echoed.
// -> { key: Buffer(32), dailyLimit, review: [hex] } | null
function readPhoneEnv (env, diditConfig) {
  const raw = env.VARANDA_PHONE_KEY
  if (raw === undefined || raw === '') return null
  if (typeof raw !== 'string' || !HEX64_RE.test(raw)) throw new UsageError(PHONE_KEY_INVALID)
  if (diditConfig === null) throw new UsageError('VARANDA_PHONE_KEY exige a verificação de idade ligada (VARANDA_DIDIT_API_KEY e VARANDA_DIDIT_WORKFLOW_ID).')
  let dailyLimit = PHONE_DAILY_DEFAULT
  const limit = env.VARANDA_PHONE_DAILY_LIMIT
  const text = typeof limit === 'string' ? limit.trim() : null
  if (limit !== undefined && text !== '') {
    const value = text !== null && CANONICAL_INT_RE.test(text) ? Number(text) : NaN
    if (!(value >= 1 && value <= PHONE_DAILY_MAX)) throw new UsageError('VARANDA_PHONE_DAILY_LIMIT inválido')
    dailyLimit = value
  }
  return { key: Buffer.from(raw, 'hex'), dailyLimit, review: readPhoneReview(env.VARANDA_PHONE_REVIEW) }
}

function readPhoneReview (raw) {
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return []
  if (typeof raw !== 'string') throw new UsageError(PHONE_REVIEW_INVALID)
  const keys = raw.split(',').map((k) => k.trim())
  if (keys.length > PHONE_REVIEW_MAX || !keys.every((k) => HEX64_RE.test(k)) || new Set(keys).size !== keys.length) {
    throw new UsageError(PHONE_REVIEW_INVALID)
  }
  return keys
}

// The key alone, for `account phone`: it needs no Didit pair. Exit 1, and
// never the value.
function readPhoneKey (env) {
  const raw = env.VARANDA_PHONE_KEY
  if (raw === undefined || raw === '') throw new Error('VARANDA_PHONE_KEY ausente')
  if (typeof raw !== 'string' || !HEX64_RE.test(raw)) throw new Error(PHONE_KEY_INVALID)
  return Buffer.from(raw, 'hex')
}

// GIF search (../account/gif-routes.js): both variables set is on, both
// unset or empty is off, one alone is a mistake the operator must see.
// VARANDA_GIF_MEDIA_HOSTS (optional, exact hostnames separated by commas)
// lists the hosts besides the API's that may serve the images. No value is
// ever echoed: the key is a secret and the URL may carry one.
function readGifEnv (env) {
  const apiUrl = env.VARANDA_GIF_API_URL
  const apiKey = env.VARANDA_GIF_API_KEY
  const hasUrl = apiUrl !== undefined && apiUrl !== ''
  const hasKey = apiKey !== undefined && apiKey !== ''
  if (!hasUrl && !hasKey) return null
  if (hasUrl !== hasKey) throw new UsageError('VARANDA_GIF_API_URL e VARANDA_GIF_API_KEY vêm juntas')
  if (parseGifConfig({ apiUrl, apiKey: 'k' }) === null) throw new UsageError('VARANDA_GIF_API_URL inválido: use uma URL https sem usuário, consulta nem endereço IP')
  if (parseGifConfig({ apiUrl, apiKey }) === null) throw new UsageError('VARANDA_GIF_API_KEY inválido')
  const rawHosts = env.VARANDA_GIF_MEDIA_HOSTS
  const mediaHosts = rawHosts === undefined || rawHosts.trim() === '' ? [] : rawHosts.split(',').map((h) => h.trim().toLowerCase())
  const config = parseGifConfig({ apiUrl, apiKey, mediaHosts })
  if (config === null) throw new UsageError('VARANDA_GIF_MEDIA_HOSTS inválido: use nomes de host separados por vírgula')
  return config
}

// Audius music (../account/audius-routes.js): VARANDA_AUDIUS_API_KEY unset
// or '' is off, set is on. The other five are optional, and one set while
// the key is empty is a mistake the operator must see. Momentos and covers
// stay off unless VARANDA_AUDIUS_MOMENTS or VARANDA_AUDIUS_COVERS is exactly
// '1'. No value is ever echoed: the
// key is a secret, and parseAudiusConfig answers null without saying why.
const AUDIUS_OPTIONAL = ['VARANDA_AUDIUS_API_URL', 'VARANDA_AUDIUS_APP_NAME', 'VARANDA_AUDIUS_MOMENTS', 'VARANDA_AUDIUS_COVERS', 'VARANDA_AUDIUS_STREAMS']
function readAudiusEnv (env) {
  const apiKey = env.VARANDA_AUDIUS_API_KEY
  if (apiKey === undefined || apiKey === '') {
    for (const name of AUDIUS_OPTIONAL) {
      if (env[name] !== undefined && env[name] !== '') throw new UsageError('VARANDA_AUDIUS_API_KEY ausente')
    }
    return null
  }
  const options = { apiKey: 'k' }
  const rawUrl = env.VARANDA_AUDIUS_API_URL
  if (rawUrl !== undefined && rawUrl !== '') {
    if (parseAudiusConfig({ ...options, apiUrl: rawUrl }) === null) throw new UsageError('VARANDA_AUDIUS_API_URL inválido: use uma URL https sem usuário, consulta nem endereço IP')
    options.apiUrl = rawUrl
  }
  const rawApp = env.VARANDA_AUDIUS_APP_NAME
  if (rawApp !== undefined && rawApp !== '') {
    if (parseAudiusConfig({ ...options, appName: rawApp }) === null) throw new UsageError('VARANDA_AUDIUS_APP_NAME inválido: use letras minúsculas, números e hífen, até 32')
    options.appName = rawApp
  }
  const rawMoments = env.VARANDA_AUDIUS_MOMENTS
  if (rawMoments !== undefined && rawMoments !== '' && rawMoments !== '0' && rawMoments !== '1') {
    throw new UsageError('VARANDA_AUDIUS_MOMENTS inválido: use 0 ou 1')
  }
  options.moments = rawMoments === '1'
  const rawCovers = env.VARANDA_AUDIUS_COVERS
  if (rawCovers !== undefined && rawCovers !== '' && rawCovers !== '0' && rawCovers !== '1') {
    throw new UsageError('VARANDA_AUDIUS_COVERS inválido: use 0 ou 1')
  }
  options.covers = rawCovers === '1'
  const rawStreams = env.VARANDA_AUDIUS_STREAMS
  const streamsText = typeof rawStreams === 'string' ? rawStreams.trim() : null
  if (rawStreams !== undefined && streamsText !== '') {
    const value = streamsText !== null && CANONICAL_INT_RE.test(streamsText) ? Number(streamsText) : NaN
    if (!(value >= 1 && value <= 32)) throw new UsageError('VARANDA_AUDIUS_STREAMS inválido: use um número inteiro de 1 a 32')
    options.streams = value
  }
  const config = parseAudiusConfig({ ...options, apiKey })
  if (config === null) throw new UsageError('VARANDA_AUDIUS_API_KEY inválido')
  return config
}

// Link previews (../account/preview-routes.js) need no third-party key, so
// they are on unless the operator sets VARANDA_PREVIEW=0. Only '0' and '1'
// (or unset or empty) are accepted, so a typo never leaves them on unseen.
function readPreviewEnv (env) {
  const raw = env.VARANDA_PREVIEW
  if (raw === undefined || raw === '' || raw === '1') return true
  if (raw === '0') return false
  throw new UsageError('VARANDA_PREVIEW inválido: use 0 ou 1')
}

// When the age check started to apply on this install: the app trusts a
// member certificate dated on or after it as proof of a recorded band.
// Refused while the check is off: certificates issued then carry no band, so
// a since left set across an off period would vouch for them.
function readAgeSinceEnv (env, didit) {
  const raw = env.VARANDA_AGE_SINCE
  if (raw === undefined || raw === '') return null
  if (!isCanonicalIso(raw)) throw new UsageError('VARANDA_AGE_SINCE inválido: use uma data ISO como 2026-10-29T00:00:00.000Z')
  if (didit === null) throw new UsageError('VARANDA_AGE_SINCE exige a verificação de idade ligada (VARANDA_DIDIT_API_KEY e VARANDA_DIDIT_WORKFLOW_ID).')
  return raw
}

// Builds and returns the triage worker, or null when it cannot run: a
// missing or tampered model ('sem-modelo') logs its token and the service
// goes on without AI (the healthcheck stays green, reports go to humans).
// The heavy modules are required here only, so a service with VARANDA_AI
// off never loads them.
async function openTriage ({ config, dataDir, association, moderation, log }) {
  const { createEmbedder } = require('../account/ai/embedder')
  const { openExemplarStore } = require('../account/ai/exemplar-store')
  const { openLedger } = require('../account/ai/ledger')
  const { createWorker } = require('../account/ai/worker')
  let embedder
  try {
    embedder = await createEmbedder({ modelDir: config.modelDir })
  } catch (err) {
    log({ event: 'triage', reason: err && err.code === 'sem-modelo' ? 'sem-modelo' : 'erro' })
    return null
  }
  try {
    const reader = createPostReader({
      baseUrl: config.seederHttp,
      token: config.token,
      association,
      // The issuers revoked by the last published list, as the seeder's gate.
      revokedIssuers: () => revokedIssuerSet(moderation.pending().published.snapshot)
    })
    const exemplars = openExemplarStore(dataDir, { model: embedder.modelId })
    const ledger = openLedger(dataDir)
    const worker = createWorker({
      mode: config.mode,
      moderation,
      exemplars,
      ledger,
      readPost: (args) => reader.read(args),
      embed: (text) => embedder.embed(text),
      log,
      modelId: embedder.modelId
    })
    return { worker, embedder }
  } catch (err) {
    await embedder.close().catch(() => {})
    log({ event: 'triage', reason: 'erro' })
    return null
  }
}

// -> { [option]: integer } holding only the variables that were set.
function readLimits (env) {
  const limits = {}
  for (const [name, [option, min, max]] of Object.entries(LIMIT_ENV)) {
    const raw = env[name]
    if (raw === undefined) continue
    const text = typeof raw === 'string' ? raw.trim() : null
    if (text === '') continue
    const value = text !== null && CANONICAL_INT_RE.test(text) ? Number(text) : NaN
    if (!(value >= min && value <= max)) throw new UsageError(name + ' inválido')
    limits[option] = value
  }
  return limits
}

// VARANDA_START_WAIT: seconds a new service waits in standby while another
// one holds this data dir's lock (the update handoff, deploy/seeder/update.sh).
// Unset or blank fails at once on a held lock. Kept out of LIMIT_ENV, which
// mirrors update.sh's table of capacity knobs.
function readStartWait (env) {
  const raw = env.VARANDA_START_WAIT
  if (raw === undefined) return null
  const text = typeof raw === 'string' ? raw.trim() : null
  if (text === '') return null
  const value = text !== null && CANONICAL_INT_RE.test(text) ? Number(text) : NaN
  if (!(value >= 1 && value <= START_WAIT_MAX)) throw new UsageError('VARANDA_START_WAIT inválido')
  return value
}

// takeLock, or in standby (`startWait` seconds) a retry every
// START_WAIT_RETRY_MS while another live service holds the lock. A retry
// never touches a live lock: takeLock only links its own file and takes
// over a stale one by its usual rules. -> the lock, or null when a signal
// came first; past the deadline the LOCKED error is rethrown.
async function takeLockOrWait (dataDir, options, { startWait, log, stopped, stopRequested }) {
  try {
    return takeLock(dataDir, options)
  } catch (err) {
    if (err.code !== 'LOCKED' || startWait === null) throw err
    log({ event: 'standby' })
    const deadline = clock.now() + startWait * 1000
    while (true) {
      if (stopRequested()) return null
      if (clock.now() >= deadline) throw err
      let timer = null
      await Promise.race([stopped, new Promise((resolve) => { timer = setTimeout(resolve, START_WAIT_RETRY_MS) })])
      clearTimeout(timer)
      if (stopRequested()) return null
      try {
        return takeLock(dataDir, options)
      } catch (again) {
        if (again.code !== 'LOCKED') throw again
      }
    }
  }
}

// For the operator (LGPD access requests, legal orders): every report row
// (optionally only those about `member`), with the reporter's and the
// target's directory contact ({ email, username } | null). Reads only
// directory.json and moderation.json, never the issuer key; safe while the
// service runs (both files are replaced whole by rename).
function reportRows (dataDir, given, member) {
  const association = checkConfig(dataDir, given)
  const accounts = openAccountStore(dataDir, { readOnly: true })
  warnRestored(accounts)
  const moderation = existingModeration(dataDir, association)
  if (moderation === null) return []
  const contactOf = (key) => {
    const c = accounts.contact(key)
    return c === null ? null : { email: c.email, username: c.username }
  }
  let rows
  try {
    rows = moderation.exportRows(member === null ? {} : { member })
  } catch {
    throw new Error('moderação indisponível (moderation.json inválido)')
  }
  return rows.map((row) => ({ ...row, reporterContact: contactOf(row.reporter), targetContact: contactOf(row.target) }))
}

function eventLine (event) {
  switch (event.event) {
    case 'listening': return 'account ' + safe(event.host) + ' ' + safe(event.port)
    case 'ready': return 'account ' + (event.configured ? 'ready' : 'unconfigured')
    case 'cadastro': return 'cadastro de novas contas desligado: verificação de celular não configurada'
    case 'standby': return 'account em espera: outro serviço de conta usa este diretório'
    default: return safe(event.event) + (event.reason === undefined ? '' : ' ' + safe(event.reason))
  }
}

async function serve (flags, env) {
  const host = flags.accountHost || DEFAULT_HOST
  if (host === '0.0.0.0' || host === '::') throw new UsageError('account-host inválido')
  const port = flags.accountPort === null ? DEFAULT_PORT : flags.accountPort
  const nativePush = loadNativePush(env)
  const pagesConfig = readPagesEnv(env)
  const { origin, clientId, clientSecret, modEmails, statsEmails, seederHealth, seederHttp, groupToken, limits, triage: triageConfig, didit: diditConfig, ageSince, phone: phoneConfig, gif, audius, preview, androidCertSha256 } = readEnv(env, flags.dataDir)
  const { maxMembers = null, invitesPerWeek = null, inviteDrops = null, feiraInvitesPerWeek = null, maxPending, maxConnections, ratePerSecond, burst } = limits
  const startWait = readStartWait(env)
  const association = ensureConfig(flags.dataDir, flags.association)
  const log = (event) => {
    process.stdout.write((flags.json ? jsonLine(event) : eventLine(event)) + '\n')
  }
  const googleMod = createGoogle({ clientId, clientSecret, redirectUri: origin + '/account/mod/callback' })

  // The lock comes first (single writer), the store after it. Its heartbeat
  // keeps the lock live; once the lock is no longer ours (removed, or
  // another token on disk) another writer may exist, so the store refuses
  // every write and the service stops and exits non-zero (Docker restarts
  // it; see takeLock).
  let stop
  let stopRequested = false
  const stopped = new Promise((resolve) => {
    stop = () => {
      stopRequested = true
      resolve()
    }
  })
  let lost = false
  let unavailable = false
  let store = null
  let terms = null
  let recovery = null
  let passkeys = null
  let stopPasskeysHeal = null
  let invites = null
  let feiraInvites = null
  let pushStore = null
  let pushCapsStore = null
  let pushDeviceStore = null
  let stopPushDeviceHeal = null
  let seenStore = null
  let stopHeal = null
  let stopRecoveryHeal = null
  let stopInvitesHeal = null
  let drops = null
  let stopDropsHeal = null
  let loop = null
  let stopDeletionSweep = null
  let stopPushHeal = null
  let pageKeys = null
  let pagesWriter = null
  let pagesStore = null
  // The ONE seeder revocation list every pages module judges a seeder by.
  let revokedSeeders = null
  // The page clients (notices, delegates, Conversas, communities): closed
  // before the lock goes, failed when it is lost.
  let pageClients = []
  let ages = null
  let stopAgeHeal = null
  let phones = null
  let stopPhoneHeal = null
  let stopSeenHeal = null
  // Registered before the lock, so a signal during standby stops the wait.
  const onSignal = () => stop()
  const offSignals = () => {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  let lock
  try {
    lock = await takeLockOrWait(flags.dataDir, {
      onLost: () => {
        lost = true
        loseLock(store, log, stop, terms, invites, pushStore, ages, pagesStore, pageKeys, pagesWriter, pageClients, drops, loop, recovery, seenStore, passkeys, phones, pushCapsStore, pushDeviceStore)
      }
    }, { startWait, log, stopped, stopRequested: () => stopRequested })
  } catch (err) {
    offSignals()
    throw err
  }
  // A signal in standby: nothing was opened and the other service's lock
  // is untouched.
  if (lock === null) {
    offSignals()
    return 0
  }
  // The one guard every sidecar write asks, before it and right before its
  // rename: the lock is ours and live by mtime (younger than the stale
  // window minus one heartbeat), so a process whose heartbeat fell behind
  // never renames over what a process taking the lock over may have written.
  const held = () => lock.held()
  let listener = null
  let triage = null
  let usage = null
  let closing = 'skipped'
  try {
    // The payments files belong to a removed feature: they go once the lock
    // is ours, logged by name only (../account/wallet-cleanup.js).
    const cleanup = removeWalletFiles(flags.dataDir)
    for (const file of cleanup.removed) log({ event: 'carteira', reason: 'removido', file })
    for (const { file, code } of cleanup.failed) log({ event: 'carteira', reason: 'remocao-falhou', file, code })
    try {
      store = openAccountStore(flags.dataDir, {
        maxMembers,
        maxPending,
        onUnavailable: () => {
          unavailable = true
          storeUnavailable(log, stop)
        }
      })
    } catch (err) {
      // A directory restored from an older backup (store.js, "Restore"): a
      // security event, logged as such before the error stops the service.
      if (err.code === 'RESTAURADO') log({ event: 'store', reason: 'restaurado' })
      throw err
    }
    // The terms acceptances (terms.json): every write asks held() before
    // and right before its rename. An invalid file leaves the routes answering 'indisponivel'; the rest
    // of the service still runs.
    terms = openTermsStore(flags.dataDir, { guard: held, log })
    if (!terms.available()) log({ event: 'terms', reason: 'indisponivel' })
    stopHeal = startTermsHeal(terms, log)
    // The recovery entries (recovery.json): the same guard. An invalid file
    // leaves only the recovery routes answering 'indisponivel'.
    recovery = openRecoveryStore(flags.dataDir, { guard: held, log })
    if (!recovery.available()) log({ event: 'recovery', reason: 'indisponivel' })
    stopRecoveryHeal = startHeal(recovery, 'recovery', log)
    // The passkey public keys and waiting deletions (passkeys.json): the
    // same guard. An invalid file leaves Excluir conta and
    // the passkey enrolment answering 'indisponivel'.
    passkeys = openPasskeyStore(flags.dataDir, { guard: held, log })
    if (!passkeys.available()) log({ event: 'passkeys', reason: 'indisponivel' })
    stopPasskeysHeal = startHeal(passkeys, 'passkeys', log)
    // The requests of Excluir conta sem a passkey (deletion-requests.json):
    // the same guard; the file is read on every call, so it needs no heal.
    const deletionRequests = openDeletionRequests(flags.dataDir, { guard: held, log })
    if (!deletionRequests.available()) log({ event: 'exclusao', reason: 'pedidos-indisponivel' })
    // Signup invites (invites.json), only when VARANDA_INVITES_PER_WEEK is
    // set: unset, nothing is opened or created. The directory is the
    // single-use authority (isUsed). An invalid file keeps the service up and
    // the server refuses new members (fail closed).
    if (invitesPerWeek !== null) {
      // Surprise drops (invite-drops.json and its key): the store asks them
      // how many of the week's invites have opened. Unavailable drops make
      // issue and summary answer 'indisponivel', never the full week.
      let opened = null
      if (inviteDrops !== null) {
        drops = openInviteDrops(flags.dataDir, { perWeek: invitesPerWeek, guard: held })
        log({ event: 'sorteio', reason: drops.available() ? 'ligado' : 'indisponivel' })
        stopDropsHeal = startHeal(drops, 'sorteio', log)
        opened = (member, nowMs) => drops.opened(member, store.linkedAt(member), nowMs)
      }
      const primary = openInvitesStore(flags.dataDir, { guard: held, perWeek: invitesPerWeek, isUsed: (id) => store.inviteUsed(id), opened })
      if (!primary.available()) log({ event: 'invites', reason: 'indisponivel' })
      // The Feira codes (feira-invites.json), only with
      // VARANDA_FEIRA_INVITES_PER_WEEK set (readEnv already required the
      // member invites and the seeder token). From here on `invites` is the
      // pair: sign-up, the heal loop, a lost lock and Excluir conta reach
      // both files.
      if (feiraInvitesPerWeek !== null) {
        feiraInvites = openInvitesStore(flags.dataDir, { ...FEIRA_INVITES, perWeek: feiraInvitesPerWeek, guard: held, isUsed: (id) => store.inviteUsed(id) })
        log({ event: 'feira', reason: feiraInvites.available() ? 'ligada' : 'indisponivel' })
      }
      invites = pairInvites(primary, feiraInvites)
      stopInvitesHeal = startHeal(invites, 'invites', log)
    }
    // Web Push: on only with a valid push-vapid.json. A malformed one is
    // logged as a token (never its bytes) and push stays off; the key route
    // then answers 'indisponivel'. Native transports keep their own gate.
    let vapid = loadVapid(flags.dataDir)
    if (vapid === 'malformed') {
      log({ event: 'push', reason: 'indisponivel' })
      vapid = null
    }
    pushStore = openPushStore(flags.dataDir, { guard: held })
    if (!pushStore.available()) log({ event: 'push', reason: 'indisponivel' })
    stopPushHeal = startHeal(pushStore, 'push', log)
    pushCapsStore = openPushCapsStore(flags.dataDir, { guard: held })
    if (!pushCapsStore.available()) log({ event: 'push', reason: 'indisponivel' })
    pushDeviceStore = openPushDeviceStore(flags.dataDir, { guard: held })
    if (!pushDeviceStore.available()) log({ event: 'push', reason: 'indisponivel' })
    stopPushDeviceHeal = startHeal(pushDeviceStore, 'push', log)
    // The DM notice key: created on the first start, and a bad file stops
    // the service (loadOrCreateWakeKey), since a new key would orphan every
    // box already sealed to the old one.
    const wakeKey = loadOrCreateWakeKey(flags.dataDir)
    const push = {
      pushStore,
      pushCapsStore,
      pushDeviceStore,
      ...nativePush,
      vapid: vapid === null ? null : { publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: origin },
      wakeKey,
      relayTokenHash: flags.pushToken ? nodeCrypto.createHash('sha256').update(flags.pushToken).digest() : null
    }
    log({ event: 'push', reason: vapid !== null || nativePush.apns !== null || nativePush.fcm !== null ? 'ligado' : 'desligado' })
    // The seen blobs (seen/): every write asks the lock again. A bad
    // directory leaves the seen routes answering 'indisponivel'.
    seenStore = openSeenStore(flags.dataDir, { guard: held, log })
    if (!seenStore.available()) log({ event: 'seen', reason: 'indisponivel' })
    stopSeenHeal = startHeal(seenStore, 'seen', log)
    // Hosted age verification (age.json), only with the Didit pair set. An
    // invalid file keeps the service up and the age routes fail closed.
    let didit = null
    if (diditConfig !== null) {
      didit = createDidit({ apiKey: diditConfig.apiKey, workflowId: diditConfig.workflowId })
      ages = openAgeStore(flags.dataDir, { guard: held })
      if (!ages.available()) log({ event: 'idade', reason: 'indisponivel' })
      stopAgeHeal = startHeal(ages, 'idade', log)
    }
    // 'desligada' reminds the operator that nobody is being asked.
    log({ event: 'idade', reason: didit !== null ? 'ligada' : 'desligada' })
    // Phone verification (phone.json), only with VARANDA_PHONE_KEY set. A
    // store that does not open (an invalid file or another key) is still
    // handed to the server: the feature stays required and the gates stay
    // shut, so a wrong key never reads as the feature being off.
    let phoneClient = null
    if (phoneConfig !== null) {
      phoneClient = createPhoneClient({ apiKey: diditConfig.apiKey })
      phones = openPhoneStore(flags.dataDir, { key: phoneConfig.key, guard: held })
      if (!phones.available()) log({ event: 'telefone', reason: 'indisponivel' })
      stopPhoneHeal = startHeal(phones, 'telefone', log)
    } else if (fs.existsSync(path.join(flags.dataDir, PHONE_FILE))) {
      // Without the key the sweep cannot end or forget any row.
      log({ event: 'telefone', reason: 'arquivo-sem-chave' })
    }
    log({ event: 'telefone', reason: phoneClient !== null ? 'ligada' : 'desligada' })
    // Never the keys: only that the exemption is on, so it is not forgotten.
    if (phoneClient !== null && phoneConfig.review.length > 0) log({ event: 'telefone', reason: 'contas-de-revisao' })
    if (phoneClient === null) log({ event: 'cadastro' })
    log({ event: 'gif', reason: gif !== null ? 'ligada' : 'desligada' })
    log({ event: 'audius', reason: audius !== null ? 'ligada' : 'desligada' })
    log({ event: 'preview', reason: preview ? 'ligada' : 'desligada' })
    // On every start, on or off, so an off period always moves the since
    // floor (age-check.json). An off start that cannot record it stops the
    // service; an on start that cannot read it stays up and the since route
    // answers 503.
    const ageOn = didit !== null && ages !== null
    const ageCheckStart = startAgeCheck(flags.dataDir, { on: ageOn, since: ageSince, guard: held })
    if (!ageCheckStart.ok) log({ event: 'idade', reason: 'estado-indisponivel' })
    // Read once, before any link of this run (all of them banded).
    const ageDirectoryStart = ageOn && ageSince !== null ? directoryFloor(store, ages) : null
    if (ageDirectoryStart !== null && !ageDirectoryStart.ok) log({ event: 'idade', reason: 'estado-indisponivel' })
    // A floor that failed here is recomputed by a later since request (at
    // most every 30 s), so the route recovers with the file, not a restart.
    const ageCheck = ageOn ? retryingFloor(ageCheckStart, () => settleAgeCheck(flags.dataDir, { on: true, since: ageSince, guard: held })) : ageCheckStart
    const ageDirectoryFloor = ageDirectoryStart === null ? null : retryingFloor(ageDirectoryStart, () => directoryFloor(store, ages))
    const moderation = openModerationStore(flags.dataDir, { association })
    const issuer = loadIssuer(flags.dataDir, association, log)
    if (triageConfig === null) log({ event: 'triage', reason: 'desligada' })
    else {
      triage = await openTriage({ config: triageConfig, dataDir: flags.dataDir, association, moderation, log })
      if (triage !== null) log({ event: 'triage', reason: triageConfig.mode })
    }
    // Usage statistics only when someone may see them. usage.json is written
    // under the same gate as the account store: never once the lock is lost
    // or the store failed. Days are Brasília calendar days (localDay), the
    // same day the seeder's activeDay counts.
    if (statsEmails.length > 0) {
      const reader = createSeederHealthReader({ baseUrl: seederHealth })
      usage = createUsageStats({
        dataDir: flags.dataDir,
        accounts: store,
        readSeeder: () => reader.read(),
        log,
        dayOf: localDay,
        canWrite: () => !lost && !unavailable && lock.owned()
      })
    }
    log({ event: 'usage', reason: usage === null ? 'desligada' : 'ligada' })
    // Pages, only with VARANDA_PAGE_KEYS set. A key file that does not open
    // under that key keeps the service up with the page routes off, as the
    // other sidecars do. The model load above may have outlived the lock or
    // met a signal: then nothing of the pages is opened, so no core or key
    // file is touched by a holder that is no longer the writer.
    if (pagesConfig === null) log({ event: 'paginas', reason: 'desligada' })
    else if (stopRequested || lost || !lock.owned()) log({ event: 'paginas', reason: 'indisponivel' })
    else {
      const { createPagesWriter } = require('../account/pages-writer')
      try {
        pageKeys = openPageKeys({ dir: flags.dataDir, env, log, guard: held })
      } catch (err) {
        if (err.code !== 'indisponivel') throw err
      }
      if (pageKeys !== null) revokedSeeders = await openRevokedSeeders(flags.dataDir, association, held, log)
      // The read above awaited: a lock lost or a signal meanwhile opens
      // nothing more.
      if (pageKeys === null || revokedSeeders === null || stopRequested || lost || !lock.owned()) log({ event: 'paginas', reason: 'indisponivel' })
      else {
        pagesWriter = createPagesWriter({ dir: flags.dataDir, keys: pageKeys, association, seederWs: pagesConfig.seederWs, log, guard: held, revokedSeeders })
        pagesStore = openPagesStore(flags.dataDir, { guard: held })
        log({ event: 'paginas', reason: pagesStore.available() ? 'ligada' : 'indisponivel' })
        await closeOrphanPages(store, pagesWriter, pagesStore, log)
        pageClients = openPageClients({ dataDir: flags.dataDir, env, association, seederWs: pagesConfig.seederWs, moderation, keys: pageKeys, writer: pagesWriter, pagesStore, revokedSeeders, guard: held, log })
      }
    }
    // A signal (or a lost lock) during the model load: do not open the port
    // or start the worker; go straight to the cleanup below.
    if (!stopRequested) {
      const groupCheck = createGroupCheck({ baseUrl: seederHttp, token: groupToken })
      // ONE loopback listing reader for the Feira entry and the moderation
      // panel, on the same token as the group check.
      const listingReader = groupToken === null
        ? null
        : createListingReader({ baseUrl: seederHttp, token: groupToken, association, revokedIssuers: () => revokedIssuerSet(moderation.pending().published.snapshot) })
      // The panel's 'Ocultar' reads the reported post from the seeder, AI on
      // or off. Like the diary block check (groupCheck), the reader needs
      // VARANDA_TRIAGE_TOKEN and VARANDA_SEEDER_HTTP; without them every
      // 'Ocultar' answers publicacao-nao-confirmada and the operator's
      // `mod hide` stays the fallback.
      const postReader = groupToken === null
        ? null
        : createPostReader({ baseUrl: seederHttp, token: groupToken, association, revokedIssuers: () => revokedIssuerSet(moderation.pending().published.snapshot) })
      const server = createAccountServer({ association, origin, store, issuer, log, moderation, googleMod, modEmails, statsEmails, usage, triage: triage === null ? null : triage.worker, triageForget: triage === null ? createTriageForget({ dataDir: flags.dataDir, moderation }) : null, groupCheck, terms, recovery, passkeys, deletionRequests, androidCertSha256, invites, feiraInvites, listingReader, postReader, drops, invitesMode: drops !== null ? 'sorteio' : 'semanal', push, seen: seenStore, didit, ages, ageDailyLimit: diditConfig === null ? undefined : diditConfig.dailyLimit, phoneClient, phones, phoneDailyLimit: phoneConfig === null ? undefined : phoneConfig.dailyLimit, phoneReview: phoneConfig === null ? [] : phoneConfig.review, ageSince, ageCheck, ageDirectoryFloor, gif, audius, preview, maxConnections, ratePerSecond, burst, pages: pagesWriter === null ? null : { keys: pageKeys, writer: pagesWriter, pagesStore, dir: flags.dataDir, guard: held, ...pageClientsOf(pageClients) } })
      try {
        listener = await server.listen({ host, port })
      } catch (err) {
        if (err.code === 'EADDRINUSE') throw new Error('porta em uso')
        throw new Error('não foi possível abrir o serviço de conta (' + safe(err.code || err.message) + ')')
      }
      log({ event: 'listening', host: listener.host, port: listener.port })
      // Excluir conta: data of keys deleted before this start that a store
      // could not drop then (or a stale writer brought back) goes now, and
      // then every hour.
      // Before the first sweep, so the notices are decided on the holds as
      // the operator left them. It does not save a hold already due: the
      // sweep deletes it before the push (queued 0-60 s ahead) goes out, a
      // limit README "Excluir conta" states.
      drainNotices(flags.dataDir, { notify: server.notifyScheduledDeletion, guard: held, log })
      await server.deletionSweep()
      stopDeletionSweep = server.startDeletionSweep()
      if (drops !== null) {
        loop = startInviteDropLoop({
          drops,
          listMembers: () => store.linkRoster(),
          notify: server.notifyInvite,
          room: () => server.inviteRoom(),
          canNotify: (m) => server.inviteConsent(m),
          guard: held,
          log
        })
        loop.start()
      }
      log({ event: 'ready', configured: issuer !== null, ...(maxMembers === null ? {} : { maxMembers }), ...(invitesPerWeek === null ? {} : { invitesPerWeek }), ...(drops === null ? {} : { inviteDrops: true }) })
      if (triage !== null) triage.worker.start()
      if (usage !== null) usage.start()
      await stopped
    }
  } finally {
    offSignals()
    // The sweep and the invite loop stop before the listener closes: a tick
    // in flight may still queue a push, which the close then flushes instead
    // of leaving a marked slot unsent.
    if (stopDeletionSweep !== null) stopDeletionSweep()
    // A tick in flight writes the drops ledger: it ends before the lock goes.
    if (loop !== null) await loop.stop()
    if (listener) await listener.close()
    if (nativePush.apns !== null) nativePush.apns.close()
    // The page links close before the lock goes: nothing is appended after it.
    await closePageClients(pageClients)
    if (pagesWriter !== null) await pagesWriter.close()
    if (revokedSeeders !== null) revokedSeeders.close()
    // The worker ends its running job (bounded) before the lock goes: it
    // writes moderation.json, exemplars.json and the ledger.
    if (triage !== null) {
      await triage.worker.stop()
      // close() waits for the inference chain; a hung inference must not
      // keep the lock held forever, so the wait is bounded.
      await Promise.race([
        triage.embedder.close().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, EMBEDDER_CLOSE_MS).unref())
      ])
    }
    // The terms file is healed one last time (a stale writer's rename may
    // have dropped acknowledged entries) while the lock is still held.
    if (stopHeal !== null) stopHeal()
    if (stopRecoveryHeal !== null) stopRecoveryHeal()
    if (stopPasskeysHeal !== null) stopPasskeysHeal()
    if (stopInvitesHeal !== null) stopInvitesHeal()
    if (stopDropsHeal !== null) stopDropsHeal()
    if (stopPushHeal !== null) stopPushHeal()
    if (stopPushDeviceHeal !== null) stopPushDeviceHeal()
    if (stopAgeHeal !== null) stopAgeHeal()
    if (stopPhoneHeal !== null) stopPhoneHeal()
    if (stopSeenHeal !== null) stopSeenHeal()
    if (terms !== null && terms.available()) await terms.heal()
    if (recovery !== null && recovery.available()) await recovery.heal()
    if (passkeys !== null && passkeys.available()) await passkeys.heal()
    if (invites !== null && invites.available()) await invites.heal()
    if (drops !== null && drops.available()) await drops.heal()
    if (pushStore !== null && pushStore.available()) await pushStore.heal()
    if (pushDeviceStore !== null && pushDeviceStore.available()) await pushDeviceStore.heal()
    if (seenStore !== null && seenStore.available()) await seenStore.heal()
    if (ages !== null && ages.available()) await ages.heal()
    // The sampler waits for an in-flight read and writes the day's last
    // counts while the lock is still ours; a lost lock or a failed store
    // skips the write, as closeIfOwned below does.
    if (usage !== null) await usage.stop({ flush: !lost && !unavailable && lock.owned() })
    // A failed store has nothing it could fold safely (close() would only
    // answer 'indisponivel'), so it is skipped like a lost lock.
    closing = await closeIfOwned(store, lock, lost || unavailable, log)
    // A handler the listener close did not wait for writes no page key or
    // block once the lock is released.
    if (pageKeys !== null) pageKeys.fail()
    if (pagesWriter !== null) pagesWriter.fail()
    if (pushCapsStore !== null) pushCapsStore.fail()
    if (pushDeviceStore !== null) pushDeviceStore.fail()
    lock.release()
  }
  return lost || unavailable || closing === 'failed' ? 1 : 0
}

// The store marked itself unavailable at runtime (writer guard, a failed
// fsync or reload): every mutation would answer 'indisponivel' until a
// restart re-reads the disk, so the service logs it (no personal data) and
// stops, and serve() exits non-zero (Docker restarts it).
function storeUnavailable (log, stop) {
  log({ event: 'store', reason: 'indisponivel' })
  stop()
}

// The page clients of ./pages-routes.js over the same writer, key table and
// ACL: pages-notices (a page's notices), pages-delegate (core-node
// delegates), pages-dm (Conversas as the page) and pages-groups
// (communities). The blocklist and the revoked issuers are the moderation
// desk's published state, read on every call. A client that does not open
// is left out (its routes answer 'indisponivel' or 'nao-encontrado') and
// the service stays up. pages-groups needs no rebuild at start: it reads
// each page's writer rows from pagesStore when the page is first used.
// -> [{ name, client }].
function openPageClients ({ dataDir, env, association, seederWs, moderation, keys, writer, pagesStore, revokedSeeders = null, guard, log }) {
  const blocklist = {
    has (key) {
      return moderation.isBlocked(key)
    }
  }
  const revokedIssuers = () => revokedIssuerSet(moderation.pending().published.snapshot)
  const { createPagesNotices } = require('../account/pages-notices')
  const { createPagesDelegate } = require('../account/pages-delegate')
  const { createPagesDm } = require('../account/pages-dm')
  const { createPagesGroups } = require('../account/pages-groups')
  const makers = [
    ['pagesNotices', () => createPagesNotices({ keys, writer, seederWs, association, blocklist, revokedIssuers, revokedSeeders, env, log })],
    ['pagesDelegate', () => createPagesDelegate({ seederWs, association, blocklist, revokedIssuers, revokedSeeders, log })],
    ['pagesDm', () => createPagesDm({ writer, pagesStore, keys, association, seederWs, dir: dataDir, env, blocklist, revokedIssuers, guard, log })],
    ['pagesGroups', () => createPagesGroups({ dir: dataDir, writer, pagesStore, keys, association, blocklist, revokedIssuers, seederWs, guard, log, revokedSeeders })]
  ]
  const out = []
  for (const [name, make] of makers) {
    try {
      const client = make()
      if (typeof client.ready === 'function') client.ready().catch(() => log({ event: 'paginas', reason: name + '-indisponivel' }))
      out.push({ name, client })
    } catch {
      log({ event: 'paginas', reason: name + '-indisponivel' })
    }
  }
  return out
}

// The seeder revocation list (revoked-seeders.json), loaded. null when it
// cannot be read: the pages stay off rather than trust a seeder the
// association may have revoked.
async function openRevokedSeeders (dataDir, association, guard, log) {
  let state = null
  try {
    state = createAccountRevokedSeeders({ dir: dataDir, association, guard, log })
    await state.ready()
    return state
  } catch {
    if (state !== null) state.close()
    log({ event: 'revoked-seeders', reason: 'ilegivel' })
    return null
  }
}

// A directory page with neither a writer page nor an ACL row is a creation
// cut short between the name reservation and the writer: it is closed so
// lookup stops answering it as live. Only a count is logged; a failure
// leaves the directory as it was.
async function closeOrphanPages (store, writer, pagesStore, log) {
  try {
    await writer.ready()
    if (!pagesStore.available()) return
    const held = new Set(writer.pageKeys())
    const closed = await store.closeOrphanPages((key) => held.has(key) || pagesStore.get(key) !== null)
    if (closed > 0) log({ event: 'paginas', reason: 'orfas-encerradas', count: closed })
  } catch {
    log({ event: 'paginas', reason: 'orfas-pendentes' })
  }
}

function pageClientsOf (pageClients) {
  const out = {}
  for (const { name, client } of pageClients) out[name] = client
  return out
}

async function closePageClients (pageClients) {
  for (const { client } of pageClients) {
    try {
      await client.close()
    } catch {}
  }
}

// The lock is lost: the store is marked unavailable first, synchronously,
// so no request still draining during the stop appends beside the writer
// that took the lock over (store.js, "Writer guard"); then the service
// stops. The terms, invites, push, seen, age, phone, recovery and passkey
// stores, the page keys, the page writer and the invite drops too: their
// next write must not land either.
function loseLock (store, log, stop, terms = null, invites = null, pushStore = null, ages = null, pagesStore = null, pageKeys = null, pagesWriter = null, pageClients = [], drops = null, loop = null, recovery = null, seenStore = null, passkeys = null, phones = null, pushCapsStore = null, pushDeviceStore = null) {
  if (store !== null) store.fail()
  if (terms !== null) terms.fail()
  if (recovery !== null) recovery.fail()
  if (passkeys !== null) passkeys.fail()
  if (invites !== null) invites.fail()
  if (drops !== null) drops.fail()
  if (loop !== null) loop.stop().catch(() => {})
  if (pushStore !== null) pushStore.fail()
  if (pushCapsStore !== null) pushCapsStore.fail()
  if (pushDeviceStore !== null) pushDeviceStore.fail()
  if (seenStore !== null) seenStore.fail()
  if (ages !== null) ages.fail()
  if (phones !== null) phones.fail()
  if (pagesStore !== null) pagesStore.fail()
  if (pageKeys !== null) pageKeys.fail()
  if (pagesWriter !== null) pagesWriter.fail()
  // A client without fail() is closed: nothing it holds is written again.
  for (const { client } of pageClients) {
    try {
      if (typeof client.fail === 'function') client.fail()
      else Promise.resolve(client.close()).catch(() => {})
    } catch {}
  }
  log({ event: 'lock', reason: 'perdido' })
  stop()
}

// A stale writer's rename can replace terms.json after a takeover and drop
// acceptances this holder acknowledged; nothing else rewrites the file until
// the next accept. So the holder merge-writes it on the lock heartbeat's
// interval (terms-store.js heal(): a no-op unless the file lacks something).
// The invites and push sidecars have the same window (invites-store.js and
// push-store.js heal()).
// -> stop(), which clears the interval.
function startTermsHeal (terms, log, ms = LOCK_HEARTBEAT_MS) {
  return startHeal(terms, 'terms', log, ms)
}

function startHeal (sidecar, event, log, ms = LOCK_HEARTBEAT_MS) {
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      if (await sidecar.heal()) log({ event, reason: 'reparado' })
    } finally {
      running = false
    }
  }, ms)
  timer.unref()
  return () => clearInterval(timer)
}

// A clean stop folds the journal into a complete v1 directory.json, so the
// previous build can open it after a rollback. Never once the lock is lost:
// another writer may own the directory by then. The heartbeat notices a
// takeover only on its next tick, so the lock file is read again right
// before closing. A close that fails (the directory may stay v2) is logged
// without detail and makes serve() exit non-zero.
// -> 'closed' | 'skipped' | 'failed'.
async function closeIfOwned (store, lock, lost, log = () => {}) {
  if (store === null || lost || !lock.owned()) return 'skipped'
  try {
    await store.close()
  } catch {
    log({ event: 'close', reason: 'falhou' })
    return 'failed'
  }
  return 'closed'
}

async function run (flags) {
  const [sub, subsub] = flags.positionals
  if (sub === undefined) return serve(flags, process.env)

  if (sub === 'key' && subsub === undefined) {
    ensureConfig(flags.dataDir, flags.association)
    const publicKey = createKey(flags.dataDir)
    print(flags, { publicKey }, 'chave do emissor: ' + publicKey)
    return 0
  }

  // Only the public half is ever printed.
  if (sub === 'push-key' && subsub === undefined) {
    ensureConfig(flags.dataDir, flags.association)
    const publicKey = createPushKey(flags.dataDir)
    print(flags, { publicKey }, 'chave pública de push: ' + publicKey)
    return 0
  }

  if (sub === 'cert' && subsub === 'add' && flags.positionals.length === 2) {
    if (!flags.certFile) throw new UsageError('informe --cert-file <arquivo>')
    const association = ensureConfig(flags.dataDir, flags.association)
    const result = addCert(flags.dataDir, flags.certFile, association)
    print(flags, result, 'certificado do emissor gravado')
    return 0
  }

  if (sub === 'status' && subsub === undefined) {
    const s = status(flags.dataDir, flags.association)
    print(flags, s, statusLines(s))
    return 0
  }

  // One JSON object per line, for the operator (LGPD access requests):
  // member, sub, e-mail, username and date, plus the member's terms
  // acceptances ({ version, acceptedAt }) and the number of browsers with
  // push notices on (pushDevices); never a signature, certificate, endpoint
  // or secret. Refused while the service runs (its copy is the live one).
  if (sub === 'export' && subsub === undefined) {
    checkConfig(flags.dataDir, flags.association)
    if (lockHeld(flags.dataDir)) throw new Error('serviço de conta em execução')
    const accounts = openAccountStore(flags.dataDir, { readOnly: true })
    warnRestored(accounts)
    const terms = openTermsStore(flags.dataDir, { readOnly: true })
    if (!terms.available()) throw new Error('terms.json inválido')
    const pushStore = openPushStore(flags.dataDir, { readOnly: true })
    if (!pushStore.available()) throw new Error('push.json inválido')
    for (const link of accounts.exportLinks()) {
      process.stdout.write(jsonLine({ ...link, terms: terms.list(link.member), pushDevices: pushStore.devices(link.member) }) + '\n')
    }
    return 0
  }

  if (sub === 'reports' && subsub === undefined) {
    for (const row of reportRows(flags.dataDir, flags.association, flags.member ?? null)) {
      process.stdout.write(jsonLine(row) + '\n')
    }
    return 0
  }

  // A member's verified numbers, for a court order or the member's own
  // access request: one JSON line on stdout and nothing else, never logged
  // and never served over HTTP. Safe while the service runs (phone.json is
  // replaced whole by rename), and it never opens the issuer key.
  // --release gives a number back under a court order: it takes the
  // service's lock, so it refuses while the service runs, prints no number
  // and leaves the moderation desk (the key's block) as it is.
  // --username finds the account that held the name, current or past.
  // --waiting lists the keys a review account can be among (README
  // "Conta de revisão"): no number is read, so it needs no key.
  if (sub === 'phone' && subsub === undefined) {
    if (flags.waiting) {
      if (flags.member !== null || flags.username != null || flags.release) throw new UsageError('use --waiting sozinho')
      checkConfig(flags.dataDir, flags.association)
      for (const line of waitingKeys(flags.dataDir)) process.stdout.write(jsonLine(line) + '\n')
      return 0
    }
    if ((flags.member === null) === (flags.username == null)) throw new UsageError('use --member ou --username')
    if (flags.release && flags.member === null) throw new UsageError('informe --member <chave>')
    if (flags.username != null) {
      checkConfig(flags.dataDir, flags.association)
      for (const line of lookupPhone(flags.dataDir, flags.username, () => readPhoneKey(process.env))) {
        process.stdout.write(jsonLine(line) + '\n')
      }
      return 0
    }
    const key = readPhoneKey(process.env)
    checkConfig(flags.dataDir, flags.association)
    if (flags.release) {
      const { rows, alreadyReleased } = await releasePhone(flags.dataDir, flags.member, key)
      process.stdout.write(jsonLine({ member: flags.member, released: true, ...(alreadyReleased ? { alreadyReleased } : {}), rows }) + '\n')
      return 0
    }
    let phones
    try {
      phones = openPhoneStore(flags.dataDir, { key, readOnly: true, disclose: true })
    } finally {
      key.fill(0)
    }
    let rows
    try {
      rows = phones.reveal(flags.member)
    } catch {
      throw new Error('phone.json inválido')
    }
    if (rows.length === 0) throw new Error('sem telefone registrado')
    process.stdout.write(jsonLine({ member: flags.member, rows }) + '\n')
    return 0
  }

  // The association's own account for the App Store and Google Play
  // reviewers (README "Conta de revisão"), made here with no device, no age
  // check and no number (../account/review-account.js). It writes under the
  // service's lock, so it refuses while the service runs. The recovery code
  // is the one secret a command prints (owner decision, 2026-11-23): on
  // stdout, once, because the store needs it and nothing can show it again.
  if (sub === 'review' && subsub === undefined) {
    if (flags.username == null || flags.member !== null) throw new UsageError('informe só --username <nome>')
    const association = checkConfig(flags.dataDir, flags.association)
    const out = await makeReviewAccount(flags.dataDir, association, flags.username)
    print(flags, out, reviewLines(out))
    return 0
  }

  // Excluir conta for a member who has no passkey, no recovery code and no
  // phone to ask from the app (README "Excluir conta"): the operator checks
  // the request against the link's e-mail and schedules the same WAIT_MS
  // hold the app's wait path writes. The running service's hourly sweep
  // runs it at the date, so the purge never diverges from the app's.
  // Without --yes or --undo it only reads, also while the service runs;
  // both write under the service's lock, so they refuse while it runs. The
  // e-mail can come from whoever took over the mailbox, so the member's
  // sign-in factors are shown and --yes refuses while any is left (--force
  // overrides), and the push notice waits in deletion-notices.json for the
  // service's next start.
  if (sub === 'delete' && subsub === undefined) {
    if ((flags.member === null) === (flags.username == null)) throw new UsageError('use --member ou --username')
    if (flags.yes && flags.undo) throw new UsageError('use --yes ou --undo')
    checkConfig(flags.dataDir, flags.association)
    const by = { member: flags.member, username: flags.username ?? null }
    if (flags.undo) {
      const out = await cancelDeletion(flags.dataDir, by)
      print(flags, out, out.cancelled ? 'exclusão cancelada' : 'nenhuma exclusão agendada')
      return 0
    }
    if (flags.yes) {
      const out = await scheduleDeletion(flags.dataDir, by, { force: flags.force })
      print(flags, out, scheduleLines(out))
      return 0
    }
    const out = previewDeletion(flags.dataDir, by)
    print(flags, out, previewLines(out))
    return 0
  }

  throw new UsageError(USAGE)
}

// -> { member, username, email } of the account `account delete` targets:
// by key, a linked member; by name ('@nome' or 'nome', current or past, as
// lookupPhone reads it), a member's name. `email` is '' when the link has
// none (a phone sign-up).
function deleteTarget (accounts, { member, username }) {
  if (username !== null) {
    const holder = accounts.nameHolder((username.startsWith('@') ? username.slice(1) : username).toLowerCase())
    if (holder === null) throw new Error('nome não encontrado')
    if (holder.kind === 'pagina') throw new Error('o nome é de uma página')
    member = holder.key
  }
  if (accounts.deletedAt(member) !== null) throw new Error('conta já excluída')
  const st = accounts.status(member)
  if (!st.linked) throw new Error('chave sem vínculo')
  const contact = accounts.contact(member)
  return { member, username: st.username, email: contact === null ? '' : contact.email }
}

// A restored copy may have lost links or names the live directory had, so
// the write paths refuse it as the service does; the preview only warns.
function openDeleteDirectory (dataDir, { write = false } = {}) {
  const accounts = openAccountStore(dataDir, { readOnly: true })
  if (write && accounts.restored) throw new Error('diretório de contas restaurado de uma cópia antiga; confira o backup')
  warnRestored(accounts)
  return accounts
}

function livePageOf (dataDir, member) {
  try {
    return ownsLivePage(openPagesStore(dataDir, { readOnly: true }), member)
  } catch {
    throw new Error('pages.json inválido')
  }
}

function holdOf (passkeys, member) {
  if (!passkeys.available()) throw new Error('passkeys.json inválido')
  try {
    return passkeys.hold(member)
  } catch {
    throw new Error('passkeys.json inválido')
  }
}

// The keys with an age band that have not linked yet, newest band first, at
// most WAITING_MAX: { member, checkedAt } only. A new account stops at the
// phone step right after its band, so the operator finds the review
// account's key here by the time of its age check. Safe while the service
// runs: both files are read, never written.
function waitingKeys (dataDir) {
  const ages = openAgeStore(dataDir, { readOnly: true })
  if (!ages.available()) throw new Error('age.json inválido')
  const accounts = openAccountStore(dataDir, { readOnly: true })
  return ages.entries()
    .filter((e) => {
      const st = accounts.status(e.member)
      return !st.linked && st.unavailable !== true && accounts.deletedAt(e.member) === null
    })
    .sort((a, b) => (a.checkedAt < b.checkedAt ? 1 : a.checkedAt > b.checkedAt ? -1 : 0))
    .slice(0, WAITING_MAX)
    .map((e) => ({ member: e.member, checkedAt: e.checkedAt }))
}

// The phone store needs the seal key only to open a number; whether a live
// sealed row exists is in the row shape, so the operator needs no key here.
function phoneVerified (dataDir, member) {
  const raw = fileBytes(path.join(dataDir, PHONE_FILE))
  if (raw === null) return false
  let rows
  try {
    rows = JSON.parse(raw.toString('utf8')).rows
  } catch {
    throw new Error('phone.json inválido')
  }
  if (!Array.isArray(rows)) throw new Error('phone.json inválido')
  return rows.some((r) => r !== null && typeof r === 'object' && r.member === member && r.end === null && r.sealed !== null)
}

// What the member can still sign in with: the stored passkey keys the
// service counts (as /account/delete/start lists them), the live recovery
// entries by kind, and a verified phone.
function factorsOf (dataDir, passkeys, member) {
  const recovery = openRecoveryStore(dataDir, { readOnly: true })
  let entries, keys
  try {
    entries = recovery.list(member)
  } catch {
    throw new Error('recovery.json inválido')
  }
  try {
    keys = countedKeys(passkeys.keys(member), recovery, member)
  } catch {
    throw new Error('passkeys.json inválido')
  }
  return {
    passkeys: keys.length,
    recoveryCodes: entries.filter((e) => e.kind === 'code').length,
    recoveryPasskeys: entries.filter((e) => e.kind === 'passkey').length,
    phone: phoneVerified(dataDir, member)
  }
}

function plural (n, one, many) {
  return n + ' ' + (n === 1 ? one : many)
}

// -> 'a, b e c' of what is left, or '' when nothing is.
function factorsLeft (f) {
  const parts = []
  if (f.passkeys > 0) parts.push(plural(f.passkeys, 'passkey guardada', 'passkeys guardadas'))
  if (f.recoveryCodes > 0) parts.push(plural(f.recoveryCodes, 'código de recuperação', 'códigos de recuperação'))
  if (f.recoveryPasskeys > 0) parts.push(plural(f.recoveryPasskeys, 'passkey extra de recuperação', 'passkeys extras de recuperação'))
  if (f.phone) parts.push('celular confirmado')
  return parts.length <= 1 ? parts.join('') : parts.slice(0, -1).join(', ') + ' e ' + parts[parts.length - 1]
}

function whenLine (iso) {
  return dateOf(iso) + ' (' + iso + ')'
}

const PAGE_OWNER = 'a conta é dona de uma página: ela precisa ser encerrada ou transferida antes'

function memberLines (out) {
  return [
    'membro: ' + out.member,
    '@nome: ' + out.username,
    out.email === '' ? 'sem e-mail no vínculo' : 'e-mail: ' + safe(out.email),
    'passkeys guardadas: ' + out.passkeys,
    'códigos de recuperação: ' + out.recoveryCodes,
    'passkeys extras de recuperação: ' + out.recoveryPasskeys,
    'celular: ' + (out.phone ? 'confirmado' : 'sem registro')
  ]
}

// The operator schedules an Excluir conta sem a passkey request only with a
// live SMS request on file and the owner's message, so the preview shows it.
function smsRequestOf (dataDir, member) {
  let ms
  try {
    ms = openDeletionRequests(dataDir).requestedAt(member)
  } catch {
    throw new Error('deletion-requests.json inválido')
  }
  return ms === null ? null : new Date(ms).toISOString()
}

function previewDeletion (dataDir, by) {
  const target = deleteTarget(openDeleteDirectory(dataDir), by)
  const passkeys = openPasskeyStore(dataDir, { readOnly: true })
  const hold = holdOf(passkeys, target.member)
  return { ...target, ...factorsOf(dataDir, passkeys, target.member), smsRequest: smsRequestOf(dataDir, target.member), scheduled: hold === null ? null : hold.runAt, ownsLivePage: livePageOf(dataDir, target.member), written: false }
}

function previewLines (out) {
  return [
    ...memberLines(out),
    'pedido por SMS: ' + (out.smsRequest === null ? 'nenhum nos últimos 30 dias' : whenLine(out.smsRequest)),
    out.scheduled === null ? 'nenhuma exclusão agendada' : 'exclusão já agendada para ' + whenLine(out.scheduled),
    ...(out.ownsLivePage ? [PAGE_OWNER] : []),
    'nada foi gravado; rode de novo com --yes'
  ].join('\n')
}

function scheduleLines (out) {
  return [
    ...memberLines(out),
    (out.already ? 'exclusão já agendada para ' : 'exclusão agendada para ') + whenLine(out.scheduled)
  ].join('\n')
}

// `what` finishes 'pare o serviço de conta antes de ...'.
async function underLock (dataDir, what, fn) {
  let lock
  try {
    lock = takeLock(dataDir)
  } catch (err) {
    if (lockHeld(dataDir)) throw new Error('pare o serviço de conta antes de ' + what)
    throw err
  }
  try {
    return await fn(lock)
  } finally {
    lock.release()
  }
}

// A write that failed may have landed (a lost lock after the rename), so it
// is reported for the operator to check, never retried here.
function unsureWrite (member) {
  return new Error('não foi possível confirmar a gravação: confira com account delete --member ' + member)
}

function noticesOf (dataDir) {
  try {
    return readNotices(dataDir)
  } catch {
    throw new Error('deletion-notices.json inválido')
  }
}

// -> { member, username, email, ...factors, scheduled, already }: the date
// of the hold, and whether it was already there (schedule() keeps the first
// date). `open` and `now` are for tests.
async function scheduleDeletion (dataDir, by, { force = false, open = openPasskeyStore, now = Date.now } = {}) {
  return underLock(dataDir, 'agendar uma exclusão', async (lock) => {
    const guard = () => lock.held()
    const target = deleteTarget(openDeleteDirectory(dataDir, { write: true }), by)
    const { member } = target
    const passkeys = open(dataDir, { now, guard })
    // An unreadable file is named as such here, before schedule() could
    // only call its failure an unsure write.
    holdOf(passkeys, member)
    const factors = factorsOf(dataDir, passkeys, member)
    const left = factorsLeft(factors)
    if (left !== '' && !force) throw new Error('a conta ainda tem ' + left + ': confira que a pessoa perdeu o acesso a eles e rode de novo com --force')
    if (livePageOf(dataDir, member)) throw new Error(PAGE_OWNER)
    noticesOf(dataDir)
    let out
    try {
      out = await passkeys.schedule({ member, runAt: new Date(now() + WAIT_MS).toISOString() })
    } catch {
      // The hold may have landed, so its notice is queued too: the service
      // pushes only for a member it finds with a hold.
      let queued = false
      try {
        queueNotice(dataDir, member, guard)
        queued = true
      } catch {}
      throw new Error(unsureWrite(member).message + (queued ? ', e o aviso push entrou na fila' : ', e o aviso push não entrou na fila: rode de novo com --yes antes de ligar o serviço'))
    }
    // Also for a hold already on file: queueNotice keeps one entry per
    // member and the service pushes only while the hold exists, so a rerun
    // repairs a queue an unsure write or a failed queue left without it.
    try {
      queueNotice(dataDir, member, guard)
    } catch {
      throw new Error('exclusão agendada para ' + whenLine(out.runAt) + ', mas o aviso push não entrou na fila: rode de novo com --yes antes de ligar o serviço')
    }
    return { ...target, ...factors, scheduled: out.runAt, already: !out.changed }
  })
}

// -> { member, cancelled }. `open` is for tests.
async function cancelDeletion (dataDir, by, { open = openPasskeyStore } = {}) {
  return underLock(dataDir, 'cancelar uma exclusão', async (lock) => {
    const guard = () => lock.held()
    const { member } = deleteTarget(openDeleteDirectory(dataDir, { write: true }), by)
    const passkeys = open(dataDir, { guard })
    // As in scheduleDeletion: an unreadable file is named, not unsure.
    holdOf(passkeys, member)
    let out
    try {
      out = await passkeys.cancel(member)
    } catch {
      throw unsureWrite(member)
    }
    // Best effort: the service skips a queued member that has no hold, so a
    // notice left behind is never pushed.
    try {
      dropNotice(dataDir, member, guard)
    } catch {}
    return { member, cancelled: out.changed }
  })
}

// -> { member, username, code } of a new review account. Every store is
// opened for writing under the lock and asks it again before each rename.
async function makeReviewAccount (dataDir, association, name) {
  const username = (name.startsWith('@') ? name.slice(1) : name).toLowerCase()
  return underLock(dataDir, 'criar uma conta de revisão', async (lock) => {
    const guard = () => lock.held()
    const issuer = loadIssuer(dataDir, association)
    if (issuer === null) throw new Error('emissor sem chave ou sem certificado: rode account key e account cert add')
    const ages = openAgeStore(dataDir, { guard })
    if (!ages.available()) throw new Error('age.json inválido')
    const recovery = openRecoveryStore(dataDir, { guard })
    if (!recovery.available()) throw new Error('recovery.json inválido')
    let accounts
    try {
      accounts = openAccountStore(dataDir)
    } catch (err) {
      if (err.code === 'RESTAURADO') throw new Error('diretório de contas restaurado de uma cópia antiga; confira o backup')
      throw err
    }
    try {
      return await createReviewAccount({ username, association, issuer, accounts, ages, recovery })
    } finally {
      await accounts.close()
    }
  })
}

function reviewLines (out) {
  return [
    'conta de revisão @' + out.username,
    'chave: ' + out.member,
    'código de recuperação (aparece só agora): ' + out.code
  ].join('\n')
}

// One line per holder of `username` ('@nome' or 'nome'): usedNames keeps a
// single holder per name and never gives a member's name to another member,
// so this is at most one line. A member, current or deleted, carries the
// numbers `account phone --member` would print (an empty list when none);
// a page has no number, so it carries its owner key instead (and movedTo
// when pages.json has it moved) and the phone key is not read. `readKey` is called only for a member.
function lookupPhone (dataDir, username, readKey) {
  const name = (username.startsWith('@') ? username.slice(1) : username).toLowerCase()
  const accounts = openAccountStore(dataDir, { readOnly: true })
  warnRestored(accounts)
  const holder = accounts.nameHolder(name)
  if (holder === null) throw new Error('nome não encontrado')
  if (holder.kind === 'pagina') {
    let row
    try {
      row = openPagesStore(dataDir, { readOnly: true }).get(holder.key)
    } catch {
      throw new Error('pages.json inválido')
    }
    // A directory move ahead of pages.json leaves no row, and a row behind
    // it is the pre-move tombstone: neither may read as the current owner.
    if (row === null) throw new Error('página sem registro em pages.json')
    return [{ ...holder, owner: row.owner, ...(row.movedTo !== null ? { movedTo: row.movedTo } : {}) }]
  }
  const key = readKey()
  let phones
  try {
    phones = openPhoneStore(dataDir, { key, readOnly: true, disclose: true })
  } finally {
    key.fill(0)
  }
  let rows
  try {
    rows = phones.reveal(holder.key)
  } catch {
    throw new Error('phone.json inválido')
  }
  return [{ ...holder, phone: rows }]
}

function fileBytes (file) {
  try {
    return fs.readFileSync(file)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

const PHONE_WRITE_UNSURE = 'a gravação do phone.json falhou e pode ou não ter valido: confira com account phone --member <chave> antes de rodar de novo, sem consertar nem apagar o arquivo'

// -> { rows, alreadyReleased }: the rows the member still has and whether an
// earlier release was on record. `open` is for tests.
async function releasePhone (dataDir, member, key, { open = openPhoneStore } = {}) {
  let lock
  try {
    lock = takeLock(dataDir)
  } catch (err) {
    if (lockHeld(dataDir)) throw new Error('pare o serviço de conta antes de liberar um número')
    throw err
  }
  try {
    let phones
    try {
      phones = open(dataDir, { key, guard: () => lock.held() })
    } finally {
      key.fill(0)
    }
    if (!phones.available()) throw new Error('phone.json inválido')
    const file = path.join(dataDir, PHONE_FILE)
    const before = fileBytes(file)
    // The store exposes no read of its `released` map, so it is read from
    // the bytes it just validated: a member released earlier whose rows the
    // retention already removed is a confirmation, not an unknown key.
    let alreadyReleased = false
    if (before !== null) {
      try {
        const released = JSON.parse(before.toString('utf8')).released
        alreadyReleased = Object.prototype.hasOwnProperty.call(released, member)
      } catch {
        throw new Error('phone.json inválido')
      }
    }
    let rows
    try {
      rows = (await phones.release(member)).rows
    } catch {
      // A failed write may have renamed the new file into place already, so
      // only a store that could not read the file is reported as invalid.
      if (!phones.dirty() && !phones.available()) throw new Error('phone.json inválido')
      throw new Error(PHONE_WRITE_UNSURE)
    }
    // No row left, nothing written and no earlier release: the key never had
    // a number here, and a mistyped key must not read as a release.
    const after = fileBytes(file)
    if (rows === 0 && !alreadyReleased && (before === null || (after !== null && before.equals(after)))) throw new Error('sem telefone registrado')
    return { rows, alreadyReleased }
  } finally {
    lock.release()
  }
}

module.exports = {
  closeOrphanPages,
  // The hosted lab (scripts/hosted-lab.js) opens the page clients the same way.
  openPageClients,
  pageClientsOf,
  closePageClients,
  commands: {
    account: { summary: 'serviço de contas', run }
  },
  // For tests.
  ensureConfig,
  checkConfig,
  readEnv,
  readStartWait,
  releasePhone,
  lookupPhone,
  scheduleDeletion,
  scheduleLines,
  cancelDeletion,
  makeReviewAccount,
  closeIfOwned,
  loseLock,
  startTermsHeal,
  startHeal,
  storeUnavailable,
  createPushKey,
  loadNativePush,
  writeJsonExclusive
}

'use strict'

// A report (denúncia) of a post or an account from a core node, as
// apps/app/src/report.js does: POST /account/report/start for a nonce, the
// statement signed in-process with the diary signer (member.reportSign,
// docs/rpc.md 5.20), then POST /account/report with the signer named, since a
// core diary key is its signer's manifest hash. Nothing here re-signs or
// resends a request; an unknown outcome after the signature exists says so.
// stdout carries the report id and duplicate only: never a signature, a nonce,
// the signer or a raw server body.

const http = require('node:http')
const https = require('node:https')
const member = require('@varanda/core/lib/member')
const { REASONS, TEXT_MAX, SEQ_MAX, NONCE_RE, isCleanText, isWellFormed } = require('@varanda/core/lib/report')
const { jsonLine } = require('@varanda/core/lib/safe')
const { validateParams } = require('@varanda/rpc')
const { accountOrigin } = require('./page')

const USAGE_TEXT = 'node bin/varanda.js report spam|assedio|ilegal|outro (--to <chave>:<seq> | --member <chave>) [--text <texto>]'
const TIMEOUT_MS = 30000
const MAX_ANSWER = 1024 * 1024
const UNCERTAIN = ' (resultado incerto: confira antes de repetir)'

// The tokens the report routes answer (apps/cli/lib/account/mod-routes.js
// reportStart and report, moderation-store add); any other is 'indisponivel'.
const TEXTS = {
  'nao-vinculado': 'esta identidade não tem conta vinculada; uma identidade da CLI ainda não pode se vincular, denuncie pelo app',
  'limite-denuncias': 'limite diário de denúncias atingido',
  limite: 'limite atingido; tente mais tarde',
  'assinatura-invalida': 'não foi possível provar a chave',
  expirado: 'pedido expirado; tente de novo',
  'pedido-invalido': 'pedido inválido',
  indisponivel: 'serviço indisponível'
}
const DEFINITE = new Set(['nao-vinculado', 'limite-denuncias', 'limite', 'assinatura-invalida', 'expirado', 'pedido-invalido'])

function usage (message) {
  const err = new Error(message)
  err.code = 'USAGE'
  return err
}

function serviceError (code, uncertain) {
  const token = Object.hasOwn(TEXTS, code) ? code : 'indisponivel'
  const err = new Error(TEXTS[token] + (uncertain ? UNCERTAIN : ''))
  err.token = token
  if (uncertain) err.uncertain = true
  return err
}

// One POST, never repeated. node:http and not fetch: fetch re-sends a POST
// on its own after a 421 and cannot be told not to, and it follows
// redirects (a 307 would send the signed body to another host). Here a 3xx
// is only a status, and no socket is reused. `signed`: the body carries a
// signature, so an answer that does not prove the outcome is uncertain.
function post (origin, pathname, body, signed) {
  const url = new URL(pathname, origin)
  const transport = url.protocol === 'https:' ? https : http
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    let req = null
    const fail = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (req !== null) req.destroy()
      reject(serviceError('indisponivel', signed))
    }
    req = transport.request(url, {
      method: 'POST',
      agent: false,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': payload.length,
        'x-varanda-client': 'app'
      }
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        // Stops reading at the cap instead of buffering the rest.
        if (size > MAX_ANSWER) return fail()
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          resolve(answer(res.statusCode, Buffer.concat(chunks).toString('utf8'), signed))
        } catch (err) {
          reject(err)
        }
      })
      res.on('error', fail)
      res.on('close', fail)
    })
    req.on('error', fail)
    req.on('close', fail)
    timer = setTimeout(fail, TIMEOUT_MS)
    req.end(payload)
  })
}

function answer (status, text, signed) {
  let data = null
  if (text !== '') {
    try {
      data = JSON.parse(text)
    } catch {
      throw serviceError('indisponivel', signed)
    }
  }
  const ok = status >= 200 && status < 300
  const object = data !== null && typeof data === 'object' && !Array.isArray(data)
  if (status === 202 || (ok && (!object || data.uncertain === true))) throw serviceError('indisponivel', signed)
  if (ok) return data
  // A token rides only on a refusal; a 3xx's body proves nothing.
  const code = status >= 400 && object && typeof data.error === 'string' ? data.error : ''
  // These tokens are answered before the store writes anything (`limite` and
  // `limite-denuncias` by moderation-store add's checks), so they are definite
  // even as a 503. `indisponivel`, any other token, a 3xx or a bare 5xx is
  // not: a store write that fails after the nonce is spent answers
  // `indisponivel` and may have landed.
  throw serviceError(code, signed && !DEFINITE.has(code))
}

// flags -> { reason, target, seq, text, origin }, every USAGE check before
// the identity is opened or a request is made.
function parse (flags) {
  if (flags.positionals.length !== 1) throw usage(USAGE_TEXT)
  const reason = flags.positionals[0]
  if (!REASONS.includes(reason)) throw usage('motivo inválido: use spam, assedio, ilegal ou outro')
  if ((flags.to === null) === (flags.member === null)) throw usage('informe --to <chave>:<seq> ou --member <chave>')
  const target = flags.to !== null ? flags.to.author : flags.member
  const seq = flags.to !== null ? flags.to.seq : null
  // SEQ_MAX is MAX_LOG_BLOCKS - 1, the rpc's report.sign bound too.
  if (seq !== null && seq > SEQ_MAX) throw usage('referência inválida')
  const text = flags.text === null ? '' : flags.text
  if ([...text].length > TEXT_MAX) throw usage('texto longo demais (máximo ' + TEXT_MAX + ' caracteres)')
  // The statement's own text rules (report.js validText), so a bad text
  // fails here and not after a nonce was asked for.
  if (!isWellFormed(text) || !isCleanText(text, false)) throw usage('texto com caractere de controle ou inválido')
  const origin = accountOrigin(flags.accountOrigin)
  return { reason, target, seq, text, origin }
}

async function run (flags) {
  const { reason, target, seq, text, origin } = parse(flags)
  const ctx = { dataDir: flags.dataDir, association: flags.association || null }
  const { publicKey: own } = await member.idShow(ctx)
  if (target === own) throw usage('não é possível denunciar a própria chave')

  // Nothing is signed yet: any failure here is plain.
  const started = await post(origin, '/account/report/start', { member: own }, false)
  if (typeof started.nonce !== 'string' || !NONCE_RE.test(started.nonce)) throw serviceError('indisponivel', false)
  const { nonce } = started

  const params = { nonce, target, reason, text, quote: '' }
  if (seq !== null) params.seq = seq
  const checked = validateParams('report.sign', params)
  if (!checked.ok) throw usage('denúncia inválida')
  const { signature, signer } = await member.reportSign(ctx, checked.value)

  const data = await post(origin, '/account/report', { member: own, signer, nonce, target, seq, reason, text, quote: '', signature }, true)
  // Any other 2xx shape does not prove the report landed.
  if (typeof data.id !== 'string' || typeof data.duplicate !== 'boolean') throw serviceError('indisponivel', true)
  const result = { id: data.id, duplicate: data.duplicate }
  const line = result.duplicate ? 'denúncia já registrada (em aberto)' : 'denúncia enviada'
  process.stdout.write((flags.json ? jsonLine(result) : line) + '\n')
}

module.exports = {
  commands: {
    report: { summary: 'denuncia uma publicação ou conta à moderação', run }
  }
}

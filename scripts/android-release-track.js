// Picks the Google Play track for .github/workflows/android-release.yml. Only
// Node built-ins: it runs in the play job before any dependency is installed,
// with the job's own GitHub token and no Expo token.
//
//   node scripts/android-release-track.js
//     Reads expo.version of apps/app/app.json and checks that versionName of
//     apps/app/android/app/build.gradle (the version Play shows) is the same,
//     finds the last run of this workflow on main whose build step succeeded,
//     reads expo.version at that run's commit and writes track=production or
//     track=internal to $GITHUB_OUTPUT.
//
// Production when the version is numerically higher than the one of the last
// successful build: a version bump ships to everyone. Equal stays on the
// internal track. Lower fails: its build would become the baseline, and
// restoring the old version would ship it to production again. No successful
// build at all is internal, with a warning. A re-run whose earlier attempt
// already built this commit is internal: that build is the baseline. Any
// failure (API, network, an invalid version, or a search limit reached
// before the list of runs ended) ends the step red and writes nothing:
// guessing internal would make that build the new baseline, and the version
// bump would never reach production. Only a list that ends with no build is
// internal.
//
// "Successful build" is a run with any attempt whose play job has the step
// BUILD_STEP with conclusion success, whatever the run's latest status or
// conclusion: a re-run of the baseline run (queued, waiting for approval,
// cancelled, or stopped by supersede) must not hide the build its first
// attempt made, or the next push at the same version would go to production.
// A run where the fresh step stopped the job has that step skipped and does
// not count. A completed run with one attempt that was cancelled or skipped
// is skipped without reading its jobs and does not count toward MAX_RUNS:
// supersede cancels runs while they wait for approval, and paused releases
// skip the jobs, so neither reached BUILD_STEP. Most runs are like that. A
// failed one is still read: a post step can fail after a successful build.
// Only push and Run workflow runs of this
// repository on main count: a fork's pull
// request can run its own copy of the workflow under the same workflow id,
// with a branch named main, a forged play job and any version. As a second
// guard, the run's commit must be an ancestor of the current one. The step
// name must stay equal to the one in the workflow, or the runs before a
// rename stop counting. apps/cli/test/android-release-track.test.js runs it
// against a fake API.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const BUILD_STEP = 'Queue the build and its Google Play submission'
const JOB = 'play'
const APP_JSON = 'apps/app/app.json'
const BUILD_GRADLE = 'apps/app/android/app/build.gradle'
const VERSION = /^\d+(\.\d+){0,2}$/
const SHA = /^[0-9a-f]{40}$/
const EVENTS = new Set(['push', 'workflow_dispatch'])
const COMPARE = new Set(['ahead', 'identical', 'behind', 'diverged'])
const NEVER_BUILT = new Set(['cancelled', 'skipped'])
// Runs whose jobs are read. Supersede can end a run green without a build
// (2 of the first 88 runs), and each costs a call; a limit reached is red for
// every later run too, so it sits far above that.
const MAX_RUNS = 100
// The runs list with a branch filter shows at most 1,000 runs.
const MAX_PAGES = 10
const PER_PAGE = 100
const MAX_JOB_PAGES = 5
const LIMIT = ' (limite em scripts/android-release-track.js)'
const TIMEOUT_MS = 30 * 1000

// -1, 0 or 1; a missing component counts as 0 (1.0 equals 1.0.0).
function compareVersions (a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

// 'production', 'internal' or 'down' (the version went down: the step fails).
function decide (head, baseline) {
  if (baseline === null) return 'internal'
  const c = compareVersions(head, baseline)
  if (c < 0) return 'down'
  return c > 0 ? 'production' : 'internal'
}

function versionOf (text, where) {
  let app
  try { app = JSON.parse(text) } catch { throw new Error(where + ' não é JSON válido') }
  const version = app && app.expo && app.expo.version
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error('versão inválida em ' + where)
  return version
}

// Play shows versionName, not expo.version: a bump must change both.
function checkVersionName (text, version) {
  const names = [...text.matchAll(/\bversionName\s+"([^"\n]*)"/g)].map((m) => m[1])
  if (names.length !== 1) throw new Error(BUILD_GRADLE + ' precisa ter exatamente um versionName "<versão>", e tem ' + names.length)
  if (!VERSION.test(names[0])) throw new Error('versionName inválido em ' + BUILD_GRADLE)
  if (names[0] !== version) throw new Error('versionName ' + names[0] + ' em ' + BUILD_GRADLE + ' difere de expo.version ' + version + ' em ' + APP_JSON + ': suba os dois juntos')
}

// API data never reaches the log: errors name only the path and the status.
function client ({ env, fetch }) {
  const base = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
  return async function get (url) {
    let res
    try {
      res = await fetch(base + url, {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + env.GH_TOKEN,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28'
        },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
    } catch {
      throw new Error('falha de rede em GET ' + url)
    }
    if (!res.ok) throw new Error('GET ' + url + ' respondeu ' + Number(res.status))
    const text = await res.text()
    try { return JSON.parse(text) } catch { throw new Error('GET ' + url + ' não devolveu JSON válido') }
  }
}

function id (value, what) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(what + ' inválido na resposta da API')
  return value
}

function trusted (r, repoName) {
  return EVENTS.has(r.event) && r.head_branch === 'main' &&
    !!r.head_repository && r.head_repository.full_name === repoName &&
    !!r.repository && r.repository.full_name === repoName
}

// Reads the jobs in pages of 100 until total_count is covered; a missing or
// invalid total_count means one page.
async function built (get, url) {
  let read = 0
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const res = await get(url + '&page=' + page)
    if (!res || !Array.isArray(res.jobs)) throw new Error('lista de jobs inválida na resposta da API')
    if (res.jobs.some((j) => j && j.name === JOB && Array.isArray(j.steps) &&
      j.steps.some((s) => s && s.name === BUILD_STEP && s.conclusion === 'success'))) return true
    read += res.jobs.length
    const total = res.total_count
    if (!Number.isSafeInteger(total) || total < 0 || read >= total) return false
    if (res.jobs.length === 0) throw new Error('lista de jobs incompleta na resposta da API')
  }
  throw new Error('a lista de jobs de uma execução passa de ' + MAX_JOB_PAGES + ' páginas' + LIMIT)
}

// True when an earlier attempt of this run already built this commit.
async function builtBefore (get, { repo, runId, attempt }) {
  for (let n = 1; n < attempt; n++) {
    if (await built(get, repo + '/actions/runs/' + runId + '/attempts/' + n + '/jobs?per_page=100')) return true
  }
  return false
}

// -> { runId, sha } of the last successful build, or null.
async function lastBuild (get, { repo, repoName, runId, headSha }) {
  const run = await get(repo + '/actions/runs/' + runId)
  const workflow = id(run && run.workflow_id, 'workflow_id')
  const seen = new Set()
  let checked = 0
  for (let page = 1; page <= MAX_PAGES; page++) {
    const list = await get(repo + '/actions/workflows/' + workflow + '/runs?branch=main&per_page=' + PER_PAGE + '&page=' + page)
    if (!list || !Array.isArray(list.workflow_runs)) throw new Error('lista de execuções inválida na resposta da API')
    for (const r of list.workflow_runs) {
      if (!r || String(r.id) === runId || !trusted(r, repoName)) continue
      const rid = id(r.id, 'id de execução')
      if (seen.has(rid)) continue
      seen.add(rid)
      if (r.status === 'completed' && r.run_attempt === 1 && NEVER_BUILT.has(r.conclusion)) continue
      if (checked >= MAX_RUNS) throw new Error('nenhum build com sucesso nas ' + MAX_RUNS + ' execuções conferidas' + LIMIT)
      checked++
      if (!await built(get, repo + '/actions/runs/' + rid + '/jobs?filter=all&per_page=100')) continue
      if (typeof r.head_sha !== 'string' || !SHA.test(r.head_sha)) throw new Error('head_sha inválido na resposta da API')
      const cmp = await get(repo + '/compare/' + r.head_sha + '...' + headSha + '?per_page=1')
      if (!cmp || !COMPARE.has(cmp.status)) throw new Error('compare sem status válido na resposta da API')
      if (cmp.status !== 'ahead' && cmp.status !== 'identical') continue
      return { runId: rid, sha: r.head_sha }
    }
    if (list.workflow_runs.length < PER_PAGE) return null
  }
  throw new Error('nenhum build com sucesso nas ' + MAX_PAGES + ' páginas de ' + PER_PAGE + ' execuções lidas' + LIMIT)
}

async function versionAt (get, repo, sha) {
  const res = await get(repo + '/contents/' + APP_JSON + '?ref=' + encodeURIComponent(sha))
  if (!res || res.encoding !== 'base64' || typeof res.content !== 'string') throw new Error(APP_JSON + ' sem conteúdo base64 na resposta da API')
  return versionOf(Buffer.from(res.content, 'base64').toString('utf8'), APP_JSON + ' em ' + sha)
}

async function main ({ env = process.env, fetch = globalThis.fetch, root = path.resolve(__dirname, '..'), log = console.log } = {}) {
  try {
    const runId = env.GITHUB_RUN_ID || ''
    const repoName = env.GITHUB_REPOSITORY || ''
    if (!/^[1-9]\d*$/.test(runId)) throw new Error('GITHUB_RUN_ID ausente ou inválido')
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoName)) throw new Error('GITHUB_REPOSITORY ausente ou inválido')
    if (!env.GH_TOKEN) throw new Error('GH_TOKEN ausente')
    const headSha = env.GITHUB_SHA || ''
    if (!SHA.test(headSha)) throw new Error('GITHUB_SHA ausente ou inválido')
    const attemptText = env.GITHUB_RUN_ATTEMPT || '1'
    if (!/^[1-9]\d*$/.test(attemptText)) throw new Error('GITHUB_RUN_ATTEMPT inválido')
    const attempt = Number(attemptText)
    const head = versionOf(fs.readFileSync(path.join(root, APP_JSON), 'utf8'), APP_JSON)
    checkVersionName(fs.readFileSync(path.join(root, BUILD_GRADLE), 'utf8'), head)
    const repo = '/repos/' + repoName.split('/').map(encodeURIComponent).join('/')
    const get = client({ env, fetch })
    const rebuilt = attempt > 1 && await builtBefore(get, { repo, runId, attempt })
    const build = rebuilt ? null : await lastBuild(get, { repo, repoName, runId, headSha })
    const baseline = rebuilt ? head : build ? await versionAt(get, repo, build.sha) : null
    const decision = decide(head, baseline)
    if (decision === 'down') throw new Error('a versão ' + head + ' é menor que a do último build com sucesso (' + baseline + '): suba a versão em vez de baixá-la')
    const track = decision === 'production' ? 'production' : 'internal'
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, 'track=' + track + '\n')
    else process.stdout.write('track=' + track + '\n')
    if (rebuilt) {
      log('::notice::faixa de teste interno do Google Play: uma tentativa anterior desta execução já fez o build da versão ' + head)
    } else if (!build) {
      log('::warning::nenhum build anterior com sucesso em toda a lista de execuções deste fluxo na main: a versão ' + head + ' vai para o teste interno do Google Play')
    } else {
      log('::notice::faixa ' + (track === 'production' ? 'de produção' : 'de teste interno') + ' do Google Play: versão ' + head + ', último build com sucesso na versão ' + baseline + ' (execução ' + build.runId + ')')
    }
    return 0
  } catch (err) {
    log('::error::não foi possível escolher a faixa do Google Play: ' + err.message)
    return 1
  }
}

module.exports = { BUILD_STEP, JOB, MAX_RUNS, MAX_PAGES, compareVersions, decide, main }

if (require.main === module) {
  main().then((code) => { process.exitCode = code })
}

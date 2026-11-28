const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const { tmpDir } = require('./helpers/net')

// scripts/android-release-track.js against a fake GitHub API: no network.
const repoRoot = path.resolve(__dirname, '../../..')
const track = require(path.join(repoRoot, 'scripts/android-release-track.js'))

const REPO = 'Varanda-org/varanda'
const RUN_ID = '9000'
const WF = 77
const TOKEN = 'ghs_secret-token-value'
const HEAD_SHA = 'f'.repeat(40)

function sha (n) {
  return String(n).padStart(40, 'a')
}

// A checkout with only apps/app/app.json and apps/app/android/app/build.gradle,
// at one version unless gradle gives the build.gradle lines.
function checkout (t, version, gradle = ['        versionName "' + version + '"']) {
  const root = tmpDir(t)
  fs.mkdirSync(path.join(root, 'apps/app/android/app'), { recursive: true })
  fs.writeFileSync(path.join(root, 'apps/app/app.json'), JSON.stringify({ expo: { name: 'Varanda', version } }))
  fs.writeFileSync(path.join(root, 'apps/app/android/app/build.gradle'), ['android {', '    defaultConfig {', '        versionCode 1', ...gradle, '    }', '}', ''].join('\n'))
  return root
}

function appJson (version) {
  return { encoding: 'base64', content: Buffer.from(JSON.stringify({ expo: { version } })).toString('base64') }
}

function jobsOf (conclusion, attempt = 1) {
  const steps = [{ name: 'Set up job', conclusion: 'success' }, { name: 'Build only if no newer run of this workflow exists', conclusion: 'success' }]
  if (conclusion) steps.push({ name: track.BUILD_STEP, conclusion })
  return [{ name: 'supersede', run_attempt: attempt, steps: [{ name: 'Keep only the newest run waiting for approval', conclusion: 'success' }] }, { name: 'play', run_attempt: attempt, steps }]
}

function playJob (conclusion) {
  return { jobs: jobsOf(conclusion) }
}

// runs: [{ id, conclusion, build (step conclusion or null), version }],
// newest first; builds gives the build step of each attempt instead of build
// (the last is the latest attempt, the only one listed without filter=all),
// and status defaults to completed. Each is each a push run of this repository on main whose commit is
// an ancestor of HEAD unless it sets event, head_branch, headRepo, repo or
// compare. fail: a path prefix answered with 500. attempts: build step
// conclusion of each earlier attempt of the current run. The runs list is
// paged by 100.
function fakeGitHub ({ runs, fail = null, head = {}, attempts = {} }) {
  const calls = []
  const byId = new Map(runs.map((r) => [r.id, r]))
  const bySha = new Map(runs.map((r) => [sha(r.id), r]))
  async function fetch (url, opts) {
    const u = new URL(url)
    const call = { url, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: opts.headers, method: opts.method }
    calls.push(call)
    const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) })
    if (fail && u.pathname.startsWith(fail)) return reply(500, { message: 'boom ' + TOKEN })
    const base = '/repos/' + REPO
    if (u.pathname === base + '/actions/runs/' + RUN_ID) return reply(200, { id: Number(RUN_ID), workflow_id: WF, ...head })
    if (u.pathname === base + '/actions/workflows/' + WF + '/runs') {
      const page = Number(u.searchParams.get('page') || '1')
      const status = u.searchParams.get('status')
      const listed = status ? runs.filter((r) => (r.status || 'completed') === status) : runs
      return reply(200, {
        total_count: listed.length,
        workflow_runs: listed.slice((page - 1) * 100, page * 100).map((r) => ({
          id: r.id,
          status: r.status || 'completed',
          conclusion: r.conclusion,
          run_attempt: (r.builds || [r.build]).length,
          head_sha: sha(r.id),
          event: r.event || 'push',
          head_branch: r.head_branch || 'main',
          head_repository: { full_name: r.headRepo || REPO },
          repository: { full_name: r.repo || REPO }
        }))
      })
    }
    const attempt = u.pathname.match(/^\/repos\/Varanda-org\/varanda\/actions\/runs\/9000\/attempts\/(\d+)\/jobs$/)
    if (attempt) return reply(200, playJob(attempts[attempt[1]]))
    const jobs = u.pathname.match(/^\/repos\/Varanda-org\/varanda\/actions\/runs\/(\d+)\/jobs$/)
    if (jobs) {
      const r = byId.get(Number(jobs[1]))
      if (r.jobsTotal) {
        // jobsTotal jobs in pages of 100; the play job with a successful build
        // step is the first job of page buildPage.
        const page = Number(u.searchParams.get('page') || '1')
        const list = Array.from({ length: r.jobsTotal }, () => ({ name: 'other', run_attempt: 1, steps: [] }))
        if (r.buildPage) list[(r.buildPage - 1) * 100] = jobsOf('success', 2)[1]
        return reply(200, { total_count: r.jobsTotal, jobs: list.slice((page - 1) * 100, page * 100) })
      }
      const builds = r.builds || [r.build]
      const all = u.searchParams.get('filter') === 'all'
      return reply(200, { jobs: builds.flatMap((b, i) => all || i === builds.length - 1 ? jobsOf(b, i + 1) : []) })
    }
    const compare = u.pathname.match(/^\/repos\/Varanda-org\/varanda\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/)
    if (compare && compare[2] === HEAD_SHA) {
      const status = bySha.get(compare[1]).compare || 'ahead'
      return reply(200, status === 'missing' ? { ahead_by: 1 } : { status, ahead_by: 1 })
    }
    if (u.pathname === base + '/contents/apps/app/app.json') return reply(200, appJson(bySha.get(u.searchParams.get('ref')).version))
    return reply(404, { message: 'Not Found' })
  }
  return { calls, fetch }
}

async function run (t, { version, runs, fail, env = {}, fetch, attempts, gradle }) {
  const root = checkout(t, version, gradle)
  const out = path.join(root, 'github-output')
  const log = []
  const api = fakeGitHub({ runs, fail, attempts })
  const code = await track.main({
    env: { GITHUB_OUTPUT: out, GITHUB_RUN_ID: RUN_ID, GITHUB_REPOSITORY: REPO, GH_TOKEN: TOKEN, GITHUB_SHA: HEAD_SHA, GITHUB_API_URL: 'https://api.example.test', ...env },
    fetch: fetch || api.fetch,
    root,
    log: (l) => log.push(l)
  })
  const output = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null
  return { code, output, log, calls: api.calls }
}

const jobCalls = (calls) => calls.filter((c) => /\/runs\/\d+\/jobs$/.test(c.path)).map((c) => Number(c.path.split('/')[6]))
const pages = (calls) => calls.filter((c) => c.path.endsWith('/runs') && c.path.includes('/workflows/')).map((c) => Number(c.query.page))
const many = (from, n, run) => Array.from({ length: n }, (_, i) => ({ id: from - i, ...run }))

test('compareVersions: numeric per component, a missing component is 0', (t) => {
  t.is(track.compareVersions('0.10.0', '0.2.0'), 1, '0.10.0 is higher than 0.2.0')
  t.is(track.compareVersions('0.2.0', '0.10.0'), -1, '0.2.0 is lower than 0.10.0')
  t.is(track.compareVersions('1.0', '1.0.0'), 0, '1.0 equals 1.0.0')
  t.is(track.compareVersions('1', '0.9.9'), 1, '1 is higher than 0.9.9')
  t.is(track.decide('0.3.0', '0.2.0'), 'production', 'raised: production')
  t.is(track.decide('0.2.0', '0.2.0'), 'internal', 'same: internal')
  t.is(track.decide('0.1.0', '0.2.0'), 'down', 'lower: the step fails')
  t.is(track.decide('0.3.0', null), 'internal', 'no baseline: internal')
})

test('the step name the script looks for is the one the workflow uses', (t) => {
  t.is(track.BUILD_STEP, 'Queue the build and its Google Play submission', 'unchanged step name')
  t.is(track.JOB, 'play', 'job name')
  t.is(track.MAX_RUNS, 100, 'at most 100 runs')
})

test('main: a raised version goes to production', async (t) => {
  const r = await run(t, { version: '0.3.0', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.is(r.code, 0, 'exit 0')
  t.is(r.output, 'track=production\n', 'production')
  t.ok(/^::notice::.*0\.3\.0.*0\.2\.0.*8000/.test(r.log[0]), 'notice names the versions and the run: ' + r.log[0])
  const c = r.calls[0]
  t.is(c.url, 'https://api.example.test/repos/Varanda-org/varanda/actions/runs/' + RUN_ID, 'reads the current run first')
  t.alike([c.headers.authorization, c.headers.accept, c.headers['x-github-api-version']], ['Bearer ' + TOKEN, 'application/vnd.github+json', '2022-11-28'], 'headers')
  t.ok(r.calls.every((x) => x.method === 'GET'), 'only reads')
  const list = r.calls[1]
  t.alike([list.query.branch, list.query.status, list.query.per_page, list.query.page], ['main', undefined, '100', '1'], 'runs on main in any status, page 1')
  const jobs = r.calls.find((x) => /\/runs\/8000\/jobs$/.test(x.path))
  t.alike([jobs.query.filter, jobs.query.per_page], ['all', '100'], 'jobs of every attempt')
  const contents = r.calls.find((x) => x.path.endsWith('/contents/apps/app/app.json'))
  t.is(contents.query.ref, sha(8000), 'app.json at the baseline commit')
  t.absent(r.log.join('\n').includes(TOKEN), 'token never logged')
})

test('main: the same version stays internal', async (t) => {
  const same = await run(t, { version: '0.2.0', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.is(same.code, 0, 'exit 0')
  t.is(same.output, 'track=internal\n', 'same: internal')
  t.ok(/^::notice::/.test(same.log[0]), 'notice')
})

test('main: a lower version ends red and writes nothing', async (t) => {
  const lower = await run(t, { version: '0.1.9', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.is(lower.code, 1, 'exit 1')
  t.is(lower.output, null, 'GITHUB_OUTPUT untouched')
  t.ok(/^::error::.*0\.1\.9.*\(0\.2\.0\): suba a versão/.test(lower.log[0]), 'error names both versions: ' + lower.log[0])
})

test('main: versionName of build.gradle must equal expo.version', async (t) => {
  const runs = [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }]
  const ok = await run(t, { version: '0.3.0', runs })
  t.is(ok.code, 0, 'matching versionName: exit 0')
  const cases = [
    [['        versionName "0.2.0"'], /versionName 0\.2\.0 em apps\/app\/android\/app\/build\.gradle difere de expo\.version 0\.3\.0 em apps\/app\/app\.json/, 'mismatch'],
    [[], /exatamente um versionName/, 'no versionName'],
    [['        versionName "0.3.0"', '        versionName "0.3.0"'], /exatamente um versionName/, 'two versionName lines'],
    [['        versionName "0.3.0-beta"'], /versionName inválido/, 'invalid versionName']
  ]
  for (const [gradle, re, what] of cases) {
    const r = await run(t, { version: '0.3.0', runs, gradle })
    t.is(r.code, 1, what + ': exit 1')
    t.is(r.output, null, what + ': nothing written')
    t.is(r.calls.length, 0, what + ': no API call')
    t.ok(re.test(r.log[0]), what + ': ' + r.log[0])
  }
})

test('main: a re-run whose earlier attempt already built stays internal', async (t) => {
  const runs = [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }]
  const again = await run(t, { version: '0.3.0', runs, env: { GITHUB_RUN_ATTEMPT: '3' }, attempts: { 1: 'failure', 2: 'success' } })
  t.is(again.code, 0, 'exit 0')
  t.is(again.output, 'track=internal\n', 'internal: this commit is the baseline')
  t.alike(again.calls.map((c) => c.path), [1, 2].map((n) => '/repos/' + REPO + '/actions/runs/' + RUN_ID + '/attempts/' + n + '/jobs'), 'only the earlier attempts are read, no history search')
  t.ok(/^::notice::.*tentativa anterior.*0\.3\.0/.test(again.log[0]), 'notice says an earlier attempt built it')

  const failed = await run(t, { version: '0.3.0', runs, env: { GITHUB_RUN_ATTEMPT: '2' }, attempts: { 1: 'failure' } })
  t.is(failed.output, 'track=production\n', 'earlier attempt failed at the build: the history decides')
  t.ok(failed.calls.some((c) => c.path.includes('/workflows/')), 'history searched')

  const first = await run(t, { version: '0.3.0', runs, env: { GITHUB_RUN_ATTEMPT: '1' } })
  t.absent(first.calls.some((c) => c.path.includes('/attempts/')), 'attempt 1 reads no attempts')

  const broken = await run(t, { version: '0.3.0', runs, env: { GITHUB_RUN_ATTEMPT: '2' }, fail: '/repos/' + REPO + '/actions/runs/' + RUN_ID + '/attempts/' })
  t.is(broken.code, 1, '500 on the attempts call: exit 1')
  t.is(broken.output, null, 'nothing written')

  for (const a of ['0', 'x', '01', '-1']) {
    const bad = await run(t, { version: '0.3.0', runs, env: { GITHUB_RUN_ATTEMPT: a } })
    t.is(bad.code, 1, 'GITHUB_RUN_ATTEMPT ' + a + ': exit 1')
    t.is(bad.calls.length, 0, 'no API call')
  }
})

test('main: the runs list is paged, up to 10 pages', async (t) => {
  const untrusted = { conclusion: 'success', build: 'success', version: '0.0.1', event: 'pull_request' }
  const page2 = await run(t, {
    version: '0.3.0',
    runs: [...many(8500, 100, untrusted), { id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }, ...many(7999, 50, { conclusion: 'success', build: 'success', version: '0.1.0' })]
  })
  t.is(page2.output, 'track=production\n', 'baseline found on page 2')
  t.alike(pages(page2.calls), [1, 2], 'pages 1 and 2')

  const short = await run(t, { version: '0.3.0', runs: many(8500, 99, untrusted) })
  t.alike(pages(short.calls), [1], 'a page with fewer than 100 runs is the last')
  t.is(short.code, 0, 'the list ended: exit 0')
  t.is(short.output, 'track=internal\n', 'no baseline: internal')
  t.ok(/^::warning::nenhum build anterior com sucesso em toda a lista/.test(short.log[0]), 'warning: ' + short.log[0])

  const page7 = await run(t, { version: '0.3.0', runs: [...many(9900, 600, untrusted), { id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.alike(pages(page7.calls), [1, 2, 3, 4, 5, 6, 7], 'reads up to page 7')
  t.is(page7.output, 'track=production\n', 'baseline found on page 7')
})

test('main: ten full pages without a build end red, never a page 11', async (t) => {
  const cancelled = { conclusion: 'cancelled', build: null, version: '0.0.1' }
  const r = await run(t, { version: '0.3.0', runs: [...many(9900, 1000, cancelled), { id: 7000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.is(r.code, 1, 'exit 1')
  t.is(r.output, null, 'GITHUB_OUTPUT untouched')
  t.alike(pages(r.calls), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'ten pages, no page 11')
  t.ok(/^::error::.*10 páginas.*limite em scripts\/android-release-track\.js/.test(r.log[0]), 'error names the limit: ' + r.log[0])
})

// The real history of this workflow is mostly runs that supersede cancelled
// or that ran while releases were paused, all with one attempt.
test('main: cancelled and skipped single-attempt runs cost no call and no cap', async (t) => {
  const runs = [
    ...many(8200, 40, { conclusion: 'cancelled', build: null, version: '0.0.1' }),
    ...many(8100, 20, { conclusion: 'skipped', build: null, version: '0.0.1' }),
    ...many(8050, 5, { conclusion: 'failure', build: 'failure', version: '0.0.1' }),
    { id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }
  ]
  const r = await run(t, { version: '0.3.0', runs })
  t.is(r.code, 0, 'exit 0')
  t.is(r.output, 'track=production\n', 'the baseline behind them is found')
  t.alike(jobCalls(r.calls), [8050, 8049, 8048, 8047, 8046, 8000], 'only the failed runs and the baseline get a jobs call')
})

test('main: a failed single-attempt run whose build step succeeded is the baseline', async (t) => {
  const runs = [
    { id: 8001, conclusion: 'failure', build: 'success', version: '0.3.0' },
    { id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }
  ]
  const r = await run(t, { version: '0.3.0', runs })
  t.is(r.code, 0, 'exit 0')
  t.is(r.output, 'track=internal\n', 'a post step failing after the build does not send the version to production again')
  t.alike(jobCalls(r.calls), [8001], 'the failed run is read')
})

test('main: the jobs of a run are paged by total_count, up to 5 pages', async (t) => {
  const older = { id: 8001, conclusion: 'success', build: 'success', version: '0.2.0' }
  const page2 = await run(t, { version: '0.3.0', runs: [{ id: 8002, conclusion: 'cancelled', builds: ['success', null], jobsTotal: 102, buildPage: 2, version: '0.3.0' }, older] })
  t.is(page2.output, 'track=internal\n', 'the build step on jobs page 2 counts')
  const jobPages = page2.calls.filter((c) => /\/runs\/8002\/jobs$/.test(c.path)).map((c) => c.query.page)
  t.alike(jobPages, ['1', '2'], 'jobs pages 1 and 2')

  const huge = await run(t, { version: '0.3.0', runs: [{ id: 8002, conclusion: 'cancelled', builds: ['failure', null], jobsTotal: 1000, version: '0.3.0' }, older] })
  t.is(huge.code, 1, 'total_count not covered after 5 pages: exit 1')
  t.is(huge.output, null, 'nothing written')
  t.is(huge.calls.filter((c) => /\/runs\/8002\/jobs$/.test(c.path)).length, 5, 'five jobs pages')
  t.ok(/limite em scripts\/android-release-track\.js/.test(huge.log[0]), 'error names the limit')
})

test('main: a run whose build step failed, is missing or was skipped does not count', async (t) => {
  const r = await run(t, {
    version: '0.3.0',
    runs: [
      { id: 8005, conclusion: 'success', build: 'skipped', version: '0.3.0' },
      { id: 8004, conclusion: 'success', build: 'failure', version: '0.3.0' },
      { id: 8003, conclusion: 'success', build: null, version: '0.3.0' },
      { id: 8002, conclusion: 'success', build: 'success', version: '0.2.0' },
      { id: 8001, conclusion: 'success', build: 'success', version: '0.3.0' }
    ]
  })
  t.is(r.output, 'track=production\n', 'baseline is the older successful build')
  t.alike(jobCalls(r.calls), [8005, 8004, 8003, 8002], 'stops at the first successful build')
  t.ok(/8002/.test(r.log[0]), 'notice names run 8002')
})

test('main: the current run is never queried; a run whose build failed in every attempt does not count', async (t) => {
  const r = await run(t, {
    version: '0.3.0',
    runs: [
      { id: Number(RUN_ID), conclusion: 'success', build: 'success', version: '0.3.0' },
      { id: 8003, conclusion: 'failure', builds: ['failure', 'failure'], version: '0.3.0' },
      { id: 8002, conclusion: 'cancelled', builds: [null, 'failure'], version: '0.3.0' },
      { id: 8001, conclusion: 'success', build: 'success', version: '0.2.0' }
    ]
  })
  t.is(r.output, 'track=production\n', 'baseline is run 8001')
  t.alike(jobCalls(r.calls), [8003, 8002, 8001], 'every run but the current one is checked, whatever its conclusion')
})

// A re-run of the baseline run must not hide the build its first attempt
// made: the next push at the same version would go to production.
test('main: a re-run of the baseline run does not hide its build', async (t) => {
  const older = { id: 8001, conclusion: 'success', build: 'success', version: '0.2.0' }
  const skipped = await run(t, { version: '0.3.0', runs: [{ id: 8002, conclusion: 'success', builds: ['success', null], version: '0.3.0' }, older] })
  t.is(skipped.code, 0, 'exit 0')
  t.is(skipped.output, 'track=internal\n', 'attempt 2 without a build step: attempt 1 is the baseline')
  t.ok(/8002/.test(skipped.log[0]), 'notice names run 8002')

  const cancelled = await run(t, { version: '0.3.0', runs: [{ id: 8002, conclusion: 'cancelled', builds: ['success', null], version: '0.3.0' }, older] })
  t.is(cancelled.output, 'track=internal\n', 'attempt 2 cancelled while waiting: attempt 1 is the baseline')

  for (const status of ['queued', 'waiting', 'in_progress']) {
    const pending = await run(t, { version: '0.3.0', runs: [{ id: 8002, status, conclusion: null, builds: ['success', null], version: '0.3.0' }, older] })
    t.is(pending.output, 'track=internal\n', 're-run ' + status + ': attempt 1 is the baseline')
  }
})

test('main: a forged pull_request run never sets the baseline', async (t) => {
  const r = await run(t, {
    version: '0.3.0',
    runs: [
      { id: 8002, conclusion: 'success', build: 'success', version: '0.0.1', event: 'pull_request' },
      { id: 8001, conclusion: 'success', build: 'success', version: '0.3.0' }
    ]
  })
  t.is(r.code, 0, 'exit 0')
  t.is(r.output, 'track=internal\n', 'baseline is the real run at 0.3.0, not the forged 0.0.1')
  t.alike(jobCalls(r.calls), [8001], 'the pull_request run is never queried')
  t.ok(/8001/.test(r.log[0]), 'notice names run 8001')
})

test('main: only runs of this repository on main count', async (t) => {
  const r = await run(t, {
    version: '0.3.0',
    runs: [
      { id: 8006, conclusion: 'success', build: 'success', version: '0.0.1', headRepo: 'someone/varanda' },
      { id: 8005, conclusion: 'success', build: 'success', version: '0.0.1', repo: 'someone/varanda' },
      { id: 8004, conclusion: 'success', build: 'success', version: '0.0.1', head_branch: 'feature' },
      { id: 8003, conclusion: 'success', build: 'success', version: '0.0.1', event: 'workflow_run' },
      { id: 8002, conclusion: 'success', build: 'success', version: '0.2.0', event: 'workflow_dispatch' }
    ]
  })
  t.is(r.output, 'track=production\n', 'baseline is the Run workflow run at 0.2.0')
  t.alike(jobCalls(r.calls), [8002], 'fork, other branch and other events never queried')
})

test('main: a run whose commit is not an ancestor of HEAD is skipped', async (t) => {
  const r = await run(t, {
    version: '0.3.0',
    runs: [
      { id: 8003, conclusion: 'success', build: 'success', version: '0.0.1', compare: 'diverged' },
      { id: 8002, conclusion: 'success', build: 'success', version: '0.0.1', compare: 'behind' },
      { id: 8001, conclusion: 'success', build: 'success', version: '0.3.0', compare: 'identical' }
    ]
  })
  t.is(r.output, 'track=internal\n', 'baseline is the ancestor run at 0.3.0')
  const compares = r.calls.filter((c) => c.path.includes('/compare/'))
  t.alike(compares.map((c) => c.path), [8003, 8002, 8001].map((n) => '/repos/' + REPO + '/compare/' + sha(n) + '...' + HEAD_SHA), 'compares each candidate with HEAD')
  t.is(compares[0].query.per_page, '1', 'per_page=1')
})

test('main: a compare answer without a valid status ends red', async (t) => {
  const r = await run(t, { version: '0.3.0', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0', compare: 'missing' }] })
  t.is(r.code, 1, 'exit 1')
  t.is(r.output, null, 'GITHUB_OUTPUT untouched')
  t.ok(/^::error::.*compare sem status/.test(r.log[0]), 'error: ' + r.log[0])
})

test('main: untrusted runs do not use up the run cap', async (t) => {
  const runs = []
  for (let i = 0; i < 40; i++) runs.push({ id: 8200 - i, conclusion: 'success', build: 'success', version: '0.0.1', event: 'pull_request' })
  for (let i = 0; i < track.MAX_RUNS - 1; i++) runs.push({ id: 8100 - i, conclusion: 'success', build: 'skipped', version: '0.1.0' })
  runs.push({ id: 7000, conclusion: 'success', build: 'success', version: '0.2.0' })
  const r = await run(t, { version: '0.3.0', runs })
  t.is(jobCalls(r.calls).length, track.MAX_RUNS, track.MAX_RUNS + ' job lists read, all of trusted runs')
  t.is(r.output, 'track=production\n', 'the last trusted run within the cap is the baseline')
})

test('main: no successful build is internal with a warning', async (t) => {
  const none = await run(t, { version: '0.3.0', runs: [] })
  t.is(none.code, 0, 'exit 0')
  t.is(none.output, 'track=internal\n', 'internal')
  t.ok(/^::warning::/.test(none.log[0]), 'warning')
  t.absent(none.calls.some((c) => c.path.includes('/contents/')), 'no contents read')
})

test('main: MAX_RUNS checked runs without a build end red', async (t) => {
  const N = track.MAX_RUNS
  const runs = [...many(8100, N + 1, { conclusion: 'success', build: 'skipped', version: '0.1.0' }), { id: 7000, conclusion: 'success', build: 'success', version: '0.1.0' }]
  const r = await run(t, { version: '0.3.0', runs })
  t.is(jobCalls(r.calls).length, N, N + ' job lists read')
  t.absent(jobCalls(r.calls).includes(8100 - N) || jobCalls(r.calls).includes(7000), 'nothing past the cap')
  t.is(r.code, 1, 'exit 1')
  t.is(r.output, null, 'GITHUB_OUTPUT untouched')
  t.ok(new RegExp('^::error::.*' + N + ' execuções conferidas.*limite em scripts/android-release-track\\.js').test(r.log[0]), 'error names the limit: ' + r.log[0])

  const skipped = { conclusion: 'success', build: 'skipped', version: '0.1.0' }
  const across = await run(t, {
    version: '0.3.0',
    runs: [...many(8800, 80, { conclusion: 'success', build: 'success', version: '0.0.1', event: 'pull_request' }), ...many(8700, 20, skipped), ...many(8600, N - 20 + 1, skipped), { id: 7000, conclusion: 'success', build: 'success', version: '0.2.0' }]
  })
  t.alike(pages(across.calls), [1, 2], 'two pages read')
  t.is(jobCalls(across.calls).length, N, 'the cap holds across pages')
  t.is(across.code, 1, 'cap reached across pages: exit 1')
  t.is(across.output, null, 'nothing written')

  const ended = await run(t, { version: '0.3.0', runs: many(8100, N, skipped) })
  t.is(ended.code, 0, N + ' runs and the list ends: exit 0')
  t.is(ended.output, 'track=internal\n', 'internal')
  t.ok(/^::warning::/.test(ended.log[0]), 'warning')
})

test('main: any API error ends red and writes nothing', async (t) => {
  const runs = [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }]
  for (const fail of ['/repos/' + REPO + '/actions/runs/' + RUN_ID, '/repos/' + REPO + '/actions/workflows/', '/repos/' + REPO + '/actions/runs/8000/jobs', '/repos/' + REPO + '/compare/', '/repos/' + REPO + '/contents/']) {
    const r = await run(t, { version: '0.3.0', runs, fail })
    t.is(r.code, 1, 'exit 1 on 500 at ' + fail)
    t.is(r.output, null, 'GITHUB_OUTPUT untouched')
    t.ok(/^::error::.*500/.test(r.log[0]), 'error names the status')
    t.absent(r.log.join('\n').includes(TOKEN), 'no token, not even from the response body')
  }
  const offline = await run(t, { version: '0.3.0', runs, fetch: async () => { throw new Error('ECONNRESET') } })
  t.is(offline.code, 1, 'network error: exit 1')
  t.is(offline.output, null, 'network error: nothing written')
  const garbage = await run(t, { version: '0.3.0', runs, fetch: async () => ({ ok: true, status: 200, text: async () => '<html>' }) })
  t.is(garbage.code, 1, 'malformed JSON: exit 1')
  t.is(garbage.output, null, 'malformed JSON: nothing written')
})

test('main: an invalid version at HEAD or at the baseline ends red', async (t) => {
  const head = await run(t, { version: 'v1', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.is(head.code, 1, 'invalid HEAD version: exit 1')
  t.is(head.output, null, 'nothing written')
  t.is(head.calls.length, 0, 'no API call')
  const base = await run(t, { version: '0.3.0', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0\n::error::x' }] })
  t.is(base.code, 1, 'invalid baseline version: exit 1')
  t.is(base.output, null, 'nothing written')
  t.absent(base.log.join('\n').includes('::error::x'), 'the API value is not echoed')
})

test('main: invalid run id, repository or missing token end red before any call', async (t) => {
  const runs = [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }]
  for (const env of [{ GITHUB_RUN_ID: '12/../1' }, { GITHUB_RUN_ID: '' }, { GITHUB_REPOSITORY: 'a/b/c' }, { GITHUB_REPOSITORY: '' }, { GH_TOKEN: '' }, { GITHUB_SHA: '' }, { GITHUB_SHA: 'F'.repeat(40) }, { GITHUB_SHA: 'f'.repeat(39) }]) {
    const r = await run(t, { version: '0.3.0', runs, env })
    t.is(r.code, 1, 'exit 1 with ' + JSON.stringify(env))
    t.is(r.calls.length, 0, 'no API call')
    t.is(r.output, null, 'nothing written')
  }
})

test('main: the output file only ever gets the literal track line', async (t) => {
  const r = await run(t, { version: '0.3.0', runs: [{ id: 8000, conclusion: 'success', build: 'success', version: '0.2.0' }] })
  t.ok(/^track=(production|internal)\n$/.test(r.output), 'one literal line')
})

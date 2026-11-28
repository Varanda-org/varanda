'use strict'

const test = require('brittle')
const fs = require('fs')
const path = require('path')
const { runInNewContext } = require('vm')

const screen = (name) => fs.readFileSync(path.join(__dirname, '../src/screens', name), 'utf8')

function effectSlice (src) {
  const start = src.indexOf('  const version = node.getGroupVersion(community)')
  const end = src.indexOf('\n  const role =', start)
  if (start < 0 || end < 0) return ''
  return src.slice(start, end)
}

// The three reload effects, plus the return-to-top effect between them.
function mount (isTop) {
  let cursor = 0
  const slots = []
  const pending = []
  const versions = new Map()
  let loads = 0
  const state = {
    hosted: true,
    isTop,
    seenTick: 0,
    community: 'c1',
    info: {
      groups: [
        { group: 'g1', general: true },
        { group: 'g2', general: false }
      ]
    },
    node: {
      getGroupVersion (key) {
        return versions.get(key) || 0
      }
    },
    load () { loads++ }
  }
  const render = runInNewContext(
    '(function (state) {\n' +
    'const hosted = state.hosted\n' +
    'const isTop = state.isTop\n' +
    'const seenTick = state.seenTick\n' +
    'const info = state.info\n' +
    'const community = state.community\n' +
    'const node = state.node\n' +
    'const load = state.load\n' +
    effectSlice(screen('Comunidade.js')) + '\n' +
    '})',
    {
      useRef (value) {
        const i = cursor++
        if (!slots[i]) slots[i] = { current: value }
        return slots[i]
      },
      useEffect (fn, deps) {
        const i = cursor++
        const prev = slots[i]
        if (!prev || prev.deps.length !== deps.length || deps.some((dep, j) => !Object.is(dep, prev.deps[j]))) {
          slots[i] = { deps }
          pending.push(fn)
        }
      }
    }
  )
  if (typeof render !== 'function') throw new Error('effect slice did not compile')
  return {
    state,
    versions,
    get loads () { return loads },
    paint () {
      cursor = 0
      render(state)
      for (const fn of pending.splice(0)) fn()
    }
  }
}

test('a covered community does not reload on version, group versions or seen until it returns', (t) => {
  const slice = effectSlice(screen('Comunidade.js'))
  t.ok(slice.includes('const lastVersion = useRef(version)'), 'version effect is in the slice')
  t.ok(slice.includes('if (lastGroupVersions.current === groupVersions) return'), 'group versions effect is in the slice')
  t.ok(slice.includes('was === false && isTop === true'), 'the return effect is in the slice')
  t.ok(slice.includes('const lastSeen = useRef(seenTick)'), 'seen effect is in the slice')
  for (const assign of ['lastVersion.current = version', 'lastGroupVersions.current = groupVersions', 'lastSeen.current = seenTick']) {
    const at = slice.indexOf(assign)
    const skip = slice.indexOf('if (isTop === false) return', at)
    t.ok(at !== -1 && skip > at, assign + ' is recorded before the covered skip')
  }
  const scene = mount(false)
  scene.paint()
  t.is(scene.loads, 0, 'the first paint records the values')
  scene.versions.set(scene.state.community, 1)
  scene.versions.set('g1', 1)
  scene.state.seenTick = 1
  scene.paint()
  t.is(scene.loads, 0, 'covered version, group versions and seen tick do not reload')
  scene.state.isTop = true
  scene.paint()
  t.is(scene.loads, 1, 'coming back reloads once')
})

test('a visible community reloads on version, group versions and seen tick', (t) => {
  const scene = mount(true)
  scene.paint()
  t.is(scene.loads, 0, 'the first paint records the values')
  scene.versions.set(scene.state.community, 1)
  scene.paint()
  t.is(scene.loads, 1, 'community version')
  scene.versions.set('g1', 1)
  scene.paint()
  t.is(scene.loads, 2, 'group version')
  scene.state.seenTick = 1
  scene.paint()
  t.is(scene.loads, 3, 'seen tick')
})

test('community refresh spinners read only the pull flag', (t) => {
  const community = screen('Comunidade.js')
  const communities = screen('Comunidades.js')
  const communityFlag = /<RefreshControl refreshing=\{([^}]+)\}/.exec(community)
  const communitiesFlag = /refreshing=\{([^}]+)\}/.exec(communities)
  t.is(communityFlag && communityFlag[1], 'refreshing', 'Comunidade RefreshControl')
  t.is(communitiesFlag && communitiesFlag[1], 'refreshing', 'Comunidades list')
  t.absent(community.includes('refreshing={loading && info !== null}'), 'a background community reload does not spin')
  t.absent(communities.includes('refreshing={list.loading && list.loaded}'), 'a background list reload does not spin')
  t.is(community.split('setRefreshing(true)').length, 2, 'only the pull shows the Comunidade spinner')
  t.is(communities.split('setRefreshing(true)').length, 2, 'only the pull shows the Comunidades spinner')
})

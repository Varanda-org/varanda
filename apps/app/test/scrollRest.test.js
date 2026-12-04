'use strict'

const test = require('brittle')

async function run (events) {
  const { NO_GESTURE, restStep } = await import('../src/scrollRest.js')
  let state = NO_GESTURE
  const out = []
  for (const [kind, now] of events) {
    const r = restStep(state, { kind, now })
    state = r.state
    out.push(r)
  }
  return { state, out, rests: out.filter((r) => r.rest).length }
}

test('an Android drag rests when its momentum ends', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  const { out, rests, state } = await run([['hold', 0], ['frame', 16], ['frame', 32], ['release', 40], ['coast', 40], ['frame', 56], ['settled', 120]])
  t.is(rests, 1)
  t.ok(out[6].rest, 'the momentum end is the rest')
  t.is(out[3].wait, REST_MS, 'the release arms the quiet timer')
  t.is(state.phase, 'idle')
})

test('an iOS drag with no deceleration rests after the quiet spell', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  const { out, rests } = await run([['hold', 0], ['frame', 16], ['release', 30], ['tick', 30 + REST_MS - 1], ['tick', 30 + REST_MS]])
  t.absent(out[3].rest, 'too early')
  t.is(out[3].wait, 1, 'waits for what is left')
  t.ok(out[4].rest)
  t.is(rests, 1)
})

test('frames while coasting push the rest back', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  const { out } = await run([['hold', 0], ['frame', 10], ['release', 20], ['frame', 100], ['frame', 160], ['tick', 170], ['tick', 160 + REST_MS]])
  t.absent(out[5].rest, 'the inertia is still moving')
  t.is(out[5].wait, 160 + REST_MS - 170)
  t.ok(out[6].rest)
})

test('a hold never rests, however long the finger stays', async (t) => {
  const { out } = await run([['hold', 0], ['frame', 16], ['tick', 5000], ['settled', 6000]])
  t.is(out.filter((r) => r.rest).length, 0)
  t.is(out[1].wait, null, 'no timer while held')
})

test('a tap that never scrolled does not rest', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  const { rests, state } = await run([['hold', 0], ['release', 80], ['tick', 80 + REST_MS]])
  t.is(rests, 0)
  t.is(state.phase, 'idle')
})

test('a scroll the app made is not a gesture', async (t) => {
  const { rests } = await run([['frame', 0], ['coast', 0], ['frame', 16], ['settled', 40], ['release', 50], ['tick', 500]])
  t.is(rests, 0, 'momentum events and frames with no gesture do nothing')
})

test('a wheel or a key is a gesture with nothing held', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  const { out, rests } = await run([['nudge', 0], ['frame', 16], ['nudge', 40], ['frame', 56], ['tick', 56 + REST_MS]])
  t.is(out[0].wait, REST_MS)
  t.ok(out[2].state.moved, 'a nudge inside the gesture keeps what it moved')
  t.ok(out[4].rest)
  t.is(rests, 1)
})

test('a finger that catches the inertia keeps the gesture going', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  // Android drops the momentum end when a touch stops the fling, and iOS may.
  const { out } = await run([['hold', 0], ['frame', 16], ['release', 20], ['coast', 20], ['frame', 40], ['hold', 60], ['tick', 60 + REST_MS], ['release', 90], ['tick', 90 + REST_MS]])
  t.absent(out[6].rest, 'held again: no rest')
  t.ok(out[5].state.moved)
  t.ok(out[8].rest, 'the earlier movement counts once the finger lifts')
})

test('one rest per gesture', async (t) => {
  const { REST_MS } = await import('../src/scrollRest.js')
  const { rests } = await run([['hold', 0], ['frame', 16], ['release', 20], ['coast', 20], ['settled', 80], ['tick', 20 + REST_MS], ['settled', 300]])
  t.is(rests, 1)
})

'use strict'

const test = require('brittle')

test('dmTarget accepts only a non-empty string', async (t) => {
  const { dmTarget } = await import('../src/readPosition.js')
  t.is(dmTarget('ab'), 'ab')
  t.is(dmTarget(''), null)
  t.is(dmTarget(null), null)
  t.is(dmTarget(undefined), null)
  t.is(dmTarget(5), null)
})

test('groupTarget walks toward newer painted rows that are not own', async (t) => {
  const { groupTarget } = await import('../src/readPosition.js')
  const items = [
    { writer: 'w', seq: 5 }, { writer: 'w', seq: 4 }, { writer: 'w', seq: 3 }, { writer: 'w', seq: 2 }
  ]
  const rowKeys = ['w:2', 'w:4', 'w:5']
  const first = (seq) => ({ at: 1, writer: 'w', seq })
  t.is(groupTarget({ items, rowKeys, firstUnread: null }), null)
  t.is(groupTarget({ items, rowKeys, firstUnread: undefined }), null)
  t.is(groupTarget({ items, rowKeys, firstUnread: first(2) }), 'w:2', 'the item itself when painted')
  t.is(groupTarget({ items, rowKeys, firstUnread: first(3) }), 'w:4', 'a hidden item moves to the next newer row')
  t.is(groupTarget({ items, rowKeys, firstUnread: first(3), isOwn: (it) => it.seq === 4 }), 'w:5', 'own rows are skipped')
  t.is(groupTarget({ items, rowKeys, firstUnread: first(3), isOwn: () => true }), null, 'nothing left: open at the end')
  t.is(groupTarget({ items, rowKeys, firstUnread: first(1) }), 'w:1', 'older than loaded returns its key')
  t.is(groupTarget({ items, rowKeys: ['k2'], firstUnread: first(2), keyOf: (it) => 'k' + it.seq }), 'k2', 'custom keyOf')
})

test('openPlan picks end, row or older', async (t) => {
  const { openPlan, OPEN_OLDER_PAGES } = await import('../src/readPosition.js')
  t.is(OPEN_OLDER_PAGES, 3)
  t.alike(openPlan({ targetKey: null, rowKeys: ['a'], hasOlder: true, olderPagesLoaded: 0 }), { kind: 'end' })
  t.alike(openPlan({ targetKey: 'a', rowKeys: ['a', 'b'], hasOlder: true, olderPagesLoaded: 0 }), { kind: 'row', key: 'a' })
  t.alike(openPlan({ targetKey: 'x', rowKeys: ['a'], hasOlder: true, olderPagesLoaded: 2 }), { kind: 'older' })
  t.alike(openPlan({ targetKey: 'x', rowKeys: ['a', 'b'], hasOlder: true, olderPagesLoaded: 3 }), { kind: 'row', key: 'a' }, 'cap reached')
  t.alike(openPlan({ targetKey: 'x', rowKeys: ['a', 'b'], hasOlder: false, olderPagesLoaded: 0 }), { kind: 'row', key: 'a' }, 'nothing older')
  t.alike(openPlan({ targetKey: 'x', rowKeys: [], hasOlder: false, olderPagesLoaded: 0 }), { kind: 'end' })
  t.alike(openPlan({ targetKey: 'x', rowKeys: ['a'], hasOlder: true, olderPagesLoaded: 1, max: 1 }), { kind: 'row', key: 'a' }, 'custom max')
})

test('openPlan waits for the page in flight and stops on a failed one', async (t) => {
  const { openPlan } = await import('../src/readPosition.js')
  const rowKeys = ['a', 'b']
  t.alike(openPlan({ targetKey: 'x', rowKeys, hasOlder: true, olderPagesLoaded: 3, loading: true }), { kind: 'older' }, 'the third page still in flight does not reach the cap')
  t.alike(openPlan({ targetKey: 'x', rowKeys, hasOlder: true, olderPagesLoaded: 3, loading: false }), { kind: 'row', key: 'a' }, 'cap reached once it landed')
  t.alike(openPlan({ targetKey: 'x', rowKeys, hasOlder: true, olderPagesLoaded: 1, failed: true }), { kind: 'row', key: 'a' }, 'a failed page lands on the oldest loaded row, no retry')
  t.alike(openPlan({ targetKey: 'b', rowKeys, hasOlder: true, olderPagesLoaded: 1, loading: true }), { kind: 'row', key: 'b' }, 'a loaded target needs no page')
})

test('latchOpen keeps the first value per scope', async (t) => {
  const { latchOpen } = await import('../src/readPosition.js')
  const first = latchOpen(null, { scope: 'a', value: 'x' })
  t.alike(first, { scope: 'a', value: 'x' })
  t.is(latchOpen(first, { scope: 'a', value: 'y' }), first, 'same scope keeps prev')
  t.alike(latchOpen(first, { scope: 'b', value: 'y' }), { scope: 'b', value: 'y' })
  t.alike(latchOpen(first, { scope: 'b', value: undefined }), { scope: 'b', value: null })
  t.alike(latchOpen(undefined, { scope: 'c', value: 'z' }), { scope: 'c', value: 'z' })
})

test('readCursor only moves forward', async (t) => {
  const { readCursor } = await import('../src/readPosition.js')
  const rowKeys = ['a', 'b', 'c', 'd']
  t.is(readCursor(null, { rowKeys, viewableKeys: ['b', 'c', 'zz'] }), 'c', 'highest viewable row')
  t.is(readCursor('d', { rowKeys, viewableKeys: ['b'] }), 'd', 'never back')
  t.is(readCursor('c', { rowKeys, viewableKeys: ['c'] }), 'c', 'equal keeps prev')
  t.is(readCursor('a', { rowKeys, viewableKeys: ['c'] }), 'c', 'forward')
  t.is(readCursor('gone', { rowKeys, viewableKeys: ['b'] }), 'b', 'prev no longer a row')
  t.is(readCursor('gone', { rowKeys, viewableKeys: [] }), 'gone', 'nothing viewable keeps prev')
  t.is(readCursor(null, { rowKeys, viewableKeys: ['zz'] }), null)
})

test('settleStep counts up to the cap', async (t) => {
  const { settleStep, SETTLE_TRIES, GROWTH_PLACES } = await import('../src/readPosition.js')
  t.is(SETTLE_TRIES, 6)
  t.ok(GROWTH_PLACES > SETTLE_TRIES, 'content-size frames get more passes than timed tries')
  t.alike(settleStep(0), { again: true, next: 1, wait: 50 })
  t.alike(settleStep(5), { again: true, next: 6, wait: 1000 })
  t.alike(settleStep(6), { again: false, next: 7, wait: 1000 })
  t.alike(settleStep(2, 2), { again: false, next: 3, wait: 200 })
})

test('settleStep waits long enough for a slow first layout', async (t) => {
  const { settleStep, SETTLE_TRIES } = await import('../src/readPosition.js')
  // The retries together must outlast the web list's first measure (more
  // than 300 ms seen in Chrome), or every try fails with nothing measured.
  let total = 0
  for (let n = 0; n < SETTLE_TRIES; n++) total += settleStep(n).wait
  t.ok(total >= 2000, 'retries span ' + total + ' ms')
  t.ok(total <= 4000, 'the landing still gives up within seconds')
})

test('atEnd counts the last few pixels as the end and an unmeasured frame as not', async (t) => {
  const { atEnd, END_SLOP } = await import('../src/readPosition.js')
  t.ok(atEnd({ y: 600, contentHeight: 1000, layoutHeight: 400 }))
  t.ok(atEnd({ y: 600 - END_SLOP, contentHeight: 1000, layoutHeight: 400 }), 'within the slop')
  t.absent(atEnd({ y: 600 - END_SLOP - 1, contentHeight: 1000, layoutHeight: 400 }))
  t.ok(atEnd({ y: 0, contentHeight: 300, layoutHeight: 400 }), 'a short list is always at the end')
  t.absent(atEnd({}), 'unmeasured')
  t.absent(atEnd({ y: NaN, contentHeight: 1000, layoutHeight: 400 }))
})

test('atEnd judges the end against the last known content height', async (t) => {
  const { atEnd, END_SLOP } = await import('../src/readPosition.js')
  const end = { y: 600, contentHeight: 1000, layoutHeight: 400 }
  const away = { y: 600 - END_SLOP - 1, contentHeight: 1000, layoutHeight: 400 }
  t.ok(atEnd(end), 'at the end')
  t.absent(atEnd(away), 'not at the end')
  for (const [frame, side] of [[end, 'at the end'], [away, 'above the end']]) {
    t.is(atEnd({ ...frame, known: undefined }), atEnd(frame), 'undefined, ' + side)
    t.is(atEnd({ ...frame, known: NaN }), atEnd(frame), 'NaN, ' + side)
    t.is(atEnd({ ...frame, known: frame.contentHeight }), atEnd(frame), 'equal, ' + side)
    t.is(atEnd({ ...frame, known: frame.contentHeight - 1 }), atEnd(frame), 'smaller, ' + side)
  }
  // The anchor shift is clamped against the old content height, and the
  // scroll frame still carries it, so that height alone reads as the end.
  t.absent(atEnd({ y: 1472, contentHeight: 2120, layoutHeight: 648, known: 4283 }))
  t.ok(atEnd({ y: 1472, contentHeight: 2120, layoutHeight: 648 }))
  t.ok(atEnd({ y: 3635, contentHeight: 4283, layoutHeight: 648, known: 4283 }))
  t.absent(atEnd({ known: 4283 }), 'unmeasured')
})

test('awayAfterFrame: only the person leaves the end, and a landing in progress stays away', async (t) => {
  const { awayAfterFrame } = await import('../src/readPosition.js')
  t.is(awayAfterFrame({ away: true, pinned: true, bottom: true }), false, 'reaching the end')
  t.is(awayAfterFrame({ away: false, pinned: true, bottom: false }), false, 'an automatic frame above the end while pinned')
  t.is(awayAfterFrame({ away: false, pinned: false, bottom: false }), true, 'the person scrolled up')
  t.is(awayAfterFrame({ away: true, pinned: true, bottom: false }), true, 'stays away until the end')
  t.is(awayAfterFrame({ away: false, pinned: false, bottom: false, resized: true }), false, 'a resize does not leave the end')
  t.is(awayAfterFrame({ away: true, pinned: true, bottom: true, resized: true }), false, 'a resize that shows the end reaches it')
  // The regression: an estimate scroll during the landing clamps at the end
  // of a partly measured list. That frame cleared away, and the next row
  // pulled the view down past the unread run.
  t.is(awayAfterFrame({ away: true, pinned: true, bottom: true, heading: true }), true, 'a landing clamped at the end stays away')
  t.is(awayAfterFrame({ away: true, pinned: false, bottom: true, resized: true, heading: true }), true)
})

test('landingAway reads the sizes, and a list not laid out yet is away', async (t) => {
  const { landingAway } = await import('../src/readPosition.js')
  // The regression: the web landed on the first message of a never-read chat
  // before the list measured itself. Its zero sizes read as the end, and the
  // jump button never showed.
  t.is(landingAway({ y: 0, contentHeight: 0, layoutHeight: 0 }), true, 'nothing measured yet')
  t.is(landingAway({ y: 0, contentHeight: 2680, layoutHeight: 0 }), true, 'no list height yet')
  t.is(landingAway({ y: 0, contentHeight: 0, layoutHeight: 600 }), true, 'no content height yet')
  t.is(landingAway({}), true)
  t.is(landingAway({ y: 0, contentHeight: 2680, layoutHeight: 600 }), true, 'landed at the top of a long chat')
  t.is(landingAway({ y: 0, contentHeight: 300, layoutHeight: 600 }), false, 'the whole chat fits on screen')
  t.is(landingAway({ y: 2080, contentHeight: 2680, layoutHeight: 600 }), false, 'landed clamped at the end')
})

test('unreadBelow counts the other side\'s rows after the cursor, or from the open target before it', async (t) => {
  const { unreadBelow } = await import('../src/readPosition.js')
  const rows = [{ key: 'r1' }, { key: 'm1', mine: true }, { key: 'u1' }, { key: 'u2' }, { key: 'm2', mine: true }, { key: 'u3' }]
  t.is(unreadBelow({ rows, cursorKey: null, openKey: 'u1' }), 3, 'the whole unread run from the target, without own rows')
  t.is(unreadBelow({ rows, cursorKey: 'u1', openKey: 'u1' }), 2, 'the cursor row itself was read')
  t.is(unreadBelow({ rows, cursorKey: 'u3', openKey: 'u1' }), 0, 'read to the end')
  t.is(unreadBelow({ rows, cursorKey: null, openKey: 'older' }), 4, 'a target on a page not loaded yet: every loaded row of the other side')
  t.is(unreadBelow({ rows, cursorKey: 'gone', openKey: 'u1' }), 0, 'a cursor no longer listed counts nothing')
  t.is(unreadBelow({ rows, cursorKey: null, openKey: null }), 0, 'an end open has nothing unread below')
  t.is(unreadBelow({ rows: null, cursorKey: null, openKey: 'u1' }), 0)
})

test('jumpState shows the button whenever away, with the count capped at 99+', async (t) => {
  const { jumpState } = await import('../src/readPosition.js')
  t.alike(jumpState({ away: false, unread: 5 }), { show: false, count: 0, text: '', hint: undefined }, 'at the end: hidden, whatever the count')
  t.alike(jumpState({ away: true, unread: 0 }), { show: true, count: 0, text: '', hint: undefined }, 'away with nothing unread: the button alone')
  t.alike(jumpState({ away: true, unread: 1 }), { show: true, count: 1, text: '1', hint: '1 mensagem nova' })
  t.alike(jumpState({ away: true, unread: 25 }), { show: true, count: 25, text: '25', hint: '25 mensagens novas' })
  t.alike(jumpState({ away: true, unread: 99 }), { show: true, count: 99, text: '99', hint: '99 mensagens novas' })
  t.alike(jumpState({ away: true, unread: 140 }), { show: true, count: 140, text: '99+', hint: 'mais de 99 mensagens novas' })
  t.is(jumpState({ away: true, unread: -2 }).text, '')
  t.is(jumpState({ away: true, unread: NaN }).text, '')
  for (const value of Object.values(jumpState({ away: true, unread: 140 }))) {
    if (typeof value === 'string') t.absent(value.includes('\u2014'), 'no em dash')
  }
})

test('seenStep drops, flushes, holds or waits, and flushes at 1500 ms', async (t) => {
  const { seenStep, SEEN_MAX_WAIT_MS } = await import('../src/readPosition.js')
  t.is(SEEN_MAX_WAIT_MS, 1500)
  const ready = {
    visible: true,
    top: true,
    reader: true,
    hasKey: true,
    loaded: true,
    error: false,
    placed: true,
    painted: true,
    pending: false,
    endShown: false,
    waitedMs: 0
  }
  const rows = [
    [{ reader: false }, 'drop', 'no reader'],
    [{ hasKey: false }, 'drop', 'no key'],
    [{ loaded: false }, 'drop', 'not loaded'],
    [{ error: true }, 'drop', 'a load error'],
    [{ placed: false }, 'drop', 'not placed'],
    [{ placed: false, top: false, pending: true, endShown: true, waitedMs: SEEN_MAX_WAIT_MS }, 'drop', 'not placed wins over a covered pending mark'],
    [{ reader: false, visible: false, pending: true }, 'drop', 'no reader wins over covered'],
    [{ loaded: false, top: false, pending: true }, 'drop', 'not loaded wins over covered'],
    [{ error: true, visible: false, pending: true, endShown: true }, 'drop', 'a load error wins over flush'],
    [{ visible: false, pending: true }, 'flush', 'hidden with a pending mark'],
    [{ top: false, pending: true }, 'flush', 'not top with a pending mark'],
    [{ visible: false, top: false, pending: true }, 'flush', 'hidden and not top, pending'],
    [{ visible: false, pending: false }, 'drop', 'hidden arms nothing'],
    [{ top: false, pending: false }, 'drop', 'not top arms nothing'],
    [{ top: false, painted: false, pending: true }, 'flush', 'leaving wins over an unpainted read'],
    [{ top: false, painted: false, pending: false }, 'drop', 'leaving with nothing pending'],
    [{ painted: false }, 'hold', 'a read in flight'],
    [{ painted: false, pending: true, endShown: true, waitedMs: SEEN_MAX_WAIT_MS }, 'hold', 'unpainted holds over flush'],
    [{ endShown: true }, 'flush', 'the end on screen'],
    [{ endShown: true, waitedMs: 1, pending: true }, 'flush', 'the end flushes before the cap'],
    [{ waitedMs: SEEN_MAX_WAIT_MS - 1 }, 'wait', 'just under the cap'],
    [{ waitedMs: SEEN_MAX_WAIT_MS }, 'flush', 'the 1500 ms cap'],
    [{ waitedMs: SEEN_MAX_WAIT_MS + 1 }, 'flush', 'past the cap'],
    [{ waitedMs: 400, pending: true }, 'wait', 'under the cap the short debounce still waits'],
    [{}, 'wait', 'a fresh eligible read waits']
  ]
  for (const [patch, wanted, label] of rows) {
    t.is(seenStep({ ...ready, ...patch }), wanted, label)
  }
})

test('openCurtain covers an unread landing and then gives up', async (t) => {
  const { openCurtain, OPEN_CURTAIN_MS } = await import('../src/readPosition.js')
  t.is(OPEN_CURTAIN_MS, 2500)
  const base = { placed: false, planKind: 'row', hint: false, elapsedMs: 0, shownBeforePlan: false }
  const rows = [
    [{ placed: true, planKind: 'row', hint: true, elapsedMs: 0, shownBeforePlan: false }, false, 'placed beats a row'],
    [{ placed: true, planKind: 'older', hint: true, elapsedMs: OPEN_CURTAIN_MS - 1, shownBeforePlan: true }, false, 'placed beats an older plan, a hint and a list already seen'],
    [{ placed: true, planKind: null, hint: true, elapsedMs: OPEN_CURTAIN_MS }, false, 'placed beats the deadline and a hint'],
    [{ elapsedMs: OPEN_CURTAIN_MS, planKind: 'row', hint: true, shownBeforePlan: false }, false, 'at the deadline the cover is off'],
    [{ elapsedMs: OPEN_CURTAIN_MS, planKind: 'older', hint: true }, false, 'at the deadline an older walk is off'],
    [{ elapsedMs: OPEN_CURTAIN_MS, planKind: null, hint: true }, false, 'at the deadline a hint is off'],
    [{ elapsedMs: OPEN_CURTAIN_MS + 5, planKind: 'older', hint: true }, false, 'past the deadline the cover is off'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, planKind: 'row' }, true, 'a row just before the deadline stays covered'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, planKind: 'older' }, true, 'an older walk just before the deadline stays covered'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, planKind: null, hint: true }, true, 'a hint just before the deadline stays covered'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, planKind: 'end', hint: true }, false, 'an end plan just before the deadline stays open'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, planKind: null, hint: false }, false, 'no plan and no hint stays open'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, shownBeforePlan: true, planKind: 'row' }, false, 'a list already seen beats a row plan'],
    [{ elapsedMs: OPEN_CURTAIN_MS - 1, shownBeforePlan: true, planKind: 'older', hint: true }, false, 'a list already seen beats an older plan'],
    [{ planKind: null, hint: true }, true, 'a hint with no plan yet is covered'],
    [{ planKind: null, hint: false }, false, 'no hint and no plan is not covered'],
    [{ planKind: null, hint: undefined }, false, 'an unknown hint is not a hint'],
    [{ planKind: 'end', hint: true }, false, 'an end plan with a hint is not covered'],
    [{ planKind: 'end', hint: false }, false, 'an end plan stays open'],
    [{ planKind: 'row' }, true, 'a row plan is covered'],
    [{ planKind: 'older' }, true, 'an older plan is covered'],
    [{ shownBeforePlan: true, planKind: null, hint: true }, false, 'a list already seen beats a hint with no plan']
  ]
  for (const [patch, wanted, label] of rows) {
    t.is(openCurtain({ ...base, ...patch }), wanted, label)
  }
})

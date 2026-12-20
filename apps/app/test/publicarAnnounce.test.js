'use strict'

const test = require('brittle')
const fs = require('fs')
const path = require('path')
const source = fs.readFileSync(path.join(__dirname, '../src/screens/Publicar.js'), 'utf8')

const author = 'a'.repeat(64)
const target = 'b'.repeat(64)
const reply = { ref: target + ':3' }
const own = { author, seq: 7, gen: 2 }
const sent = 'Uma resposta'

async function publisher (calls, mounted = true) {
  const { ownReplyItem } = await import('../src/ownReply.js')
  const ctx = {
    tap: () => {},
    setPollDraft: () => {},
    setEventDraft: () => {},
    setMusicDraft: () => {},
    setWebShare: () => {},
    musicTried: { current: new Set() },
    setText: () => {},
    video: { draft: { state: { file: null } } },
    removeItems: () => {},
    onPublished: (...args) => { calls.push(['published', ...args]) },
    mountedRef: { current: mounted },
    announceOwnReply: (item, from) => {
      if (item === null) return
      const { author, seq, replyTo, text, media, gen } = item
      calls.push(['announce', { author, seq, replyTo, text, media, gen }, from])
    },
    ownReplyItem
  }
  const start = source.indexOf('  const published = (sent, sentReply')
  const end = source.indexOf('\n  // Keeps the post', start)
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(ctx), source.slice(start, end) + '\nreturn published')(...Object.values(ctx))
}

test('Publicar announces the confirmed reply before onPublished', async (t) => {
  const calls = []
  const published = await publisher(calls)
  const media = [{ core: 'c'.repeat(64) }]
  published(sent, reply, [], null, null, { ...own, media })
  t.alike(calls, [
    ['announce', { author, seq: 7, replyTo: { author: target, seq: 3 }, text: sent, media, gen: 2 }, 'publicar'],
    ['published', 'reply', reply.ref, null]
  ])
})

test('Publicar only announces confirmed replies while mounted', async (t) => {
  for (const { label, sentReply = reply, quote = null, sentOwn = own, mounted = true } of [
    { label: 'post', sentReply: null },
    { label: 'quote', quote: reply },
    { label: 'missing own reply', sentOwn: null },
    { label: 'missing sequence', sentOwn: { ...own, seq: null } },
    { label: 'unmounted', mounted: false }
  ]) {
    const calls = []
    const published = await publisher(calls, mounted)
    published(sent, sentReply, [], quote, null, sentOwn)
    t.absent(calls.some(([event]) => event === 'announce'), label)
  }
})

function composerBody (head) {
  const start = source.indexOf(head)
  return source.slice(start, source.indexOf('\n  }\n', start))
}

test('all four confirmed reply paths pass own metadata to published', (t) => {
  const send = composerBody('  const send = async () => {\n    if (busy ||')
  const logRead = send.indexOf("const res = await node.request('log.read', {})")
  const page = composerBody('  const sendNewAsPage = async (')
  const retry = composerBody('  const sendAsPage = async (')
  t.ok(send.slice(0, logRead).includes('published(sent, sentReply, sentIds, sentQuote, web !== null && mountedRef.current ? web : null, own)'), 'member success')
  t.ok(send.slice(logRead).includes('published(sent, sentReply, sentIds, sentQuote, late !== null && mountedRef.current ? late : null, own)'), 'reconciled success')
  t.ok(page.includes('published(sent, sentReply, sentIds, sentQuote, web !== null && mountedRef.current ? web : null, own)'), 'Page success')
  t.ok(retry.includes('published(pending.sent, pending.reply, pending.ids, pending.quote, late !== null && mountedRef.current ? late : null, own)'), 'Page retry success')
  t.ok(/setPageRetry\(\{[^\n]*\bmedia: sentMedia\b/.test(page), 'Page retry keeps the sent media')
  const queue = composerBody('  const queue = async (')
  t.ok(queue && !queue.includes('announceOwnReply'), 'the outbox never announces')
})

function ownLine (body, head) {
  const start = body.indexOf(head)
  return start === -1 ? '' : body.slice(start, body.indexOf('\n', start))
}

test('a Page reply names the Página as its author: its answer carries no ref', async (t) => {
  const { parseRef } = await import('../src/thread.js')
  const page = composerBody('  const sendNewAsPage = async (')
  const retry = composerBody('  const sendAsPage = async (')
  const seqOf = (value) => value.seq
  const answer = { value: { seq: 9, length: 10, pushed: true } }
  const expected = { author, seq: 9, media: null, gen: 2 }
  // eslint-disable-next-line no-new-func
  const fresh = new Function('sentReply', 'page', 'r', 'seqOf', 'sentMedia', 'gen', 'parseRef', ownLine(page, 'const own = sentReply') + '\nreturn own')
  t.alike(fresh(reply, author, answer, seqOf, null, 2, parseRef), expected, 'first send as a Página')
  // eslint-disable-next-line no-new-func
  const again = new Function('pending', 'r', 'seqOf', 'gen', 'parseRef', ownLine(retry, 'const own = pending.reply') + '\nreturn own')
  t.alike(again({ reply, page: author, media: null }, answer, seqOf, 2, parseRef), expected, 'Tentar de novo as a Página')
  const calls = []
  const published = await publisher(calls)
  published(sent, reply, [], null, null, fresh(reply, author, answer, seqOf, null, 2, parseRef))
  t.alike(calls[0], ['announce', { author, seq: 9, replyTo: { author: target, seq: 3 }, text: sent, media: undefined, gen: 2 }, 'publicar'], 'the open thread hears it')
})

test('Publicar clears the draft it sent, trailing spaces included, and keeps a later edit', async (t) => {
  const start = source.indexOf('  const published = (sent, sentReply')
  const line = source.slice(start, source.indexOf('\n  // Keeps the post', start)).match(/setText\((\(current\) => .*)\)\n/)[1]
  const clear = new Function('sent', 'return ' + line)(sent) // eslint-disable-line no-new-func
  t.is(clear(sent), '')
  t.is(clear(sent + ' \n'), '')
  t.is(clear(sent + ' e mais'), sent + ' e mais')
})

test('Publicar sends a poll and an event without the spaces at the end', async (t) => {
  for (const [name, until, draft] of [
    ['sendPoll', '\n  // An event post:', { poll: { options: ['a', 'b'] } }],
    ['sendEvent', '\n  const send = async', { event: { title: 'x' } }]
  ]) {
    const start = source.indexOf('  const ' + name + ' = async')
    const calls = []
    const ctx = {
      text: 'Vamos?  \n',
      hasText: true,
      pollDraft: {},
      eventDraft: {},
      editorPoll: () => ({ ok: true, ...draft }),
      eventEditorEvent: () => ({ ok: true, ...draft }),
      setCheckError: () => {},
      POLL_NEEDS_TEXT: '',
      EVENT_NEEDS_TEXT: '',
      action: { run: async (fn) => ({ ok: true, value: await fn() }) },
      node: { request: async (method, params) => { calls.push([method, params.text]); return { seq: 1 } } },
      confirm: () => {},
      seqOf: (v) => v.seq,
      published: (text) => calls.push(['published', text])
    }
    // eslint-disable-next-line no-new-func
    await new Function(...Object.keys(ctx), source.slice(start, source.indexOf(until, start)) + '\nreturn ' + name)(...Object.values(ctx))()
    t.alike(calls, [['post.create', 'Vamos?'], ['published', 'Vamos?']], name)
  }
})

test('every Publicar path freezes the text without the spaces at the end', (t) => {
  t.is(source.split('const sent = text.trimEnd()').length - 1, 4, 'post, page, poll and event')
  t.absent(/const sent = text\n/.test(source))
  t.ok(source.includes("const hasText = text.trimEnd() !== ''"), 'spaces alone are no text')
})

'use strict'

const test = require('brittle')
const { encodeFrame, encodeFrameText, createFrameDecoder, parseMessage, MAX_MESSAGE, RpcError } = require('..')

function collect (max) {
  const messages = []
  const errors = []
  const decoder = createFrameDecoder({ max, onMessage: (m) => messages.push(m), onError: (e) => errors.push(e) })
  return { decoder, messages, errors }
}

function header (len) {
  const h = new Uint8Array(4)
  new DataView(h.buffer).setUint32(0, len, false)
  return h
}

function concat (...parts) {
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.byteLength
  }
  return out
}

test('encodeFrame: big-endian length prefix', async (t) => {
  const f = encodeFrame({ a: 'é' })
  const body = new TextEncoder().encode('{"a":"é"}')
  t.is(f.byteLength, 4 + body.byteLength)
  t.is(new DataView(f.buffer).getUint32(0, false), body.byteLength)
  t.alike(f.subarray(4), body)
  await t.exception.all(() => encodeFrame([]), /objeto/)
  await t.exception.all(() => encodeFrame({ a: 'x'.repeat(100) }, 50), /grande demais/)
})

// The JSON text the dispatcher hands to send(message, text).
const FIXTURES = {
  ascii: { v: 1, id: 7, method: 'post.create', params: { text: 'hello' } },
  accented: { v: 1, id: 8, ok: true, result: { name: 'São João, ação' } },
  emoji: { v: 1, event: 'warning', seq: 1, data: { line: 'oi \u{1f600}\u{1f1e7}\u{1f1f7}' } },
  'lone surrogate': { v: 1, id: 9, ok: true, result: { a: 'x\ud800y', b: '\udfff' } }
}

test('encodeFrameText: byte-equal to encodeFrame', (t) => {
  for (const [label, obj] of Object.entries(FIXTURES)) {
    const text = JSON.stringify(obj)
    t.alike(encodeFrameText(text), encodeFrame(obj), label)
    t.alike(encodeFrameText(text, 4096), encodeFrame(obj, 4096), label + ' with max')
  }
})

test('encodeFrameText: a raw lone surrogate is written as U+FFFD, as utf8Encode does', (t) => {
  const f = encodeFrameText('{"a":"\ud800"}')
  t.is(new DataView(f.buffer).getUint32(0, false), 11, 'counted as 3 bytes')
  t.alike(Array.from(f.subarray(4)), [0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xef, 0xbf, 0xbd, 0x22, 0x7d])
})

test('encodeFrameText: same size refusal as encodeFrame at, under and over the limit', async (t) => {
  // 'é' is 2 bytes and 1 code unit; the emoji 4 bytes and 2 code units.
  const objs = [
    { a: 'x'.repeat(20) },
    { a: 'é'.repeat(20) },
    { a: '\u{1f600}'.repeat(10) },
    { a: 'x\ud800' }
  ]
  for (const obj of objs) {
    const text = JSON.stringify(obj)
    const bytes = new TextEncoder().encode(text).byteLength
    for (const max of [bytes - 1, bytes, bytes + 1]) {
      let a = null
      let b = null
      try { a = encodeFrame(obj, max) } catch (err) { a = err }
      try { b = encodeFrameText(text, max) } catch (err) { b = err }
      const label = text.slice(0, 12) + ' max ' + (max - bytes)
      if (max < bytes) {
        t.ok(a instanceof RpcError && b instanceof RpcError, label + ': both refuse')
        t.is(b.code, a.code, label)
        t.is(b.message, 'mensagem grande demais', label)
        t.is(a.message, b.message, label)
      } else {
        t.ok(b instanceof Uint8Array, label + ': accepted')
        t.alike(b, a, label + ': same bytes')
      }
    }
  }
  // Multibyte across the edge: 9 code units fit a 10 byte limit, 10 bytes do not.
  t.ok(encodeFrameText('{"a":"é"}', 10) instanceof Uint8Array)
  await t.exception.all(() => encodeFrameText('{"a":"é"}', 9), /grande demais/)
})

test('encodeFrameText: refuses a non-string and never allocates past max', async (t) => {
  for (const bad of [undefined, null, 1, {}, ['{}'], new Uint8Array(2)]) {
    let err = null
    try { encodeFrameText(bad) } catch (e) { err = e }
    t.ok(err instanceof RpcError, typeof bad)
    t.is(err.code, 'USAGE')
    t.is(err.message, 'mensagem não é texto')
  }
  const sizes = []
  const Real = globalThis.Uint8Array
  class Spy extends Real {
    constructor (...args) {
      if (typeof args[0] === 'number') sizes.push(args[0])
      super(...args)
    }
  }
  const big = '{"a":"' + 'é'.repeat(1000) + '"}'
  globalThis.Uint8Array = Spy
  try {
    await t.exception.all(() => encodeFrameText(big, 1024), /grande demais/)
  } finally {
    globalThis.Uint8Array = Real
  }
  t.alike(sizes, [], 'refused before any buffer')
})

test('decoder: one byte at a time', (t) => {
  const { decoder, messages, errors } = collect(MAX_MESSAGE)
  const f = concat(encodeFrame({ a: 1 }), encodeFrame({ b: 'olá' }))
  for (let i = 0; i < f.byteLength; i++) decoder.push(f.subarray(i, i + 1))
  t.alike(messages, [{ a: 1 }, { b: 'olá' }])
  t.is(errors.length, 0)
})

test('decoder: several frames in one chunk, split header', (t) => {
  const { decoder, messages } = collect(MAX_MESSAGE)
  const a = encodeFrame({ n: 1 })
  const b = encodeFrame({ n: 2 })
  const c = encodeFrame({ n: 3 })
  const all = concat(a, b, c)
  // a + first 2 bytes of b's header, then the rest
  decoder.push(all.subarray(0, a.byteLength + 2))
  decoder.push(all.subarray(a.byteLength + 2))
  t.alike(messages, [{ n: 1 }, { n: 2 }, { n: 3 }])
})

test('decoder: accepts any ArrayBufferView with an offset', (t) => {
  const { decoder, messages } = collect(MAX_MESSAGE)
  const f = encodeFrame({ x: true })
  const padded = new Uint8Array(f.byteLength + 8)
  padded.set(f, 5)
  decoder.push(new DataView(padded.buffer, 5, f.byteLength))
  t.alike(messages, [{ x: true }])
})

test('decoder: oversized length rejected before any allocation', (t) => {
  const sizes = []
  const Real = globalThis.Uint8Array
  class Spy extends Real {
    constructor (...args) {
      if (typeof args[0] === 'number') sizes.push(args[0])
      super(...args)
    }
  }
  const { decoder, messages, errors } = collect(1024)
  globalThis.Uint8Array = Spy
  try {
    decoder.push(header(0xffffffff))
    decoder.push(new Real(10))
  } finally {
    globalThis.Uint8Array = Real
  }
  t.is(errors.length, 1, 'onError once')
  t.is(errors[0].code, 'USAGE')
  t.is(messages.length, 0)
  t.ok(sizes.every((n) => n <= 1024), 'never allocates more than max: ' + JSON.stringify(sizes))
})

test('decoder: allocation never exceeds max for a valid frame', (t) => {
  const sizes = []
  const Real = globalThis.Uint8Array
  class Spy extends Real {
    constructor (...args) {
      if (typeof args[0] === 'number') sizes.push(args[0])
      super(...args)
    }
  }
  const frame = encodeFrame({ a: 'x'.repeat(100) })
  const { decoder, messages } = collect(200)
  globalThis.Uint8Array = Spy
  try {
    decoder.push(frame)
  } finally {
    globalThis.Uint8Array = Real
  }
  t.is(messages.length, 1)
  t.ok(sizes.every((n) => n <= 200))
})

test('decoder: length exactly max is accepted, max + 1 is not', (t) => {
  const body = new TextEncoder().encode('{"a":"' + 'x'.repeat(10) + '"}')
  const ok = collect(body.byteLength)
  ok.decoder.push(concat(header(body.byteLength), body))
  t.is(ok.messages.length, 1)
  const ko = collect(body.byteLength - 1)
  ko.decoder.push(concat(header(body.byteLength), body))
  t.is(ko.errors.length, 1)
})

test('decoder: protocol errors and failed state', (t) => {
  const cases = {
    'length 0': header(0),
    'invalid utf-8': concat(header(4), new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])),
    'invalid json': concat(header(3), new TextEncoder().encode('{a:')),
    'array top level': concat(header(2), new TextEncoder().encode('[]')),
    'null top level': concat(header(4), new TextEncoder().encode('null')),
    bom: concat(header(5), new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))
  }
  for (const [label, bytes] of Object.entries(cases)) {
    const { decoder, messages, errors } = collect(1024)
    decoder.push(bytes)
    t.is(errors.length, 1, label + ': one error')
    t.is(errors[0].code, 'USAGE')
    t.ok(decoder.failed)
    decoder.push(encodeFrame({ later: true }))
    t.is(messages.length, 0, label + ': later pushes ignored')
    t.is(errors.length, 1)
  }
  const { decoder, errors } = collect(1024)
  decoder.push('not bytes')
  t.is(errors.length, 1)
})

test('decoder: a frame after a good one, then an error, stops there', (t) => {
  const { decoder, messages, errors } = collect(1024)
  decoder.push(concat(encodeFrame({ a: 1 }), header(0), encodeFrame({ b: 2 })))
  t.alike(messages, [{ a: 1 }])
  t.is(errors.length, 1)
})

test('parseMessage', (t) => {
  t.alike(parseMessage('{"a":1}'), { ok: true, value: { a: 1 } })
  t.is(parseMessage('[]').code, 'USAGE')
  t.is(parseMessage('null').code, 'USAGE')
  t.is(parseMessage('{').code, 'USAGE')
  t.is(parseMessage('').code, 'USAGE')
  t.is(parseMessage(new Uint8Array(2)).code, 'USAGE', 'binary is not text')
  const s = '{"a":"' + 'é'.repeat(10) + '"}' // 28 bytes, 18 code units
  t.ok(parseMessage(s, 28).ok)
  t.absent(parseMessage(s, 27).ok, 'byte length, not string length')
  t.absent(parseMessage('{"a":"' + 'x'.repeat(MAX_MESSAGE) + '"}').ok)
})

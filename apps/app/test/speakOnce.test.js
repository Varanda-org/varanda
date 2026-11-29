'use strict'

// Form errors are spoken when they appear (#154): role alert alone is silent
// on VoiceOver. createSpeakOnce drops the second copy of one error shown at once.
const test = require('brittle')
const load = () => import('../src/speakOnce.js')

test('createSpeakOnce speaks an error when it appears, once for copies shown together', async (t) => {
  const { createSpeakOnce } = await load()
  const said = []
  const speak = createSpeakOnce((text) => said.push(text))
  speak('field', 'Nome inválido.')
  speak('button', 'Nome inválido.')
  t.alike(said, ['Nome inválido.'], 'the same error drawn twice is spoken once')
  speak('field', 'Nome inválido.')
  t.is(said.length, 1, 'a copy that keeps its text is not spoken again')
  speak('field', 'Certificado inválido.')
  t.alike(said, ['Nome inválido.', 'Certificado inválido.'], 'a different error is spoken at once')
})

test('createSpeakOnce speaks the same error again once every copy was cleared', async (t) => {
  const { createSpeakOnce } = await load()
  const said = []
  const speak = createSpeakOnce((text) => said.push(text))
  speak('field', 'Nome inválido.')
  speak('field', '')
  speak('field', 'Nome inválido.')
  t.is(said.length, 2, 'cleared while typing, then refused again: spoken again')
  speak('button', 'Nome inválido.')
  speak('field', '')
  speak('field', 'Nome inválido.')
  t.is(said.length, 2, 'another copy still shows it, so it is not new')
  speak('field', '')
  speak('button', '')
  speak('button', 'Nome inválido.')
  t.is(said.length, 3)
})

test('createSpeakOnce ignores empty text and a failing speaker', async (t) => {
  const { createSpeakOnce } = await load()
  const said = []
  const speak = createSpeakOnce((text) => said.push(text))
  speak('a', '')
  speak('a', undefined)
  speak('a', null)
  t.alike(said, [])
  const broken = createSpeakOnce(() => { throw new Error('no screen reader') })
  broken('a', 'Erro.')
  t.pass('a throwing speaker does not break the screen')
})

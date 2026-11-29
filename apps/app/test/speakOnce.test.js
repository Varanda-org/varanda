'use strict'

// Form errors are spoken when they appear (#154): role alert alone is silent
// on VoiceOver. createSpeakOnce drops the second copy of one error.
const test = require('brittle')
const load = () => import('../src/speakOnce.js')

test('createSpeakOnce speaks each new text, once', async (t) => {
  const { createSpeakOnce } = await load()
  const said = []
  let clock = 0
  const speak = createSpeakOnce((text) => said.push(text), () => clock)
  speak('Nome inválido.')
  speak('Nome inválido.')
  t.alike(said, ['Nome inválido.'], 'the same error drawn twice is spoken once')
  speak('Certificado inválido.')
  t.alike(said, ['Nome inválido.', 'Certificado inválido.'], 'a different error is spoken at once')
  speak('Nome inválido.')
  t.is(said.length, 3, 'going back to an earlier error speaks it again')
  clock = 5000
  speak('Nome inválido.')
  t.is(said.length, 4, 'the same error after the gap is spoken again')
})

test('createSpeakOnce ignores empty text and a failing speaker', async (t) => {
  const { createSpeakOnce } = await load()
  const said = []
  const speak = createSpeakOnce((text) => said.push(text))
  speak('')
  speak(undefined)
  speak(null)
  t.alike(said, [])
  const broken = createSpeakOnce(() => { throw new Error('no screen reader') })
  broken('Erro.')
  t.pass('a throwing speaker does not break the screen')
})

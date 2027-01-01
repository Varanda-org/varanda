// Why a screen cannot act as the member, and the text shown for each cause.
'use strict'

const test = require('brittle')
const fs = require('node:fs')
const path = require('node:path')
const load = () => import('../src/accountGate.js')

const KEY = 'a'.repeat(64)
const nodeOf = (status, extra = {}) => ({ hosted: true, passkey: { status }, ...extra })
const OPEN = nodeOf({ exists: true, unlocked: true, publicKey: KEY })
const LOCKED = nodeOf({ exists: true, unlocked: false, publicKey: KEY })
const NONE = nodeOf({ exists: false, unlocked: false, publicKey: null })
const TEXTS = { goal: 'denunciar', notHosted: 'versão web' }

test('accountBlock: each cause is told apart', async (t) => {
  const { accountBlock } = await load()
  t.is(accountBlock(OPEN), null)
  t.is(accountBlock(LOCKED), 'locked')
  t.is(accountBlock(NONE), 'no-passkey')
  t.is(accountBlock({ hosted: true, passkey: null }), 'no-passkey')
  t.is(accountBlock(nodeOf(null)), 'loading', 'the identity was not read yet')
  for (const node of [{ hosted: false, passkey: null }, { ...OPEN, hosted: false }, {}, null]) t.is(accountBlock(node), 'not-hosted')
})

test('accountBlockText: only a connection without the account names the web version', async (t) => {
  const { accountBlock, accountBlockText } = await load()
  const text = (node) => accountBlockText(accountBlock(node), TEXTS)
  t.is(text(OPEN), '')
  t.is(text(LOCKED), 'Entre com sua passkey para denunciar.')
  t.is(text(NONE), 'Crie sua passkey para denunciar.')
  t.is(text(nodeOf(null)), 'carregando…')
  t.is(text({ hosted: false, passkey: null }), 'versão web')
})

test('photoBlockText: a locked account is asked to sign in, an open one without media is not', async (t) => {
  const { photoBlockText } = await load()
  t.is(photoBlockText(LOCKED), 'Entre com sua passkey para adicionar fotos.')
  t.is(photoBlockText(NONE), 'Crie sua passkey para adicionar fotos.')
  t.is(photoBlockText(OPEN), 'Não dá para adicionar fotos nesta conexão.')
  t.is(photoBlockText({ hosted: false, passkey: null }), 'Fotos só podem ser publicadas na versão web.')
  t.is(photoBlockText({ hosted: false, passkey: null }, 'outra'), 'outra')
})

test('cardBlockText: an invalid reference has its own text on a hosted node', async (t) => {
  const { cardBlockText } = await load()
  const texts = { notHosted: 'versão web', invalid: 'inválida' }
  t.is(cardBlockText({ hosted: true, valid: true, ...texts }), null)
  t.is(cardBlockText({ hosted: true, valid: false, ...texts }), 'inválida')
  t.is(cardBlockText({ hosted: false, valid: true, ...texts }), 'versão web')
  t.is(cardBlockText({ hosted: false, valid: false, ...texts }), 'versão web')
})

test('the screens take the text from the cause', (t) => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')
  for (const [file, goal] of [['screens/Denunciar.js', 'denunciar'], ['screens/Recurso.js', 'recorrer']]) {
    const src = read(file)
    t.ok(src.includes('const block = accountBlock(node)') && src.includes('if (block !== null) {'), file + ' asks for the cause')
    t.ok(src.includes("accountBlockText(block, { goal: '" + goal + "', notHosted: NOT_HOSTED_MESSAGE })"), file)
  }
  for (const file of ['screens/Anunciar.js', 'screens/AnuncioEditar.js']) {
    const src = read(file)
    t.is(src.split('photoBlockText(').length - 1, 2, file + ': the note and the refused upload')
    t.absent(src.includes('<Soft>Fotos') || src.includes('mídia disponível só na versão web'), file + ' has no fixed cause')
  }
  for (const file of ['ui/PollCard.js', 'ui/EventCard.js']) {
    const src = read(file)
    t.ok(src.includes('cardBlockText({ hosted: node.hosted, valid, notHosted: NOT_HOSTED, invalid: INVALID })'), file)
    t.ok(src.includes('{blocked !== null ? <Text style={styles.note}>{blocked}</Text> : null}'), file + ' shows it')
  }
})

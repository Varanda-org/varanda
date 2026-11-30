'use strict'

// src/associationPin.js: which association an installation origin is pinned
// to, and whether a fetched association must be refused.
const test = require('brittle')

const load = () => import('../src/associationPin.js')
const ASSOC_A = 'ab'.repeat(32)
const ASSOC_B = 'cd'.repeat(32)
const BUILT = 'https://built.test'
const OTHER = 'https://other.test'

test('the default origin is pinned to the default association whatever the build env says', async (t) => {
  const { pinnedAssociation, DEFAULT_INSTALLATION, DEFAULT_ASSOCIATION } = await load()
  const pinned = { association: DEFAULT_ASSOCIATION }
  t.alike(pinnedAssociation(DEFAULT_INSTALLATION), pinned, 'env unset')
  t.alike(pinnedAssociation(DEFAULT_INSTALLATION, {}), pinned, 'empty env')
  t.alike(pinnedAssociation(DEFAULT_INSTALLATION, { installation: DEFAULT_INSTALLATION, association: ASSOC_A }), pinned, 'a different valid key for that origin')
  t.alike(pinnedAssociation(DEFAULT_INSTALLATION, { installation: DEFAULT_INSTALLATION, association: 'zz' }), pinned, 'a malformed key for that origin')
  t.alike(pinnedAssociation(DEFAULT_INSTALLATION, { installation: DEFAULT_INSTALLATION + '/', association: '' }), pinned, 'an empty key for that origin')
})

test('the default association is lowercase hex64', async (t) => {
  const { DEFAULT_ASSOCIATION, DEFAULT_INSTALLATION } = await load()
  t.ok(/^[0-9a-f]{64}$/.test(DEFAULT_ASSOCIATION))
  t.is(DEFAULT_INSTALLATION, 'https://bora.varanda.app')
})

test('the build pair pins its origin, matched by parsed origin', async (t) => {
  const { pinnedAssociation } = await load()
  for (const installation of [BUILT, BUILT + '/', 'https://built.test:443']) {
    t.alike(pinnedAssociation(BUILT, { installation, association: ASSOC_A }), { association: ASSOC_A }, installation)
  }
  t.alike(pinnedAssociation(BUILT, { installation: BUILT, association: ASSOC_A.toUpperCase() }), { association: ASSOC_A }, 'uppercase key lowercased')
})

test('a malformed build key for this origin fails closed', async (t) => {
  const { pinnedAssociation, BUILD_REFUSED_TEXT } = await load()
  const malformed = ['a'.repeat(63), 'a'.repeat(65), 'zz'.repeat(32), ' ' + ASSOC_A, ASSOC_A + ' ', ' ' + ASSOC_A + '\n']
  for (const association of malformed) {
    t.alike(pinnedAssociation(BUILT, { installation: BUILT, association }), { error: BUILD_REFUSED_TEXT }, JSON.stringify(association))
  }
})

test('a build key that does not name this origin leaves it unpinned', async (t) => {
  const { pinnedAssociation } = await load()
  t.is(pinnedAssociation(BUILT, { association: ASSOC_A }), null, 'missing installation')
  t.is(pinnedAssociation(BUILT, { installation: 'not a url', association: ASSOC_A }), null, 'unparsable installation')
  t.is(pinnedAssociation(BUILT, { installation: OTHER, association: ASSOC_A }), null, 'another origin')
  t.is(pinnedAssociation(BUILT, { installation: 'http://built.test', association: ASSOC_A }), null, 'another scheme')
  t.is(pinnedAssociation(BUILT, { installation: OTHER, association: 'zz' }), null, 'a malformed key for another origin')
  t.is(pinnedAssociation(BUILT, { installation: BUILT, association: '' }), null, 'empty association')
  t.is(pinnedAssociation(BUILT, { installation: BUILT }), null, 'missing association')
  t.is(pinnedAssociation(BUILT, { installation: BUILT, association: 7 }), null, 'non-string association')
  t.is(pinnedAssociation(BUILT), null, 'env unset')
  t.is(pinnedAssociation(undefined, { installation: BUILT, association: ASSOC_A }), null, 'non-string origin')
})

test('storedAssociation reads only a well-formed record of this origin', async (t) => {
  const { storedAssociation } = await load()
  const record = { v: 1, origin: BUILT, association: ASSOC_A }
  t.is(storedAssociation(record, { origin: BUILT }), ASSOC_A)
  t.is(storedAssociation({ ...record, invalid: true }, { origin: BUILT }), ASSOC_A, 'the invalid flag is ignored')
  t.is(storedAssociation(record, { origin: OTHER }), null, 'another origin')
  t.is(storedAssociation(record), null, 'no origin given')
  t.is(storedAssociation({ ...record, v: 2 }, { origin: BUILT }), null, 'wrong v')
  t.is(storedAssociation({ ...record, association: 'zz'.repeat(32) }, { origin: BUILT }), null, 'non hex')
  t.is(storedAssociation({ ...record, association: ASSOC_A.toUpperCase() }, { origin: BUILT }), null, 'uppercase')
  t.is(storedAssociation({ ...record, association: 7 }, { origin: BUILT }), null, 'non-string association')
  for (const value of [null, undefined, 'x', 7, [record]]) {
    t.is(storedAssociation(value, { origin: BUILT }), null, 'non-object ' + JSON.stringify(value))
  }
})

test('refusalOf accepts what agrees and refuses what does not', async (t) => {
  const { refusalOf, PIN_REFUSED_TEXT, STORED_REFUSED_TEXT, BUILD_REFUSED_TEXT } = await load()
  t.is(refusalOf(ASSOC_A, { pin: { association: ASSOC_A } }), null, 'pin match')
  t.is(refusalOf(ASSOC_A, { stored: ASSOC_A }), null, 'stored match')
  t.is(refusalOf(ASSOC_A), null, 'nothing to compare')
  t.is(refusalOf(ASSOC_A, {}), null, 'nothing to compare, empty options')
  t.alike(refusalOf(ASSOC_B, { pin: { association: ASSOC_A } }), { reason: 'pin', error: PIN_REFUSED_TEXT })
  t.alike(refusalOf(ASSOC_B, { stored: ASSOC_A }), { reason: 'stored', error: STORED_REFUSED_TEXT })
  t.alike(refusalOf(ASSOC_A, { pin: { error: BUILD_REFUSED_TEXT } }), { reason: 'build', error: BUILD_REFUSED_TEXT })
  t.alike(refusalOf(ASSOC_A, { pin: { error: BUILD_REFUSED_TEXT }, stored: ASSOC_A }), { reason: 'build', error: BUILD_REFUSED_TEXT }, 'a build error refuses even a stored match')
  t.is(refusalOf(ASSOC_A, { pin: { association: ASSOC_A }, stored: ASSOC_B }), null, 'the pin beats a different stored key')
  t.alike(refusalOf(ASSOC_B, { pin: { association: ASSOC_A }, stored: ASSOC_B }), { reason: 'pin', error: PIN_REFUSED_TEXT }, 'a stored match does not beat the pin')
})

test('usableStored needs an unflagged record of this origin that the pin accepts', async (t) => {
  const { usableStored, BUILD_REFUSED_TEXT } = await load()
  const record = { v: 1, origin: BUILT, association: ASSOC_A }
  t.is(usableStored(record, { origin: BUILT }), true, 'no pin')
  t.is(usableStored(record, { origin: BUILT, pin: null }), true, 'null pin')
  t.is(usableStored(record, { origin: BUILT, pin: { association: ASSOC_A } }), true, 'matching pin')
  t.is(usableStored({ ...record, invalid: true }, { origin: BUILT }), false, 'flagged invalid')
  t.is(usableStored({ ...record, invalid: false }, { origin: BUILT }), true, 'flag explicitly false')
  t.is(usableStored(record, { origin: OTHER }), false, 'another origin')
  t.is(usableStored(record, { origin: BUILT, pin: { association: ASSOC_B } }), false, 'disagrees with the pin')
  t.is(usableStored(record, { origin: BUILT, pin: { error: BUILD_REFUSED_TEXT } }), false, 'the pin is an error')
  t.is(usableStored(null, { origin: BUILT }), false, 'no record')
  t.is(usableStored({ ...record, association: 'zz' }, { origin: BUILT }), false, 'malformed record')
})

test('the shown strings avoid technical words and the em dash', async (t) => {
  const mod = await load()
  const strings = [mod.PIN_REFUSED_TEXT, mod.STORED_REFUSED_TEXT, mod.BUILD_REFUSED_TEXT, mod.KEPT_TEXT]
  const banned = new Set(['semeador', 'nó', 'chave', 'certificado', 'bootstrap', 'dht', 'hypercore', 'índice'])
  for (const s of strings) {
    t.ok(typeof s === 'string' && s.length > 0, 'a text: ' + s)
    t.absent(s.includes('\u2014'), 'no em dash: ' + s)
    const words = s.toLowerCase().split(/[^\p{L}]+/u)
    t.absent(words.some((w) => banned.has(w)), 'no technical word: ' + s)
  }
  t.is(new Set(strings).size, strings.length, 'four distinct texts')
})

test('the module has no import statement', async (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/associationPin.js'), 'utf8')
  t.absent(/^\s*import\b/m.test(src), 'no import')
  t.absent(src.includes('\u2014'), 'no em dash in the source')
})

test('allowedMedia keeps the default installation on a varanda.app host and leaves others alone', async (t) => {
  const { allowedMedia, DEFAULT_INSTALLATION } = await load()
  for (const media of ['https://media.varanda.app', 'https://a.b.varanda.app', 'https://x-1.varanda.app']) {
    t.is(allowedMedia(DEFAULT_INSTALLATION, media), media, media)
  }
  const refused = [
    'https://cdn.example.org',
    'https://varanda.app',
    'https://evilvaranda.app',
    'https://media.varanda.app.evil.example',
    'https://media.varanda.app:8443',
    'https://media.varanda.app/',
    'https://media.varanda.app/x',
    'https://user@media.varanda.app',
    'http://media.varanda.app',
    'https://MEDIA.varanda.app',
    ' https://media.varanda.app'
  ]
  for (const media of refused) t.is(allowedMedia(DEFAULT_INSTALLATION, media), null, media)
  for (const media of [null, undefined, 1, {}]) t.is(allowedMedia(DEFAULT_INSTALLATION, media), null, String(media))
  t.is(allowedMedia(OTHER, 'https://cdn.example.org'), 'https://cdn.example.org', 'another installation keeps its media')
  t.is(allowedMedia(OTHER, null), null)
  for (const origin of [DEFAULT_INSTALLATION + '.', DEFAULT_INSTALLATION + '..']) {
    t.is(allowedMedia(origin, 'https://cdn.example.org'), null, 'trailing dots: ' + origin)
    t.is(allowedMedia(origin, 'https://media.varanda.app'), 'https://media.varanda.app', 'trailing dots: ' + origin)
  }
  t.is(allowedMedia('https://xbora.varanda.app', 'https://cdn.example.org'), 'https://cdn.example.org', 'another host is not the default')
})

test('a trailing-dot spelling of the default origin keeps the default pin', async (t) => {
  const { pinnedAssociation, DEFAULT_INSTALLATION, DEFAULT_ASSOCIATION } = await load()
  for (const origin of [DEFAULT_INSTALLATION + '.', DEFAULT_INSTALLATION + '..']) {
    t.alike(pinnedAssociation(origin, { installation: origin, association: ASSOC_A }), { association: DEFAULT_ASSOCIATION }, origin)
  }
  t.is(pinnedAssociation('https://bora.varanda.app.example'), null, 'a longer host is not the default')
})

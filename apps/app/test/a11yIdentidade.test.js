'use strict'

// Screen reader semantics of Identidade (#154), pinned on the sources like
// the other screen tests.
const test = require('brittle')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const read = (name) => readFileSync(join(__dirname, '../src', name), 'utf8')

test('Identidade: the certificate field is named by its visible label, not by its placeholder', (t) => {
  const src = read('screens/Identidade.js')
  t.ok(src.split('<Field label=').length - 1 >= 5, 'name and certificate fields all carry a label')
  t.absent(/<\/Label>\n\s*<Field value=\{certText\}/.test(src), 'no bare Label above the certificate Field')
  t.is(src.split('<Field label={plain ? PLAIN_CERT_LABEL').length - 1, 1, 'setup step')
  t.is(src.split('<Field label={PLAIN_CERT_LABEL}').length - 1, 1, 'plain screen')
  t.is(src.split("<Field label='certificado de membro (JSON emitido pela associação)'").length - 1, 1, 'technical card')
})

test('Identidade: the public key toggle announces whether the key is shown', (t) => {
  const src = read('screens/Identidade.js')
  t.ok(src.includes('secondary expanded={showKey} onPress={() => setShowKey((v) => !v)}'), 'expanded follows showKey')
  t.ok(read('ui/index.js').includes('aria-expanded={expanded}'), 'web reads it')
})

test('Announcer: a live region that stays mounted, takes no room and is spoken on iOS', (t) => {
  const src = read('ui/Announcer.js')
  t.ok(src.includes("accessibilityLiveRegion='polite' aria-live='polite'>{text}</Text>"), 'always rendered, even with no text')
  t.ok(src.includes("position: 'absolute'") && src.includes("color: 'transparent'"), 'out of the layout, not opacity 0')
  t.absent(/hidden: \{[^}]*opacity/.test(src), 'Android drops an invisible view')
  t.ok(src.includes("Platform.OS !== 'ios'") && src.includes('announceForAccessibility(text)'), 'iOS has no live region and is told')
})

test('Identidade: the link note, the saved certificate and the registration note are announced', (t) => {
  const src = read('screens/Identidade.js')
  t.is(src.split('<Announcer text={note} />').length - 1, 2, 'both the setup step and the card')
  t.ok(src.includes('<Announcer text={done || regNote} />'), 'certificate saved and registration note')
})

test('ErrorText: a form error is spoken when it appears, once per copy, and only where asked', (t) => {
  const ui = read('ui/index.js')
  t.ok(ui.includes("import { createSpeakOnce } from '../speakOnce'"))
  t.ok(ui.includes('const speakError = createSpeakOnce((text) => AccessibilityInfo.announceForAccessibility(text))'), 'role alert alone is silent on VoiceOver')
  t.ok(ui.includes('speakError(holder, spoken)') && ui.includes("return () => speakError(holder, '')"), 'spoken when the text changes, released when it goes')
  t.ok(ui.includes('export function ErrorText ({ children, nativeID, announce, quiet })'))
  t.ok(ui.includes("const spoken = announce && !quiet && typeof children === 'string' ? children : ''"), 'a hidden tab or a list row that mounts again stays silent')
  t.ok(ui.includes("accessibilityRole={quiet ? undefined : 'alert'} nativeID={nativeID}>"), 'still an alert, which a browser reads by itself, unless it follows each keystroke')
  t.absent(/announceForAccessibility[^\n]*Platform\.OS/.test(ui), 'decided by what the platform does, not by its name')
})

test('Field: its error is tied to the input, as hint on iOS and Android and aria-describedby on the web', (t) => {
  const ui = read('ui/index.js')
  t.ok(ui.includes('const errorId = useId()'), 'one id per field')
  t.ok(ui.includes('accessibilityHint={errorText || undefined}'), 'VoiceOver and TalkBack read it with the field')
  t.ok(ui.includes('aria-describedby={errorText ? errorId : undefined}') && ui.includes('aria-invalid={errorText ? true : undefined}'), 'a browser reads it with the field')
  t.ok(ui.includes('{errorText ? <ErrorText nativeID={errorId} announce quiet={!!quietError}>{errorText}</ErrorText> : null}'), 'drawn under the field with the id it is described by, and spoken')
  t.ok(read('ui/NewTopicSheet.js').includes("caracteres do limite.' : ''} quietError />"), 'a character count is not spoken on every keystroke')
  t.ok(read('screens/NovaPagina.js').includes("NAME_RULE : ''} quietError />"), 'nor a rule shown while the @nome is typed')
  const field = ui.slice(ui.indexOf('export function Field ('), ui.indexOf('{errorText ? <ErrorText'))
  t.ok(field.indexOf('aria-describedby=') < field.indexOf('{...inputProps}'), 'a screen can still override it')
})

test('Identidade: certificate and @nome errors belong to their fields', (t) => {
  const src = read('screens/Identidade.js')
  t.is(src.split('error={certError || add.error}').length - 1, 3, 'the three certificate fields of the card')
  t.ok(src.includes("mono placeholder='{\"...\": \"...\"}' error={error} />"), 'setup step')
  t.is(src.split('mono error={nameError} />').length - 1, 3, 'rename and both link forms')
  t.absent(src.includes('<ErrorText>{certError || add.error}</ErrorText>'), 'not drawn a second time apart from the field')
  t.ok(src.includes("const [nameError, setNameError] = useState('')"))
  t.ok(src.includes('<ErrorText announce>{acctError || error}</ErrorText>') && src.includes('<ErrorText announce>{pkError}</ErrorText>'), 'the result of a link, a rename or a passkey is spoken')
  t.ok(src.includes('<ErrorText>{loadError}</ErrorText>'), 'a load error at opening is not')
})

test('other screens hand field errors to Field instead of a loose ErrorText', (t) => {
  for (const [name, pins] of [
    ['screens/Anunciar.js', ['<ErrorText announce>{error}</ErrorText>', "error={errorOf('title')}", "error={errorOf('price')}", "error={errorOf('city')}"]],
    ['screens/AnuncioEditar.js', ['<ErrorText announce>{error}</ErrorText>', "error={errorOf('title')}", "error={errorOf('price')}", "error={errorOf('city')}"]],
    ['screens/ComunidadeInfo.js', ['error={nameRefused}', 'error={aboutRefused}']],
    ['screens/GrupoAjustes.js', ['error={nameRefused}', 'error={aboutRefused}']],
    ['screens/NovaPagina.js', ["error={handle.trim() !== '' && username === null ? NAME_RULE : ''}"]],
    ['screens/Comunidades.js', ["error={[tooLong ? 'O nome pode ter até ' + NAME_MAX + ' caracteres.' : '', refused].filter((m) => m !== '').join(' ')}"]],
    ['ui/NewTopicSheet.js', ["error={left < 0 ? 'Passou ' + (-left) + ' caracteres do limite.' : ''}"]]
  ]) {
    const src = read(name)
    for (const pin of pins) t.ok(src.includes(pin), name + ': ' + pin)
  }
})

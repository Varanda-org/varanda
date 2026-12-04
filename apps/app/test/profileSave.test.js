'use strict'

// What one Salvar in Perfil sends (src/profileSave.js): the avatar key only
// for a real change, one upload for a new photo, the plain first profile
// before an upload, and the uncertain re-read check.
const test = require('brittle')
const fs = require('fs')
const path = require('path')

const load = () => import('../src/profileSave.js')

test('Perfil stacks version deletion above cancellation', (t) => {
  const src = fs.readFileSync(path.join(__dirname, '../src/screens/Perfil.js'), 'utf8')
  t.ok(/<ConfirmStack\s+confirm=\{<Btn label='Apagar versão' danger onPress=\{\(\) => remove\(v\)\} pending=\{action.pending\} \/>\}\s+cancel=\{<Btn label='Cancelar' secondary onPress=\{\(\) => \{ action.clearError\(\); setConfirm\(null\) \}\} disabled=\{action.pending\} \/>\}/.test(src), 'the original deletion and cancel actions use ConfirmStack')
})

test('Perfil: Salvar waits for the photo editor, flush versions header, capitalised labels', (t) => {
  const src = fs.readFileSync(path.join(__dirname, '../src/screens/Perfil.js'), 'utf8')
  const embedded = src.slice(src.indexOf('if (embedded) {'), src.indexOf('if (page) {'))
  const gate = embedded.indexOf('{editor === null')
  t.ok(gate > 0 && embedded.indexOf("<Pill label='Salvar'") > gate, 'Salvar only with the editor closed')
  t.is(src.split('<SectionHeader flush>Versões do perfil</SectionHeader>').length - 1, 2, 'the header lines up with the page')
  t.ok(src.includes('{i > 0 ? <Divider /> : null}'), 'no double rule under the header')
  t.ok(src.includes("label={'Nome ('") && src.includes("label={'Bio ('"))
})

test('profile page sits on the shared step frame', (t) => {
  const src = fs.readFileSync(path.join(__dirname, '../src/screens/Perfil.js'), 'utf8')
  const pageStart = src.indexOf('if (page) {')
  const page = src.slice(pageStart, src.indexOf('return (\n    <Sheet', pageStart))
  const embedded = src.slice(src.indexOf('if (embedded) {'), pageStart)
  t.ok(page.includes("label='Continuar' block large"), 'the primary action fills the step')
  t.ok(page.includes("StepLink label='Pular por enquanto'"), 'skip uses the shared link')
  t.ok(page.includes('hero={editor === null ? photo : null}'), 'the photo is the hero outside the editor')
  t.ok(/editor === null\s*\?\s*\(\s*<>\s*<Btn label='Continuar'/.test(page), 'step actions hide while the photo editor is open')
  t.ok(embedded.includes("<Pill label='Salvar' filled"), 'the embedded form keeps its save pill')
})

const desc = (fill) => ({
  core: fill.repeat(64),
  mime: 'image/webp',
  start: 0,
  blocks: 1,
  bytes: 1000,
  sha256: fill.repeat(64),
  width: 512,
  height: 512
})
const A = desc('a')
const B = desc('b')
const encoded = { bytes: new Uint8Array([1]), mime: 'image/webp', width: 512, height: 512 }

test('planSave: no photo change sends no avatar key', async (t) => {
  const { planSave } = await load()
  for (const avatar of [null, A]) {
    const plan = planSave({ name: 'Ana', bio: '', draft: undefined, current: { name: 'Ana', avatar } })
    t.alike(plan, { firstPlain: false, needsUpload: false, params: { name: 'Ana', bio: '' } })
    t.absent(Object.hasOwn(plan.params, 'avatar'))
  }
})

test('planSave: removal sends null only when a photo exists', async (t) => {
  const { planSave } = await load()
  const withPhoto = planSave({ name: 'Ana', bio: 'oi', draft: null, current: { name: 'Ana', avatar: A } })
  t.alike(withPhoto.params, { name: 'Ana', bio: 'oi', avatar: null })
  t.is(withPhoto.needsUpload, false)
  const without = planSave({ name: 'Ana', bio: 'oi', draft: null, current: { name: 'Ana', avatar: null } })
  t.absent(Object.hasOwn(without.params, 'avatar'))
  const unknown = planSave({ name: 'Ana', bio: 'oi', draft: null, current: null })
  t.absent(Object.hasOwn(unknown.params, 'avatar'))
})

test('planSave: a new photo needs one upload, a kept descriptor none', async (t) => {
  const { planSave } = await load()
  const fresh = planSave({ name: 'Ana', bio: '', draft: { encoded, previewUrl: 'blob:x', descriptor: null }, current: { name: 'Ana', avatar: A } })
  t.is(fresh.needsUpload, true)
  t.is(fresh.firstPlain, false)
  t.absent(Object.hasOwn(fresh.params, 'avatar'))

  const uploaded = planSave({ name: 'Ana', bio: '', draft: { encoded, previewUrl: 'blob:x', descriptor: B }, current: { name: 'Ana', avatar: A } })
  t.is(uploaded.needsUpload, false)
  t.alike(uploaded.params, { name: 'Ana', bio: '', avatar: B })

  const same = planSave({ name: 'Ana', bio: '', draft: { encoded, previewUrl: 'blob:x', descriptor: { ...A } }, current: { name: 'Ana', avatar: A } })
  t.is(same.needsUpload, false)
  t.absent(Object.hasOwn(same.params, 'avatar'))
})

test('planSave: a first profile with a photo to upload goes plain first', async (t) => {
  const { planSave } = await load()
  const draft = { encoded, previewUrl: 'blob:x', descriptor: null }
  for (const current of [null, undefined, { avatar: null }, { name: '', avatar: null }]) {
    const plan = planSave({ name: 'Ana', bio: '', draft, current })
    t.is(plan.firstPlain, true)
    t.is(plan.needsUpload, true)
    t.alike(plan.params, { name: 'Ana', bio: '' })
  }
  // After the upload the same first save sends the photo in one profile.set.
  const after = planSave({ name: 'Ana', bio: '', draft: { ...draft, descriptor: A }, current: null })
  t.alike(after, { firstPlain: false, needsUpload: false, params: { name: 'Ana', bio: '', avatar: A } })
  // No photo, or an existing profile: never a plain step.
  t.is(planSave({ name: 'Ana', bio: '', draft: undefined, current: null }).firstPlain, false)
  t.is(planSave({ name: 'Ana', bio: '', draft, current: { name: 'Ana', avatar: null } }).firstPlain, false)
})

test('confirmSaved: name and bio', async (t) => {
  const { confirmSaved } = await load()
  const sent = { name: 'Ana', bio: '' }
  t.ok(confirmSaved(sent, { name: 'Ana' }))
  t.ok(confirmSaved(sent, { name: 'Ana', bio: '', avatar: A }))
  t.absent(confirmSaved(sent, { name: 'Bia', bio: '' }))
  t.absent(confirmSaved({ name: 'Ana', bio: 'oi' }, { name: 'Ana', bio: '' }))
  t.absent(confirmSaved(sent, null))
  t.absent(confirmSaved(sent, 'Ana'))
})

test('confirmSaved: photo set and removed', async (t) => {
  const { confirmSaved } = await load()
  const set = { name: 'Ana', bio: '', avatar: A }
  t.ok(confirmSaved(set, { name: 'Ana', bio: '', avatar: { ...A } }))
  t.absent(confirmSaved(set, { name: 'Ana', bio: '', avatar: B }))
  t.absent(confirmSaved(set, { name: 'Ana', bio: '', avatar: null }))
  t.absent(confirmSaved(set, { name: 'Ana', bio: '' }))

  const removed = { name: 'Ana', bio: '', avatar: null }
  t.ok(confirmSaved(removed, { name: 'Ana', bio: '', avatar: null }))
  t.ok(confirmSaved(removed, { name: 'Ana', bio: '' }))
  t.absent(confirmSaved(removed, { name: 'Ana', bio: '', avatar: A }))
})

test('planSave: a replaced photo uploads once and only then sends the new key', async (t) => {
  const { planSave } = await load()
  // A native draft keeps a file:// preview; the rules do not depend on it.
  const previewUrl = 'file:///cache/varanda-media/' + 'c'.repeat(32) + '.jpg'
  const current = { name: 'Ana', avatar: A }
  const before = planSave({ name: 'Ana', bio: 'oi', draft: { encoded, previewUrl, descriptor: null }, current })
  t.alike(before, { firstPlain: false, needsUpload: true, params: { name: 'Ana', bio: 'oi' } })
  const after = planSave({ name: 'Ana', bio: 'oi', draft: { encoded, previewUrl, descriptor: B }, current })
  t.alike(after, { firstPlain: false, needsUpload: false, params: { name: 'Ana', bio: 'oi', avatar: B } })
  // Name and bio edited with the photo kept: no avatar key, no upload.
  const kept = planSave({ name: 'Bia', bio: 'x', draft: undefined, current })
  t.alike(kept, { firstPlain: false, needsUpload: false, params: { name: 'Bia', bio: 'x' } })
})

test('the photo editor owns the sheet header while it is open', (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'screens', 'Perfil.js'), 'utf8')
  t.ok(src.includes("right={editor !== null ? null : <Pill label='Salvar'"), 'no header Salvar while editing the photo')
  t.ok(src.includes("accessibilityLabel='voltar ao perfil' onPress={closeEditor}"), 'the header back closes only the editor, never the draft')
})

test('Android: the profile form pads only while the keyboard is open, and back closes only the photo editor', (t) => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'screens', 'Perfil.js'), 'utf8')
  const lift = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'ui', 'KeyboardLift.js'), 'utf8')
  t.ok(src.includes('<KeyboardLift measured=') && lift.includes('keyboardVerticalOffset={top} enabled={avoidKeyboard}') && lift.includes('useKeyboardAvoidEnabled()'), 'no blank band after the keyboard closes')
  t.ok(src.includes('onBack={editor !== null ? closeEditor : undefined}'), 'back in the editor keeps the sheet and its draft')
})

test('startFields: a kept draft wins over the saved profile, which only fills a fresh open', async (t) => {
  const { startFields } = await load()
  const current = { name: 'Ana', bio: 'oi' }
  t.alike(startFields(null, current), { name: 'Ana', bio: 'oi' })
  t.alike(startFields(null, undefined), { name: '', bio: '' })
  t.alike(startFields({ name: 'Ana Maria', bio: '' }, current), { name: 'Ana Maria', bio: '' }, 'an emptied bio is a draft too')
  t.alike(startFields({ name: 'Ana Maria' }, { name: 'Ana', bio: 'bio nova' }), { name: 'Ana Maria', bio: 'bio nova' }, 'a field never edited follows the saved profile, not the bio of the moment the name was typed')
  t.alike(startFields({ bio: 'x' }, { name: 'Ana Souza', bio: 'oi' }), { name: 'Ana Souza', bio: 'x' }, 'a name saved elsewhere since is not overwritten by a stale copy')
})

test('draftFor: a draft typed under another identity is ignored', async (t) => {
  const { draftFor, startFields } = await load()
  const kept = { key: 'a', name: 'Ana Maria' }
  t.alike(draftFor(kept, 'a'), kept)
  t.is(draftFor(kept, 'b'), null, 'another identity never sees it')
  t.is(draftFor(null, 'a'), null)
  const loose = { key: undefined, name: 'x' }
  t.is(draftFor(loose, undefined), loose, 'a Perfil with no ownKey (onboarding) still keeps its draft')
  t.is(draftFor(loose, 'a'), null)
  t.alike(startFields(draftFor(kept, 'b'), { name: 'Bia', bio: '' }), { name: 'Bia', bio: '' })
})

test('Perfil keeps the typed name and bio when the sheet closes and clears them only on a saved profile', (t) => {
  const src = fs.readFileSync(path.join(__dirname, '../src/screens/Perfil.js'), 'utf8')
  t.absent(/setName\(c\.name/.test(src), 'open no longer resets from current unconditionally')
  t.ok(src.includes('onChangeText={editName}') && src.includes('onChangeText={editBio}'), 'edits are recorded')
  t.ok(src.includes('{ ...draftFor(textDraftRef.current, ownKey), key: ownKey, name: value }') && src.includes('{ ...draftFor(textDraftRef.current, ownKey), key: ownKey, bio: value }'), 'the draft keeps only the edited fields, under its identity')
  t.ok(src.includes('startFields(draftFor(textDraftRef.current, ownKey), currentRef.current)'), 'open ignores a draft of another identity')
  const finish = src.slice(src.indexOf('const finish = (sent) =>'), src.indexOf('const save = async'))
  t.ok(finish.includes('textDraftRef.current = null'), 'a successful save clears the draft')
  const close = src.slice(src.indexOf('if (!shown) {'), src.indexOf('const start = startFields'))
  t.ok(close.includes('textDraftRef.current = null'), 'a plain profile reported on close was saved, so the draft is cleared')
})

test('photoGoneNote: each failed condition is empty, and the help has no em dash', async (t) => {
  const { photoGoneNote, PHOTO_GONE } = await load()
  const { HELP } = await import('../src/help.js')
  const ok = { missing: true, hasUpload: true, draft: undefined, known: { core: 'a' } }
  t.is(PHOTO_GONE, 'Sua foto não está mais disponível.')
  t.is(photoGoneNote(ok), PHOTO_GONE)
  t.is(photoGoneNote({ ...ok, missing: false }), '')
  t.is(photoGoneNote({ ...ok, hasUpload: false }), '')
  t.is(photoGoneNote({ ...ok, missing: 1 }), '', 'missing must be exactly true')
  t.is(photoGoneNote({ ...ok, hasUpload: 1 }), '', 'hasUpload must be exactly true')
  t.is(photoGoneNote({ ...ok, draft: null }), '', 'a pending removal is not the saved photo')
  t.is(photoGoneNote({ ...ok, draft: { encoded: 'x' } }), '', 'a new draft is not the saved photo')
  t.is(photoGoneNote({ ...ok, known: null }), '')
  t.is(photoGoneNote(null), '')
  t.is(photoGoneNote(undefined), '')
  const foto = HELP.perfilFoto
  t.is(foto.title, 'A foto do perfil')
  t.is(foto.paragraphs.length, 2)
  t.is(foto.paragraphs[0], 'A foto do perfil é pública. Ela é recortada em quadrado e enviada sem dados de localização. Tirar a foto deixa de mostrá-la no app, mas a cópia enviada continua na rede.')
  t.is(foto.paragraphs[1], 'Se aparecer o aviso de que a foto não está mais disponível, a rede deixou de guardar a cópia enviada, e ela não volta sozinha. Isso pode acontecer depois de usar muitos aparelhos ou navegadores com a mesma conta. Toque em Trocar foto para enviar a foto de novo.')
  t.ok(foto.paragraphs[1].includes('Trocar foto'))
  for (const text of [PHOTO_GONE, foto.paragraphs[0], foto.paragraphs[1]]) {
    t.is(text.includes('\u2014'), false)
  }
})

test('Perfil shows the photo-gone notice under the photo pills, from the shared sentence', (t) => {
  const src = fs.readFileSync(path.join(__dirname, '../src/screens/Perfil.js'), 'utf8')
  t.ok(src.includes('useAvatarMissing(ownKey, knownAvatar)'), 'reads missingAvatars for the own saved photo')
  t.ok(src.includes('<Notice>{photoGoneNote({ missing, hasUpload, draft, known: knownAvatar })}</Notice>'), 'renders the note inside Notice')
  const photo = src.slice(src.indexOf('<View ref={chooseRef}>'), src.indexOf('<ErrorText>{photoError}</ErrorText>'))
  const notice = photo.indexOf('<Notice>')
  t.ok(notice > photo.indexOf('</PhotoRow>'), 'after the pill row')
  t.ok(notice < photo.indexOf('<HelpNote doc={HELP.perfilFoto}>'), 'before the help line')
  t.is(src.includes('não está mais disponível'), false, 'the sentence lives only in profileSave.js')
})

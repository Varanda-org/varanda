// What one Salvar in Perfil sends. The photo draft is undefined (unchanged),
// null (remove) or { encoded, previewUrl, descriptor } where descriptor is
// null until the encoded bytes are uploaded. An unchanged photo sends no
// avatar key, so a name-only save never erases a known photo. Pure: no React.

import { sameAvatar } from './media/avatar.js'

// -> { firstPlain, needsUpload, params }. firstPlain: the own diary has no
// profile yet and the photo still needs uploading; the first upload appends
// a media-core declaration to the diary, which would push the first profile
// out of the head that Espiadinha and follow notices read, so a plain
// profile.set { name, bio } goes first.
export function planSave ({ name, bio, draft, current }) {
  const known = current && current.avatar ? current.avatar : null
  const params = { name, bio }
  const needsUpload = !!draft && typeof draft === 'object' && !draft.descriptor
  if (draft === null) {
    if (known !== null) params.avatar = null
  } else if (draft && typeof draft === 'object' && draft.descriptor && !sameAvatar(draft.descriptor, known)) {
    params.avatar = draft.descriptor
  }
  const firstPlain = needsUpload && !(current && current.name)
  return { firstPlain, needsUpload, params }
}

// The text a Perfil form starts from when it opens: the fields the person
// edited and left (closing the sheet never discards them, only a successful
// save does), the saved profile for every field not edited. The draft holds
// only edited fields, so a field never typed in follows the saved profile
// (another Perfil instance may have saved it since).
export function startFields (kept, current) {
  const c = current || {}
  const k = kept && typeof kept === 'object' ? kept : {}
  return { name: typeof k.name === 'string' ? k.name : c.name || '', bio: typeof k.bio === 'string' ? k.bio : c.bio || '' }
}

// The kept draft only when it was typed under this identity: a Perfil that
// outlives an identity change must not show the other person's text.
export function draftFor (kept, key) {
  return kept && typeof kept === 'object' && kept.key === key ? kept : null
}

// Whether the own profile read back (profile.read) shows `sent` as saved.
export function confirmSaved (sent, mine) {
  if (!mine || typeof mine !== 'object' || !sent) return false
  if (mine.name !== sent.name || (mine.bio || '') !== sent.bio) return false
  if (Object.hasOwn(sent, 'avatar')) return sameAvatar(mine.avatar == null ? null : mine.avatar, sent.avatar)
  return true
}

export const PHOTO_GONE = 'Sua foto não está mais disponível.'

// Only the saved photo still on screen: a new draft or a pending removal
// is a different picture, and a profile we have not read yet has nothing
// to call gone.
export function photoGoneNote (input) {
  if (!input || typeof input !== 'object') return ''
  const { missing, hasUpload, draft, known } = input
  if (missing === true && hasUpload === true && draft === undefined && known) return PHOTO_GONE
  return ''
}

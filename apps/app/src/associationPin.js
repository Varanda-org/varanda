/* global URL */
// Which association an installation origin is pinned to, and whether a
// fetched association must be refused. Pure: no imports, so Node tests load
// it directly. Whoever controls the installation's /varanda.json must not be
// able to swap the association under an app that already trusts another one.

// Builds without an installation still connect to the host used by the app's
// associated domains and App Links.
export const DEFAULT_INSTALLATION = 'https://bora.varanda.app'
export const DEFAULT_ASSOCIATION = '7a4e241c474e6f9d3b45d010e55af5d02af8c62ed4550d4534494dda1ae73a8d'

export const PIN_REFUSED_TEXT = 'Esta instalação respondeu com uma configuração que este app não reconhece. Por segurança, o app não a usou.'
export const STORED_REFUSED_TEXT = 'Esta instalação passou a responder com outra configuração. Por segurança, o app não a usou.'
export const BUILD_REFUSED_TEXT = 'Este app foi gerado com uma configuração inválida para esta instalação.'
export const KEPT_TEXT = 'A instalação respondeu com outra configuração. O app continua com a que já conhecia.'

const HEX64 = /^[0-9a-fA-F]{64}$/
const LOWER_HEX64 = /^[0-9a-f]{64}$/
// No port, path or userinfo: the class has no ':', '/' or '@'.
const DEFAULT_MEDIA = /^https:\/\/[a-z0-9.-]+\.varanda\.app$/

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// origin: a canonical installation origin. installation, association: the raw
// build env pair, possibly undefined.
// -> null (unpinned), { association } or { error } (a build that named this
// origin with a malformed key: refuse everything rather than trust the first
// answer).
export function pinnedAssociation (origin, { installation, association } = {}) {
  // A build env cannot loosen or move the default installation's pin.
  if (isDefaultInstallation(origin)) return { association: DEFAULT_ASSOCIATION }
  if (typeof origin !== 'string') return null
  if (typeof association !== 'string' || association === '') return null
  if (!sameOrigin(installation, origin)) return null
  if (!HEX64.test(association)) return { error: BUILD_REFUSED_TEXT }
  return { association: association.toLowerCase() }
}

// The URL parser keeps trailing dots in a host ('bora.varanda.app.' names the
// same DNS host), so such a spelling must not escape the default pin.
function isDefaultInstallation (origin) {
  if (typeof origin !== 'string') return false
  let end = origin.length
  while (end > 0 && origin[end - 1] === '.') end--
  return origin.slice(0, end) === DEFAULT_INSTALLATION
}

// Parsed, not compared as text: setInstallation stores the canonical origin
// of spellings such as a trailing slash or an explicit :443.
function sameOrigin (installation, origin) {
  if (typeof installation !== 'string') return false
  try {
    return new URL(installation).origin === origin
  } catch {
    return false
  }
}

// The media origin of an accepted answer, or null (media stays on the
// installation). The default installation's /varanda.json alone must not send
// members' media requests, which carry their address and what they view, to
// a host outside varanda.app: a CDN elsewhere needs a new build. Other
// installations keep any media origin installation.js accepts.
export function allowedMedia (origin, media) {
  if (typeof media !== 'string') return null
  if (!isDefaultInstallation(origin)) return media
  return DEFAULT_MEDIA.test(media) ? media : null
}

// The association a remembered record holds for this origin, or null. The
// invalid flag does not matter here: a flagged record still blocks a
// different key.
export function storedAssociation (record, { origin } = {}) {
  if (!isPlainObject(record) || record.v !== 1) return null
  if (typeof origin !== 'string' || record.origin !== origin) return null
  if (typeof record.association !== 'string' || !LOWER_HEX64.test(record.association)) return null
  return record.association
}

// -> null (accept) or { reason: 'build' | 'pin' | 'stored', error }. A pin
// outranks a stored association that disagrees with it: only a new build can
// create that state, and an accepted pinned answer replaces the record.
export function refusalOf (association, { pin = null, stored = null } = {}) {
  if (pin && pin.error) return { reason: 'build', error: BUILD_REFUSED_TEXT }
  if (pin && pin.association) {
    if (association !== pin.association) return { reason: 'pin', error: PIN_REFUSED_TEXT }
    return null
  }
  if (stored !== null && association !== stored) return { reason: 'stored', error: STORED_REFUSED_TEXT }
  return null
}

// Whether a remembered record may serve as the offline fallback, the fast
// start and the cold-start preview.
export function usableStored (record, { origin, pin = null } = {}) {
  if (!isPlainObject(record) || record.invalid === true) return false
  const association = storedAssociation(record, { origin })
  if (association === null) return false
  return refusalOf(association, { pin }) === null
}

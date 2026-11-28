// Ajustes da página: what the owner and the administrators of one page can
// change. Everyone on the roster edits the name, the bio and the photo
// (profile statement, or the raw avatar upload when a new photo is chosen:
// the photo is a draft until Salvar, like Perfil). Only the owner invites and
// removes administrators, offers the page to another member (and cancels the
// offer) and renames the @nome (7 days between renames). People are found by
// @nome (lookupUsername) and shown by name, never by key.
// An admin whose account was deleted (Excluir conta, /account/status) is
// marked 'Conta excluída' in Pessoas; nothing is removed for the owner, who
// still removes that admin with Remover. Each admin is asked once per screen
// while the answer stays; a failed lookup is asked again only when the screen
// reloads the list.
// Page moments live here so everyone on the roster can manage them from settings;
// they sit before Pessoas because their own title would otherwise split the
// owner's invite field from the people it belongs to.
//
// Every change is signed by the node (pages.js) and is never resent: an
// uncertain answer only shows the 'incerto' sentence and the page is read
// again. Props: { entry: { key }, onBack, onChanged, onOpenMember(key, seed) }.
// Gated on pagesOn.
//
// Only the owner closes the page or moves it to a new key. An uncertain
// close or move keeps its signed bytes: 'Tentar de novo' resends them and
// nothing is signed again.
//
// The page's Conversas keys (docs/rpc.md 5.84, 5.114): once activated, an
// invite carries the invitee's share, a removal carries new keys for the
// remaining roster (dmBox, prepared once: 'Tentar de novo' resends that same
// request) and a move carries K2's first keys. Members without a share of the
// current gen are listed for the owner with 'Enviar chave'.
//
// 'Renovar chave dos grupos' (owner, once the Conversas are active): moves
// every private group of the page to a writer boxed to the page's current
// group key ('group-rebox'). The service runs it by itself after a key change;
// the button is for a page activated before that, or to finish a pending one.
// A group with no room for the new writer is left and listed.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { sha256 } from '@noble/hashes/sha2.js'
import { MAX_BIO, MAX_NAME, displayText } from '@varanda/rpc'
import { useNode } from '../node'
import { useNames } from '../names'
import { useRowPeeks } from '../useRowPeeks'
import { whoLabel, whoOf } from '../who'
import { accountStatus, formatNextChange, isUsername, lookupUsername } from '../account'
import { countChars } from '../format'
import { pickImage } from '../media/attach'
import { openImage } from '../media/avatarEncode'
import { AVATAR_SIDE, MAX_AVATAR_BYTES, avatarOf, checkAvatarBytes } from '../media/avatar'
import { fetchMember } from '../indexClient'
import { planPeeks } from '../thread'
import { peekAll, refOf } from './Conversa'
import { revokeUrl, urlFromBytes } from '../media/display'
import { PAGE_DM_CORE_ONLY, TEXTS, actAs, pagesAvatar, pagesGroup, pagesClose, pagesDmAdopt, pagesDmAdoptNew, pagesDmAwaitsAdopt, pagesDmBoxRead, pagesDmExpectAdopt, pagesDmForget, pagesDmForgetAdopt, pagesDmInviteShare, pagesDmPrepare, pagesDmCoreOnly, pagesDmShareTo, pagesMove, pagesOrigin, pagesStart } from '../pages'
import { PAGE_DM_CONFLICT, PAGE_DM_KEY_PENDING, PAGE_DM_ROTATING, PAGE_DM_SEND_KEY, hasDeviceKeys, missingShares, pageKeyText } from '../pageSecrets'
import { FRESH_FAILED, mergeProfile, profileOp } from '../pageProfile'
import { keptProfile } from '../namesCache'
import { usePageMember } from './Paginas'
import { PageMoments } from './Momentos'
import { copyText } from '../share'
import { shareNav } from '../shareNav'
import { MAX_ADMINS, cancelOfferOp, closeOp, deletedAdmins, inviteOp, moveOp, offerOp, peopleKeys, removeOp, rosterRows } from '../pageRoster'
import { pagesOn } from '../pageGate'
import * as actingAs from '../actingAs'
import { Btn, ConfirmStack, ErrorText, Field, Notice, Page, Row, SectionHeader, Soft, errorText, useAction, useVisibleNow } from '../ui'
import { refusalOf } from '../wordCheck'
import { Avatar } from '../ui/Avatar'
import { AvatarEditor } from '../ui/AvatarEditor'
import { Pill } from '../ui/Pill'
import { Skeleton } from '../ui/States'
import { TopBar } from '../ui/TopBar'
import { type } from '../ui/theme'
import { useStyles } from '../ui/ThemeProvider'

const KEY_RE = /^[0-9a-f]{64}$/
const SOON = 'Disponível em breve.'
const LOCKED = 'Desbloqueie a conta para ajustar a página.'
const NOT_ADMIN = 'Você não administra esta página.'
const NAME_RULE = '@nome inválido: de 3 a 20 letras minúsculas, números ou _, começando por letra'
const RENAME_RULE = 'Depois de trocar, você só poderá mudar de novo daqui a 7 dias.'
const ALREADY_ADMIN = 'Essa pessoa já participa da página.'
const ACCOUNT_DELETED = 'Conta excluída'
const OFFER_TTL_MS = 7 * 24 * 3600 * 1000 - 60 * 1000
const PHOTO_SOFT = 'A foto da página é pública. Ela é recortada em quadrado e enviada sem dados de localização.'
const TRANSFER_SOFT = 'Quem aceitar passa a ser a dona ou o dono. Você continua como administrador. A oferta vale por 7 dias.'

const PROFILE_FAILED = 'Não deu para carregar o perfil da página'
const ADMINS_UNAVAILABLE = 'lista de administradores indisponível'
const MOVE_SOFT = 'Use se desconfiar que a chave vazou. Quem segue continua vendo a página e pode seguir a chave nova.'
const MOVE_UNKNOWN = 'Não deu para ler o estado da página agora. Tente de novo antes de mudar a chave.'
const LIFECYCLE_UNCERTAIN = 'Não sabemos se o pedido chegou. Confira a página antes de tentar de novo.'
const DM_KEYS_UNKNOWN = 'Não deu para ler a chave das Conversas da página. Tente de novo.'
const SEND_KEY_SOFT = 'Estas pessoas ainda não têm a chave das Conversas da página.'
const REBOX_LABEL = 'Renovar chave dos grupos'
const REBOX_SOFT = 'Passa os grupos privados da página para a chave atual, guardada só nos aparelhos do dono e dos administradores.'
const REBOX_LEFT = 'A página saiu deste grupo para trocar a chave; peça para entrar de novo'
const REBOX_NEEDED = 'Renove a chave dos grupos privados da página'
const REBOX_UNCERTAIN = 'Não sabemos se o pedido chegou. Toque em Tentar de novo para reenviar o mesmo pedido.'

// A refusal about the page's keys, in the words of the screen.
const keyFailure = (err) => {
  if (err && err.uncertain !== true && err.code === 'conflito') err.message = PAGE_DM_CONFLICT
  if (err && err.uncertain !== true && err.code === 'rotacao-necessaria') err.message = PAGE_DM_ROTATING
  throw err
}

// The two steps of 'Encerrar página', naming the @nome.
const closeWarning = (handle) => 'Encerrar ' + (handle || 'esta página') + '? As publicações deixam de aparecer para quem estiver com o aplicativo em dia. Cópias que alguém já tenha guardado continuam existindo.'
const closeFinal = (handle) => 'O ' + (handle || '@nome') + ' nunca mais será dado a outra página ou pessoa. Não dá para desfazer.'

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

// The member behind an @nome, or an Error with the text to show. `origin`:
// the node's account origin (pagesOrigin), so a core node asks its own.
async function memberOf (handle, origin) {
  const username = isUsername(handle)
  if (username === null) throw new Error(NAME_RULE)
  let record
  try {
    record = await lookupUsername(username, { origin })
  } catch {
    throw new Error(TEXTS.indisponivel)
  }
  if (!record || typeof record.member !== 'string' || !KEY_RE.test(record.member)) throw new Error(TEXTS['nao-encontrado'])
  return record.member
}

const text = (v) => (typeof v === 'string' ? v : '')

// The page's CURRENT profile (name, bio, avatar) or null when it cannot be
// read: the node's own diary first, else a peek of the signed profile block
// the seeder index names (the way Membro opens a diary this device does not
// hold). Never a guess: a null keeps Salvar off, because a save built on a
// missing profile would drop the photo.
async function readProfileOf (node, page) {
  const local = await readLocalProfile(node, page)
  return local !== null ? local : readPeekedProfile(node, page)
}

async function readLocalProfile (node, page) {
  try {
    const r = await node.request('profile.read', { authors: [page] })
    const list = r && Array.isArray(r.profiles) ? r.profiles : []
    const p = list.find((x) => x && typeof x.author === 'string' && x.author.toLowerCase() === page)
    if (p) return { name: text(p.name), bio: text(p.bio), avatar: avatarOf(p.avatar) }
  } catch {}
  return null
}

// The freshest read the node offers right before a save: on the hosted node
// a peek over the seeder (diary.peek), never the local replica that may lag;
// on the core node the same read the screen loads with.
function readFreshProfile (node, page) {
  return node.hosted === true ? readPeekedProfile(node, page) : readProfileOf(node, page)
}

async function readPeekedProfile (node, page) {
  try {
    const res = await fetchMember(page)
    if (!res.ok || !Number.isSafeInteger(res.value.profileSeq) || res.value.profileSeq < 1) return null
    const hints = { [page]: { profileSeq: res.value.profileSeq, usernameSeq: res.value.usernameSeq } }
    const peeked = new Map()
    await peekAll(node.request, planPeeks({ refs: [refOf(page, res.value.profileSeq)], authors: hints }), peeked)
    const peek = peeked.get(page)
    const p = peek && peek.profile
    if (p && typeof p.name === 'string') return { name: p.name, bio: text(p.bio), avatar: avatarOf(p.avatar) }
  } catch {}
  return null
}

// The roster is other members, and this screen knows neither the own key
// nor the follows: their photos are never kept on disk.
// `note`: a fixed line under the name ('Conta excluída'), never peer text.
function PersonRow ({ personKey, profile, role, note, children }) {
  const styles = useStyles(makeStyles)
  const who = whoOf(profile)
  const title = displayText(who.title)
  return (
    <View style={styles.person}>
      <Avatar name={who.avatarName} publicKey={personKey} size={40} picture={(profile || {}).avatar} persist={false} />
      <View style={styles.who}>
        <Text style={styles.name} numberOfLines={1}>{title}</Text>
        <Text style={styles.meta} numberOfLines={1}>{who.subtitle ? displayText(who.subtitle) + ' · ' + role : role}</Text>
        {note ? <Text style={styles.meta}>{note}</Text> : null}
      </View>
      {children}
    </View>
  )
}

export default function PaginaAjustes ({ entry, onBack, onChanged, onOpenMember }) {
  const styles = useStyles(makeStyles)
  const node = useNode()
  const names = useNames()
  const { profileOf, resolveMany, invalidate, learnVerified, peekScope } = names
  const page = entry && typeof entry.key === 'string' ? entry.key : ''
  const pageMember = usePageMember(node)
  const member = pageMember.member
  const retryMember = pageMember.retry
  const hosted = pagesOn({ hosted: node.hosted, accountOrigin: node.accountOrigin })

  const [read, setRead] = useState(null)
  const [status, setStatus] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [base, setBase] = useState(null) // the page's current { name, bio, avatar }, once read
  const [profileFailed, setProfileFailed] = useState(false)
  const [notice, setNotice] = useState('')
  const [confirm, setConfirm] = useState(null) // null | { kind: 'remove', key } | { kind: 'transfer' }
  const [inviteHandle, setInviteHandle] = useState('')
  const [transferHandle, setTransferHandle] = useState('')
  const [renameHandle, setRenameHandle] = useState('')
  const profileAct = useAction()
  const inviteAct = useAction()
  const removeAct = useAction()
  const transferAct = useAction()
  const renameAct = useAction()
  const lifeAct = useAction()
  const [life, setLife] = useState(null) // null | { kind: 'close' | 'move', step: 1 | 2 }
  const [lifeUncertain, setLifeUncertain] = useState(null) // { kind, err, to? }: err.retry() resends the same bytes
  const [movedKey, setMovedKey] = useState(null)
  const [copyNote, setCopyNote] = useState('')
  const [dmStatus, setDmStatus] = useState(undefined) // 'dm-box-read' answer, null when it failed
  const [removeHold, setRemoveHold] = useState(null) // the uncertain removal: err.retry() resends it
  const [shareHold, setShareHold] = useState(null) // { to, err } of an uncertain 'Enviar chave'
  const [adoptHold, setAdoptHold] = useState(null) // { page, gen, error }: a new gen the service took, not yet held here
  const [adopting, setAdopting] = useState(false)
  const shareAct = useAction()
  const reboxAct = useAction()
  const [reboxHold, setReboxHold] = useState(null) // the uncertain 'group-rebox': err.retry() resends it
  const [reboxGroups, setReboxGroups] = useState([]) // [{ group, name, text }] of the last answer
  const [accountAnswers, setAccountAnswers] = useState({}) // admin key -> /account/status answer
  const askedRef = useRef(new Set()) // admin keys already asked on this screen
  const seqRef = useRef(0)
  const aliveRef = useRef(true)
  const baseRef = useRef(null)

  const setBaseValue = (next) => {
    baseRef.current = next
    setBase(next)
  }

  // Whether an admin deleted the account (Excluir conta): each admin key is
  // asked once per screen while its answer stays, never polled. A failed
  // lookup (timeout, 429) leaves no answer and so no flag, is never shown and
  // never blocks Remover; it is asked again only when the screen reloads the
  // list (Tentar de novo, or the load after an action). `hosted` already says
  // the account service is reachable (pagesOn).
  const askAccounts = useCallback((value) => {
    const origin = pagesOrigin(node)
    for (const key of rosterRows(value).admins) {
      if (askedRef.current.has(key)) continue
      askedRef.current.add(key)
      accountStatus(key, { origin }).then((answer) => {
        if (aliveRef.current) setAccountAnswers((prev) => ({ ...prev, [key]: answer }))
      }, () => { askedRef.current.delete(key) })
    }
  }, [node])

  const load = useCallback(async () => {
    if (!hosted || member === null || !KEY_RE.test(page)) return
    const seq = ++seqRef.current
    setLoadError('')
    try {
      const value = await node.request('page.read', { key: page })
      let st = null
      if (value.isOwner === true) {
        try {
          st = await actAs(node, { member, action: 'status', page, op: {} })
        } catch {
          st = null
        }
      }
      let box = null
      if (value.isOwner === true || value.isAdmin === true) {
        try {
          box = await pagesDmBoxRead(node, { member, page })
        } catch {
          box = null
        }
      }
      let current = baseRef.current
      if (current === null) current = await readProfileOf(node, page)
      if (seq !== seqRef.current) return
      if (baseRef.current === null && current !== null) setBaseValue(current)
      setProfileFailed(baseRef.current === null)
      setRead(value)
      setStatus(st)
      setDmStatus(box)
      resolveMany(peopleKeys(value, page, st))
      if (value.isOwner === true || value.isAdmin === true) askAccounts(value)
    } catch (err) {
      if (seq === seqRef.current) setLoadError(errorText(err))
    }
  }, [hosted, member, page, node, resolveMany, askAccounts])

  useEffect(() => { load() }, [load])
  useEffect(() => () => { aliveRef.current = false; seqRef.current += 1 }, [])

  const changed = () => {
    invalidate([page])
    if (typeof onChanged === 'function') onChanged()
  }

  // Success, failure or an uncertain answer: the page is read again.
  const run = async (action, fn, done) => {
    setNotice('')
    const r = await action.run(fn)
    if (r.ok && aliveRef.current && done) setNotice(done(r.value))
    await load()
    return r
  }

  // ---- name, bio and photo ---------------------------------------------------

  const profile = read ? profileOf(page) : undefined
  // The page and the people on its roster (owner, admins, a pending offer) are
  // often keys this node does not hold, so profile.read says "missing": they
  // are named by a verified diary.peek, as the Conversas list does.
  const peekKeys = useMemo(() => (read ? peopleKeys(read, page, status) : []), [read, status, page])
  // Every person on the roster is asked, not only the first rows of a list.
  useRowPeeks(peekKeys, hosted, peekKeys.length)
  const [form, setForm] = useState(null) // { name, bio } once the current profile is known
  const [draft, setDraft] = useState(undefined) // undefined keep, null remove, { encoded, previewUrl }
  const [editor, setEditor] = useState(null)
  const [editorPending, setEditorPending] = useState(false)
  const [editorError, setEditorError] = useState('')
  const [photoError, setPhotoError] = useState('')
  const [picking, setPicking] = useState(false)
  const editorRef = useRef(null)
  const draftRef = useRef(undefined)

  useEffect(() => {
    if (form === null && base !== null) setForm({ name: base.name, bio: base.bio })
  }, [form, base])

  const releaseEditor = () => {
    const h = editorRef.current
    editorRef.current = null
    if (h) { try { h.release() } catch {} }
    setEditor(null)
    setEditorPending(false)
    setEditorError('')
  }

  const setDraftValue = (next) => {
    const prev = draftRef.current
    if (prev && typeof prev === 'object' && prev.previewUrl && prev !== next) revokeUrl(prev.previewUrl)
    draftRef.current = next
    setDraft(next)
  }

  useEffect(() => () => {
    const h = editorRef.current
    if (h) { try { h.release() } catch {} }
    const d = draftRef.current
    if (d && typeof d === 'object' && d.previewUrl) revokeUrl(d.previewUrl)
  }, [])

  const choose = async () => {
    if (picking || editorRef.current) return
    setPicking(true)
    setPhotoError('')
    try {
      const file = await pickImage()
      if (!file) return
      const handle = await openImage(file)
      if (!aliveRef.current) {
        try { handle.release() } catch {}
        return
      }
      editorRef.current = handle
      setEditorError('')
      setEditor(handle)
    } catch (err) {
      if (aliveRef.current) setPhotoError(errorText(err))
    } finally {
      if (aliveRef.current) setPicking(false)
    }
  }

  const confirmCrop = async (rect) => {
    const handle = editorRef.current
    if (!handle || editorPending) return
    setEditorPending(true)
    setEditorError('')
    let encoded
    try {
      encoded = await handle.encode(rect, MAX_AVATAR_BYTES)
    } catch (err) {
      if (editorRef.current === handle) {
        setEditorError(errorText(err))
        setEditorPending(false)
      }
      return
    }
    if (editorRef.current !== handle) return
    if (!encoded || !checkAvatarBytes(encoded.bytes, { mime: encoded.mime, width: AVATAR_SIDE, height: AVATAR_SIDE })) {
      setEditorError('não foi possível preparar a foto')
      setEditorPending(false)
      return
    }
    let previewUrl
    try {
      previewUrl = urlFromBytes(encoded.bytes, encoded.mime)
    } catch {
      setEditorError('não foi possível preparar a foto')
      setEditorPending(false)
      return
    }
    setDraftValue({ encoded, previewUrl })
    releaseEditor()
  }

  const nameLen = form ? countChars(form.name) : 0
  const bioLen = form ? countChars(form.bio) : 0
  const profileRefused = form ? refusalOf(form.name, form.bio) : ''
  const formValid = form !== null && nameLen >= 1 && nameLen <= MAX_NAME && form.name.trim() !== '' && bioLen <= MAX_BIO && profileRefused === ''
  const photoDraft = !!draft && typeof draft === 'object'
  const dirty = form !== null && base !== null && (form.name !== base.name || form.bio !== base.bio || draft !== undefined)

  // A new photo goes up with its own statement (name and bio ride along);
  // otherwise one profile statement keeps the known photo unless removed.
  // Every field the person did not edit comes from a fresh read (pageProfile.js).
  const save = () => run(profileAct, async () => {
    if (base === null) throw new Error(PROFILE_FAILED)
    const fresh = await readFreshProfile(node, page)
    if (fresh === null) throw new Error(FRESH_FAILED)
    const merged = mergeProfile({ base, form, draft, fresh })
    const { name, bio } = merged
    const origin = pagesOrigin(node)
    if (photoDraft) {
      const bytes = draft.encoded.bytes
      const op = { sha256: hex(sha256(bytes)), mime: draft.encoded.mime, bytes: bytes.byteLength, name, bio }
      const { nonce } = await pagesStart({ member, action: 'avatar', page, origin })
      const signed = await node.request('page.sign', { action: 'avatar', nonce, page, op })
      const out = await pagesAvatar({ member, nonce, page, op, signature: signed.signature, bytes, origin })
      setDraftValue(undefined)
      const descriptor = avatarOf(out && out.descriptor)
      // No readable descriptor: forget the base so the next read fetches it.
      setBaseValue(descriptor === null ? null : { name, bio, avatar: descriptor })
      return out
    }
    const out = await actAs(node, { member, action: 'profile', page, op: profileOp(merged) })
    setDraftValue(undefined)
    setBaseValue(merged)
    setForm({ name, bio })
    return out
  }, () => {
    // What the service accepted replaces the peek kept from before the edit,
    // which a "missing" answer would bring back.
    const kept = keptProfile(baseRef.current, (profileOf(page) || {}).username)
    if (kept !== null) learnVerified([[page, kept]], peekScope)
    changed()
    return 'Página salva.'
  })

  // ---- roster ----------------------------------------------------------------

  const roster = rosterRows(read)
  const rosterKnown = !!read && read.complete === true
  const deleted = deletedAdmins(roster.rows, accountAnswers)
  const isOwner = !!read && read.isOwner === true
  const isAdmin = !!read && (read.isAdmin === true || isOwner)

  const invite = () => run(inviteAct, async () => {
    if (!rosterKnown) throw new Error(ADMINS_UNAVAILABLE)
    const who = await memberOf(inviteHandle, pagesOrigin(node))
    if (roster.rows.some((r) => r.key === who)) throw new Error(ALREADY_ADMIN)
    if (roster.admins.length >= MAX_ADMINS) throw new Error(TEXTS.limite)
    const share = hasDeviceKeys(dmStatus) && dmStatus.rotatePending !== true ? await pagesDmInviteShare(node, { page, to: who, status: dmStatus }) : null
    return actAs(node, { member, action: 'invite', page, op: ({ nonce }) => share === null ? inviteOp(read, who, { nonce }) : { ...inviteOp(read, who, { nonce }), share } })
  }, () => { setInviteHandle(''); changed(); return 'Convite enviado. A pessoa vê o convite em Páginas e tem 7 dias para aceitar.' })

  // The last step of a remove or a move the service took: this device
  // adopts the own share of the new gen at once (a fresh 'dm-box-read'), so
  // a second rotation never replaces secrets it did not keep. A failure
  // stays on screen with a manual retry; the action itself stands.
  const adoptNew = async (p, gen) => {
    setAdopting(true)
    try {
      await pagesDmAdoptNew(node, { member, page: p, gen })
      if (aliveRef.current) setAdoptHold(null)
    } catch (err) {
      if (aliveRef.current) setAdoptHold({ page: p, gen, error: pageKeyText(err) || errorText(err) })
    }
    if (aliveRef.current) setAdopting(false)
  }
  const retryAdopt = () => adoptHold && adoptNew(adoptHold.page, adoptHold.gen)
  // A definite refusal sent no gen; an uncertain one may have: the guard stays.
  const forgetOnRefusal = (p, gen) => (err) => {
    if (!err || err.uncertain !== true) pagesDmForgetAdopt(p, gen)
    throw err
  }

  const removed = () => { setRemoveHold(null); changed(); return 'Administrador removido.' }
  const holdRemove = (err) => {
    setRemoveHold(err && err.uncertain === true && typeof err.retry === 'function' ? err : null)
    throw err
  }

  const remove = (key) => run(removeAct, async () => {
    setConfirm(null)
    if (!rosterKnown) throw new Error(ADMINS_UNAVAILABLE)
    if (dmStatus === undefined || dmStatus === null) throw new Error(DM_KEYS_UNKNOWN)
    let dmBox
    let gen = null
    if (hasDeviceKeys(dmStatus)) {
      // A node without page keys (a core node without Conversas): the
      // rotation, and so the remove, waits for the app.
      if (await pagesDmCoreOnly(node)) throw new Error(PAGE_DM_CORE_ONLY)
      const rest = { owner: roster.owner, admins: roster.admins.filter((k) => k !== key) }
      const prep = await pagesDmPrepare(node, { member, page, status: dmStatus, roster: rest })
      dmBox = prep.dmBox
      gen = prep.gen
      pagesDmExpectAdopt(page, gen)
    }
    const tag = (err) => { if (err) err.adoptGen = gen; throw err }
    const out = await actAs(node, { member, action: 'remove', page, op: ({ nonce }) => removeOp(read, key, { nonce }), dmBox })
      .catch(gen === null ? (e) => { throw e } : forgetOnRefusal(page, gen)).catch(tag).catch(keyFailure).catch(holdRemove)
    if (gen !== null) await adoptNew(page, gen)
    return out
  }, removed)

  // The same prepared removal again, only on a tap; then its adoption.
  const retryRemove = () => {
    const held = removeHold
    if (!held) return
    const gen = Number.isInteger(held.adoptGen) ? held.adoptGen : null
    return run(removeAct, async () => {
      const out = await held.retry().catch(gen === null ? (e) => { throw e } : forgetOnRefusal(page, gen)).catch((err) => { if (err) err.adoptGen = gen; throw err }).catch(keyFailure).catch(holdRemove)
      if (gen !== null) await adoptNew(page, gen)
      return out
    }, removed)
  }

  // An owner without a share of the current gen (after a transfer) holds
  // nothing to send: the page's Conversas offer a new gen instead.
  const missingKeys = isOwner && rosterKnown && dmStatus && hasDeviceKeys(dmStatus) && dmStatus.rotatePending !== true && dmStatus.share ? missingShares(dmStatus, roster) : []
  const shareDone = () => { setShareHold(null); return 'Chave enviada.' }
  const holdShare = (to) => (err) => {
    setShareHold(err && err.uncertain === true && typeof err.retry === 'function' ? { to, err } : null)
    throw err
  }
  // A fresh device holds no secrets yet: the own share from the read this
  // screen made goes in first, as the inbox does.
  const sendKey = (to) => run(shareAct, async () => {
    if (dmStatus && dmStatus.share) await pagesDmAdopt(node, { page, status: dmStatus })
    return pagesDmShareTo(node, { member, page, to }).catch(keyFailure).catch(holdShare(to))
  }, shareDone)
  const retryShare = () => {
    const held = shareHold
    if (!held) return
    return run(shareAct, () => held.err.retry().catch(keyFailure).catch(holdShare(held.to)), shareDone)
  }

  // The groups the page left (or could not move) are named by the node when
  // it holds them, else by the start of their key.
  const groupName = async (group) => {
    try {
      const info = await node.request('group.info', { group })
      if (info && typeof info.name === 'string' && info.name !== '') return displayText(info.name)
    } catch {}
    return 'Grupo ' + group.slice(0, 8)
  }
  const reboxDone = async (data) => {
    setReboxHold(null)
    const keys = (v) => (Array.isArray(v) ? v.filter((g) => typeof g === 'string' && KEY_RE.test(g)) : [])
    const rows = keys(data && data.left).map((group) => ({ group, text: REBOX_LEFT }))
    const named = await Promise.all(rows.map(async (r) => ({ ...r, name: await groupName(r.group) })))
    if (aliveRef.current) setReboxGroups(named)
    return data
  }
  const holdRebox = (err) => {
    setReboxHold(err && err.uncertain === true && typeof err.retry === 'function' ? err : null)
    throw err
  }
  const reboxNotice = (data) => {
    const n = data && Array.isArray(data.groups) ? data.groups.length : 0
    return n === 0 ? 'Nenhum grupo privado precisava de chave nova.' : 'Chave renovada em ' + n + (n === 1 ? ' grupo.' : ' grupos.')
  }
  // The service counts the private memberships still on an old box.
  const reboxWanted = [dmStatus, status].some((v) => !!v && typeof v === 'object' && (v.reboxPending === true || (Number.isSafeInteger(v.reboxNeeded) && v.reboxNeeded > 0)))
  const rebox = () => run(reboxAct, () => pagesGroup(node, { member, page, action: 'group-rebox' }).then(reboxDone, holdRebox), reboxNotice)
  const retryRebox = () => {
    const held = reboxHold
    if (!held) return
    return run(reboxAct, () => held.retry().then(reboxDone, holdRebox), reboxNotice)
  }

  // Ticks so an offer that expires while the screen is open stops showing as pending.
  const now = useVisibleNow(60000)
  const offerPending = !!status && !!status.offer && Date.parse(status.offer.exp) > now

  const transfer = () => run(transferAct, async () => {
    setConfirm(null)
    if (!rosterKnown) throw new Error(ADMINS_UNAVAILABLE)
    const to = await memberOf(transferHandle, pagesOrigin(node))
    if (to === member) throw new Error(ALREADY_ADMIN)
    const exp = new Date(Date.now() + OFFER_TTL_MS).toISOString()
    return actAs(node, { member, action: 'offer', page, op: ({ nonce }) => offerOp(read, to, { exp, nonce }) })
  }, () => { setTransferHandle(''); changed(); return 'Oferta enviada. A página só muda de dono quando a pessoa aceitar.' })

  const cancelOffer = () => run(transferAct, async () => {
    if (!rosterKnown) throw new Error(ADMINS_UNAVAILABLE)
    return actAs(node, { member, action: 'offer', page, op: ({ nonce }) => cancelOfferOp(read, { nonce }) })
  }, () => { changed(); return 'Oferta cancelada.' })

  const renameRefused = refusalOf(isUsername(renameHandle))
  const rename = () => run(renameAct, async () => {
    const username = isUsername(renameHandle)
    if (username === null) throw new Error(NAME_RULE)
    return actAs(node, { member, action: 'rename', page, op: { username } })
  }, (data) => {
    setRenameHandle('')
    const kept = keptProfile(baseRef.current || profileOf(page), isUsername(renameHandle))
    if (kept !== null) learnVerified([[page, kept]], peekScope)
    changed()
    const when = data && typeof data.nextChangeAt === 'string' ? formatNextChange(data.nextChangeAt) : ''
    return 'Pronto: o @nome da página mudou.' + (when ? ' A próxima troca fica liberada em ' + when + '.' : '')
  })

  // ---- close and move (owner only) -------------------------------------------

  const fromSeq = !!status && Number.isSafeInteger(status.length) && status.length >= 1 ? status.length - 1 : null

  const lifecycleDone = (kind, value) => {
    setLifeUncertain(null)
    const acting = actingAs.get()
    if (acting.kind === 'page' && acting.key === page) actingAs.reset()
    if (kind === 'move' && typeof value === 'string' && KEY_RE.test(value)) setMovedKey(value)
    // A closed page is final: its keys and conversations leave this device.
    // A move keeps them, for the old key's conversations.
    if (kind === 'close') pagesDmForget(node, page).catch(() => {})
    changed()
    return kind === 'close' ? 'Página encerrada.' : 'Pronto: a página mudou para uma nova chave.'
  }

  // `attempt` throws the error itself so an uncertain one keeps its retry.
  const lifecycle = async (kind, attempt, to = null) => {
    let failed = null
    const r = await run(lifeAct, async () => {
      try {
        return await attempt()
      } catch (err) {
        failed = err
        throw err
      }
    }, (value) => lifecycleDone(kind, kind === 'move' ? (to || value) : value))
    if (!r.ok) setLifeUncertain(r.uncertain && failed ? { kind, err: failed, to } : null)
  }

  const closePage = () => {
    setLife(null)
    return lifecycle('close', () => {
      if (!rosterKnown) throw new Error(ADMINS_UNAVAILABLE)
      return pagesClose(node, { member, page, gen: closeOp(read, { nonce: '' }).gen })
    })
  }

  const movePage = () => {
    setLife(null)
    const box = { to: null }
    return lifecycle('move', async () => {
      if (!rosterKnown) throw new Error(ADMINS_UNAVAILABLE)
      if (fromSeq === null) throw new Error(MOVE_UNKNOWN)
      if (dmStatus === undefined || dmStatus === null) throw new Error(DM_KEYS_UNKNOWN)
      if (hasDeviceKeys(dmStatus) && await pagesDmCoreOnly(node)) throw new Error(PAGE_DM_CORE_ONLY)
      // K2 starts with its own keys, gen 1, for the same roster, only when
      // the page has a promoted device gen: a first rotation still pending
      // at gen 0 is discarded by the move, so it carries none.
      const dmBox = hasDeviceKeys(dmStatus)
        ? async ({ to }) => {
          // The old page's current gen stays readable on this device.
          if (dmStatus.share) await pagesDmAdopt(node, { page, status: dmStatus })
          const made = (await pagesDmPrepare(node, { member, page: to, status: { gen: 0 }, roster: { owner: roster.owner, admins: roster.admins }, gen: 1, boxesFrom: page })).dmBox
          pagesDmExpectAdopt(to, 1)
          return made
        }
        : undefined
      const moved = await pagesMove(node, {
        member,
        page,
        op: ({ nonce, to }) => {
          box.to = to
          return moveOp(read, to, { fromSeq, nonce })
        },
        dmBox
      }).catch((err) => {
        if (err && err.uncertain === true && box.to) err.movedTo = box.to
        if (dmBox && box.to && (!err || err.uncertain !== true)) pagesDmForgetAdopt(box.to, 1)
        throw err
      })
      if (dmBox) await adoptNew(moved, 1)
      return moved
    })
  }

  // The same signed bytes again; a move's new key is the one it was built for.
  const retryLifecycle = () => {
    const u = lifeUncertain
    if (!u || !u.err || typeof u.err.retry !== 'function') return
    const to = u.kind === 'move' && typeof u.err.movedTo === 'string' ? u.err.movedTo : null
    return lifecycle(u.kind, async () => {
      let out
      try {
        out = await u.err.retry()
      } catch (err) {
        if (err && err.uncertain === true && to) err.movedTo = to
        if (u.kind === 'move' && to && (!err || err.uncertain !== true)) pagesDmForgetAdopt(to, 1)
        throw err
      }
      if (u.kind === 'move' && to && pagesDmAwaitsAdopt(to)) await adoptNew(to, 1)
      return out
    }, to)
  }

  // ---- view ------------------------------------------------------------------

  const adoptCard = adoptHold
    ? (
      <>
        <ErrorText>{adoptHold.error}</ErrorText>
        <Pill label='Tentar de novo' onPress={retryAdopt} disabled={adopting} pending={adopting} />
      </>
      )
    : null
  const busy = adopting || profileAct.pending || inviteAct.pending || removeAct.pending || transferAct.pending || renameAct.pending || lifeAct.pending || shareAct.pending || reboxAct.pending
  const who = whoOf(profile)

  const photo = (
    <View style={styles.photo}>
      <Avatar
        name={form ? form.name : ''}
        publicKey={page}
        size={88}
        persist
        picture={draft === null || base === null ? null : base.avatar}
        localUri={photoDraft ? draft.previewUrl : undefined}
      />
      <Row>
        <Pill label={photoDraft || (base && base.avatar) ? 'Trocar foto' : 'Escolher foto'} onPress={choose} disabled={busy || picking} />
        {draft === undefined && base && base.avatar ? <Pill label='Remover foto' danger onPress={() => setDraftValue(null)} disabled={busy} /> : null}
        {photoDraft ? <Pill label='Descartar foto' onPress={() => setDraftValue(undefined)} disabled={busy} /> : null}
        {draft === null ? <Pill label='Manter foto' onPress={() => setDraftValue(undefined)} disabled={busy} /> : null}
      </Row>
      <Soft>{draft === null ? 'A foto sai quando você salvar.' : PHOTO_SOFT}</Soft>
      <ErrorText>{photoError}</ErrorText>
    </View>
  )

  const editing = editor !== null
    ? (
      <AvatarEditor
        source={{ uri: editor.uri, width: editor.width, height: editor.height }}
        pending={editorPending}
        error={editorError}
        onCancel={releaseEditor}
        onConfirm={confirmCrop}
      />
      )
    : null

  let body
  if (!hosted) body = <Soft>{SOON}</Soft>
  else if (pageMember.core && member === null) {
    body = pageMember.error
      ? <><ErrorText>{pageMember.error}</ErrorText><Pill label='Tentar de novo' onPress={retryMember} /></>
      : <Skeleton rows={2} />
  } else if (member === null) body = <Soft>{LOCKED}</Soft>
  else if (!KEY_RE.test(page)) body = <Soft>{TEXTS['nao-encontrado']}</Soft>
  else if (read === null) body = loadError ? <ErrorText>{loadError}</ErrorText> : <Skeleton rows={2} />
  else if (!isAdmin) body = <Soft>{NOT_ADMIN}</Soft>
  else if (editing) body = editing
  else {
    body = (
      <>
        <Notice>{notice}</Notice>
        <ErrorText>{loadError}</ErrorText>
        {read.closed ? <Soft>{TEXTS.encerrada}</Soft> : null}
        {!read.closed && read.movedTo ? <Soft>{TEXTS.movida}</Soft> : null}
        <SectionHeader>Perfil da página</SectionHeader>
        {form !== null
          ? (
            <>
              {photo}
              <Field label={'nome (' + nameLen + '/' + MAX_NAME + ')'} value={form.name} onChangeText={(v) => setForm({ ...form, name: v })} editable={!busy} />
              <Field label={'bio (' + bioLen + '/' + MAX_BIO + ')'} value={form.bio} onChangeText={(v) => setForm({ ...form, bio: v })} editable={!busy} multiline lines={3} />
              <ErrorText>{profileRefused}</ErrorText>
              <ErrorText>{profileAct.error}</ErrorText>
              <Btn label='Salvar' onPress={save} disabled={!formValid || !dirty || read.closed === true} pending={profileAct.pending} />
            </>
            )
          : profileFailed
            ? (
              <>
                <ErrorText>{PROFILE_FAILED}</ErrorText>
                <Pill label='Tentar de novo' onPress={load} disabled={busy} />
              </>
              )
            : <Skeleton rows={1} />}

        {read.closed !== true && !read.movedTo ? <PageMoments page={entry.key} now={now} /> : null}

        <SectionHeader>Pessoas</SectionHeader>
        {rosterKnown
          ? null
          : (
            <>
              <Soft>{ADMINS_UNAVAILABLE}</Soft>
              <Pill label='Tentar de novo' onPress={load} disabled={busy} />
            </>
            )}
        {roster.rows.map((r) => (
          <PersonRow key={r.key} personKey={r.key} profile={profileOf(r.key)} role={r.role === 'owner' ? 'Dono' : 'Administrador'} note={deleted.has(r.key) ? ACCOUNT_DELETED : ''}>
            {isOwner && rosterKnown && r.role === 'admin'
              ? <Pill label='Remover' danger onPress={() => setConfirm({ kind: 'remove', key: r.key })} disabled={busy} />
              : null}
          </PersonRow>
        ))}
        {confirm && confirm.kind === 'remove'
          ? (
            <View style={styles.confirm}>
              <Soft>{'Remover ' + displayText(whoLabel(profileOf(confirm.key))) + ' da administração da página?'}</Soft>
              <ConfirmStack
                confirm={<Btn label='Remover' danger onPress={() => remove(confirm.key)} pending={removeAct.pending} />}
                cancel={<Btn label='Cancelar' secondary onPress={() => setConfirm(null)} disabled={removeAct.pending} />}
              />
            </View>
            )
          : null}
        <ErrorText>{removeAct.error}</ErrorText>
        {adoptHold && adoptHold.page === page ? adoptCard : null}
        {removeHold
          ? (
            <>
              <Soft>{PAGE_DM_KEY_PENDING}</Soft>
              <Pill label='Tentar de novo' onPress={retryRemove} disabled={busy} pending={removeAct.pending} />
            </>
            )
          : null}
        {missingKeys.length > 0
          ? (
            <>
              <Soft>{SEND_KEY_SOFT}</Soft>
              {missingKeys.map((key) => (
                <PersonRow key={'share-' + key} personKey={key} profile={profileOf(key)} role={key === roster.owner ? 'Dono' : 'Administrador'}>
                  <Pill label={PAGE_DM_SEND_KEY} onPress={() => sendKey(key)} disabled={busy} />
                </PersonRow>
              ))}
              <ErrorText>{shareAct.error}</ErrorText>
              {shareHold
                ? <Pill label='Tentar de novo' onPress={retryShare} disabled={busy} pending={shareAct.pending} />
                : null}
            </>
            )
          : null}

        {isOwner
          ? (
            <>
              {rosterKnown
                ? (
                  <>
                    <Field label='Convidar administrador (@nome)' value={inviteHandle} onChangeText={setInviteHandle} editable={!busy} placeholder='@nome' />
                    <ErrorText>{inviteAct.error}</ErrorText>
                    <Btn label='Convidar' onPress={invite} disabled={inviteHandle.trim() === '' || read.closed === true} pending={inviteAct.pending} />
                  </>
                  )
                : null}

              <SectionHeader>Transferir a página</SectionHeader>
              {offerPending
                ? (
                  <>
                    <Soft>{'Oferta enviada para ' + displayText(whoOf(profileOf(status.offer.to)).title) + '. Ela vale até ' + formatNextChange(status.offer.exp) + '.'}</Soft>
                    <Btn label='Cancelar oferta' secondary onPress={cancelOffer} pending={transferAct.pending} />
                  </>
                  )
                : rosterKnown
                  ? (
                    <>
                      <Field label='Transferir para (@nome)' value={transferHandle} onChangeText={setTransferHandle} editable={!busy} placeholder='@nome' />
                      <Soft>{TRANSFER_SOFT}</Soft>
                      {confirm && confirm.kind === 'transfer'
                        ? (
                          <View style={styles.confirm}>
                            <Soft>Oferecer a página a essa pessoa?</Soft>
                            <ConfirmStack
                              confirm={<Btn label='Transferir' danger onPress={transfer} pending={transferAct.pending} />}
                              cancel={<Btn label='Cancelar' secondary onPress={() => setConfirm(null)} disabled={transferAct.pending} />}
                            />
                          </View>
                          )
                        : <Btn label='Transferir' secondary onPress={() => setConfirm({ kind: 'transfer' })} disabled={transferHandle.trim() === '' || read.closed === true} />}
                    </>
                    )
                  : <Soft>{ADMINS_UNAVAILABLE}</Soft>}
              <ErrorText>{transferAct.error}</ErrorText>

              <SectionHeader>@nome da página</SectionHeader>
              <Soft>{who.subtitle ? 'Agora: ' + displayText(who.subtitle) : 'Sem @nome ainda.'}</Soft>
              <Field label='Novo @nome' value={renameHandle} onChangeText={setRenameHandle} editable={!busy} placeholder='@nome' />
              <Soft>{RENAME_RULE}</Soft>
              <ErrorText>{renameRefused}</ErrorText>
              <ErrorText>{renameAct.error}</ErrorText>
              <Btn label='Trocar @nome' secondary onPress={rename} disabled={renameHandle.trim() === '' || renameRefused !== '' || read.closed === true} pending={renameAct.pending} />

              {hasDeviceKeys(dmStatus) && read.closed !== true
                ? (
                  <>
                    <SectionHeader>Grupos privados</SectionHeader>
                    {reboxWanted ? <Notice>{REBOX_NEEDED}</Notice> : null}
                    <Soft>{REBOX_SOFT}</Soft>
                    <Btn label={REBOX_LABEL} secondary onPress={rebox} disabled={busy || reboxHold !== null} pending={reboxAct.pending} />
                    <ErrorText>{reboxAct.error}</ErrorText>
                    {reboxHold
                      ? (
                        <>
                          <Soft>{REBOX_UNCERTAIN}</Soft>
                          <Pill label='Tentar de novo' onPress={retryRebox} disabled={busy} pending={reboxAct.pending} />
                        </>
                        )
                      : null}
                    {reboxGroups.map((r) => (
                      <Soft key={'rebox-' + r.group}>{r.name + ': ' + r.text}</Soft>
                    ))}
                  </>
                  )
                : null}

              {movedKey !== null
                ? (
                  <View style={styles.confirm}>
                    <SectionHeader>Chave nova</SectionHeader>
                    <Soft>A página continua com o mesmo @nome. Quem segue vê um aviso para seguir a chave nova.</Soft>
                    {typeof onOpenMember === 'function'
                      ? <Btn label='Ver a página nova' onPress={() => onOpenMember(movedKey, { page: true })} />
                      : null}
                    <Pill label='Copiar a chave nova' onPress={async () => setCopyNote((await copyText(shareNav(), movedKey)) ? 'chave copiada' : 'não foi possível copiar a chave')} />
                    {copyNote ? <Soft>{copyNote}</Soft> : null}
                  </View>
                  )
                : null}
              {adoptHold && adoptHold.page !== page ? adoptCard : null}
              {lifeUncertain !== null
                ? (
                  <View style={styles.confirm}>
                    <Soft>{LIFECYCLE_UNCERTAIN}</Soft>
                    {typeof lifeUncertain.err.retry === 'function'
                      ? <Pill label='Tentar de novo' onPress={retryLifecycle} disabled={lifeAct.pending} pending={lifeAct.pending} />
                      : null}
                  </View>
                  )
                : null}
              {read.closed !== true && !read.movedTo && lifeUncertain === null
                ? (
                  <>
                    <SectionHeader>Mudar a chave</SectionHeader>
                    <Soft>{MOVE_SOFT}</Soft>
                    {fromSeq === null ? <Soft>{MOVE_UNKNOWN}</Soft> : null}
                    {life && life.kind === 'move'
                      ? (
                        <View style={styles.confirm}>
                          <Soft>Mudar a página para uma chave nova? A chave atual deixa de valer para publicar.</Soft>
                          <ConfirmStack
                            confirm={<Btn label='Mudar a chave' danger onPress={movePage} pending={lifeAct.pending} />}
                            cancel={<Btn label='Cancelar' secondary onPress={() => setLife(null)} disabled={lifeAct.pending} />}
                          />
                        </View>
                        )
                      : <Btn label='Mudar a chave' secondary onPress={() => setLife({ kind: 'move', step: 1 })} disabled={busy || !rosterKnown || fromSeq === null} />}

                    <SectionHeader>Encerrar página</SectionHeader>
                    {life && life.kind === 'close'
                      ? (
                        <View style={styles.confirm}>
                          <Soft>{life.step === 1 ? closeWarning(who.subtitle ? displayText(who.subtitle) : '') : closeFinal(who.subtitle ? displayText(who.subtitle) : '')}</Soft>
                          <ConfirmStack
                            confirm={life.step === 1
                              ? <Btn label='Continuar' danger onPress={() => setLife({ kind: 'close', step: 2 })} />
                              : <Btn label='Encerrar de vez' danger onPress={closePage} pending={lifeAct.pending} />}
                            cancel={<Btn label='Cancelar' secondary onPress={() => setLife(null)} disabled={lifeAct.pending} />}
                          />
                        </View>
                        )
                      : <Btn label='Encerrar página' danger onPress={() => setLife({ kind: 'close', step: 1 })} disabled={busy || !rosterKnown} />}
                  </>
                  )
                : null}
              <ErrorText>{lifeAct.error}</ErrorText>
            </>
            )
          : null}
      </>
    )
  }

  return (
    <View style={styles.flex}>
      <TopBar title='Ajustes da página' subtitle={read && profile ? displayText(who.title) : undefined} onBack={onBack} />
      <Page>{body}</Page>
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.bg },
  photo: { alignItems: 'flex-start', gap: 10 },
  person: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
  who: { flex: 1 },
  name: { ...type.postName, color: colors.ink },
  meta: { fontSize: 14, color: colors.soft },
  confirm: { gap: 8 }
})

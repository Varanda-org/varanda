// AnuncioEditar: the Anunciar form for an existing listing (stack entry
// 'editar-anuncio'). The kind is locked; title, description, price, unit,
// category, place and photos change. The current photos are kept as they
// are (their descriptors are sent again), removed, or joined by new ones,
// which are encoded here and uploaded only on Salvar. No photo at all drops
// them (media null).
//
// The listing is read from its owner's own source before the form opens:
// listing.mine for the member, the author route for the page acted as, so
// expectedRevision is the live edit. A 'conflito' answer (another device
// edited first) keeps the form and offers Recarregar. Before the first edit
// the person is told that the first version stays in the diary.
//
// No automatic retry: an unknown outcome locks the form with its bytes and
// offers 'Tentar de novo' (the same signed request) and 'Descartar'.
//
// Props: author, seq (the listing), me (own key), actingPage (page key or
// null), onBack, onSaved({ answer, author, seq }).

import { useCallback, useEffect, useRef, useState } from 'react'
import { Keyboard, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { sha256 } from '@noble/hashes/sha2.js'
import rpc from '@varanda/rpc'
import { useNode } from '../node'
import { photoBlockText } from '../accountGate'
import { actAs, pagesMedia, pagesOrigin, pagesStart } from '../pages'
import { memberKeyOf } from './Conversa'
import { KeyboardForm } from './Perfil'
import { byAuthor } from '../feiraClient'
import { CAT_LABELS, KIND_LABELS, UNIT_LABELS } from '../feira'
import {
  EDIT_CONFLICT, FIRST_EDIT_NOTE, MAX_PHOTOS, UNKNOWN_EDIT, editModel, firstEdit, holdsPublication, identityOf, keptPhotos, maskPriceText, ownerDest,
  photoRoom, photosFor, pickListing, priceFieldLabel, priceModeChoices, retryUsable, submitEdit, unitChoices, updateForm
} from '../feiraCompose'
import { validDescriptor } from '../media/fetch'
import { pickImages } from '../media/attach'
import { encodeFile } from '../media/encode'
import { revokeUrl, urlFromBytes } from '../media/display'
import { Btn, ErrorText, Field, Label, Soft, Spinner, errorText } from '../ui'
import { ListingPhotoGrid } from '../ui/ListingPhotoGrid'
import { moveById } from '../photoOrder'
import { removeById, restoreRemoved } from '../photoUndo'
import { Pill } from '../ui/Pill'
import { TopBar } from '../ui/TopBar'
import { ErrorState } from '../ui/States'
import { useStyles } from '../ui/ThemeProvider'
import { space } from '../ui/theme'
import { useKeyboardOpen } from '../ui/keyboardAvoid'

const { feira, MAX_TEXT } = rpc

const MAX_LOAD_PAGES = 5
const UNDO_MS = 8000
const NEW_PHOTOS_NOT_HOSTED = 'Fotos novas só podem ser publicadas na versão web.'
const NOT_OWNER = 'Só quem publicou este anúncio pode editá-lo.'

const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

let lastPhotoId = 0
const nextPhotoId = () => 'new:' + (++lastPhotoId)

// The listing as its owner's own source holds it, or null.
async function loadModel (request, dest, author, seq) {
  if (dest.kind === 'personal') {
    let before
    for (let i = 0; i < MAX_LOAD_PAGES; i++) {
      const r = await request('listing.mine', before === undefined ? {} : { before })
      const hit = pickListing(r && r.items, seq)
      if (hit) return editModel(hit, { author })
      if (!r || r.next === null || r.next === undefined) return null
      before = r.next
    }
    return null
  }
  let cursor = null
  for (let i = 0; i < MAX_LOAD_PAGES; i++) {
    const r = await byAuthor(request, author, cursor)
    if (!r.ok) throw new Error(r.off ? 'A Feira não está aberta nesta instalação.' : 'Não foi possível abrir o anúncio. Tente de novo.')
    const hit = pickListing(r.items, seq)
    if (hit) return editModel(hit)
    if (r.next === null || r.next === undefined) return null
    cursor = r.next
  }
  return null
}

function Chips ({ options, value, onPick, disabled }) {
  const styles = useStyles(makeStyles)
  return (
    <View style={styles.chips}>
      {options.map((o) => (
        <Pill key={String(o.value)} label={o.label} filled={o.value === value} disabled={disabled} onPress={() => onPick(o.value)} />
      ))}
    </View>
  )
}

export default function AnuncioEditar ({ author, seq, me = null, actingPage = null, onBack, onSaved }) {
  const styles = useStyles(makeStyles)
  const insets = useSafeAreaInsets()
  // The open keyboard already covers the gesture bar; its inset would leave a band between the bar and the keyboard.
  const keyboardOpen = useKeyboardOpen()
  const node = useNode()
  const nodeRef = useRef(node)
  nodeRef.current = node
  const dest = ownerDest({ author, seq }, { me, actingPage })
  const identity = dest === null ? null : identityOf(dest)
  const identityRef = useRef(identity)
  identityRef.current = identity

  const [model, setModel] = useState(null)
  const [form, setForm] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [loadTick, setLoadTick] = useState(0)
  const [photos, setPhotos] = useState([])
  const photosRef = useRef(photos)
  photosRef.current = photos
  const thumbsRef = useRef(new Map())
  const [encoding, setEncoding] = useState(false)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const [error, setError] = useState('')
  const [field, setField] = useState('')
  const [note, setNote] = useState('')
  // The photo just removed, { item, index }: kept (with its thumbnail) until
  // the undo runs out, another photo goes, or the form is saved or reloaded.
  const [undo, setUndo] = useState(null)
  const undoRef = useRef(null)
  const undoTimer = useRef(null)
  const [conflict, setConflict] = useState(false)
  // An uncertain send: { retry, identity }. Only a press calls retry.
  const [pending, setPending] = useState(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const media = node.media && typeof node.media.upload === 'function' ? node.media : null
  const online = node.online !== false
  const asPage = dest !== null && dest.kind === 'page'
  const canAttach = typeof pickImages === 'function' && (media !== null || asPage) && online
  const locked = pending !== null || sending || conflict

  const dropThumbs = useCallback(() => {
    for (const url of thumbsRef.current.values()) revokeUrl(url)
    thumbsRef.current.clear()
  }, [])

  useEffect(() => {
    if (dest === null || typeof author !== 'string' || !Number.isSafeInteger(seq)) { setLoading(false); return undefined }
    let live = true
    setLoading(true)
    setLoadError('')
    loadModel(nodeRef.current.request, dest, author, seq).then((m) => {
      if (!live) return
      if (m === null) { setLoadError('Este anúncio não está mais disponível.'); return }
      clearTimeout(undoTimer.current)
      undoRef.current = null
      setUndo(null)
      dropThumbs()
      setModel(m)
      setForm(m.form)
      setPhotos(keptPhotos(m, identityRef.current))
      setConflict(false)
      setPending(null)
      setError('')
      setField('')
    }, (err) => {
      if (live) setLoadError(errorText(err))
    }).finally(() => {
      if (live) setLoading(false)
    })
    return () => { live = false }
  }, [author, seq, dest && dest.kind, loadTick])

  // New photos' descriptors are valid only for the identity that uploaded
  // them; a pending retry only for the identity that signed it.
  useEffect(() => {
    setPhotos((list) => photosFor(list, identity))
    setPending((p) => (p !== null && p.identity !== identity ? null : p))
  }, [identity])

  useEffect(() => () => {
    clearTimeout(undoTimer.current)
    dropThumbs()
  }, [dropThumbs])

  if (dest === null) {
    return (
      <View style={styles.flex}>
        <TopBar title='Editar anúncio' onBack={onBack} />
        <View style={styles.body}><Soft>{NOT_OWNER}</Soft></View>
      </View>
    )
  }
  if (model === null || form === null) {
    return (
      <View style={styles.flex}>
        <TopBar title='Editar anúncio' onBack={onBack} />
        {loading
          ? <View style={styles.center}><Spinner /></View>
          : <ErrorState message={loadError || 'Este anúncio não está mais disponível.'} onRetry={() => setLoadTick((n) => n + 1)} />}
      </View>
    )
  }

  const set = (patch) => {
    if (locked) return
    setForm((f) => updateForm(f, patch))
    setField('')
  }

  const attach = async () => {
    if (!canAttach || locked || encoding) return
    let files
    try {
      files = await pickImages(MAX_PHOTOS)
    } catch {
      return
    }
    if (!Array.isArray(files) || files.length === 0) return
    const { take, note: full } = photoRoom(photosRef.current.length, files.length)
    setNote(full)
    if (take === 0) return
    setEncoding(true)
    try {
      // One at a time: decoding big photos in parallel uses a lot of memory.
      for (const file of files.slice(0, take)) {
        let encoded
        try {
          encoded = await encodeFile(file)
        } catch (err) {
          setNote(errorText(err))
          continue
        }
        const id = nextPhotoId()
        let thumb = null
        try {
          thumb = urlFromBytes(encoded.bytes, encoded.mime)
          thumbsRef.current.set(id, thumb)
        } catch {}
        setPhotos((list) => (list.length >= MAX_PHOTOS ? list : [...list, { id, encoded, thumb, descriptor: null, identity: null, retry: null }]))
      }
    } finally {
      setEncoding(false)
    }
  }

  const dropThumb = (id) => {
    revokeUrl(thumbsRef.current.get(id))
    thumbsRef.current.delete(id)
  }

  // The undo ends: the thumbnail of the photo that stayed removed is let go.
  const endUndo = () => {
    clearTimeout(undoTimer.current)
    const held = undoRef.current
    undoRef.current = null
    setUndo(null)
    if (held !== null) dropThumb(held.item.id)
  }

  const removePhoto = (id) => {
    if (locked) return
    const { removed } = removeById(photosRef.current, id)
    if (removed === null) return
    endUndo()
    undoRef.current = removed
    setUndo(removed)
    undoTimer.current = setTimeout(endUndo, UNDO_MS)
    setPhotos((list) => removeById(list, id).list)
  }

  const undoRemove = () => {
    const held = undoRef.current
    if (held === null || locked) return
    clearTimeout(undoTimer.current)
    undoRef.current = null
    setUndo(null)
    if (photosRef.current.length >= MAX_PHOTOS) {
      dropThumb(held.item.id)
      return
    }
    // A descriptor from before a change of identity must not come back with it.
    setPhotos((list) => {
      const next = restoreRemoved(list, held, MAX_PHOTOS)
      // The list can fill up between the check above and this updater: then the
      // photo did not come back and nothing else would free its thumbnail.
      if (!next.some((item) => item && item.id === held.item.id)) dropThumb(held.item.id)
      return photosFor(next, identityRef.current)
    })
  }

  // The same photo objects in a new order: nothing is encoded or uploaded again.
  // Applied to the newest list, so a photo that lands mid-tap is kept.
  const movePhoto = (id, delta) => {
    if (locked) return
    setPhotos((list) => moveById(list, id, delta))
  }

  // One photo as the page: its own statement and the raw bytes.
  const uploadForPage = async (page, p) => {
    if (typeof p.retry === 'function') return (await p.retry()).descriptor
    const { encoded } = p
    const n = nodeRef.current
    const member = await memberKeyOf(n.request, n)
    const origin = pagesOrigin(n)
    const { nonce } = await pagesStart({ member, action: 'media', page, origin })
    const op = { sha256: hexOf(sha256(encoded.bytes)), mime: encoded.mime, width: encoded.width, height: encoded.height, bytes: encoded.bytes.byteLength }
    const signed = await n.request('page.sign', { action: 'media', nonce, page, op })
    const res = await pagesMedia({ member, nonce, page, op, signature: signed.signature, bytes: encoded.bytes, origin })
    return res.descriptor
  }

  const uploadOne = (p, to) => {
    if (to.kind === 'page') return uploadForPage(to.page, p)
    if (media === null) throw new Error(photoBlockText(nodeRef.current, NEW_PHOTOS_NOT_HOSTED))
    const { encoded } = p
    return media.upload({ bytes: encoded.bytes, mime: encoded.mime, width: encoded.width, height: encoded.height })
  }

  const send = async (req) => {
    const n = nodeRef.current
    if (req.method) return n.request(req.method, req.params)
    const member = await memberKeyOf(n.request, n)
    return actAs(n, { member, action: req.action, page: req.page, op: req.op })
  }

  const settle = (answer) => {
    clearTimeout(undoTimer.current)
    undoRef.current = null
    setUndo(null)
    dropThumbs()
    setPending(null)
    // A form left before its answer arrived is gone: the late answer must not
    // pop whatever screen is on top now.
    if (alive.current && typeof onSaved === 'function') onSaved({ answer, author, seq })
  }

  const save = async () => {
    if (sendingRef.current || pending !== null || conflict || encoding) return
    // Saving lowers the keyboard so the result and any error stay reachable.
    Keyboard.dismiss()
    sendingRef.current = true
    setSending(true)
    setError('')
    setField('')
    try {
      const r = await submitEdit({ model, form, dest, photos: photosRef.current }, {
        uploadOne,
        validDescriptor,
        currentIdentity: () => identityRef.current,
        send
      })
      setPhotos(r.photos.map((p) => ({ ...p, thumb: thumbsRef.current.get(p.id) || null })))
      if (r.ok) { settle(r.answer); return }
      if (r.field) setField(r.field)
      setError(typeof r.error === 'string' ? r.error : errorText(r.error))
      if (r.conflict === true) setConflict(true)
      if (holdsPublication(r) && r.identity === identityRef.current) setPending({ retry: typeof r.retry === 'function' ? r.retry : null, identity: r.identity })
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const retry = async () => {
    if (sendingRef.current || !retryUsable(pending, identityRef.current)) return
    sendingRef.current = true
    setSending(true)
    setError('')
    try {
      settle(await pending.retry())
    } catch (err) {
      setError(errorText(err))
      // A refusal ends the pending send; an unknown outcome keeps it.
      if (!(err && err.uncertain === true)) setPending(null)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const discard = () => {
    if (sending) return
    setPending(null)
    setError('')
  }

  const reload = () => {
    if (sending) return
    setLoadTick((n) => n + 1)
  }

  const procura = form.kind === 'procura'
  const units = unitChoices(form)
  const errorOf = (name) => (field === name ? error : '')
  // A choice row has no input to tie its error to, so it is drawn under it.
  const fieldError = (name) => (errorOf(name) !== '' ? <ErrorText announce>{error}</ErrorText> : null)

  return (
    <View style={styles.flex}>
      <TopBar title={asPage ? 'Editar anúncio da página' : 'Editar anúncio'} onBack={onBack} />
      <KeyboardForm inWindow>
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps='handled'>
          {firstEdit(model) ? <Soft>{FIRST_EDIT_NOTE}</Soft> : null}

          <Label>Tipo</Label>
          <Soft>{(KIND_LABELS[model.kind] || '') + '. O tipo não muda depois de publicado.'}</Soft>

          <Field label={procura ? 'O que você procura' : 'Título'} value={form.title} onChangeText={(title) => set({ title })} maxLength={feira.MAX_LISTING_TITLE} editable={!locked} error={errorOf('title')} />
          <Field label='Descrição' value={form.text} onChangeText={(text) => set({ text })} multiline maxLength={MAX_TEXT} editable={!locked} error={errorOf('text')} />

          <Label>{priceFieldLabel(form.kind)}</Label>
          <Chips options={priceModeChoices(form.kind).map((m) => ({ value: m.mode, label: m.label }))} value={form.priceMode} onPick={(priceMode) => set({ priceMode })} disabled={locked} />
          {form.priceMode === 'valor'
            ? <Field label={procura ? 'Até (R$)' : 'Valor (R$)'} value={form.priceText} onChangeText={(priceText) => set({ priceText: maskPriceText(priceText) })} placeholder='25,00' keyboardType='numeric' editable={!locked} error={errorOf('price')} />
            : null}
          {form.priceMode === 'valor' ? null : fieldError('price')}
          {units.length > 1
            ? (
              <>
                <Label>Unidade</Label>
                <Chips options={units.map((u) => ({ value: u, label: u === null ? 'Sem unidade' : UNIT_LABELS[u] }))} value={form.unit} onPick={(unit) => set({ unit })} disabled={locked} />
              </>
              )
            : null}
          {fieldError('unit')}

          <Label>Categoria</Label>
          <Chips options={feira.CATS.map((c) => ({ value: c, label: CAT_LABELS[c] || c }))} value={form.cat} onPick={(cat) => set({ cat })} disabled={locked} />
          {fieldError('cat')}

          <Field label='Estado (UF)' value={form.uf} onChangeText={(uf) => set({ uf: uf.toUpperCase().slice(0, 2) })} placeholder='SP' editable={!locked} error={errorOf('uf')} />
          <Field label='Cidade' value={form.city} onChangeText={(city) => set({ city })} maxLength={feira.MAX_PLACE} editable={!locked} error={errorOf('city')} />
          <Field label='Bairro (opcional)' value={form.bairro} onChangeText={(bairro) => set({ bairro })} maxLength={feira.MAX_PLACE} editable={!locked} error={errorOf('bairro')} />

          <Label>Fotos</Label>
          <ListingPhotoGrid photos={photos} max={MAX_PHOTOS} locked={locked} canAdd={canAttach && !encoding} onAdd={attach} onRemove={removePhoto} onMove={movePhoto} />
          {undo !== null && !locked
            ? (
              <View style={styles.undo} accessibilityLiveRegion='polite'>
                <Soft>Foto removida.</Soft>
                <Pill label='Desfazer' onPress={undoRemove} />
              </View>
              )
            : null}
          {photos.length === 0 && model.media.length > 0 ? <Soft>Sem fotos: o anúncio fica sem nenhuma foto.</Soft> : null}
          {!canAttach && online && media === null && !asPage ? <Soft>{photoBlockText(node, NEW_PHOTOS_NOT_HOSTED)}</Soft> : null}
          {note !== '' ? <Soft>{note}</Soft> : null}

          {error !== '' && field === '' && !conflict && pending !== null ? <ErrorText>{error}</ErrorText> : null}
          {!online ? <Soft>Sem conexão. Anúncios precisam de internet.</Soft> : null}
          {conflict
            ? (
              <>
                <ErrorText>{EDIT_CONFLICT}</ErrorText>
                <Soft>Recarregar traz a versão atual e descarta o que você mudou aqui.</Soft>
                <Btn label='Recarregar' onPress={reload} pending={loading} disabled={!online} />
              </>
              )
            : null}
          {pending !== null && typeof pending.retry !== 'function' ? <Soft>{UNKNOWN_EDIT}</Soft> : null}
          {pending !== null
            ? (
              <View style={styles.chips}>
                {typeof pending.retry === 'function' ? <Btn label='Tentar de novo' onPress={retry} pending={sending} disabled={!online} /> : null}
                <Btn label='Descartar' secondary onPress={discard} disabled={sending} />
              </View>
              )
            : null}
        </ScrollView>
        {pending === null && !conflict
          ? (
            <View style={[styles.bar, { paddingBottom: keyboardOpen ? space.md : insets.bottom + space.md }]}>
              {error !== '' ? <ErrorText announce>{error}</ErrorText> : null}
              <Btn label='Salvar' block onPress={save} pending={sending} disabled={!online || encoding} />
            </View>
            )
          : null}
      </KeyboardForm>
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  body: { padding: 16, gap: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  undo: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  bar: { padding: 16, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, backgroundColor: colors.bg }
})

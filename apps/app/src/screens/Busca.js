// Busca: the Publicações result list of the Busca tab, rendered under the
// Busca field. `header` is what the Busca tab renders above the list.
//
// Trust model: the seeder's /index/topic answer is only a hint of where to
// look (refs). Every post is read and verified with diary.peek (the entry
// checked against the author's signed log) and the VERIFIED text is checked
// again for the words (assembleSearch); a ref whose post is missing, is not a
// post or lacks the words counts as "unavailable" and is never shown. Names
// come only from verified peek fields, never from the index or from a key.
// The short note is HelpNote HELP.busca.
//
// Cost: one /index/topic, one /index/edits (where the newest edit of each
// post is, so the row shows the current text) and one /index/counts per <= 31
// refs per page (useSocial), well within Caddy's 20 /index requests per 10 s per client;
// the peeks run one at a time (peekAll) as the node allows two in flight.
// A query starts when BuscaGlobal hands one over: on submit, or after the
// typing pause of its debouncePlan (src/buscaGlobal.js), never per keystroke.
//
// Order: date order of the seeder's index, newest first; no ranking, no
// hidden weights. Followed and own authors are included (the search is over
// everything the seeder holds), so a follow here does not remove rows. A page
// can be short or even empty with a moving cursor (the seeder's candidate
// budget): only a null cursor (or a repeated one) ends the list, and an empty
// page offers 'continuar busca' instead of continuing automatically.
//
// Hosted nodes only (the hosted web app and the native app on an
// installation): `node.hosted === true`. Everything is in memory; nothing is persisted. Strangers'
// photos stay no-store through socialRowProps (ARua.js) as in the Espiadinha.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { displayText } from '@varanda/rpc'
import { useNode } from '../node'
import { shouldReloadOnShow } from '../paging'
import { HELP, SHORT } from '../help'
import { fetchTopic, readEdits } from '../indexClient'
import { applyEdits, withEditRefs } from '../postEdit'
import { planPeeks } from '../thread'
import { whoOf } from '../who'
import {
  SEARCH_BUSY, SEARCH_CONTINUE, SEARCH_CONTINUE_BODY, SEARCH_EMPTY_BODY, SEARCH_EMPTY_TITLE, SEARCH_END, SEARCH_ERROR,
  SEARCH_INCOMPLETE_NOTE, SEARCH_INDEXING_NOTE, SEARCH_OFFLINE_MESSAGE,
  SEARCH_UNAVAILABLE, assembleSearch, isLastSearchPage, mergeRefs, searchNotice
} from '../topics'
import { CountsNote, refOf, socialRowProps, useRowPropsCache, useSocial } from './ARua'
import { pruneRows } from '../namesCache'
import { peekAll, useFollowSet } from './Conversa'
import { Soft, errorText, useBottomPad, useVisibleNow } from '../ui'
import { PostRow } from '../ui/PostRow'
import { PostSheetProvider } from '../ui/PostSheetHost'
import { HelpNote } from '../ui/Help'
import { RefreshableList } from '../ui/RefreshableList'
import { EmptyState, ErrorState, ListFooter, SkeletonRow } from '../ui/States'

// Never the names cache: undefined lets a reply mark wait for its parent.
const noProfile = () => undefined

const itemKey = (item) => item.author + ':' + item.seq

// useSocial's ingest arguments for a page of posts: the posts are originals
// at hand; the posts they quote or answer are resolved; no author is followed.
function pageNeeds (items) {
  const local = new Map()
  const shown = []
  const need = []
  for (const item of items) {
    const ref = itemKey(item)
    local.set(ref, item)
    shown.push(ref)
    for (const r of [refOf(item.quote), refOf(item.replyTo)]) if (r !== null) need.push(r)
  }
  return { local, shown, need, authors: [] }
}

// One actions sheet for the whole list instead of two per row.
export default function Busca (props) {
  return <PostSheetProvider><BuscaList {...props} /></PostSheetProvider>
}

function BuscaList ({ query, header, ownKey, avatarOf, active, scrollToTop, refresh, onReply, onReport, onQuote, onOpenThread, onOpenMember, onOpenMention, onOpenEngagers, onOpenQuotes, onFollowsChanged, onFollowed, onSocialChanged, onToast, onClear }) {
  const node = useNode()
  const { request } = node
  const social = useSocial({ ownKey, onToast })
  const { ingest } = social
  // Busca lives under its tab's ScreenVisible provider (BuscaGlobal.js, nested in
  // the tab's App.js provider), so the
  // clock stops while the tab is hidden.
  const now = useVisibleNow(60000)
  const bottomPad = useBottomPad()
  const hosted = node.hosted === true
  const followSet = useFollowSet(request)
  const { follows, load: loadFollows, mark: markFollow } = followSet
  const [state, setState] = useState({
    refs: [],
    items: [],
    next: null,
    atEnd: false,
    loading: false,
    loadingMore: false,
    refreshing: false,
    loadError: '',
    moreError: '',
    unavailable: 0,
    flags: { indexing: false, complete: true },
    loadedAt: null,
    following: new Set()
  })
  const { items, atEnd, loading, loadingMore, refreshing, loadError, moreError, unavailable, flags, loadedAt, following } = state
  const stateRef = useRef(state)
  // Only the latest read may commit; the ref also blocks duplicate end reaches.
  const seqRef = useRef(0)
  const commit = useCallback((patch) => {
    stateRef.current = { ...stateRef.current, ...patch }
    setState(stateRef.current)
  }, [])

  // One page: the index answer (a hint), then every ref read and verified by
  // the node, then the shown items. A superseded read stops peeking early.
  // Each page peeks into its own map: planPeeks asks for every author of the
  // page with the index's hints, and a map shared across pages would keep the
  // first @nome seen (mergePeek), so one revoked meanwhile would survive.
  const readPage = useCallback(async (cursor, alive) => {
    const res = await fetchTopic(query.path, cursor)
    if (!res.ok) {
      if (res.reason === 'not-found') throw new Error(SEARCH_UNAVAILABLE)
      if (res.reason === 'network' || res.reason === 'timeout') throw new Error(SEARCH_OFFLINE_MESSAGE)
      if (res.reason === 'rate-limited') throw new Error(SEARCH_BUSY)
      throw new Error(SEARCH_ERROR)
    }
    const peeked = new Map()
    const edits = await readEdits(res.value.items)
    await peekAll(request, planPeeks({ refs: withEditRefs(res.value.items, edits), authors: res.value.authors }), peeked, alive, true)
    applyEdits(peeked, edits)
    const { items: shown, unavailable: missing } = assembleSearch({
      refs: res.value.items,
      peeked,
      tokens: query.tokens,
      now: Date.now()
    })
    return {
      refs: res.value.items,
      items: shown,
      unavailable: missing,
      next: res.value.next,
      flags: { indexing: res.value.indexing, complete: res.value.complete }
    }
  }, [query, request])

  const loadFirst = useCallback(async () => {
    if (!hosted) return
    const mine = ++seqRef.current
    const alive = () => mine === seqRef.current
    // The follow set is read again with every first page (an unfollow made on
    // a profile while this screen is mounted); errors are ignored by the hook.
    loadFollows()
    commit({
      loading: stateRef.current.loadedAt === null,
      refreshing: stateRef.current.loadedAt !== null,
      loadingMore: false,
      loadError: '',
      moreError: ''
    })
    try {
      const page = await readPage(null, alive)
      if (!alive()) return
      ingest({ ...pageNeeds(page.items), reset: true })
      commit({
        refs: mergeRefs([], page.refs).refs,
        items: page.items,
        next: page.next,
        atEnd: isLastSearchPage(page),
        unavailable: page.unavailable,
        flags: page.flags,
        loadedAt: Date.now(),
        loading: false,
        refreshing: false
      })
    } catch (err) {
      if (!alive()) return
      commit({ loading: false, refreshing: false, loadError: errorText(err) })
    }
  }, [hosted, readPage, commit, ingest, loadFollows])

  const loadMore = useCallback(async () => {
    const current = stateRef.current
    if (!active || !hosted || current.loading || current.refreshing || current.loadingMore || current.atEnd || current.next === null) return
    const mine = ++seqRef.current
    const alive = () => mine === seqRef.current
    const after = current.next
    commit({ loadingMore: true, moreError: '' })
    try {
      const page = await readPage(after, alive)
      if (!alive()) return
      // A repeated cursor ends the list: a protocol failure, never a loop.
      const stuck = page.next === after
      const have = new Set(stateRef.current.items.map(itemKey))
      const fresh = page.items.filter((i) => !have.has(itemKey(i)))
      ingest(pageNeeds(fresh))
      commit({
        refs: mergeRefs(stateRef.current.refs, page.refs).refs,
        items: stateRef.current.items.concat(fresh),
        next: page.next,
        atEnd: isLastSearchPage(page) || stuck,
        unavailable: stateRef.current.unavailable + page.unavailable,
        flags: { indexing: page.flags.indexing, complete: stateRef.current.flags.complete && page.flags.complete },
        loadingMore: false
      })
    } catch (err) {
      if (alive()) commit({ loadingMore: false, moreError: errorText(err) })
    }
  }, [active, hosted, readPage, commit, ingest])

  // A new query (or the first one): start over from the first page.
  useEffect(() => {
    commit({ refs: [], items: [], next: null, atEnd: false, unavailable: 0, loadedAt: null })
    loadFirst()
  }, [loadFirst, commit])

  // Reload rules: a reselect or the tab shown again after 60 s reloads the
  // first page. A refresh bump (a follow, here or elsewhere, or a sent post)
  // only re-reads the follow set: the results do not depend on follows, and
  // a reload would throw away the pages already loaded. The first load is
  // the effect above.
  const previous = useRef({ active, refresh, scrollToTop })
  useEffect(() => {
    const prev = previous.current
    const shown = active && !prev.active
    const reselected = scrollToTop !== prev.scrollToTop
    const changed = refresh !== prev.refresh
    previous.current = { active, refresh: active ? refresh : prev.refresh, scrollToTop }
    if (!active) return
    const current = stateRef.current
    const stale = shouldReloadOnShow({ loadedAt: current.loadedAt, now: Date.now(), fresh: false })
    if ((shown || reselected) && stale && !current.loading && !current.refreshing) loadFirst()
    else if (changed) loadFollows()
  }, [active, refresh, scrollToTop, loadFirst, loadFollows])

  useEffect(() => () => {
    seqRef.current += 1
    previous.current.active = false
    stateRef.current = { ...stateRef.current, loading: false, loadingMore: false, refreshing: false }
  }, [])

  // 'seguir': unlike the rounds, the author's rows stay (search results are
  // not "people you do not follow"). `onFollowed(author)` is an optional hook
  // for a caller that keeps another list of strangers. A failed or uncertain
  // answer is reported, never retried, and the follow set is read once
  // again: it says what really happened. Not after unmount (the query was
  // cleared, or another account unlocked): nothing is left to show it.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const follow = async (author, name, username) => {
    if (stateRef.current.following.has(author)) return
    commit({ following: new Set(stateRef.current.following).add(author) })
    try {
      await request('follow.add', { key: author })
      markFollow(author, true)
      const named = name || username ? ' ' + displayText(whoOf({ name, username }).title) : ''
      if (typeof onToast === 'function') onToast('seguindo' + named)
      if (typeof onFollowed === 'function') onFollowed(author)
      if (typeof onFollowsChanged === 'function') onFollowsChanged()
    } catch (err) {
      if (typeof onToast === 'function') onToast(errorText(err))
      if (mountedRef.current) loadFollows()
    } finally {
      const rest = new Set(stateRef.current.following)
      rest.delete(author)
      commit({ following: rest })
    }
  }

  const notice = searchNotice({ hosted, online: node.online, loadedAt })

  const gone = unavailable > 0
    ? String(unavailable) + (unavailable === 1 ? ' publicação indisponível' : ' publicações indisponíveis')
    : null
  const searchNotes = [flags.indexing && SEARCH_INDEXING_NOTE, !flags.complete && SEARCH_INCOMPLETE_NOTE, gone].filter(Boolean)
  const statusNote = loading ? 'Buscando publicações…' : searchNotes[0] || SHORT.search
  const searchHelp = { ...HELP.busca, paragraphs: [...HELP.busca.paragraphs, ...searchNotes] }
  const top = (
    <View>
      {header}
      {notice === null
        ? (
          <View style={styles.notes}>
            <HelpNote doc={searchHelp}><Soft>{statusNote}</Soft></HelpNote>
            <CountsNote social={social} />
          </View>
          )
        : null}
      {notice === null && items.length > 0 && loadError ? <ErrorState message={loadError} onRetry={loadFirst} pending={refreshing} /> : null}
    </View>
  )

  const footer = (
    <ListFooter
      loading={loadingMore}
      atEnd={loadedAt !== null && atEnd && items.length > 0}
      endText={SEARCH_END}
      error={moreError}
      onRetry={loadMore}
      pending={loadingMore || refreshing}
    />
  )

  let empty
  if (notice === 'offline') {
    empty = <EmptyState icon='olho' title='Sem conexão' body={SEARCH_OFFLINE_MESSAGE} actionLabel='Tentar de novo' onAction={loadFirst} secondaryLabel='Limpar' onSecondary={onClear} />
  } else if (loadError) {
    empty = <EmptyState icon='olho' title='Não foi possível buscar' body={loadError} actionLabel='Tentar de novo' onAction={loadFirst} secondaryLabel='Limpar' onSecondary={onClear} />
  } else if (loadedAt === null) {
    empty = <View accessible accessibilityLabel='Buscando publicações' accessibilityLiveRegion='polite'>{[0, 1, 2].map(row => <SkeletonRow key={row} />)}</View>
  } else if (atEnd) {
    empty = <EmptyState icon='olho' title={SEARCH_EMPTY_TITLE} body={SEARCH_EMPTY_BODY} actionLabel='Limpar' onAction={onClear} secondaryLabel='Tentar de novo' onSecondary={loadFirst} />
  } else {
    // A page with nothing verified yet but a moving cursor: the seeder's
    // candidate budget. No automatic continuation; the person decides.
    empty = <EmptyState icon='olho' title={SEARCH_EMPTY_TITLE} body={SEARCH_CONTINUE_BODY} actionLabel={SEARCH_CONTINUE} onAction={loadMore} secondaryLabel='Limpar' onSecondary={onClear} />
  }

  const reportable = (item) => hosted && typeof onReport === 'function' && typeof ownKey === 'string' && item.author !== ownKey
  const isOwn = (item) => typeof ownKey === 'string' && item.author === ownKey.toLowerCase()
  const known = (item) => follows === null || follows.has(item.author)
  const handlers = { onOpenThread, onOpenMember, onOpenMention, onOpenEngagers, onOpenQuotes, onReply, onQuote, onReport }
  // One renderItem for the list's life, row props from A Rua's cache, and
  // like, repost and follow wrappers made once per row: they read the newest
  // handlers from `ctl` at call time, so a row that skips its render still
  // acts on the latest state.
  const rowCache = useRowPropsCache(items, itemKey, { h: handlers, social })
  const ctl = useRef(null)
  ctl.current = { follow, onSocialChanged }
  const wrappers = useRef(null)
  if (wrappers.current === null) wrappers.current = new Map()
  useEffect(() => {
    pruneRows(wrappers.current, items.map(itemKey))
  }, [items])
  const wrappersOf = (key, row, item) => {
    let entry = wrappers.current.get(key)
    if (!entry) {
      entry = { item, base: null, onLike: undefined, onRepost: undefined, onFollow: undefined }
      entry.onFollow = () => ctl.current.follow(entry.item.author, entry.item.name, entry.item.username)
      wrappers.current.set(key, entry)
    }
    entry.item = item
    // `onSocialChanged` (optional): a like or repost toggled here may also be
    // in another list the caller keeps, whose social cache is then stale.
    const wrap = (fn) => typeof fn === 'function'
      ? () => { fn(); if (typeof ctl.current.onSocialChanged === 'function') ctl.current.onSocialChanged() }
      : fn
    if (entry.base !== row.onLike || entry.baseRepost !== row.onRepost) {
      entry.base = row.onLike
      entry.baseRepost = row.onRepost
      entry.onLike = wrap(row.onLike)
      entry.onRepost = wrap(row.onRepost)
    }
    return entry
  }
  const renderRef = useRef(null)
  const renderItem = useCallback((info) => renderRef.current(info), [])
  renderRef.current = ({ item }) => {
    const key = itemKey(item)
    const row = socialRowProps({ post: item, ref: key, social, profileOf: noProfile, avatarOf, now, ownKey, h: handlers, cache: rowCache, rowKey: key })
    const { onLike, onRepost, onFollow } = wrappersOf(key, row, item)
    return (
      <PostRow
        {...row}
        onLike={onLike}
        onRepost={onRepost}
        onFollow={isOwn(item) || known(item) ? undefined : onFollow}
        followPending={following.has(item.author)}
        onReport={reportable(item) ? row.onReport : undefined}
      />
    )
  }
  const extra = useMemo(() => ({ now, following, follows, social: social.social, avatarOf, ownKey, hosted }), [now, following, follows, social.social, avatarOf, ownKey, hosted])

  return (
    <RefreshableList
      perfId='busca'
      data={items}
      keyExtractor={itemKey}
      renderItem={renderItem}
      extraData={extra}
      ListHeaderComponent={top}
      ListEmptyComponent={empty}
      ListFooterComponent={footer}
      contentContainerStyle={{ paddingBottom: bottomPad }}
      onRefresh={hosted ? loadFirst : undefined}
      refreshing={refreshing}
      // No automatic continuation over an empty list: 'continuar busca' only.
      onLoadMore={active && hosted && !moreError && items.length > 0 ? loadMore : undefined}
      loadingMore={loadingMore}
      loadMoreError={!!moreError}
      atEnd={atEnd}
      scrollToTopSignal={scrollToTop}
    />
  )
}

const styles = StyleSheet.create({
  notes: { paddingHorizontal: 16, paddingBottom: 16, gap: 8 }
})

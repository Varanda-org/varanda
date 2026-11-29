// Membro: a member's profile, pushed above the tabs (App.js screen stack,
// entry { screen: 'membro', key: authorHex, params: { seed } } where the seed
// is { name, username, avatar } from the row tapped). The header is the shared
// ProfileHeader (sunset band with the back control, avatar, name, @nome, bio,
// actions), drawn from the top of the scroll content with its own status inset
// like the Diário. Its data comes from profile.read when the node holds the diary, else
// (hosted web) from a diary.peek of the seeder index's profile/username seq
// hints. Seguindo asks for confirmation before follow.remove;
// 'denunciar a conta' opens the report sheet without a post (hosted web). On
// the hosted web the member's posts and reposts are paged from the index
// (/index/member, newest first) and every one is fetched and verified with
// diary.peek (src/thread.js assembleMember). Natively, or offline, only the
// header shows, with a note. No key is ever shown; every peer string goes
// through displayText (PostRow does it for the rows).
//
// A page (docs/protocol.md section 12) is told by the index hint or the seed
// (`page: true`) or by page.read on a hosted node: the header then shows a
// 'Página' badge and the verified roster. The index hint only says where to
// look; the roster comes from page.read alone and an incomplete read never
// invents admins. Owners and admins can act as the page (actingAs store);
// while acting as a page, Seguir on any other diary is the page's follow.
//
// A closed page shows 'Esta página foi encerrada' and no Seguir or action. A
// moved page (page.read's movedTo, or on a hosted node the successor
// statement once K2's verified origin names the same pair, src/pageMove.js)
// shows a banner that opens the new key and 'Seguir a chave nova', the manual
// way to follow K2. The node also follows K2 by itself, once, after it
// verified the move (Terms 15). K1's posts past the move are not shown.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { displayText } from '@varanda/rpc'
import { perfMarks, useNode } from '../node'
import { useNames } from '../names'
import { readBlockedPeek, useBlocks } from '../blocksProvider'
import { newItemsPillTop, pinnedContentStyle } from '../profileBar'
import { BLOCK_TEXTS } from '../memberBlocks'
import { MUTE_TEXTS } from '../memberMutes'
import { useMutes } from '../mutesProvider'
import { avatarOf } from '../media/avatar'
import { fetchFeiraAuthor, fetchMember, invalidateMember, POSTS_MAX } from '../indexClient'
import { assembleMember, planPeeks } from '../thread'
import { whoOf } from '../who'
import { applyCut, fillState, hideFuture, tilesFromItems } from '../mural'
import * as actingAs from '../actingAs'
import { TEXTS, pagesFollow, pagesFollows, pagesSuccessor } from '../pages'
import { MAX_HOPS, moveOf, pageMoveView, resolveChain, shownUnderCut, successorOf } from '../pageMove'
import { rosterRows } from '../pageRoster'
import { flagOn } from '../garden.js'
import { peekBatches } from '../scraps.js'
import { diaryPeekSlots } from '../engagement'
import { Soft, errorText, useBottomPad, useVisibleNow } from '../ui'
import { FollowPill } from '../ui/FollowPill'
import { OfflineNote } from '../ui/OfflineNote'
import { Pill } from '../ui/Pill'
import { MoreButton } from '../ui/MoreButton'
import { PageNoticeSheet } from '../ui/PageNoticeSheet'
import { Sheet } from '../ui/Sheet'
import { ShareProfile, shareProfileDirect } from '../ui/ShareProfile'
import { buildProfileUrl } from '../profileLink'
import { installationOrigin } from '../installation'
import { pageNoticeStore } from '../pageNoticeStore'
import { syncedPageNoticeStore } from '../onceMarks'
import { onceMember, onceRegistry } from '../onceSync'
import { pageNoticeKey, pageReadKind } from '../pageNotice'
import { ProfileHeader, ProfileStatus } from '../ui/ProfileHeader'
import { AboutCard, useProfileExtra } from '../ui/AboutCard'
import { MoodChip } from '../ui/MoodChip'
import { FanButton } from '../ui/FanButton'
import { TopFriendsRow, useTopFriends } from '../ui/TopFriendsRow'
import { fansCountView } from '../fans.js'
import { extraView } from '../profileExtraView.js'
import { BAR, ProfileBar, usePinnedTabSelect, useProfileBar } from '../ui/ProfileBar'
import { LABELS } from '../dm'
import { COUNTS_INCOMPLETE_NOTE } from '../pessoas'
import { useFollowCounts } from '../useFollowCounts'
import { PostRow } from '../ui/PostRow'
import { PostSheetProvider } from '../ui/PostSheetHost'
import { RefreshableList } from '../ui/RefreshableList'
import { MuralFooter, MuralRow, muralGridRows } from '../ui/MuralGrid'
import { Segmented } from '../ui/Segmented'
import { CommunitiesBox } from '../ui/CommunitiesBox'
import { PublicGroupsBox } from '../ui/PublicGroupsBox'
import { usePublicGroups } from '../usePublicGroups'
import { commonCommunities, communitiesOf, MAX_COMMON_LOOKUPS } from '../communitiesBox'
import { EmptyState, ErrorState, ListFooter, SkeletonRow } from '../ui/States'
import { LARGE_TEXT, space, type } from '../ui/theme'
import { useStyles } from '../ui/ThemeProvider'
import { pagesOn } from '../pageGate'
import { ConfirmTestimonialSheet, RETRACT_TITLE, TESTIMONIALS_TAB, WRITE_UNCERTAIN, WriteTestimonialSheet, ownBlockRef, retractBody, useTestimonialTab, useTestimonials } from './Depoimentos'
import { ratingRefs, ratings } from '../feiraClient'
import { MAX_RATED_LISTINGS, RATINGS_NOTE, collectRatings, summaryLabel } from '../feiraReview'
import { isSeederDown, knownAuthors, memberKeyOf, learnPeeked, peekAll, planWithHints, postAt, refOf, rowProps, useEngagement, useFollowSet, useThreadRowCache } from './Conversa'
import { liveBinding } from './ARua'
import { useMoments, useMomentSeen } from './Momentos'
import { ABOUT_LABEL, MEMBER_SHORTCUTS, aboutEntry, aboutHint, avatarMoments, shortcutList } from '../profileSlim.js'
import { AboutLink, AboutSheet } from '../ui/ProfileAbout'
import { ProfileShortcuts } from '../ui/ProfileShortcuts'
import { buildScreenSnapshot, screenKeepOnlyAuthors, screenWithoutAuthors } from '../screenSnapshot'
import { sameSnapshotBinding } from './Comunidades'
import { clearScreenSnapshot, loadScreenSnapshot, saveScreenSnapshot } from '../screenSnapshotStore'
import { cacheGeneration } from '../localCaches'
import { cachedRowsShown } from '../cachedRows'
import { settleSeeded, settleSpan } from '../paging'

const TABS = [{ id: 'posts', label: 'Publicações' }, { id: 'mural', label: 'Mural' }]
// Depoimentos is the third tab only on a hosted node (node.hosted === true).
const TABS_HOSTED = TABS.concat([TESTIMONIALS_TAB])
const NOT_HOSTED_NOTE = 'Publicações completas disponíveis na versão web, com internet.'
const OFFLINE_NOTE = 'Sem internet: as publicações completas aparecem quando a conexão voltar.'

const BAND = 96

const ROSTER_UNAVAILABLE = 'lista de administradores indisponível'
const PAGE_UNCERTAIN = 'Não sabemos se a mudança foi feita. Confira antes de tentar de novo.'

export function canConverseWithPage ({ page, closed, moved, hosted, enabled }) {
  return page === true && closed !== true && moved !== true && hosted === true && enabled === true
}

// The 'Página' badge text from an index hint, a seed or a page.read answer:
// null for a person. Closed and moved pages say so.
export function pageBadgeLabel (info) {
  if (!info || typeof info !== 'object' || info.page !== true) return null
  if (info.closed === true) return 'Página · encerrada'
  if (info.moved === true || (info.movedTo !== undefined && info.movedTo !== null)) return 'Página · mudou de chave'
  return 'Página'
}

// One community.members read (docs/rpc.md 5.65) of at most this many rows.
const MEMBERS_PAGE = 100
// Past this many pages a community counts as not in common (fail closed).
const MEMBERS_PAGES_MAX = 10
// Same pause as the Diário's list and Comunidades: one read for a burst of
// group events.
const COMMON_DELAY_MS = 800

// One page of a community's members, listed in key order: the person's rows
// on it, and the offset of the next page to read, or null when the person is
// found or cannot be on a later page (the last key sorts after theirs, or the
// list ends).
export function membersPageStep (res, person, offset) {
  const members = res && typeof res === 'object' && Array.isArray(res.members) ? res.members : []
  const hits = members.filter((row) => row !== null && typeof row === 'object' && row.member === person)
  if (hits.length > 0 || members.length === 0 || typeof person !== 'string') return { hits, next: null }
  const last = members[members.length - 1]
  if (last && typeof last.member === 'string' && last.member.toLowerCase() > person.toLowerCase()) return { hits, next: null }
  const next = offset + members.length
  const total = res && Number.isSafeInteger(res.total) ? res.total : 0
  return { hits, next: next < total ? next : null }
}

// Whether a page.read answer is about a page (a person's diary has no roster).
const isPageRead = (r, key) => pageReadKind(r, key) === 'page'

function useActingAs () {
  const [state, setState] = useState(() => actingAs.get())
  useEffect(() => {
    setState(actingAs.get())
    return actingAs.subscribe(() => setState(actingAs.get()))
  }, [])
  return state
}

// The verified Dono / Administradores list. An owner or admin that has a
// verified link is shown with its diary's profile name.
function PageRoster ({ read, names, onOpenMember }) {
  const styles = useStyles(makeStyles)
  if (!read || read.complete === false) return <Text style={styles.rosterSoft}>{ROSTER_UNAVAILABLE}</Text>
  const links = Array.isArray(read.links) ? read.links : []
  const { sections } = rosterRows(read)
  return (
    <View style={styles.roster}>
      {sections.map((section) => (
        <View key={section.title} style={styles.rosterSection}>
          <Text style={styles.rosterTitle}>{section.title}</Text>
          {section.keys.map((key) => {
            const link = links.find((l) => l && l.actor === key)
            const shown = link && typeof link.diary === 'string' ? link.diary : key
            const profile = names.profileOf(shown)
            const who = whoOf(profile)
            const title = displayText(who.title)
            const open = typeof onOpenMember === 'function'
              ? () => onOpenMember(shown, { name: profile ? profile.name : null, username: profile ? profile.username : null })
              : undefined
            return (
              <Pressable
                key={key}
                accessibilityRole='link'
                accessibilityLabel={'ver o perfil de ' + title}
                disabled={!open}
                onPress={open}
                style={({ pressed }) => [pressed && open && styles.pressed]}
              >
                <Text style={styles.rosterName} numberOfLines={1}>{title}</Text>
              </Pressable>
            )
          })}
        </View>
      ))}
    </View>
  )
}

const str = (v) => (typeof v === 'string' && v !== '' ? v : null)

// The posts of `items` that are not peeked yet and must be shown: repost
// originals and quoted posts, as diary.peek params (with the index hints of
// the strangers among their authors, so their names are learned).
async function extraPlan (items, peeked, known, alive) {
  const refs = []
  for (const item of items) {
    const target = item.kind === 'repost' ? item.to : item.quote
    if (!target) continue
    const ref = refOf(target.author, target.seq)
    if (postAt(peeked, ref) === null) refs.push(ref)
  }
  return planWithHints(refs, known, alive)
}

// The post a row shows: the item itself, or a repost's original (from the
// peeks, else from the snapshot's originals while its rows are shown).
function shownPost (item, peeked, seeded = null) {
  if (item.kind !== 'repost') return item
  const ref = refOf(item.to.author, item.to.seq)
  const post = postAt(peeked, ref)
  return post !== null || seeded === null ? post : (seeded.get(ref) || null)
}

// The 'membro' snapshot (../screenSnapshot.js): a followed author's last
// header and first page, painted while profile.read and the member index
// answer. The live page keeps cached rows it cannot account for and holds
// newer posts for the 'ver novidades' pill.
const SNAPSHOT_SAVE_MS = 2000

// Whether the snapshot may be read or written for `author`: followed per the
// node's own answer (`follows`, a Set from follow.list or a confirmed
// follow.add; null while unknown), not blocked, not a page (closed and moved
// pages are pages too) and only while acting as the member. The own diary is
// not a 'membro' entry (the rules refuse the owner).
export function membroSnapshotAllowed ({ author, ownKey, follows, blocked, page, acting }) {
  return typeof author === 'string' && author !== ownKey && follows instanceof Set && follows.has(author) &&
    blocked !== true && page !== true && acting !== null && typeof acting === 'object' && acting.kind === 'me'
}

// What a stored seed does for the block list's load state. Stored rows are
// all someone else's: they wait for the first block.list answer (a block made
// on another device), and a failed list shows none.
export function membroSeedStep (blockLoad) {
  if (blockLoad === 'pending') return 'wait'
  return blockLoad === 'ok' ? 'go' : 'skip'
}

// A first page read again while cached rows are still unverified (a refresh
// after a first page that could not prove them gone): that read settles them
// over its own span instead of dropping or keeping them blindly. Rows the
// earlier pages confirmed go, as on any refresh.
export function settleRefresh ({ current, unverified, items, index, unavailable, settleSpan }) {
  const whole = index.complete !== false && index.indexing !== true
  const pending = new Set(unverified)
  const bySeq = new Map(current.filter((row) => pending.has(String(row.seq))).map((row) => [row.seq, row]))
  for (const row of items) bySeq.set(row.seq, row)
  const r = settleSpan({
    items: [...bySeq.values()].sort((a, b) => b.seq - a.seq),
    unverified,
    page: items,
    complete: whole && unavailable === 0,
    from: null,
    to: index.posts.length > 0 ? { seq: index.posts[index.posts.length - 1] } : null,
    end: whole && index.posts.length < POSTS_MAX,
    keyOf: (i) => String(i.seq),
    compare: (a, b) => a.seq - b.seq
  })
  return { items: r.items, unverified: r.unverified }
}

// Whether the session may write for `owner`: the passkey identity is that
// owner, unlocked and not signed out (A Rua's rule). A lock or sign-out wipes
// the snapshots; a write after it would bring one back.
function sessionAllowsSnapshot (passkey, owner) {
  if (passkey === null || passkey === undefined) return true
  const st = passkey.status
  return st !== null && typeof st === 'object' && st.unlocked === true && st.signedOut !== true &&
    typeof st.publicKey === 'string' && st.publicKey.toLowerCase() === owner
}

// The originals a page's reposts and quotes show, ref -> post item.
function originalsOf (items, peeked) {
  const out = new Map()
  for (const item of items) {
    const target = item.kind === 'repost' ? item.to : item.quote
    if (!target) continue
    const ref = refOf(target.author, target.seq)
    const post = postAt(peeked, ref)
    if (post !== null) out.set(ref, post)
  }
  return out
}

const INITIAL_POSTS = {
  phase: 'loading', // 'loading' | 'ready' | 'error'
  error: '',
  items: [],
  unavailable: 0,
  before: null,
  atEnd: false,
  indexing: false,
  complete: true,
  loadingMore: false,
  moreError: '',
  refreshing: false,
  // Rows painted from the snapshot: shown, never paged. The live page
  // settles them and clears this flag.
  seeded: false,
  // Snapshot rows the live page did not confirm. Hidden until block.list
  // has loaded, and while any author they reveal is blocked.
  unverified: [],
  // Live rows newer than the cached page. The pill offers them; they stay
  // off the list until the person asks.
  newer: 0
}

const postKey = (i) => i.kind + ':' + i.seq
const NO_EXTRA = {}

// One actions sheet for the whole list instead of two per row.
export default function Membro (props) {
  return <PostSheetProvider><MembroList {...props} /></PostSheetProvider>
}

function MembroList ({ entry, ownKey, onBack, onFollowsChanged, onMessage, onReply, onQuote, onReport, onOpenThread, onOpenMember, onOpenMention, onOpenEngagers, onOpenQuotes, onOpenPageSettings, onOpenPeople, onOpenCommunity, onOpenGroup, onOpenListings, onOpenTestimonials, onOpenRecados, onOpenEventos, onOpenVarandinha, onOpenMomentos, onToast, onTabChange }) {
  const styles = useStyles(makeStyles)
  const node = useNode()
  const names = useNames()
  const now = useVisibleNow(60000)
  const bottomPad = useBottomPad()
  const author = entry.key
  const seed = entry.params && entry.params.seed ? entry.params.seed : null
  const full = !!node.hosted && node.online !== false
  const { request } = node
  const { learnMany, resolveMany } = names
  const eng = useEngagement({ request, node, onToast })
  const { follows, load: loadFollows, mark } = useFollowSet(request)
  const [header, setHeader] = useState(() => ({
    name: seed ? str(seed.name) : null,
    username: seed ? str(seed.username) : null,
    bio: null,
    avatar: seed ? avatarOf(seed.avatar) : null,
    verified: false
  }))
  const headerRef = useRef(header)
  const firstHeaderRef = useRef(header)
  const [profilePending, setProfilePending] = useState(true)
  const [posts, setPosts] = useState(INITIAL_POSTS)
  const postsRef = useRef(posts)
  const peekedRef = useRef(new Map())
  const followsRef = useRef(Promise.resolve(new Set()))
  const genRef = useRef(0)
  const moreGenRef = useRef(0)
  const [following, setFollowing] = useState(false)
  // 'posts' | 'mural' | 'depoimentos'. The state lives here, so it survives a
  // visit to a thread.
  const [tab, setTab] = useState('posts')
  const muralPages = useRef(0)
  const { fontScale, height: windowHeight } = useWindowDimensions()
  const [sharing, setSharing] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [pageRead, setPageRead] = useState(null)
  const [pageNotice, setPageNotice] = useState(null)
  // The index's page/closed/moved fields (a hint until page.read answers),
  // and whether page.read said "not a page" (it overrides every hint).
  const [idxHint, setIdxHint] = useState(null)
  const [notPage, setNotPage] = useState(false)
  // { statement, targetRead, chain } for pageMoveView, once the moves are read.
  const [moveInfo, setMoveInfo] = useState(null)
  const [followingNew, setFollowingNew] = useState(false)
  const acting = useActingAs()
  const actingKey = acting.kind === 'page' ? acting.key : null
  const asPageMode = actingKey !== null && actingKey !== author && typeof ownKey === 'string' && pagesOn({ hosted: node.hosted, accountOrigin: node.accountOrigin })
  // null while unknown; the keys the acting page follows.
  const [pageFollows, setPageFollows] = useState(null)
  const [pageFollowsFailed, setPageFollowsFailed] = useState(false)
  const followsSeqRef = useRef(0)
  const followsKeyRef = useRef(null)
  const loadPageFollowsRef = useRef(() => {})
  const nodeRef = useRef(node)
  nodeRef.current = node
  const [tick, setTick] = useState(0)
  const c = useFollowCounts(author, tick)
  const blocks = useBlocks()
  const blockedHere = blocks.has(author)
  const mutes = useMutes()
  const mutedHere = typeof author === 'string' && mutes.has(author.toLowerCase())
  const [muting, setMuting] = useState(false)
  const [unblocking, setUnblocking] = useState(false)
  // Only the communities both people are admitted to, never this person's
  // own list (their interests are sensitive data).
  const [common, setCommon] = useState([])
  // Depoimentos (hosted only): the approved ones in their tab, and the
  // own sealed one to this person, if any. A write or a retraction is
  // remembered here until the index catches up.
  const testimonials = useTestimonials(author, { tick, active: full })
  const [writingTestimonial, setWritingTestimonial] = useState(false)
  const [retractingTestimonial, setRetractingTestimonial] = useState(false)
  const [sentTestimonial, setSentTestimonial] = useState(null)
  // An uncertain write may be published: no second 'Escrever depoimento' on
  // this visit (the person checks Enviados first).
  const [testimonialUncertain, setTestimonialUncertain] = useState(false)
  const [retractedTestimonials, setRetractedTestimonials] = useState(() => new Set())
  const commonGenRef = useRef(0)

  const commitHeader = useCallback((h) => {
    headerRef.current = h
    setHeader(h)
  }, [])
  const commit = useCallback((patch) => {
    postsRef.current = { ...postsRef.current, ...patch }
    setPosts(postsRef.current)
  }, [])

  // ref -> post item of the seeded reposts' and quotes' originals, while
  // those rows are still on screen (seeded, or kept unverified after the
  // live page).
  const seedOriginalsRef = useRef(null)
  // The stored names of the seeded rows' other authors, as names.seedMany
  // pairs. Seeded before the paint, so those rows show name and photo at
  // once; only for authors the cache does not know.
  const [seedNames, setSeedNames] = useState(null)
  const seedMany = names.seedMany
  useLayoutEffect(() => {
    if (seedNames !== null && seedNames.length > 0) seedMany(seedNames)
  }, [seedNames, seedMany])
  // The live first page, whole, so the pill can show it. The list keeps
  // cached rows until that tap, so this is not what is on screen. `before`
  // is kept with it: a later page must not stay the cursor once the list
  // goes back to this page.
  const livePageRef = useRef(null)
  const saveTimerRef = useRef(null)
  // What the snapshot rules read when a seed or a delayed save runs; set on
  // every render below.
  const snapRef = useRef(null)

  // The seed, once follow.list answered for this load: only a followed
  // author, and only while nothing live replaced the header or the rows.
  const seedWaitRef = useRef(null)
  const seedBindingRef = useRef(null)
  const seedSnapshot = useCallback((followSet, alive) => {
    const at = snapRef.current
    if (!alive() || at === null) return
    const step = membroSeedStep(at.blockLoad)
    if (step === 'wait') {
      seedWaitRef.current = { followSet, alive }
      return
    }
    seedWaitRef.current = null
    if (step !== 'go') return
    const acting = actingAs.get()
    if (!membroSnapshotAllowed({ author, ownKey, follows: followSet, blocked: at.blocked, page: at.page, acting })) return
    const binding = liveBinding(ownKey, at.config)
    if (binding === null) return
    const snapshot = loadScreenSnapshot('membro', { ...binding, acting })
    const entry = snapshot !== null && Object.prototype.hasOwnProperty.call(snapshot.body.authors, author) ? snapshot.body.authors[author] : null
    if (entry === null) return
    seedBindingRef.current = binding
    if (!headerRef.current.verified) commitHeader({ ...entry.header, verified: false })
    if (!at.full || postsRef.current.phase !== 'loading') return
    // A block made since the save hides the rows and originals it reaches.
    const blockedRef = (target) => target !== null && typeof target === 'object' && at.blockedKeys.has(target.author)
    const items = entry.items.filter((i) => !blockedRef(i.kind === 'repost' ? i.to : i.quote))
    if (items.length === 0) return
    seedOriginalsRef.current = new Map(Object.entries(entry.originals).filter(([, o]) => !at.blockedKeys.has(o.author)))
    setSeedNames(entry.names.filter((n) => !at.blockedKeys.has(n.author)).map((n) => [n.author, { name: n.name, username: n.username, avatar: n.avatar }]))
    commit({ ...INITIAL_POSTS, phase: 'ready', items, before: entry.before, atEnd: entry.atEnd, seeded: true })
    perfMarks().mark('rows-snapshot:membro')
  }, [author, ownKey, commit, commitHeader])

  // Armed after a live first page with the generation read when that
  // request started. Written SNAPSHOT_SAVE_MS later if the rules still
  // allow it. A wipe since the read refuses the write, and that refusal
  // is not tried again: the next live page arms its own.
  const armSnapshotSave = useCallback((page, gen) => {
    clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      const at = snapRef.current
      if (at === null || !headerRef.current.verified) return
      const acting = actingAs.get()
      if (!membroSnapshotAllowed({ author, ownKey, follows: at.follows, blocked: at.blocked, page: at.page, acting })) return
      if (!sessionAllowsSnapshot(at.passkey, ownKey)) return
      const binding = liveBinding(ownKey, at.config)
      if (binding === null) return
      const id = { ...binding, acting }
      const h = headerRef.current
      const snapshot = buildScreenSnapshot('membro', {
        ...id,
        previous: loadScreenSnapshot('membro', id),
        author,
        header: { name: h.name, username: h.username, bio: h.bio, avatar: h.avatar },
        items: page.items,
        before: page.before,
        atEnd: page.atEnd,
        originals: page.originals,
        names: at.profileOf,
        followed: at.follows,
        blocked: at.blockedKeys
      })
      if (snapshot !== null) saveScreenSnapshot('membro', snapshot, gen)
    }, SNAPSHOT_SAVE_MS)
  }, [author, ownKey])

  // An unfollow or a block here removes the author's entry at once. Acting
  // as a page the member's snapshot cannot be read, so it all goes. Only a
  // block (`block`) also takes the author out of the other kept pages: after
  // an unfollow they stay there as a repost or quote original and a name, as
  // on a follow-list change.
  const dropSnapshotEntry = useCallback((block) => {
    clearTimeout(saveTimerRef.current)
    saveTimerRef.current = null
    const at = snapRef.current
    const binding = liveBinding(ownKey, at === null ? null : at.config)
    if (binding === null) return
    const acting = actingAs.get()
    if (acting.kind !== 'me') {
      clearScreenSnapshot('membro')
      return
    }
    const snapshot = loadScreenSnapshot('membro', { ...binding, acting })
    if (snapshot === null || !Object.prototype.hasOwnProperty.call(snapshot.body.authors, author)) return
    const next = block === true
      ? screenWithoutAuthors(snapshot, [author])
      : screenKeepOnlyAuthors(snapshot, Object.keys(snapshot.body.authors).filter((a) => a !== author))
    if (next === null || Object.keys(next.body.authors).length === 0 || !saveScreenSnapshot('membro', next, cacheGeneration())) clearScreenSnapshot('membro')
  }, [author, ownKey])
  useEffect(() => () => clearTimeout(saveTimerRef.current), [])

  // The header from profile.read (the node holds the diary); false when the
  // node has no showable diary for this key or the read failed.
  const readProfile = useCallback(async () => {
    try {
      const r = await request('profile.read', { authors: [author] })
      const p = (r && Array.isArray(r.profiles) ? r.profiles : []).find((x) => x && typeof x.author === 'string' && x.author.toLowerCase() === author)
      if (!p) return false
      const h = { name: str(p.name), username: str(p.username), bio: str(p.bio), avatar: avatarOf(p.avatar), verified: true }
      commitHeader(h)
      learnMany([[author, { name: h.name, username: h.username, bio: h.bio, avatar: h.avatar }]])
      return true
    } catch {
      return false
    }
  }, [request, author, commitHeader, learnMany])

  // The moves out of the opened page, up to MAX_HOPS keys: each hop needs
  // page.read of its target, which is what verifies a successor statement.
  const resolveMoves = useCallback(async (r, alive) => {
    const entries = new Map()
    let read = r
    for (let hop = 0; hop < MAX_HOPS && read && read.closed !== true; hop++) {
      let statement = null
      if (!read.movedTo && node.hosted === true) {
        try { statement = successorOf(await pagesSuccessor(read.page)) } catch {}
        if (!alive()) return
      }
      const to = read.movedTo && typeof read.movedTo.to === 'string' ? read.movedTo.to : statement ? statement.to : null
      if (to === null || to === author || entries.has(to)) {
        entries.set(read.page, { read, statement })
        break
      }
      let targetRead = null
      try { targetRead = await request('page.read', { key: to }) } catch {}
      if (!alive()) return
      entries.set(read.page, { read, statement, targetRead })
      if (moveOf(read, { statement, targetRead }) === null || !targetRead || targetRead.page !== to) break
      read = targetRead
    }
    const first = entries.get(author) || {}
    setMoveInfo({ statement: first.statement || null, targetRead: first.targetRead || null, chain: resolveChain(author, (k) => entries.get(k) || null) })
  }, [request, author, node.hosted])

  // page.read of the opened key (hosted only): the roster and lifecycle. A
  // failed read keeps what was known (the previous answer, the index hint)
  // and only a successful "not a page" answer clears the page state.
  const readPageInfo = useCallback(async (alive) => {
    let r
    try {
      r = await request('page.read', { key: author })
    } catch {
      return
    }
    if (!alive()) return
    if (isPageRead(r, author)) {
      setPageRead(r)
      setNotPage(false)
      const h = headerRef.current
      learnMany([[author, { name: h.name, username: h.username, page: true, closed: r.closed === true, moved: r.movedTo !== null && r.movedTo !== undefined }]])
      resolveMoves(r, alive)
    } else if (r && r.complete === true) {
      // Only a read that covered the whole diary proves it is not a page; an
      // incomplete one (roster blocks not fetched yet) keeps what is known.
      setPageRead(null)
      setNotPage(true)
    }
  }, [request, author, learnMany, resolveMoves])

  // The header from a peek (verified profile/username fields only).
  const headerFromPeek = useCallback((peek) => {
    if (!peek) return
    const name = peek.profile && typeof peek.profile.name === 'string' ? str(peek.profile.name) : null
    const bio = peek.profile && typeof peek.profile.bio === 'string' ? str(peek.profile.bio) : null
    const username = str(peek.username)
    const avatar = avatarOf(peek.profile && peek.profile.avatar)
    if (name === null && username === null && bio === null && avatar === null) return
    commitHeader({ name, username, bio, avatar, verified: true })
  }, [commitHeader])

  // One page of the member's index (`before` exclusive), peeked and
  // assembled; returns { items, unavailable, index } or throws.
  const readPage = useCallback(async (before, alive, withHeader) => {
    const res = await fetchMember(author, before)
    if (!alive()) return null
    if (!res.ok) {
      const err = new Error(res.reason === 'not-found' ? 'Este perfil não está disponível.' : 'Não foi possível carregar as publicações.')
      err.reason = res.reason
      throw err
    }
    const index = res.value
    setIdxHint(index.page === true ? { page: true, closed: index.closed === true, moved: index.moved === true } : null)
    const peeked = peekedRef.current
    const hints = { [author]: { profileSeq: index.profileSeq, usernameSeq: index.usernameSeq } }
    const refs = index.posts.map((seq) => refOf(author, seq))
    if (withHeader && refs.length === 0) {
      // No posts: peek only the profile/username blocks for the header.
      const seqs = [...new Set([index.profileSeq, index.usernameSeq].filter((s) => Number.isSafeInteger(s) && s >= 1))].sort((a, b) => a - b)
      if (seqs.length > 0) await peekAll(request, planPeeks({ refs: seqs.map((s) => refOf(author, s)), authors: hints }), peeked, alive)
    } else {
      await peekAll(request, planPeeks({ refs, authors: withHeader ? hints : undefined }), peeked, alive, true)
    }
    if (!alive()) return null
    // withHeader: profile.read did not answer in this load, so the newest
    // verified peek is applied.
    if (withHeader) headerFromPeek(peeked.get(author))
    const page = assembleMember({ author, index, peeked })
    const followSet = await followsRef.current
    if (!alive()) return null
    const known = () => knownAuthors({ ownKey, follows: followSet, hinted: hints, peeked })
    await peekAll(request, await extraPlan(page.items, peeked, known(), alive), peeked, alive, true)
    if (!alive()) return null
    // Quotes inside repost originals.
    const originals = page.items.filter((i) => i.kind === 'repost').map((i) => shownPost(i, peeked)).filter(Boolean)
    await peekAll(request, await extraPlan(originals, peeked, known(), alive), peeked, alive, true)
    if (!alive()) return null
    learnPeeked(learnMany, peeked)
    let unavailable = page.unavailable
    const items = page.items.filter((i) => {
      if (shownPost(i, peeked) !== null) return true
      unavailable++
      return false
    })
    return { items, unavailable, index }
  }, [author, request, headerFromPeek, learnMany, ownKey])

  const { readOwn, readCounts, reset } = eng
  const afterPage = useCallback((items, alive) => {
    const peeked = peekedRef.current
    const shown = items.map((i) => shownPost(i, peeked)).filter(Boolean)
    const refs = shown.map((p) => refOf(p.author, p.seq))
    resolveMany([...new Set(shown.map((p) => p.author).concat(shown.filter((p) => p.replyTo).map((p) => p.replyTo.author), shown.filter((p) => p.quote).map((p) => p.quote.author)))])
    readOwn(refs, alive).then(() => readCounts(refs, alive))
  }, [readOwn, readCounts, resolveMany])

  const load = useCallback(async (refreshing = false) => {
    const mine = ++genRef.current
    const alive = () => mine === genRef.current
    commit(refreshing ? { refreshing: true, error: '' } : { ...INITIAL_POSTS })
    // Every load verifies the header again (the fields stay shown meanwhile).
    commitHeader({ ...headerRef.current, verified: false })
    if (!refreshing) setProfilePending(true)
    // follow.list goes first (it was read later in this same load): its
    // answer is what lets a followed author's snapshot be painted while
    // profile.read and the index are still on their way.
    if (!blockedHere) {
      followsRef.current = loadFollows()
      if (!refreshing) followsRef.current.then((set) => seedSnapshot(set, alive))
    }
    const held = await readProfile()
    if (!alive()) return
    setProfilePending(false)
    if (blockedHere) {
      // The name alone, so the block can be undone by a person the screen
      // names. The node refuses this author's posts anyway.
      if (!held) {
        try { headerFromPeek(await readBlockedPeek(request, author)) } catch {}
        if (!alive()) return
      }
      commit({ ...INITIAL_POSTS, phase: 'ready', atEnd: true })
      return
    }
    if (pagesOn({ hosted: node.hosted, accountOrigin: node.accountOrigin })) {
      readPageInfo(alive)
      if (refreshing) loadPageFollowsRef.current()
    }
    if (!full) {
      commit({ phase: 'ready', refreshing: false })
      return
    }
    try {
      // An explicit refresh reads the member index again instead of the
      // cached first page (paging never invalidates: its pages follow it).
      if (refreshing) {
        reset()
        invalidateMember(author)
      }
      peekedRef.current = new Map()
      // Same turn as the request: a wipe while the index is in flight must
      // not arm a write of this page, and a refused write is not retried.
      const gen = cacheGeneration()
      const page = await readPage(null, alive, !held)
      if (!alive() || page === null) return
      const { items, unavailable, index } = page
      // The first page replaces every older one: the Mural fill budget starts
      // over with it.
      muralPages.current = 0
      // A seeded page stays where a short index build, or a page with
      // unreadable posts, cannot say the cached rows are gone. Newer live
      // posts wait on the pill instead of jumping in above them.
      let nextItems = items
      let nextUnverified = []
      let nextNewer = 0
      let nextAtEnd = index.posts.length < POSTS_MAX
      let keepOriginals = false
      if (postsRef.current.seeded) {
        const whole = index.complete !== false && index.indexing !== true
        const r = settleSeeded({
          seeded: postsRef.current.items,
          live: items,
          last: whole && index.posts.length < POSTS_MAX,
          complete: whole && unavailable === 0,
          tail: 'keep',
          // index.posts are seq numbers. The oldest one is the end of the
          // span the index actually read, including posts that did not verify.
          spanEnd: index.posts.length > 0 ? { seq: index.posts[index.posts.length - 1] } : null,
          keyOf: (i) => String(i.seq),
          compare: (a, b) => a.seq - b.seq
        })
        // A page with nothing left to keep (a complete empty one included)
        // replaces the list, as a first page with no seed does.
        if (!r.replace) {
          nextItems = r.items
          nextUnverified = r.unverified
          nextNewer = r.held.length
          if (r.unverified.length > 0 && index.posts.length > 0) nextAtEnd = false
          keepOriginals = nextUnverified.length > 0
        }
      } else if (postsRef.current.unverified.length > 0) {
        const r = settleRefresh({ current: postsRef.current.items, unverified: postsRef.current.unverified, items, index, unavailable, settleSpan })
        nextItems = r.items
        nextUnverified = r.unverified
        if (r.unverified.length > 0 && index.posts.length > 0) nextAtEnd = false
        keepOriginals = nextUnverified.length > 0
      }
      livePageRef.current = {
        items,
        before: index.posts.length > 0 ? index.posts[index.posts.length - 1] : null,
        atEnd: index.posts.length < POSTS_MAX,
        unavailable
      }
      commit({
        phase: 'ready',
        error: '',
        refreshing: false,
        items: nextItems,
        unavailable,
        before: index.posts.length > 0 ? index.posts[index.posts.length - 1] : null,
        atEnd: nextAtEnd,
        indexing: index.indexing,
        complete: index.complete,
        loadingMore: false,
        moreError: '',
        seeded: false,
        unverified: nextUnverified,
        newer: nextNewer
      })
      if (!keepOriginals) seedOriginalsRef.current = null
      perfMarks().mark('rows-live:membro')
      afterPage(items, alive)
      if (index.page !== true && gen === cacheGeneration()) armSnapshotSave({ items, before: index.posts.length > 0 ? index.posts[index.posts.length - 1] : null, atEnd: index.posts.length < POSTS_MAX, originals: originalsOf(items, peekedRef.current) }, gen)
    } catch (err) {
      if (!alive()) return
      // The pill would write into a list the error state hides.
      commit({ phase: 'error', refreshing: false, seeded: false, newer: 0, error: isSeederDown(err) ? 'Sem conexão com o servidor agora.' : (err && err.reason ? err.message : errorText(err)) })
    }
  }, [commit, commitHeader, readProfile, loadFollows, full, reset, readPage, afterPage, readPageInfo, node.hosted, node.accountOrigin, blockedHere, headerFromPeek, request, author, seedSnapshot, armSnapshotSave])

  const loadMore = useCallback(async () => {
    const current = postsRef.current
    if (current.phase !== 'ready' || current.seeded || current.loadingMore || current.refreshing || current.atEnd || current.before === null) return
    const mine = genRef.current
    const moreGen = moreGenRef.current
    const alive = () => mine === genRef.current && moreGen === moreGenRef.current
    commit({ loadingMore: true, moreError: '' })
    try {
      const page = await readPage(current.before, alive, false)
      if (!alive() || page === null) return
      const { unavailable, index } = page
      let items = page.items
      const seen = new Set(postsRef.current.items.map((i) => i.seq))
      const unverified = postsRef.current.unverified
      const whole = index.complete !== false && index.indexing !== true
      let added = 0
      const held = livePageRef.current
      if (postsRef.current.newer > 0 && held !== null) {
        // Rows newer than the newest shown one belong to the live page the
        // pill holds: shown here, they would jump in above the cached rows.
        const top = postsRef.current.items.reduce((max, row) => Math.max(max, row.seq), -Infinity)
        const above = items.filter((row) => row.seq > top)
        if (above.length > 0) {
          items = items.filter((row) => row.seq <= top)
          const heldSeqs = new Set(held.items.map((row) => row.seq))
          const fresh = above.filter((row) => !heldSeqs.has(row.seq))
          added = fresh.length
          const last = index.posts.length > 0 ? index.posts[index.posts.length - 1] : null
          // A page split between the two lists ends the held page at its
          // last held row, so the pill's next read covers the rest again.
          const allHeld = items.length === 0
          livePageRef.current = {
            items: [...held.items, ...fresh].sort((a, b) => b.seq - a.seq),
            before: allHeld && last !== null ? last : above[above.length - 1].seq,
            atEnd: allHeld && last !== null && whole && index.posts.length < POSTS_MAX,
            unavailable: held.unavailable + (allHeld ? unavailable : 0)
          }
        }
      }
      // The page's copy wins on the same seq. Order is seq descending, the
      // same order the index page arrives in.
      const bySeq = new Map(postsRef.current.items.map((row) => [row.seq, row]))
      for (const row of items) bySeq.set(row.seq, row)
      const merged = [...bySeq.values()].sort((a, b) => b.seq - a.seq)
      const settled = settleSpan({
        items: merged,
        unverified,
        page: items,
        complete: whole && unavailable === 0,
        from: { seq: current.before },
        to: index.posts.length > 0 ? { seq: index.posts[index.posts.length - 1] } : null,
        end: whole && index.posts.length < POSTS_MAX,
        keyOf: (i) => String(i.seq),
        compare: (a, b) => a.seq - b.seq
      })
      const live = livePageRef.current
      if (settled.items.length === 0 && postsRef.current.newer > 0 && live !== null && live.items.length > 0) {
        // Every cached row is gone and the page added none: the held live
        // page becomes the list rather than an empty profile over the pill.
        commit({ items: live.items, before: live.before, atEnd: live.atEnd, unavailable: live.unavailable, newer: 0, unverified: [], indexing: index.indexing, complete: index.complete, loadingMore: false })
        seedOriginalsRef.current = null
        return
      }
      // Held rows read engagement now: the pill shows them without a read.
      const needsEngagement = page.items.filter((item) => {
        const key = String(item.seq)
        return !seen.has(item.seq) || (unverified.includes(key) && !settled.unverified.includes(key))
      })
      // A short page ends the list only when the index is whole and nothing
      // cached waits for a later page. An empty page always ends it: the
      // cursor cannot move, so another read would ask the same thing.
      const short = index.posts.length < POSTS_MAX
      commit({
        items: settled.items,
        unverified: settled.unverified,
        unavailable: postsRef.current.unavailable + unavailable,
        before: index.posts.length > 0 ? index.posts[index.posts.length - 1] : current.before,
        atEnd: short && (index.posts.length === 0 || (whole && settled.unverified.length === 0)),
        indexing: index.indexing,
        complete: index.complete,
        loadingMore: false,
        newer: postsRef.current.newer + added
      })
      if (settled.unverified.length === 0) seedOriginalsRef.current = null
      afterPage(needsEngagement, alive)
    } catch (err) {
      if (alive()) commit({ loadingMore: false, moreError: isSeederDown(err) ? 'Sem conexão com o servidor agora.' : (err && err.reason ? err.message : errorText(err)) })
    }
  }, [commit, readPage, afterPage])

  useEffect(() => {
    load(false)
    return () => { genRef.current += 1 }
  }, [load])

  const ownProfile = typeof ownKey === 'string' && author === ownKey
  const postsReady = posts.phase === 'ready' && !posts.seeded
  // Joining or leaving a community anywhere bumps the node's group versions:
  // the box is read again (after a short pause for a burst), keeping what it
  // shows until the new answer, and cleared only for another profile.
  const groupVersions = node.groupVersions
  const commonVersions = useRef(groupVersions)
  const commonFor = useRef(author)
  useEffect(() => {
    const mine = ++commonGenRef.current
    const alive = () => mine === commonGenRef.current
    const delay = groupVersions !== commonVersions.current ? COMMON_DELAY_MS : 0
    commonVersions.current = groupVersions
    if (commonFor.current !== author) {
      commonFor.current = author
      setCommon([])
    }
    if (node.hosted !== true || ownProfile || !postsReady) {
      setCommon([])
      return
    }
    const timer = setTimeout(async () => {
      try {
        const own = communitiesOf(await request('community.list', {}))
        const byCommunity = new Map()
        // One after the other: the browser node serialises requests anyway.
        for (const item of own.slice(0, MAX_COMMON_LOOKUPS)) {
          const rows = []
          let offset = 0
          for (let page = 0; page < MEMBERS_PAGES_MAX && offset !== null; page++) {
            if (!alive()) return
            const res = await request('community.members', { community: item.community, offset, limit: MEMBERS_PAGE })
            const step = membersPageStep(res, author, offset)
            rows.push(...step.hits)
            offset = step.next
          }
          byCommunity.set(item.community, rows)
        }
        if (alive()) setCommon(commonCommunities(own, byCommunity, author).items)
      } catch {}
    }, delay)
    return () => {
      commonGenRef.current += 1
      clearTimeout(timer)
    }
  }, [node.hosted, ownProfile, postsReady, request, author, tick, groupVersions])

  const isPage = !notPage && ((seed && seed.page === true) || (idxHint !== null && idxHint.page === true) || pageRead !== null)
  const namedPage = names.profileOf(author)
  snapRef.current = {
    full,
    follows,
    blocked: blockedHere,
    blockedKeys: blocks.keys instanceof Set ? blocks.keys : new Set(),
    // Any sign of a page (the seed, the index, page.read, a learned name),
    // even one page.read later denies: the snapshot is for people only.
    page: isPage || (seed !== null && seed.page === true) || idxHint !== null || pageRead !== null || (namedPage !== null && typeof namedPage === 'object' && namedPage.page === true),
    config: node.config,
    passkey: node.passkey,
    blockLoad: blocks.loadState,
    profileOf: names.profileOf
  }
  // A seed held for block.list runs once it answers (seedSnapshot checks the
  // load is still the same and nothing live came first).
  useEffect(() => {
    if (membroSeedStep(blocks.loadState) === 'wait') return
    const wait = seedWaitRef.current
    seedWaitRef.current = null
    if (wait !== null) seedSnapshot(wait.followSet, wait.alive)
  }, [blocks.loadState, seedSnapshot])
  // A stored header or rows read for another installation, association or
  // owner never stay, even with the same key: that store was already wiped.
  useEffect(() => {
    const seededWith = seedBindingRef.current
    if (seededWith === null || sameSnapshotBinding(seededWith, liveBinding(ownKey, node.config))) return
    seedBindingRef.current = null
    if (!headerRef.current.verified) commitHeader(firstHeaderRef.current)
    if (postsRef.current.seeded) commit({ ...INITIAL_POSTS })
  }, [node.config, ownKey, commit, commitHeader])
  useEffect(() => {
    if (blockedHere) dropSnapshotEntry(true)
  }, [blockedHere, dropSnapshotEntry])
  const roster = isPage && pageRead !== null ? rosterRows(pageRead) : null
  useEffect(() => {
    if (!roster) return
    const keys = new Set(roster.rows.map((r) => r.key))
    for (const l of Array.isArray(pageRead.links) ? pageRead.links : []) {
      if (l && keys.has(l.actor) && typeof l.diary === 'string') keys.add(l.diary)
    }
    resolveMany([...keys])
  }, [roster, pageRead, resolveMany])

  // The page's follows, signed by memberKeyOf (a core node's delegate, never
  // the diary key). Every read and change belongs to the acting page key
  // it was issued for: a result for another page is ignored. A failed read
  // stays retryable (pull-to-refresh, the pill, the next acting change).
  const loadPageFollows = useCallback(async () => {
    const forKey = followsKeyRef.current
    if (forKey === null) return false
    const seq = ++followsSeqRef.current
    setPageFollowsFailed(false)
    try {
      const rows = await pagesFollows(nodeRef.current, { member: await memberKeyOf(nodeRef.current.request, nodeRef.current), page: forKey })
      if (seq !== followsSeqRef.current || followsKeyRef.current !== forKey) return false
      setPageFollows(new Set(rows.map((f) => f.key)))
      return true
    } catch {
      if (seq === followsSeqRef.current && followsKeyRef.current === forKey) {
        setPageFollows(null)
        setPageFollowsFailed(true)
      }
      return false
    }
  }, [ownKey])
  loadPageFollowsRef.current = loadPageFollows
  followsKeyRef.current = asPageMode ? actingKey : null

  useEffect(() => {
    followsSeqRef.current += 1
    setPageFollows(null)
    setPageFollowsFailed(false)
    if (asPageMode) loadPageFollows()
    return () => { followsSeqRef.current += 1 }
  }, [asPageMode, actingKey, loadPageFollows])

  const togglePageFollow = async () => {
    if (following || pageFollows === null) return
    const forKey = actingKey
    const on = !pageFollows.has(author)
    setFollowing(true)
    try {
      await pagesFollow(nodeRef.current, { member: await memberKeyOf(nodeRef.current.request, nodeRef.current), page: forKey, key: author, on })
      if (followsKeyRef.current === forKey) {
        // A follows read that started before this change must not land on top.
        followsSeqRef.current += 1
        setPageFollows((cur) => {
          const next = new Set(cur || [])
          if (on) next.add(author)
          else next.delete(author)
          return next
        })
      }
      if (typeof onFollowsChanged === 'function') onFollowsChanged()
    } catch (err) {
      if (typeof onToast === 'function') onToast(err && err.uncertain === true ? PAGE_UNCERTAIN : errorText(err))
      // Unknown outcome: the list is read again before the next change.
      if (followsKeyRef.current === forKey) {
        setPageFollows(null)
        await loadPageFollows()
      }
    } finally {
      setFollowing(false)
    }
  }

  const isFollowed = follows !== null && follows.has(author)
  const toggleFollow = async () => {
    if (following || follows === null) return
    const on = !isFollowed
    setFollowing(true)
    try {
      await request(on ? 'follow.add' : 'follow.remove', { key: author })
      mark(author, on)
      if (!on) dropSnapshotEntry(false)
      if (typeof onFollowsChanged === 'function') onFollowsChanged()
    } catch (err) {
      if (typeof onToast === 'function') onToast(errorText(err))
      // Uncertain or failed: read the list again before the next change.
      await loadFollows()
    } finally {
      setFollowing(false)
      setTick((n) => n + 1)
    }
  }

  // The seller's verified ratings over the newest listings (hosted only),
  // read once per opened key; a failure only hides the row.
  const [rated, setRated] = useState(null)
  const ratingsHosted = node.hosted === true
  useEffect(() => {
    setRated(null)
    if (!ratingsHosted || typeof author !== 'string') return undefined
    let live = true
    const read = async () => {
      // The index's hints are enough here: listing.ratings proves each row
      // against the listing itself, so no listing needs a diary read.
      const first = await fetchFeiraAuthor(author)
      if (!live || !first || first.ok !== true) return
      const seqs = first.value.items.map((i) => Number(String(i.ref).slice(author.length + 1))).slice(0, MAX_RATED_LISTINGS)
      const r = await collectRatings({ author, seqs }, {
        refsPage: (cursor) => ratingRefs(author, cursor),
        verify: (q) => ratings(request, q)
      })
      if (live) setRated(r)
    }
    read().catch(() => {})
    return () => { live = false }
  }, [ratingsHosted, author, request])

  const who = whoOf({ name: header.name, username: header.username })
  const own = typeof ownKey === 'string' && author === ownKey
  // Rich profile (hosted only): the about card, the mood while it lives and
  // the band theme. Nothing is read for a page, a blocked person or without a
  // hosted node, and a profile without the records looks as it always did.
  const rich = useProfileExtra({ author, enabled: node.hosted === true && !isPage && !blockedHere, request })
  const extraShown = extraView(rich.held, now)
  const hostedHere = node.hosted === true && !isPage && !blockedHere
  const momentsData = useMoments({ ownKey, active: true, tick })
  const seenState = useMomentSeen()
  const ring = avatarMoments({ data: momentsData, author, ownKey, seen: seenState.seen, now })
  const moments = node.hosted === true && !blockedHere && (own || isFollowed) && typeof onOpenMomentos === 'function' && ring !== null
    ? {
        unseen: seenState.loaded && ring.unseen,
        label: own ? 'seus momentos' : 'momentos de ' + displayText(who.title),
        onPress: () => onOpenMomentos(author)
      }
    : null
  // Read again on a refresh or a group change, like the communities in common.
  const publicGroupsVersion = useMemo(() => ({ tick, groupVersions }), [tick, groupVersions])
  const publicGroups = usePublicGroups(author, { enabled: hostedHere && !own, version: publicGroupsVersion }).rows
  // The seeder's pointer may name a flag that is off, so the row waits for one
  // verified peek of that seq.
  const gardenSeq = rich.index && Number.isSafeInteger(rich.index.garden) ? rich.index.garden : null
  const [gardenOn, setGardenOn] = useState(false)
  useEffect(() => {
    setGardenOn(false)
    if (!hostedHere || gardenSeq === null || typeof author !== 'string') return undefined
    let live = true
    ;(async () => {
      for (const params of peekBatches(author, [gardenSeq])) {
        const peek = await diaryPeekSlots.run(() => (live ? request('diary.peek', params) : null), { front: true })
        if (!live) return
        if (peek && peek.key === author && flagOn(peek.entries, gardenSeq)) { setGardenOn(true); return }
      }
    })().catch(() => {})
    return () => { live = false }
  }, [hostedHere, gardenSeq, author, request])
  const topRead = useTopFriends({ owner: author, ownKey, index: rich.index, request, enabled: hostedHere && !own })
  const topShown = hostedHere && !own && topRead.view && (topRead.view.rows.length > 0 || topRead.view.notice)
  // One visit note per profile view, fire and forget: the node applies every
  // budget and the switch, a failure is never retried and never shown.
  const notedRef = useRef(null)
  useEffect(() => {
    if (!hostedHere || own || !full || typeof ownKey !== 'string' || typeof author !== 'string' || notedRef.current === author) return
    notedRef.current = author
    Promise.resolve().then(() => request('visits.note', { key: author })).catch(() => {})
  }, [hostedHere, own, full, ownKey, author, request])
  const fansView = fansCountView({ fans: rich.index ? rich.index.fans : null, complete: rich.index ? rich.index.complete : false })
  const canReport = full && !own && typeof onReport === 'function' && typeof ownKey === 'string'
  const canBlock = canReport && blocks.available
  const unblock = async () => {
    setUnblocking(true)
    try {
      await blocks.setBlock(author, false)
      if (typeof onToast === 'function') onToast(BLOCK_TEXTS.undone)
    } catch (err) {
      if (typeof onToast === 'function') onToast(errorText(err))
    } finally {
      setUnblocking(false)
    }
  }

  const canMute = canReport && mutes.available && !blockedHere
  const toggleMute = async () => {
    setMuting(true)
    try {
      await mutes.setMute(author.toLowerCase(), !mutedHere)
      if (typeof onToast === 'function') onToast(mutedHere ? MUTE_TEXTS.undone : MUTE_TEXTS.done)
    } catch (err) {
      if (typeof onToast === 'function') onToast(errorText(err))
    } finally {
      setMuting(false)
    }
  }

  const moveView = pageRead !== null ? pageMoveView(pageRead, moveInfo || {}) : null
  const movedView = moveView !== null && moveView.moved ? moveView : null
  const pageMoved = pageRead !== null && ((pageRead.movedTo !== null && pageRead.movedTo !== undefined) || movedView !== null)
  const canAct = isPage && pageRead !== null && (pageRead.isOwner === true || pageRead.isAdmin === true) && pagesOn({ hosted: node.hosted, accountOrigin: node.accountOrigin }) &&
    pageRead.closed !== true && !pageMoved && pageRead.complete !== false
  const actingHere = actingKey === author
  // page.read when it answered, else the index hint, else the seed.
  const lifecycle = pageRead !== null
    ? { closed: pageRead.closed === true, moved: pageMoved }
    : idxHint !== null
      ? { closed: idxHint.closed, moved: idxHint.moved }
      : { closed: !!seed && seed.closed === true, moved: !!seed && (seed.moved === true || (seed.movedTo !== undefined && seed.movedTo !== null)) }
  const badge = pageBadgeLabel({ page: isPage, closed: lifecycle.closed, moved: lifecycle.moved })
  const closedPage = isPage && lifecycle.closed === true
  const canConverse = !own && typeof onMessage === 'function' && canConverseWithPage({
    page: isPage,
    closed: lifecycle.closed,
    moved: lifecycle.moved,
    hosted: node.hosted,
    enabled: pagesOn({ hosted: node.hosted, accountOrigin: node.accountOrigin })
  })
  const openPageConversation = () => {
    const key = pageNoticeKey(author)
    if (!canConverse || key === null) return
    try {
      if (syncedPageNoticeStore(pageNoticeStore(), onceMember(), onceRegistry).getItem(key) === '1') {
        onMessage(author)
        return
      }
    } catch {}
    setPageNotice(author)
  }
  const pageNoticeSheet = (
    <PageNoticeSheet
      open={pageNotice === author && canConverse}
      page={author}
      onClose={() => setPageNotice(null)}
      onContinue={() => {
        if (!canConverse || pageNotice !== author) return
        setPageNotice(null)
        onMessage(author)
      }}
    />
  )
  const listingsRow = node.hosted === true && !(isPage && lifecycle.moved) && typeof onOpenListings === 'function'
  const recadosRow = node.hosted === true && !(isPage && lifecycle.moved) && typeof onOpenRecados === 'function'
  const varandinhaRow = hostedHere && gardenOn && typeof onOpenVarandinha === 'function'
  const eventosRow = node.hosted === true && !(isPage && lifecycle.moved) && typeof onOpenEventos === 'function'
  const openShortcut = (id) => {
    if (id === 'anuncios') onOpenListings(author)
    if (id === 'recados') onOpenRecados(author)
    if (id === 'varandinha') onOpenVarandinha(author)
    if (id === 'eventos') onOpenEventos(author)
  }
  const ratingsRow = ratingsHosted && !(isPage && lifecycle.moved) && rated && rated.summary.count > 0
    ? (
      <View style={styles.listings}>
        <Text accessibilityRole='header' style={styles.rosterName}>Avaliações</Text>
        <Soft>{summaryLabel(rated.summary)}</Soft>
        <Soft>{RATINGS_NOTE}</Soft>
      </View>
      )
    : null
  const newKey = movedView !== null ? movedView.key : null
  const canFollowNew = newKey !== null && movedView.follow && !own && !asPageMode && follows !== null && !follows.has(newKey) && newKey !== ownKey

  // Only on this tap: following K2 is never automatic.
  const followNew = async () => {
    if (followingNew || newKey === null) return
    setFollowingNew(true)
    try {
      await request('follow.add', { key: newKey })
      mark(newKey, true)
      if (typeof onFollowsChanged === 'function') onFollowsChanged()
    } catch (err) {
      if (typeof onToast === 'function') onToast(errorText(err))
      await loadFollows()
    } finally {
      setFollowingNew(false)
    }
  }

  let banner = null
  if (closedPage) {
    banner = <Text style={styles.banner} accessibilityRole='text'>{TEXTS.encerrada}</Text>
  } else if (isPage && lifecycle.moved) {
    banner = (
      <View style={styles.bannerBox}>
        <Text style={styles.banner} accessibilityRole='text'>{TEXTS.movida}</Text>
        {newKey !== null
          ? (
            <View style={styles.bannerRow}>
              {typeof onOpenMember === 'function' ? <Pill label='Ver a página nova' onPress={() => onOpenMember(newKey, { page: true })} /> : null}
              {canFollowNew ? <Pill label='Seguir a chave nova' filled pending={followingNew} onPress={followNew} /> : null}
            </View>
            )
          : null}
      </View>
    )
  }
  const pageNote = badge !== null
    ? (
      <View style={styles.pageNote}>
        <Text style={styles.badge} accessibilityRole='text'>{badge}</Text>
        {banner}
        <PageRoster read={pageRead} names={names} onOpenMember={onOpenMember} />
      </View>
      )
    : null
  const fansIncomplete = hostedHere && fansView.count !== null && fansView.incomplete
  const countsNote = (c.incomplete && (c.seguindo !== null || c.seguidores !== null)) || fansIncomplete ? <View style={styles.countsNote}><Soft>{COUNTS_INCOMPLETE_NOTE}</Soft></View> : null

  const profileUrl = node.hosted === true && author ? buildProfileUrl({ origin: installationOrigin() || globalThis.location?.origin || null, username: header.verified === true ? header.username || null : null, publicKey: author }) : null
  const asPageFollowing = pageFollows !== null && pageFollows.has(author)
  const canTestimonial = node.hosted === true && full && !own && !isPage && typeof ownKey === 'string'
  const canWriteTestimonial = canTestimonial && !testimonialUncertain && !blockedHere
  const myTestimonial = [sentTestimonial, ownBlockRef(testimonials.index, ownKey)].find((r) => typeof r === 'string' && !retractedTestimonials.has(r)) || null
  const tabs = node.hosted === true ? TABS_HOSTED : TABS
  // A tab the node no longer offers (not hosted) falls back to Publicações.
  const shownTab = tabs.some((t) => t.id === tab) ? tab : 'posts'
  // The tab on screen, not the raw state: a tab the node no longer offers shows
  // Publicações, and the publish button follows what is shown.
  useEffect(() => { if (onTabChange) onTabChange(shownTab) }, [shownTab])
  // A profile left on Depoimentos must not hide the button for a later visit
  // to the same entry before it reports again.
  useEffect(() => () => { if (onTabChange) onTabChange(null) }, [])
  const depo = shownTab === 'depoimentos' && full
  const testimonialTab = useTestimonialTab({
    data: testimonials,
    own: false,
    ownKey,
    ownerName: displayText(who.title),
    canWrite: canWriteTestimonial && myTestimonial === null,
    onOpenMember,
    onReport: typeof onReport === 'function' && typeof ownKey === 'string' ? onReport : undefined,
    onRetracted: (ref) => setRetractedTestimonials((set) => new Set(set).add(ref))
  })
  const moreActions = [
    canAct
      ? { icon: actingHere ? 'sair' : 'pessoa', label: actingHere ? 'Deixar de agir como a página' : 'Agir como esta página', onPress: () => (actingHere ? actingAs.me() : actingAs.asPage({ key: author, name: header.name, username: header.username, closed: pageRead.closed })) }
      : null,
    !canAct && actingHere ? { icon: 'sair', label: 'Deixar de agir como a página', onPress: () => actingAs.me() } : null,
    canAct && typeof onOpenPageSettings === 'function' ? { icon: 'engrenagem', label: 'Ajustes da página', onPress: () => onOpenPageSettings(author) } : null,
    !own && asPageMode && !closedPage && !blockedHere
      ? { icon: 'seguir', label: asPageFollowing ? 'Deixar de seguir como a página' : 'Seguir como a página', pending: following, disabled: pageFollows === null, onPress: togglePageFollow }
      : null,
    profileUrl !== null ? { icon: 'compartilhar', label: isPage ? 'Compartilhar página' : 'Compartilhar perfil', onPress: () => { shareProfileDirect(profileUrl).then((done) => { if (!done) setSharing(true) }) } } : null,
    canWriteTestimonial && myTestimonial === null ? { icon: 'lapis', label: 'Escrever depoimento', onPress: () => setWritingTestimonial(true) } : null,
    canTestimonial && myTestimonial !== null ? { icon: 'lixeira', label: 'Retirar depoimento', danger: true, onPress: () => setRetractingTestimonial(true) } : null,
    canReport ? { icon: 'bandeira', label: 'Denunciar a conta', danger: true, onPress: () => onReport({ author, name: header.name, username: header.username }) } : null,
    canMute
      ? { icon: mutedHere ? 'som' : 'mudo', label: mutedHere ? MUTE_TEXTS.unmute : MUTE_TEXTS.mute, pending: muting, onPress: toggleMute }
      : null,
    canBlock
      ? { icon: 'slash', label: blockedHere ? BLOCK_TEXTS.unblock : BLOCK_TEXTS.block, danger: !blockedHere, pending: unblocking, onPress: blockedHere ? unblock : () => blocks.ask({ author, name: header.name, username: header.username }) }
      : null
  ].filter(Boolean)

  // Unverified rows are cached posts of other people: hidden until block.list
  // has loaded, and hidden when any author they reveal is blocked. Live rows
  // already passed the node, so they are drawn as they are.
  const visibleItems = useMemo(() => {
    const pending = posts.unverified
    if (!Array.isArray(pending) || pending.length === 0) return posts.items
    const pendingKeys = new Set(pending)
    const cached = posts.items.filter((item) => pendingKeys.has(String(item.seq)))
    const shown = cachedRowsShown(cached, {
      loadState: blocks.loadState,
      blocked: blocks.keys,
      owner: ownKey,
      authorsOf: (item) => {
        const authors = []
        if (typeof author === 'string') authors.push(author)
        if (item.kind === 'repost' && item.to && typeof item.to.author === 'string') authors.push(item.to.author)
        if (item.quote && typeof item.quote.author === 'string') authors.push(item.quote.author)
        if (item.replyTo && typeof item.replyTo.author === 'string') authors.push(item.replyTo.author)
        return authors
      }
    })
    if (shown.length === cached.length) return posts.items
    const allowed = new Set(shown.map((item) => String(item.seq)))
    return posts.items.filter((item) => !pendingKeys.has(String(item.seq)) || allowed.has(String(item.seq)))
  }, [posts.items, posts.unverified, blocks.loadState, blocks.keys, author, ownKey])

  // The Mural reads the same assembled pages as the posts: never a read of
  // its own, and none at all when the screen is not full (hosted and online).
  const mural = tab === 'mural' && full
  const muralTiles = useMemo(() => {
    if (!mural || posts.phase !== 'ready') return []
    const shown = hideFuture(tilesFromItems(visibleItems), now)
    return applyCut(shown, movedView !== null ? movedView.cut : null)
  }, [mural, posts.phase, visibleItems, now, movedView])
  const muralFill = fillState({ tiles: muralTiles, atEnd: posts.atEnd, pages: muralPages.current })
  // Bounded automatic fill: the next index page is read while the Mural is
  // short of photos, up to the cap. After that only 'Ver mais' reads one.
  useEffect(() => {
    if (!mural) { muralPages.current = 0; return }
    if (posts.phase !== 'ready' || posts.loadingMore || posts.refreshing || posts.moreError) return
    if (muralFill !== 'more') return
    // A page counts only when a read really starts (loadMore skips otherwise).
    const current = postsRef.current
    if (current.seeded || current.atEnd || current.before === null) return
    muralPages.current += 1
    loadMore()
  }, [mural, posts.phase, posts.items, posts.loadingMore, posts.refreshing, posts.moreError, muralFill, loadMore])

  const insets = useSafeAreaInsets()
  // The Segmented is the tabs View's last child, so its top in the list is
  // the tabs slot's bottom less its own height (heights stay right on the web,
  // where onLayout skips a move that does not resize).
  const [tabsBottom, setTabsBottom] = useState(null)
  const [segmentedHeight, setSegmentedHeight] = useState(null)
  const tabsTop = tabsBottom !== null && segmentedHeight !== null ? tabsBottom - segmentedHeight : null
  const bar = useProfileBar(insets.top + BAND, { controlsBottom: insets.top + 52, tabsTop, topInset: insets.top })
  const listRef = useRef(null)
  const selectPinnedTab = usePinnedTabSelect(bar, listRef, shownTab, setTab)
  const head = (
    <>
      <ProfileHeader
        loading={full && profilePending && !header.name && !header.username}
        bandHeight={insets.top + BAND}
        topInset={insets.top}
        onBack={full && bar.interactive ? undefined : onBack}
        bandButtons={null}
        theme={extraShown.theme}
        mood={extraShown.mood ? <MoodChip mood={extraShown.mood} now={now} theme={extraShown.theme} /> : null}
        moments={moments}
        link={aboutEntry({ about: extraShown.about, top: topShown, ratings: ratingsRow !== null && !blockedHere })
          ? <AboutLink label={ABOUT_LABEL} hint={aboutHint(extraShown.about, ratingsRow !== null && !blockedHere ? [summaryLabel(rated.summary)] : [])} onPress={() => setAboutOpen(true)} />
          : null}
        fan={hostedHere && !own && typeof ownKey === 'string' ? <FanButton author={author} ownKey={ownKey} title={displayText(who.title)} page={isPage} blocked={blockedHere} onToast={typeof onToast === 'function' ? onToast : undefined} /> : null}
        rows={blockedHere ? null : <ProfileShortcuts items={shortcutList(MEMBER_SHORTCUTS, { anuncios: listingsRow, recados: recadosRow, varandinha: varandinhaRow, eventos: eventosRow })} onOpen={openShortcut} />}
        avatar={{ name: who.avatarName, publicKey: author, picture: header.avatar, persist: own || isFollowed }}
        title={displayText(who.title)}
        subtitle={who.subtitle ? displayText(who.subtitle) : null}
        bio={header.bio || null}
        counts={[
          {
            label: 'seguindo',
            value: c.seguindo === null ? null : displayText(String(c.seguindo)),
            onPress: typeof onOpenPeople === 'function' ? () => onOpenPeople(author, 'seguindo') : undefined
          },
          {
            label: c.seguidores === 1 ? 'seguidor' : 'seguidores',
            value: c.seguidores === null ? null : displayText(String(c.seguidores)),
            onPress: typeof onOpenPeople === 'function' ? () => onOpenPeople(author, 'seguidores') : undefined
          },
          hostedHere
            ? {
                label: fansView.count === 1 ? 'fã' : 'fãs',
                value: fansView.count === null ? null : displayText(String(fansView.count)),
                onPress: typeof onOpenPeople === 'function' ? () => onOpenPeople(author, 'fas') : undefined
              }
            : null
        ]}
        note={pageNote !== null ? <View>{pageNote}{countsNote}</View> : countsNote}
        actions={[
          !own && asPageMode && !closedPage && !blockedHere
            ? (
              <Pill
                label={pageFollowsFailed ? 'Tentar de novo' : pageFollows !== null && pageFollows.has(author) ? 'Seguindo' : 'Seguir'}
                filled={!pageFollowsFailed && !(pageFollows !== null && pageFollows.has(author))}
                tonal={!pageFollowsFailed && pageFollows !== null && pageFollows.has(author)}
                pending={following}
                disabled={pageFollows === null && !pageFollowsFailed}
                onPress={pageFollowsFailed ? loadPageFollows : togglePageFollow}
              />
              )
            : null,
          !own && !asPageMode && !closedPage && !blockedHere
            ? (
              <FollowPill
                following={follows === null ? null : isFollowed}
                title={displayText(who.title)}
                pending={following}
                disabled={false}
                onFollow={toggleFollow}
                onUnfollow={toggleFollow}
              />
              )
            : null,
          canConverse && !blockedHere
            ? <Pill icon='mensagem' label='Conversar' onPress={openPageConversation} />
            : null,
          !own && !isPage && node.hosted === true && typeof onMessage === 'function' && !blockedHere
            ? <Pill icon='mensagem' accessibilityLabel={LABELS.message} onPress={() => onMessage(author)} />
            : null
        ].filter(Boolean).slice(0, 2)}
        more={<MoreButton title={displayText(who.title)} actions={moreActions} />}
        onTabsLayout={(l) => setTabsBottom(l.y + l.height)}
        tabs={full
          ? (
            <View>
              <CommunitiesBox items={common} title='Comunidades em comum' onOpen={typeof onOpenCommunity === 'function' ? onOpenCommunity : undefined} />
              <PublicGroupsBox items={typeof onOpenGroup === 'function' ? publicGroups : []} title='Grupos públicos' onOpen={onOpenGroup} />
              <View onLayout={(e) => setSegmentedHeight(e.nativeEvent.layout.height)}>
                <Segmented options={tabs} selected={shownTab} onSelect={setTab} />
              </View>
            </View>
            )
          : null}
      />
      <AboutSheet open={aboutOpen} onClose={() => setAboutOpen(false)} title={ABOUT_LABEL}>
        {extraShown.about
          ? (
            <View style={styles.aboutSection}>
              <AboutCard about={extraShown.about} theme={extraShown.theme} />
            </View>
            )
          : null}
        {topShown
          ? (
            <View style={styles.aboutSection}>
              <TopFriendsRow rows={topRead.view.rows} notice={topRead.view.notice} onOpen={typeof onOpenMember === 'function' ? (...args) => { setAboutOpen(false); onOpenMember(...args) } : undefined} loading={topRead.phase === 'loading' && !topRead.view} />
            </View>
            )
          : null}
        {!blockedHere ? ratingsRow : null}
      </AboutSheet>
      {profileUrl !== null
        ? (
          <Sheet open={sharing} onClose={() => setSharing(false)} title={isPage ? 'Compartilhar página' : 'Compartilhar perfil'} closeLabel='Fechar'>
            <View style={styles.shareBody}>
              <ShareProfile url={profileUrl} labels={isPage ? { field: 'link da página', copyLabel: 'copiar link da página', shareLabel: 'compartilhar página' } : undefined} onNotice={typeof onToast === 'function' ? (m) => { setSharing(false); onToast(m) } : undefined} />
            </View>
          </Sheet>
          )
        : null}
      {canTestimonial
        ? (
          <>
            <WriteTestimonialSheet
              open={writingTestimonial}
              to={author}
              name={displayText(who.title)}
              onClose={() => setWritingTestimonial(false)}
              onSent={(result) => {
                if (result && typeof result.ref === 'string') setSentTestimonial(result.ref)
                if (typeof onToast === 'function') onToast('Depoimento enviado. Só aparece no perfil se a pessoa escolher mostrar.')
              }}
              onUncertain={() => {
                setTestimonialUncertain(true)
                if (typeof onToast === 'function') onToast(WRITE_UNCERTAIN)
              }}
            />
            <ConfirmTestimonialSheet
              open={retractingTestimonial}
              title={RETRACT_TITLE}
              body={retractBody(displayText(who.title))}
              confirmLabel='Retirar'
              onConfirm={async () => {
                const ref = myTestimonial
                await request('testimonial.delete', { to: ref, about: author })
                setRetractedTestimonials((set) => new Set(set).add(ref))
              }}
              onClose={() => setRetractingTestimonial(false)}
            />
          </>
          )
        : null}
    </>
  )

  // Before the offline return: hooks run on every render.
  const handlers = { onOpenThread, onOpenMember, onOpenMention, onOpenEngagers, onOpenQuotes, onReply, onQuote, onReport, onMessage, onNotice: onToast }
  const memberWho = useMemo(() => ({ author, name: header.name, username: header.username }), [author, header.name, header.username])
  const rowCache = useThreadRowCache(posts.items.map(postKey), { handlers, eng })
  // The member's own posts carry the header's identity; the copy is kept per
  // post, so the row's cached props stay equal while the names do.
  const shownRef = useRef(new WeakMap())
  const withHeader = (post) => {
    if (post.author !== author) return post
    const name = post.name || header.name
    const username = post.username || header.username
    const hit = shownRef.current.get(post)
    if (hit && hit.name === name && hit.username === username) return hit.shown
    const shown = { ...post, name, username }
    shownRef.current.set(post, { name, username, shown })
    return shown
  }
  // One renderItem for the list's life, whatever the tab: the cells re-render
  // on extraData, and the post rows whose cached props did not change skip.
  const renderRef = useRef(null)
  const renderItem = useCallback((info) => renderRef.current(info), [])
  const muralCols = fontScale >= LARGE_TEXT ? 2 : 3
  const extra = useMemo(() => ({ eng, follows, now, header, muralCols, own, isFollowed, profileOf: names.profileOf }), [eng, follows, now, header, muralCols, own, isFollowed, names.profileOf])

  if (!full) {
    return (
      <View style={styles.flex}>
        <View style={styles.flex}>
          {head}
          {pageNoticeSheet}
          <OfflineNote />
          <View style={styles.note}><Soft>{node.hosted ? OFFLINE_NOTE : NOT_HOSTED_NOTE}</Soft></View>
        </View>
      </View>
    )
  }

  const { phase, error, unavailable, atEnd, indexing, complete, loadingMore, moreError, refreshing, seeded, unverified } = posts
  // K1's blocks past its move are what a leaked key appended: never shown.
  const cut = movedView !== null ? movedView.cut : null
  const shownItems = cut === null ? visibleItems : visibleItems.filter((i) => shownUnderCut(cut, i.seq))
  const notes = []
  if (phase === 'ready' && !indexing && complete === false) notes.push('Algumas publicações podem faltar.')
  if (unavailable > 0) notes.push(unavailable === 1 ? '1 publicação indisponível' : String(unavailable) + ' publicações indisponíveis')

  const listHeader = (
    <View>
      {head}
      <OfflineNote />
      {phase === 'ready' && indexing
        ? <View style={styles.note}><ProfileStatus icon='sinc' label='Ainda montando a lista completa…' /></View>
        : null}
      {notes.length > 0 ? <View style={styles.note}>{notes.map((n) => <Soft key={n}>{n}</Soft>)}</View> : null}
    </View>
  )

  let empty = null
  if (blockedHere && phase !== 'loading') empty = <EmptyState icon='bloquear' title={BLOCK_TEXTS.profileTitle} body={BLOCK_TEXTS.profileBody} />
  else if (phase === 'loading') empty = <View>{[0, 1, 2].map((row) => <SkeletonRow key={row} />)}</View>
  else if (phase === 'error') empty = <ErrorState message={displayText(error)} onRetry={() => { setTick((n) => n + 1); load(false) }} pending={refreshing} />
  else if (unavailable === 0 && atEnd && !indexing && complete !== false) empty = <EmptyState icon='lapis' title='Nenhuma publicação ainda' body={isPage ? 'As publicações desta Página aparecem aqui.' : 'As publicações desta pessoa aparecem aqui.'} />

  const muralRows = muralGridRows(muralTiles, muralCols)
  // A failed page shows only the error row with its retry, not Ver mais too.
  const muralState = seeded ? 'loading' : atEnd ? 'end' : (loadingMore || posts.refreshing || (muralFill === 'more' && !moreError && posts.before !== null)) ? 'loading' : moreError ? 'error' : 'capped'
  // The post a tile came from, seeded as a Publicações row seeds it, so the
  // thread shows it even when the network cannot be read.
  const muralSeed = (tile) => {
    const item = visibleItems.find((i) => i.kind === 'post' && i.author === tile.author && i.seq === tile.seq)
    return item ? { ...item, name: item.name || header.name, username: item.username || header.username } : null
  }
  const renderMural = ({ item }) => (
    <MuralRow item={item} columns={muralCols} persist={own || isFollowed} onOpen={(tile) => onOpenThread({ ref: tile.ref, seed: muralSeed(tile) })} />
  )

  const listFooter = phase !== 'ready'
    ? null
    : mural
      ? (
        <MuralFooter
          count={muralTiles.length}
          state={muralState}
          complete={!indexing && complete !== false}
          onMore={loadMore}
          footer={moreError ? <ListFooter error={moreError} onRetry={loadMore} pending={loadingMore} /> : null}
        />
        )
      : (
        <ListFooter
          loading={loadingMore || seeded}
          atEnd={!seeded && atEnd && shownItems.length > 0}
          endText='Isso é tudo por enquanto.'
          error={moreError}
          onRetry={loadMore}
          pending={loadingMore}
        />
        )

  const renderPost = ({ item }) => {
    const peeked = peekedRef.current
    // A kept cached repost is not in this page's peeks: its original is the
    // one the snapshot stored.
    const fromSeed = seeded || (Array.isArray(unverified) && unverified.includes(String(item.seq)))
    const post = shownPost(item, peeked, fromSeed ? seedOriginalsRef.current : null)
    if (post === null) return null
    return <PostRow {...rowProps({ item: withHeader(post), names, peeked, now, ownKey, follows, eng, handlers, extra: item.kind === 'repost' ? { repostedBy: memberWho } : NO_EXTRA, cache: rowCache, rowKey: postKey(item), originals: fromSeed ? seedOriginalsRef.current : null, strangerPersist: 'copy' })} level={post.replyTo ? 'comment' : 'post'} />
  }
  renderRef.current = depo ? testimonialTab.renderItem : mural ? renderMural : renderPost

  const showNewerPosts = () => {
    const live = livePageRef.current
    if (live === null) return
    moreGenRef.current += 1
    // The live first page replaces the list, as load's does: the Mural fill
    // starts over.
    muralPages.current = 0
    commit({ phase: 'ready', error: '', items: live.items, before: live.before, atEnd: live.atEnd, unavailable: live.unavailable, newer: 0, unverified: [], loadingMore: false, moreError: '' })
    seedOriginalsRef.current = null
    if (listRef.current) listRef.current.scrollToOffset({ offset: 0, animated: true })
  }

  return (
    <View style={styles.flex}>
      <View style={styles.flex}>
        <RefreshableList
          perfId='membro'
          data={depo ? testimonialTab.items : phase === 'ready' ? (mural ? muralRows : shownItems) : []}
          keyExtractor={depo ? testimonialTab.keyExtractor : mural ? (row) => 'm' + row.key : postKey}
          renderItem={renderItem}
          extraData={depo ? testimonialTab.extraData : extra}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={depo || (mural && phase === 'ready') ? null : empty}
          ListFooterComponent={depo ? testimonialTab.footer : listFooter}
          // Always tall enough to scroll the band away: a short list (a small
          // Mural, a tab switch) would otherwise rest with the bar half faded.
          // The 8 pt more tuck the avatar ring, which hangs 48 pt below the
          // band, fully under the 44 pt bar when there is no top inset.
          // Raised further once the tabs are measured, so a tab picked from the
          // pinned copy can always scroll back to the pin boundary.
          contentContainerStyle={pinnedContentStyle({ paddingBottom: bottomPad, minHeight: windowHeight + insets.top + BAND + 8 }, windowHeight, tabsTop, insets.top + BAR)}
          onRefresh={() => { setTick((n) => n + 1); load(true) }}
          refreshing={refreshing}
          onLoadMore={phase === 'ready' && !seeded && !mural && !depo && !atEnd && !moreError ? loadMore : undefined}
          loadingMore={loadingMore}
          loadMoreError={!!moreError}
          atEnd={(atEnd && !seeded) || mural || depo}
          onScrollFrame={bar.handleScrollFrame}
          onDragState={bar.handleDragState}
          listRef={listRef}
          newItemsTop={newItemsPillTop(insets.top, BAR, bar.interactive, bar.pinned && segmentedHeight !== null ? segmentedHeight : 0)}
          newItems={{ label: 'ver novidades', visible: !depo && posts.newer > 0, onPress: showNewerPosts }}
        />
        <ProfileBar bar={bar} topInset={insets.top} title={displayText(who.title)} onBack={onBack} tabs={<Segmented options={tabs} selected={shownTab} onSelect={selectPinnedTab} />} />
        {pageNoticeSheet}
      </View>
      {testimonialTab.sheets}
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.bg },
  note: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xs },
  listings: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.line },
  aboutSection: { paddingHorizontal: space.xl },
  pageNote: { marginTop: 8, gap: 8 },
  badge: { ...type.postMeta, color: colors.ink, fontWeight: '700' },
  banner: { ...type.postName, color: colors.ink },
  bannerBox: { gap: 8 },
  bannerRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  roster: { gap: 6 },
  rosterSection: { gap: 2 },
  rosterTitle: { ...type.postMeta, color: colors.soft },
  rosterName: { ...type.postName, color: colors.ink },
  rosterSoft: { ...type.postMeta, color: colors.soft },
  pressed: { opacity: 0.6 },
  countsNote: { marginTop: space.xs },
  shareBody: { padding: 16, gap: 12 }
})

/* global fetch, AbortController, TextDecoder, __DEV__ */

import rpc from '@varanda/rpc'
import { validGroupImage } from './groupImage.js'
import { isAppClient } from './appClient.js'
import { resolveUrl } from './installation.js'
import { vitrineEnabled } from './vitrine/enabled.js'

const VITRINE = vitrineEnabled({ EXPO_PUBLIC_VARANDA_VITRINE: process.env.EXPO_PUBLIC_VARANDA_VITRINE }, typeof __DEV__ !== 'undefined' && __DEV__)
let vitrineIndex
if (typeof __DEV__ !== 'undefined' && __DEV__ && process.env.EXPO_PUBLIC_VARANDA_VITRINE === '1' && VITRINE) {
  const { vitrineIndex: respond } = require('./vitrine/indexResponder')
  vitrineIndex = (url) => {
    try {
      return respond(url)
    } catch (err) {
      if (err.reason === 'not-found') throw new Failure('not-found')
      if (err.reason === 'status') throw new Failure('status')
      throw err
    }
  }
}

// Client for the seeder index (hosted web only; same origin, served by the
// seeder under /index/*). The index only says where to look (refs, seq hints)
// and how many (counts): every post, name or bio shown is still fetched and
// verified by the node (diary.peek). Its JSON is untrusted, so:
// 1. refs, authors, cursors and seqs are validated before any URL is built
//    (refs and authors are lowercased first; nothing else reaches the path);
// 2. the request omits credentials, refuses redirects, bypasses the HTTP
//    cache and times out after 8 s (AbortController, plus a race in case the
//    fetch ignores the signal);
// 3. only an exact 200 is accepted, and the body is read with a hard cap of
//    65536 bytes (more stops the read and fails);
// 4. the JSON must match the contract's exact key sets and limits, and a
//    fresh copy of only the validated values is returned;
// 5. every request, retries included, goes through one module scheduler:
//    at most 2 in flight and 18 starts per rolling 10 s, under Caddy's
//    `index` zone (20 per 10 s per address) so a busy screen queues instead
//    of tripping 429s; a 429 anyway sets one shared cooldown (Retry-After,
//    honoured in full) during which nothing reaches the network.
//
// Routes: /index/post/<author>/<seq>[/<cursor>],
// /index/roda/<author>/<seq>[/<cursor>], /index/counts/<ref>,...,
// /index/edits/<ref>,..., /index/member/<author>[/<before>],
// /index/topic/<tokens>[/<cursor>],
// /index/likes/<author>/<seq>[/<cursor>] and
// /index/reposts/<author>/<seq>[/<cursor>]. Each likes or reposts item is the
// ref of a like or repost record, which the node still verifies (diary.peek).
// A roda page lists replies of one comment's subtree as { ref, to } hints,
// parents before children; the node still verifies each one (diary.peek)
// and its signed replyTo chain. An older seeder answers it 404 ('not-found').
// The search tokens are already folded words of [a-z0-9] (2..32 chars, at
// most 8) joined by a literal '+' (apps/app/src/topics.js searchPath): this
// module only checks them against the same strict pattern, never folds and
// never percent-encodes them (encodeURIComponent would turn '+' into '%2B',
// which the seeder's raw-URL match refuses).
//
// Result convention (never throws): `{ ok: true, value }` or
// `{ ok: false, reason }`, reason one of 'invalid-input', 'network',
// 'timeout', 'not-found' (404: not indexed, or author not served; on the
// topic route: a seeder without that route, or a malformed path: an
// unknown word is a 200 with an empty list), 'status', 'too-large',
// 'malformed', or 'rate-limited' (then with a numeric `retryAfterMs`: the
// cooldown still left). The URL builders return null for bad input. Every
// fetch function takes injectable deps
// `{ fetch, timeoutMs, now, setTimeout, clearTimeout, sleep }`; the clock
// ones drive the queue, the cooldown, the cache TTL and the 8 s timeout.
//
// fetchGroupImages and fetchGroupAbouts return Maps, empty on any failure.
//
// Groups: /index/group/<G>[/<after>], /index/groups/<D>,
// /index/community/<C>. Same transport, scheduler and budget; never cached.
// Legacy discovery, URL builders and validators only (the Vitrine responder
// still answers these; the app fetches none of them):
// /index/group-search/<segment> (the segment as for the account search),
// /index/group-browse/(members|recent|trending) lists at most 20
// public groups { group, name, creator, community, communityName,
// writerCount, created, active } in the stated order (members: writerCount
// down; recent: created down, at most 2 per creator; trending: active down,
// 1 <= active <= writerCount; ties by group key up), and
// /index/public-groups/<D>[/<after>] pages, 32 at a time by group key, the
// public groups the diary writes in { group, name, creator, community,
// communityName, writerCount }; `hidden: true` (the person turned the list
// off) comes with no rows and no next. A row out of order is malformed.
// Split discovery (docs/protocol.md "Standalone and community discovery"):
// /index/discover/groups/(members|recent|trending) lists at most 20 public
// standalone groups { group, name, creator, writerCount, created, active }
// with the group-browse orders and rules; /index/discover/communities/
// (members|recent) at most 20 public communities { community, name,
// creator, join, members, created } (members down or created down, ties by
// key up, 'recent' at most 2 per creator); /index/discover/search/<segment>
// (the segment as for the group search) at most 20 groups { group, name,
// writerCount } and 20 communities { community, name, members }; and
// /index/discover/of/<D>[/<after>] pages, 32 at a time by group key, the
// open standalone groups the diary takes part in { group, name, creator,
// writerCount }, with `hidden` as for public-groups. A standalone row never
// carries a community, a key appears once per answer, and one bad row makes
// the whole answer malformed. An older seeder answers 404 ('not-found'):
// there is no fallback to the legacy routes.
// Topic trend: /index/topic-trend lists at most 10 { tag, authors }, tag a
// folded word of [a-z0-9] (2..32 chars), authors down, ties by tag up.
//
// Follows (public): /index/follows/<author> (the two counts) and
// /index/follows/<author>/(seguindo|seguidores)[/<atMs>.<key>]. A
// 'seguidores' item points at the follower's follow block (key = follower),
// a 'seguindo' item at the author's own follow block (key = the followed
// target, seq in the author's diary); the node still verifies each one
// (diary.peek). Never cached: a follow can be undone at any time.
//
// Testimonials (public pointers only, never text): /index/testimonials/<owner>.
// A `shown` row names the owner's show block (seq) and the writer's block
// (from, wseq); a `pending` row a writer block not shown yet. The node still
// fetches and verifies every block (diary.peek). Never cached: a writer can
// revoke and the owner can remove at any time.
// Feira (docs/protocol.md section 15, "The seeder's Feira routes"):
// /index/feira/<uf>/<city>/<kind>/<cat>[/<words>][/<cursor>],
// /index/feira/autor/<D>[/<cursor>] and /index/feira/avaliacoes/<D>[/<cursor>].
// The UF is asked upper case and sent lower case (the seeder's route regex);
// the city key arrives already folded (@varanda/rpc feira.cityKey) and is
// only checked. Items are hints { ref, status, statusSeq, editSeq } (ratings:
// { ref }), never cached: a status or an edit can change at any time. A 404
// also means the installation has the Feira off.
//
// Account search, GET /index/search/<segment>: the segment arrives already
// folded by the caller (1..4 tokens [a-z0-9]{1,20} joined by '-', at least 2
// characters in all); it is checked here, never folded, lowercased or
// trimmed.

export const MAX_BODY_BYTES = 65536
export const TIMEOUT_MS = 8000
export const COUNTS_MAX = 31
export const REPLIES_MAX = 50
export const RODA_MAX = 50
export const QUOTES_MAX = 50
export const POSTS_MAX = 100
export const SEARCH_MAX = 20
export const TOPIC_MAX = 30
// Must equal ENGAGER_PAGE in packages/core/lib/engagement-index.js.
export const ENGAGERS_MAX = 20
export const FOLLOWS_MAX = 20
export const GROUP_WRITERS_MAX = 64
export const GROUPS_MAX = 64
export const GROUP_SEARCH_MAX = 20
export const COMMUNITY_GROUPS_MAX = 32
export const GROUP_BROWSE_MAX = 20
export const PUBLIC_GROUPS_PAGE = 32
export const TOPIC_TREND_MAX = 10
export const TESTIMONIALS_MAX = 64
export const GROUP_NAME_MAX = 80
export const SCRAPS_MAX = 50
export const SCRAP_HIDES_MAX = 1000
export const SCRAP_PER_WRITER_MAX = 20
// Must equal PAGE in packages/core/lib/feira-index.js.
export const FEIRA_MAX = 30
export const MAX_IN_FLIGHT = 2
export const WINDOW_MS = 10000
export const MAX_STARTS = 18
export const MAX_RETRIES = 3
export const DEADLINE_MS = 45000
export const DEFAULT_RETRY_AFTER_MS = 10000
export const MAX_COOLDOWN_MS = 600000
export const MEMBER_TTL_MS = 300000
export const MEMBER_CACHE_MAX = 256
const MEMBERS_MAX = 16

const HEX64 = /^[0-9a-f]{64}$/
const REF = /^([0-9a-f]{64}):([1-9][0-9]*)$/
const CURSOR = /^[0-9]{1,16}\.[0-9a-f]{64}\.[1-9][0-9]{0,14}$/
const SEGMENT = /^[a-z0-9]{1,20}(?:-[a-z0-9]{1,20}){0,3}$/
// 1..8 folded tokens of 2..32 [a-z0-9] chars joined by a literal '+'.
const QUERY = /^[a-z0-9]{2,32}(?:\+[a-z0-9]{2,32}){0,7}$/

const POST_KEYS = ['authors', 'complete', 'indexing', 'likes', 'next', 'parent', 'quotes', 'quotesTotal', 'ref', 'replies', 'repliesTotal', 'reposts']
const RODA_KEYS = ['authors', 'complete', 'indexing', 'items', 'next', 'ref', 'root', 'top', 'total']
const RODA_ITEM_KEYS = ['ref', 'to']
const COUNTS_KEYS = ['complete', 'counts', 'indexing']
const EDITS_KEYS = ['complete', 'edits', 'indexing']
const COUNT_KEYS = ['likes', 'quotes', 'replies', 'reposts']
const MEMBER_KEYS = ['complete', 'indexing', 'length', 'posts', 'postsTotal', 'profileSeq', 'usernameSeq']
const HINT_KEYS = ['profileSeq', 'usernameSeq']
const SEARCH_KEYS = ['complete', 'indexing', 'members', 'more']
const HIT_KEYS = ['author', 'profileSeq', 'usernameSeq']
const EVENTS_KEYS = ['complete', 'indexing', 'next', 'posts', 'total']
const EVENTS_MAX = 30
const TOPIC_KEYS = ['authors', 'complete', 'indexing', 'items', 'next']
const GROUP_KEYS = ['attached', 'community', 'complete', 'creator', 'indexing', 'join', 'kind', 'name', 'next', 'rootServed', 'visibility', 'writers']
const WRITER_KEYS = ['diary', 'key', 'left', 'length', 'seq', 'signed']
// An older seeder sends no `signed`.
const WRITER_KEYS_OLD = ['diary', 'key', 'left', 'length', 'seq']
const GROUPS_KEYS = ['complete', 'groups', 'indexing']
const GROUPS_ROW_KEYS = ['group', 'left', 'seq', 'writer']
const GROUP_SEARCH_KEYS = ['complete', 'groups', 'indexing', 'more']
const GROUP_HIT_KEYS = ['group', 'name', 'writerCount']
const COMMUNITY_KEYS = ['complete', 'creator', 'groups', 'indexing', 'join', 'members', 'name', 'next']
const COMMUNITY_GROUPS_KEYS = ['complete', 'groups', 'indexing', 'next']
const COMMUNITY_ROW_KEYS = ['group', 'join', 'name', 'visibility', 'writerCount']
const GROUP_BROWSE_KEYS = ['complete', 'groups', 'indexing', 'more']
const GROUP_BROWSE_ROW_KEYS = ['active', 'community', 'communityName', 'created', 'creator', 'group', 'name', 'writerCount']
const PUBLIC_GROUPS_KEYS = ['complete', 'groups', 'hidden', 'indexing', 'next']
const PUBLIC_GROUPS_ROW_KEYS = ['community', 'communityName', 'creator', 'group', 'name', 'writerCount']
const TOPIC_TREND_KEYS = ['complete', 'indexing', 'topics']
const TOPIC_TREND_ROW_KEYS = ['authors', 'tag']
const BROWSE_ORDERS = ['members', 'recent', 'trending']
const DISCOVER_GROUPS_KEYS = ['complete', 'groups', 'indexing', 'more']
const DISCOVER_GROUP_ROW_KEYS = ['active', 'created', 'creator', 'group', 'name', 'writerCount']
const DISCOVER_COMMUNITIES_KEYS = ['communities', 'complete', 'indexing', 'more']
const DISCOVER_COMMUNITY_ROW_KEYS = ['community', 'created', 'creator', 'join', 'members', 'name']
const DISCOVER_SEARCH_KEYS = ['communities', 'complete', 'groups', 'indexing', 'moreCommunities', 'moreGroups']
const DISCOVER_SEARCH_GROUP_KEYS = ['creator', 'group', 'name', 'writerCount']
const DISCOVER_SEARCH_COMMUNITY_KEYS = ['community', 'creator', 'members', 'name']
const DISCOVER_OF_KEYS = ['complete', 'groups', 'hidden', 'indexing', 'next']
const DISCOVER_OF_ROW_KEYS = ['creator', 'group', 'name', 'writerCount']
const COMMUNITY_ORDERS = ['members', 'recent']
const TREND_TAG = /^[a-z0-9]{2,32}$/
const ENGAGERS_KEYS = ['authors', 'complete', 'indexing', 'items', 'kind', 'next', 'ref', 'total']
const FOLLOW_COUNTS_KEYS = ['complete', 'indexing', 'seguidores', 'seguindo']
const FOLLOWS_KEYS = ['author', 'authors', 'complete', 'indexing', 'items', 'kind', 'next', 'total']
const FOLLOW_ITEM_KEYS = ['at', 'key', 'seq']
const FANS_COUNT_KEYS = ['count', 'indexing']
const POLL_KEYS = ['complete', 'indexing', 'totals']
const POLL_VOTERS_KEYS = ['authors', 'complete', 'indexing', 'items', 'next', 'total']
const TOP_KEYS = ['back', 'seq']
const TOP_MAX = 8
const FOLLOW_CURSOR_KEYS = ['atMs', 'key']
const TESTIMONIALS_KEYS = ['complete', 'indexing', 'pending', 'shown']
const SHOWN_KEYS = ['from', 'seq', 'wseq']
const PENDING_KEYS = ['from', 'seq']
const SCRAPS_KEYS = ['complete', 'hides', 'indexing', 'next', 'scraps', 'wall']
const SCRAP_ROW_KEYS = ['author', 'followSeq', 'seq']
const FOLLOW_PAIR_KEYS = ['indexing', 'seq']
const SCRAP_CURSOR = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/
const FEIRA_KEYS = ['authors', 'complete', 'indexing', 'items', 'next']
const FEIRA_ITEM_KEYS = ['editSeq', 'ref', 'status', 'statusSeq']
const FEIRA_RATING_KEYS = ['ref']
// packages/core/lib/feira-index.js CITY, with the 2..48 bound of cityKey.
const CITY_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

// --- strict checks (response values are never lowercased or coerced) ---

export function isRef (s) {
  if (typeof s !== 'string') return false
  const m = REF.exec(s)
  if (!m) return false
  const seq = Number(m[2])
  return Number.isSafeInteger(seq) && String(seq) === m[2]
}

export function isCursor (s) {
  return typeof s === 'string' && CURSOR.test(s)
}

const isHex64 = (s) => typeof s === 'string' && HEX64.test(s)
const isCount = (n) => Number.isSafeInteger(n) && n >= 0
const isSeq = (n) => Number.isSafeInteger(n) && n >= 1
const isHint = (n) => n === null || isSeq(n)
const isPollPick = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 3
const isFollowKind = (k) => k === 'seguindo' || k === 'seguidores'

function isCanonicalIso (s) {
  if (typeof s !== 'string') return false
  const d = new Date(s)
  return !Number.isNaN(d.getTime()) && d.toISOString() === s
}

function isFollowCursor (c) {
  return hasExactKeys(c, FOLLOW_CURSOR_KEYS) && isCount(c.atMs) && isHex64(c.key)
}

function isPlain (o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false
  const proto = Object.getPrototypeOf(o)
  return proto === Object.prototype || proto === null
}

function hasExactKeys (o, keys) {
  if (!isPlain(o)) return false
  const got = Object.keys(o).sort()
  return got.length === keys.length && got.every((k, i) => k === keys[i])
}

// An older seeder sends no page hint; a newer one sends `page` and, for a
// page, `closed` and `moved`. Only booleans pass. Only a hint: Membro checks
// with page.read.
const PAGE_HINT_KEYS = ['closed', 'moved', 'page']

// -> { page, closed, moved } (absent = false), or null for a bad shape.
function pageHintOf (o, keys) {
  if (!isPlain(o)) return null
  const extra = []
  for (const k of Object.keys(o)) if (!keys.includes(k)) extra.push(k)
  if (extra.some((k) => !PAGE_HINT_KEYS.includes(k))) return null
  if (keys.some((k) => !Object.prototype.hasOwnProperty.call(o, k))) return null
  for (const k of PAGE_HINT_KEYS) if (k in o && typeof o[k] !== 'boolean') return null
  // No keys at all for a person: absent reads as false.
  return o.page === true ? { page: true, closed: o.closed === true, moved: o.moved === true } : {}
}

// A list of distinct valid refs within `max`, or null.
function refList (v, max) {
  if (!Array.isArray(v) || v.length > max) return null
  const seen = new Set()
  for (const r of v) {
    if (!isRef(r) || seen.has(r)) return null
    seen.add(r)
  }
  return v.slice()
}

// --- input normalisation (lowercase, then the strict check) ---

function inputRef (ref) {
  if (typeof ref !== 'string') return null
  const lower = ref.toLowerCase()
  return isRef(lower) ? lower : null
}

function inputAuthor (author) {
  if (typeof author !== 'string') return null
  const lower = author.toLowerCase()
  return isHex64(lower) ? lower : null
}

// --- URL builders ---

export function postUrl (ref, cursor = null) {
  const r = inputRef(ref)
  if (r === null) return null
  if (cursor !== null && !isCursor(cursor)) return null
  const [author, seq] = r.split(':')
  return resolveUrl('/index/post/' + author + '/' + seq + (cursor === null ? '' : '/' + cursor))
}

// The seq is capped at 15 digits, the seeder's route regex: a longer one
// would come back 404 and read as an older seeder.
export function rodaUrl (ref, cursor = null) {
  const r = inputRef(ref)
  if (r === null) return null
  const [author, seq] = r.split(':')
  if (seq.length > 15) return null
  if (cursor !== null && !isCursor(cursor)) return null
  return resolveUrl('/index/roda/' + author + '/' + seq + (cursor === null ? '' : '/' + cursor))
}

// Duplicates are dropped (first occurrence kept); 1..31 distinct refs.
export function countsUrl (refs) {
  const list = countsInput(refs)
  return list === null ? null : resolveUrl('/index/counts/' + list.join(','))
}

// Same refs as countsUrl.
export function editsUrl (refs) {
  const list = countsInput(refs)
  return list === null ? null : resolveUrl('/index/edits/' + list.join(','))
}

function countsInput (refs) {
  if (!Array.isArray(refs)) return null
  const out = []
  for (const ref of refs) {
    const r = inputRef(ref)
    if (r === null) return null
    if (!out.includes(r)) out.push(r)
  }
  return out.length >= 1 && out.length <= COUNTS_MAX ? out : null
}

export function memberUrl (author, before = null) {
  const a = inputAuthor(author)
  if (a === null) return null
  if (before !== null && !isSeq(before)) return null
  return resolveUrl('/index/member/' + a + (before === null ? '' : '/' + before))
}

// `path`: tokens already folded and joined by topics.js searchPath. Checked
// as is (no folding, no lowercasing, no encoding): anything outside QUERY is
// refused, so nothing but [a-z0-9+] reaches the URL.
export function topicUrl (path, cursor = null) {
  if (typeof path !== 'string' || !QUERY.test(path)) return null
  if (cursor !== null && !isCursor(cursor)) return null
  return resolveUrl('/index/topic/' + path + (cursor === null ? '' : '/' + cursor))
}

// `kind` is taken as is (never lowercased or trimmed). The seq is capped at
// 15 digits here because isRef alone allows up to MAX_SAFE_INTEGER (16).
export function engagersUrl (kind, ref, cursor = null) {
  if (kind !== 'likes' && kind !== 'reposts') return null
  const r = inputRef(ref)
  if (r === null) return null
  const [author, seq] = r.split(':')
  if (seq.length > 15) return null
  if (cursor !== null && !isCursor(cursor)) return null
  return resolveUrl('/index/' + kind + '/' + author + '/' + seq + (cursor === null ? '' : '/' + cursor))
}

export function followCountsUrl (author) {
  const a = inputAuthor(author)
  return a === null ? null : resolveUrl('/index/follows/' + a)
}

export function testimonialsUrl (owner) {
  const o = inputAuthor(owner)
  return o === null ? null : resolveUrl('/index/testimonials/' + o)
}

// Recados: GET /index/scraps/<owner>[/<cursor>] and
// GET /index/follow/<author>/<target>. The seeder only points; the node
// re-reads every pointer.
export function scrapsUrl (owner, cursor = null) {
  const o = inputAuthor(owner)
  if (o === null) return null
  if (cursor !== null && (typeof cursor !== 'string' || !SCRAP_CURSOR.test(cursor))) return null
  return resolveUrl('/index/scraps/' + o + (cursor === null ? '' : '/' + cursor))
}

// Varandinha: GET /index/garden/<owner> and /index/garden/<owner>/rua[/<cursor>].
// Strict lowercase hex64 only; the seeder only points.
const GARDEN_HELP_ROWS = rpc.garden.GARDEN_HELP_ROWS
const GARDEN_STREET_PAGE = rpc.garden.GARDEN_STREET_PAGE
const GARDEN_KEYS = ['complete', 'given', 'helps', 'indexing', 'on', 'state']
const GARDEN_ROW_KEYS = ['author', 'followSeq', 'seq']
const GARDEN_STREET_KEYS = ['complete', 'indexing', 'items', 'next']
const GARDEN_STREET_ITEM_KEYS = ['key', 'on', 'state']
const GARDEN_GIFT_ROWS = rpc.garden.GARDEN_GIFT_ROWS
const GARDEN_SHELF_ROWS = rpc.garden.GARDEN_SHELF_ROWS
const GARDEN_STALL_KEYS = ['complete', 'decor', 'indexing', 'pending', 'shelf']
const GARDEN_PENDING_KEYS = ['author', 'followSeq', 'seq']
const GARDEN_SHELF_KEYS = ['from', 'gseq', 'seq']

export function gardenUrl (owner) {
  return isHex64(owner) ? resolveUrl('/index/garden/' + owner) : null
}

export function gardenStreetUrl (owner, cursor = null) {
  if (!isHex64(owner)) return null
  if (cursor !== null && !isHex64(cursor)) return null
  return resolveUrl('/index/garden/' + owner + '/rua' + (cursor === null ? '' : '/' + cursor))
}

// Barraquinha and Enfeites pointers: GET /index/garden/<owner>/mimos.
export function gardenStallUrl (owner) {
  return isHex64(owner) ? resolveUrl('/index/garden/' + owner + '/mimos') : null
}

// Perfil rico: GET /index/profile/<author>. An open object of pointers; a
// later change adds keys, so a reader ignores the ones it does not know.
export function profileUrl (author) {
  const a = inputAuthor(author)
  return a === null ? null : resolveUrl('/index/profile/' + a)
}

export function followPairUrl (author, target) {
  const a = inputAuthor(author)
  const b = inputAuthor(target)
  if (a === null || b === null) return null
  return resolveUrl('/index/follow/' + a + '/' + b)
}

// An invalid cursor is null, never dropped: dropping it would silently
// restart the list from the top.
export function followsUrl (author, kind, cursor = null) {
  const a = inputAuthor(author)
  if (a === null || !isFollowKind(kind)) return null
  if (cursor !== null && !isFollowCursor(cursor)) return null
  return resolveUrl('/index/follows/' + a + '/' + kind + (cursor === null ? '' : '/' + cursor.atMs + '.' + cursor.key))
}

// Fãs: GET /index/fans/<author>[/<cursor>], newest first, the same cursor as
// the follower list. An invalid cursor is null, never dropped.
export function fansUrl (author, cursor = null) {
  const a = inputAuthor(author)
  if (a === null) return null
  if (cursor !== null && !isFollowCursor(cursor)) return null
  return resolveUrl('/index/fans/' + a + (cursor === null ? '' : '/' + cursor.atMs + '.' + cursor.key))
}

// Eventos: GET /index/events/<author>[/<before>] lists the seqs of the author's
// event posts, newest first (a seeder claim: the node verifies each post).
export function eventsUrl (author, before = null) {
  const a = inputAuthor(author)
  if (a === null) return null
  if (before !== null && !isSeq(before)) return null
  return resolveUrl('/index/events/' + a + (before === null ? '' : '/' + before))
}

// Enquetes: GET /index/poll/<author>/<seq> answers the totals per option (a
// seeder claim); .../<pick>[/<cursor>] lists voter pointers for one option,
// newest first, with the follower-list cursor. An invalid input is null.
export function pollUrl (author, seq) {
  const a = inputAuthor(author)
  if (a === null || !isSeq(seq)) return null
  return resolveUrl('/index/poll/' + a + '/' + seq)
}

export function pollVotersUrl (author, seq, pick, cursor = null) {
  const a = inputAuthor(author)
  if (a === null || !isSeq(seq) || !isPollPick(pick)) return null
  if (cursor !== null && !isFollowCursor(cursor)) return null
  return resolveUrl('/index/poll/' + a + '/' + seq + '/' + pick + (cursor === null ? '' : '/' + cursor.atMs + '.' + cursor.key))
}

// `segment` is already folded by the caller; it is only checked here.
export function searchUrl (segment) {
  if (typeof segment !== 'string' || !SEGMENT.test(segment)) return null
  if (segment.replace(/-/g, '').length < 2) return null
  return resolveUrl('/index/search/' + segment)
}

// /index/group/<G>[/<after>]: both keys lowercased, then checked.
export function groupUrl (group, after = null) {
  const g = inputAuthor(group)
  if (g === null) return null
  let a = null
  if (after !== null) {
    a = inputAuthor(after)
    if (a === null) return null
  }
  return resolveUrl('/index/group/' + g + (a === null ? '' : '/' + a))
}

export function groupsUrl (diary) {
  const d = inputAuthor(diary)
  return d === null ? null : resolveUrl('/index/groups/' + d)
}

export function communityUrl (community) {
  const c = inputAuthor(community)
  return c === null ? null : resolveUrl('/index/community/' + c)
}

export function communityGroupsUrl (community, cursor) {
  const c = inputAuthor(community)
  const after = inputAuthor(cursor)
  return c === null || after === null ? null : resolveUrl('/index/community/' + c + '/groups/' + after)
}

// The segment is built and checked exactly as for the member search.
export function groupSearchUrl (segment) {
  if (typeof segment !== 'string' || !SEGMENT.test(segment)) return null
  if (segment.replace(/-/g, '').length < 2) return null
  return resolveUrl('/index/group-search/' + segment)
}

function groupKeysInput (keys) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 32) return null
  const list = Array.from(keys, inputAuthor)
  return list.includes(null) ? null : [...new Set(list)]
}

export function groupImagesUrl (keys) {
  const list = groupKeysInput(keys)
  return list === null ? null : resolveUrl('/index/group-image/' + list.join(','))
}

export function groupAboutsUrl (keys) {
  const list = groupKeysInput(keys)
  return list === null ? null : resolveUrl('/index/group-about/' + list.join(','))
}

export function groupBrowseUrl (order) {
  return BROWSE_ORDERS.includes(order) ? resolveUrl('/index/group-browse/' + order) : null
}

// /index/public-groups/<D>[/<after>]: both keys lowercased, then checked.
export function publicGroupsUrl (diary, after = null) {
  const d = inputAuthor(diary)
  if (d === null) return null
  let a = null
  if (after !== null) {
    a = inputAuthor(after)
    if (a === null) return null
  }
  return resolveUrl('/index/public-groups/' + d + (a === null ? '' : '/' + a))
}

export function topicTrendUrl () {
  return resolveUrl('/index/topic-trend')
}

export function discoverGroupsUrl (order) {
  return BROWSE_ORDERS.includes(order) ? resolveUrl('/index/discover/groups/' + order) : null
}

export function discoverCommunitiesUrl (order) {
  return COMMUNITY_ORDERS.includes(order) ? resolveUrl('/index/discover/communities/' + order) : null
}

// The search words travel only in this path segment, built and checked
// exactly as for the group search.
export function discoverSearchUrl (segment) {
  if (typeof segment !== 'string' || !SEGMENT.test(segment)) return null
  if (segment.replace(/-/g, '').length < 2) return null
  return resolveUrl('/index/discover/search/' + segment)
}

// /index/discover/of/<D>[/<after>]: both keys lowercased, then checked.
export function discoverOfUrl (diary, after = null) {
  const d = inputAuthor(diary)
  if (d === null) return null
  let a = null
  if (after !== null) {
    a = inputAuthor(after)
    if (a === null) return null
  }
  return resolveUrl('/index/discover/of/' + d + (a === null ? '' : '/' + a))
}

// Feira search. `uf` one of the 27 UFs as @varanda/rpc feira spells them
// (upper case), `cityKey` already folded, `kind` 'todos' or a kind, `cat`
// 'todas' or a category, `tokens` null or folded words joined by '+' (as
// topicUrl). Anything else is null, never dropped or coerced.
export function feiraUrl ({ uf, cityKey, kind = 'todos', cat = 'todas', tokens = null, cursor = null } = {}) {
  if (!rpc.feira.isUf(uf)) return null
  if (typeof cityKey !== 'string' || cityKey.length < 2 || cityKey.length > rpc.feira.MAX_CITY_KEY || !CITY_KEY.test(cityKey)) return null
  if (kind !== 'todos' && !rpc.feira.isKind(kind)) return null
  if (cat !== 'todas' && !rpc.feira.isCat(cat)) return null
  if (tokens !== null && (typeof tokens !== 'string' || !QUERY.test(tokens))) return null
  if (cursor !== null && !isCursor(cursor)) return null
  return resolveUrl('/index/feira/' + uf.toLowerCase() + '/' + cityKey + '/' + kind + '/' + cat +
    (tokens === null ? '' : '/' + tokens) + (cursor === null ? '' : '/' + cursor))
}

export function feiraAuthorUrl (author, cursor = null) {
  const a = inputAuthor(author)
  if (a === null || (cursor !== null && !isCursor(cursor))) return null
  return resolveUrl('/index/feira/autor/' + a + (cursor === null ? '' : '/' + cursor))
}

export function feiraRatingsUrl (author, cursor = null) {
  const a = inputAuthor(author)
  if (a === null || (cursor !== null && !isCursor(cursor))) return null
  return resolveUrl('/index/feira/avaliacoes/' + a + (cursor === null ? '' : '/' + cursor))
}

// --- transport ---

function cancelBody (res) {
  try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}) } catch {}
}

class Failure extends Error {
  constructor (reason, retryAfterMs = 0) {
    super(reason)
    this.reason = reason
    this.retryAfterMs = retryAfterMs
  }
}

// Retry-After as delta-seconds or an HTTP date -> ms (>= 0). Missing or
// unparsable: 10 s. A valid value is never shortened; only absurd ones are
// capped (10 min). A date needs letters: Date.parse would take '1.5' as one.
export function parseRetryAfter (value, now = Date.now()) {
  if (typeof value !== 'string') return DEFAULT_RETRY_AFTER_MS
  const v = value.trim()
  let ms
  if (/^[0-9]+$/.test(v)) {
    ms = Number(v) * 1000
  } else if (/[a-z]/i.test(v)) {
    const at = Date.parse(v)
    if (!Number.isFinite(at)) return DEFAULT_RETRY_AFTER_MS
    ms = at - now
  } else {
    return DEFAULT_RETRY_AFTER_MS
  }
  if (!Number.isFinite(ms)) return MAX_COOLDOWN_MS
  return Math.min(Math.max(ms, 0), MAX_COOLDOWN_MS)
}

function header (res, name) {
  try {
    const h = res && res.headers
    const v = h && typeof h.get === 'function' ? h.get(name) : null
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

// --- clock (injectable; the queue, cooldown, TTL and timeout all use it) ---

function makeClock (deps) {
  const now = typeof deps.now === 'function' ? () => deps.now() : () => Date.now()
  if (typeof deps.setTimeout === 'function') {
    const clear = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : () => {}
    return { now, setTimeout: (fn, ms) => deps.setTimeout(fn, ms), clearTimeout: (id) => clear(id) }
  }
  if (typeof deps.sleep === 'function') {
    // sleep has no cancel: a cleared timer just ignores its wake-up.
    return {
      now,
      setTimeout: (fn, ms) => {
        const t = { live: true }
        Promise.resolve(deps.sleep(ms)).then(() => { if (t.live) fn() }, () => {})
        return t
      },
      clearTimeout: (t) => { if (t) t.live = false }
    }
  }
  return { now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) }
}

// --- scheduler: one queue shared by every fetch* call ---
// FIFO waiters; the head starts when no cooldown is running, fewer than
// MAX_IN_FLIGHT requests are out and fewer than MAX_STARTS started in the
// last WINDOW_MS. Waiting here never counts against the 8 s attempt timeout,
// only against the call's 45 s deadline.

let gen = 0
let queue = []
let inFlight = 0
let starts = []
let cooldownUntil = 0
let pumpTimer = null

function prune (now) {
  while (starts.length > 0 && starts[0] <= now - WINDOW_MS) starts.shift()
}

// What a rate-limited result reports: the cooldown left, else the time until
// the window frees a start.
function retryAfter (now) {
  if (cooldownUntil > now) return cooldownUntil - now
  prune(now)
  return starts.length >= MAX_STARTS ? Math.max(0, starts[0] + WINDOW_MS - now) : 0
}

function disarmPump () {
  if (pumpTimer) {
    pumpTimer.clock.clearTimeout(pumpTimer.id)
    pumpTimer = null
  }
}

function armPump (clock, ms) {
  disarmPump()
  const t = { clock, id: null }
  pumpTimer = t
  t.id = clock.setTimeout(() => {
    if (pumpTimer !== t) return
    pumpTimer = null
    pump()
  }, Math.max(0, ms))
}

function drop (w) {
  const i = queue.indexOf(w)
  if (i !== -1) queue.splice(i, 1)
  if (w.timer !== null) {
    w.clock.clearTimeout(w.timer)
    w.timer = null
  }
}

function fail (w, now) {
  drop(w)
  w.reject(new Failure('rate-limited', retryAfter(now)))
}

function pump () {
  while (queue.length > 0) {
    const head = queue[0]
    const now = head.clock.now()
    if (cooldownUntil > now) {
      // A waiter whose deadline falls inside the cooldown fails now instead
      // of sleeping to its deadline for nothing.
      for (const w of queue.slice()) if (cooldownUntil > w.deadline) fail(w, now)
      if (queue[0] !== head) continue
      armPump(head.clock, cooldownUntil - now)
      return
    }
    if (inFlight >= MAX_IN_FLIGHT) return // a release pumps again
    prune(now)
    if (starts.length >= MAX_STARTS) {
      armPump(head.clock, starts[0] + WINDOW_MS - now)
      return
    }
    drop(head)
    inFlight++
    starts.push(now)
    head.resolve(releaser())
  }
  disarmPump()
}

function releaser () {
  const g = gen
  let done = false
  return () => {
    if (done || g !== gen) return
    done = true
    inFlight--
    pump()
  }
}

// -> a release function once the request may start; rejects with a
// rate-limited Failure past `deadline`.
function acquire (clock, deadline) {
  return new Promise((resolve, reject) => {
    const w = { clock, deadline, resolve, reject, timer: null }
    queue.push(w)
    pump()
    if (!queue.includes(w)) return
    w.timer = clock.setTimeout(() => {
      w.timer = null
      if (!queue.includes(w)) return
      fail(w, clock.now())
      pump()
    }, Math.max(0, deadline - clock.now()))
  })
}

// Tests only: forgets the queue, pacer, cooldown and member cache.
export function resetIndexClient () {
  gen++
  disarmPump()
  for (const w of queue) if (w.timer !== null) w.clock.clearTimeout(w.timer)
  queue = []
  inFlight = 0
  starts = []
  cooldownUntil = 0
  memberCache.clear()
  memberInflight.clear()
  memberEpochs.clear()
  membersOff = null
  for (const w of memberPending) w.resolve({ ok: false, reason: 'network' })
  memberPending = []
}

// Reads at most `cap` bytes; more bytes cancel the read and fail.
export async function readBody (res, cap = MAX_BODY_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    if (typeof res.arrayBuffer !== 'function') throw new Failure('malformed')
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > cap) throw new Failure('too-large')
    return buf
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!(value instanceof Uint8Array)) {
      try { reader.cancel().catch(() => {}) } catch {}
      throw new Failure('malformed')
    }
    total += value.byteLength
    if (total > cap) {
      try { reader.cancel().catch(() => {}) } catch {}
      throw new Failure('too-large')
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

// One network attempt (a scheduler slot already held) -> the parsed JSON
// body; throws Failure. The timeout starts here, never while queued.
async function attempt (url, deps, clock) {
  const get = deps.fetch || ((...args) => fetch(...args))
  const timeoutMs = Number.isSafeInteger(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : TIMEOUT_MS
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null
  let timer = null
  const timeout = new Promise((resolve, reject) => {
    timer = clock.setTimeout(() => {
      if (ctrl) ctrl.abort()
      reject(new Failure('timeout'))
    }, timeoutMs)
  })
  timeout.catch(() => {})
  const work = (async () => {
    let res
    try {
      const init = {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: ctrl ? ctrl.signal : undefined
      }
      // React Native's fetch (whatwg-fetch) appends '_=<timestamp>' for
      // 'no-store', and the seeder's /index routes answer 404 to any query.
      if (isAppClient()) delete init.cache
      res = await get(url, init)
    } catch {
      throw new Failure('network')
    }
    if (res && res.status === 429 && res.redirected !== true) {
      const delay = parseRetryAfter(header(res, 'Retry-After'), clock.now())
      cancelBody(res)
      throw new Failure('rate-limited', delay)
    }
    if (!res || res.status !== 200 || res.redirected === true) {
      cancelBody(res)
      throw new Failure(res && res.status === 404 && res.redirected !== true ? 'not-found' : 'status')
    }
    let bytes
    try {
      bytes = await readBody(res)
    } catch (err) {
      throw err instanceof Failure ? err : new Failure('network')
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch {
      throw new Failure('malformed')
    }
  })()
  work.catch(() => {})
  try {
    return await Promise.race([work, timeout])
  } finally {
    clock.clearTimeout(timer)
  }
}

// -> the parsed JSON body; throws Failure. A 429 extends the shared cooldown
// (never shortens it) and retries up to MAX_RETRIES times
// through the scheduler, all within DEADLINE_MS of the call; a cooldown that
// outlasts the deadline fails at once with the time it still has to run.
async function getJson (url, deps = {}) {
  if (VITRINE) return vitrineIndex(url)
  const clock = makeClock(deps)
  const deadline = clock.now() + DEADLINE_MS
  const g = gen
  for (let retries = 0; ; retries++) {
    const release = await acquire(clock, deadline)
    try {
      return await attempt(url, deps, clock)
    } catch (err) {
      if (!(err instanceof Failure) || err.reason !== 'rate-limited') throw err
      const now = clock.now()
      if (g === gen) cooldownUntil = Math.max(cooldownUntil, now + err.retryAfterMs)
      if (retries >= MAX_RETRIES || cooldownUntil > deadline) throw new Failure('rate-limited', retryAfter(now))
    } finally {
      release()
    }
  }
}

async function run (url, validate, deps) {
  if (url === null) return { ok: false, reason: 'invalid-input' }
  let body
  try {
    body = await getJson(url, deps)
  } catch (err) {
    if (err instanceof Failure && err.reason === 'rate-limited') return { ok: false, reason: 'rate-limited', retryAfterMs: err.retryAfterMs }
    return { ok: false, reason: err instanceof Failure ? err.reason : 'network' }
  }
  let value = null
  try { value = validate(body) } catch { value = null }
  return value === null ? { ok: false, reason: 'malformed' } : { ok: true, value }
}

// --- response validators (each returns a fresh copy or null) ---

function validAuthors (o) {
  if (!isPlain(o)) return null
  const keys = Object.keys(o)
  if (keys.length > 2 + REPLIES_MAX + QUOTES_MAX) return null
  const out = {}
  for (const k of keys) {
    const h = o[k]
    if (!isHex64(k) || !hasExactKeys(h, HINT_KEYS) || !isHint(h.profileSeq) || !isHint(h.usernameSeq)) return null
    out[k] = { profileSeq: h.profileSeq, usernameSeq: h.usernameSeq }
  }
  return out
}

export function validPostIndex (body, ref) {
  if (!hasExactKeys(body, POST_KEYS)) return null
  if (!isRef(body.ref) || (ref !== undefined && body.ref !== ref)) return null
  if (body.parent !== null && !isRef(body.parent)) return null
  if (body.next !== null && !isCursor(body.next)) return null
  const replies = refList(body.replies, REPLIES_MAX)
  const quotes = refList(body.quotes, QUOTES_MAX)
  if (replies === null || quotes === null) return null
  for (const k of ['likes', 'reposts', 'repliesTotal', 'quotesTotal']) if (!isCount(body[k])) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const authors = validAuthors(body.authors)
  if (authors === null) return null
  return {
    ref: body.ref,
    parent: body.parent,
    replies,
    next: body.next,
    quotes,
    likes: body.likes,
    reposts: body.reposts,
    repliesTotal: body.repliesTotal,
    quotesTotal: body.quotesTotal,
    authors,
    indexing: body.indexing,
    complete: body.complete
  }
}

// Root and top differ and the asked ref is never the root. Items: <= 50
// distinct { ref, to }, none the root or the top, none answering itself or
// the root, and a `to` listed on the same page comes before its child (the
// seeder sorts every child after its parent). `next` names the last row, as
// the seeder's cursor does. Authors: exactly one hint for each of the asked,
// root, top and item authors.
export function validRoda (body, ref) {
  if (!hasExactKeys(body, RODA_KEYS)) return null
  if (!isRef(body.ref) || (ref !== undefined && body.ref !== ref)) return null
  const { root, top } = body
  if (!isRef(root) || !isRef(top) || root === top || body.ref === root) return null
  if (!Array.isArray(body.items) || body.items.length > RODA_MAX) return null
  const listed = new Set()
  for (const it of body.items) {
    if (!hasExactKeys(it, RODA_ITEM_KEYS) || !isRef(it.ref) || !isRef(it.to)) return null
    listed.add(it.ref)
  }
  if (listed.size !== body.items.length) return null
  const items = []
  const seen = new Set()
  for (const it of body.items) {
    if (it.ref === root || it.ref === top || it.ref === it.to || it.to === root) return null
    if (listed.has(it.to) && !seen.has(it.to)) return null
    seen.add(it.ref)
    items.push({ ref: it.ref, to: it.to })
  }
  if (body.next !== null) {
    if (!isCursor(body.next) || items.length === 0) return null
    const [, author, seq] = body.next.split('.')
    if (items[items.length - 1].ref !== author + ':' + seq) return null
  }
  if (!isCount(body.total) || body.total < items.length) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const authors = validAuthors(body.authors)
  if (authors === null) return null
  const wanted = new Set([body.ref, root, top, ...items.map((i) => i.ref)].map((r) => r.split(':')[0]))
  const got = Object.keys(authors)
  if (got.length !== wanted.size || !got.every((k) => wanted.has(k))) return null
  return { ref: body.ref, root, top, items, next: body.next, total: body.total, authors, indexing: body.indexing, complete: body.complete }
}

// `asked`: the requested refs; a ref outside them is refused.
export function validCounts (body, asked) {
  if (!hasExactKeys(body, COUNTS_KEYS) || !isPlain(body.counts)) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const counts = {}
  for (const ref of Object.keys(body.counts)) {
    const c = body.counts[ref]
    if (!isRef(ref) || (asked && !asked.includes(ref))) return null
    if (!hasExactKeys(c, COUNT_KEYS) || !COUNT_KEYS.every((k) => isCount(c[k]))) return null
    counts[ref] = { replies: c.replies, likes: c.likes, reposts: c.reposts, quotes: c.quotes }
  }
  if (Object.keys(counts).length > COUNTS_MAX) return null
  return { counts, indexing: body.indexing, complete: body.complete }
}

// `asked` as in validCounts. Each value is the block of the post's newest
// edit, after the post itself, or null when that edit was deleted.
export function validEdits (body, asked) {
  if (!hasExactKeys(body, EDITS_KEYS) || !isPlain(body.edits)) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const edits = {}
  for (const ref of Object.keys(body.edits)) {
    const seq = body.edits[ref]
    if (!isRef(ref) || !asked.includes(ref)) return null
    if (seq !== null && (!isSeq(seq) || seq <= Number(ref.split(':')[1]))) return null
    edits[ref] = seq
  }
  return { edits, indexing: body.indexing, complete: body.complete }
}

// Posts: <= 100 seqs, strictly descending, each below `length` and below
// `before` when given.
export function validMemberIndex (body, before = null) {
  const hint = pageHintOf(body, MEMBER_KEYS)
  if (hint === null) return null
  if (!isCount(body.length) || !isCount(body.postsTotal)) return null
  if (!isHint(body.profileSeq) || !isHint(body.usernameSeq)) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const posts = body.posts
  if (!Array.isArray(posts) || posts.length > POSTS_MAX) return null
  let prev = before === null ? Infinity : before
  for (const seq of posts) {
    if (!isSeq(seq) || seq >= prev || seq >= body.length) return null
    prev = seq
  }
  return {
    length: body.length,
    profileSeq: body.profileSeq,
    usernameSeq: body.usernameSeq,
    posts: posts.slice(),
    postsTotal: body.postsTotal,
    indexing: body.indexing,
    complete: body.complete,
    ...hint
  }
}

// Events: posts <= 30 seqs, strictly descending and below `before` when given;
// next is null or the last seq of a non-empty page; total a count.
export function validEvents (body, before = null) {
  if (!hasExactKeys(body, EVENTS_KEYS)) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const events = body.posts
  if (!isCount(body.total)) return null
  if (!Array.isArray(events) || events.length > EVENTS_MAX) return null
  let prev = before === null ? Infinity : before
  for (const seq of events) {
    if (!isSeq(seq) || seq >= prev) return null
    prev = seq
  }
  if (body.next !== null && (!isSeq(body.next) || events.length === 0 || body.next !== events[events.length - 1])) return null
  return { posts: events.slice(), next: body.next, total: body.total, indexing: body.indexing, complete: body.complete }
}

// Items: <= 30 distinct refs (may be empty). Authors: exactly one hint per
// author of the items, no more and no fewer (an unrelated or missing hint
// means a confused or hostile index: refused whole).
export function validTopic (body) {
  if (!hasExactKeys(body, TOPIC_KEYS)) return null
  const items = refList(body.items, TOPIC_MAX)
  if (items === null) return null
  if (body.next !== null && !isCursor(body.next)) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const authors = validAuthors(body.authors)
  if (authors === null) return null
  const wanted = new Set(items.map((r) => r.split(':')[0]))
  const got = Object.keys(authors)
  if (got.length !== wanted.size || !got.every((k) => wanted.has(k))) return null
  return { items, next: body.next, authors, indexing: body.indexing, complete: body.complete }
}

// Feira answers. Items: <= 30 distinct refs; a listing item carries its
// status (null only when stale, then with no statusSeq) and the seqs of its
// current status and edit blocks, each after the root. `ratings`: items are
// { ref } only. `author`: every item must be that author's. Authors: exactly
// one hint per item author (as validTopic), page flags allowed.
export function validFeira (body, { ratings = false, author = null } = {}) {
  if (!hasExactKeys(body, FEIRA_KEYS)) return null
  if (!Array.isArray(body.items) || body.items.length > FEIRA_MAX) return null
  if (body.next !== null && !isCursor(body.next)) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const items = []
  const seen = new Set()
  for (const it of body.items) {
    if (!hasExactKeys(it, ratings ? FEIRA_RATING_KEYS : FEIRA_ITEM_KEYS)) return null
    if (!isRef(it.ref) || seen.has(it.ref)) return null
    seen.add(it.ref)
    const [itemAuthor, seqText] = it.ref.split(':')
    if (author !== null && itemAuthor !== author) return null
    if (ratings) {
      items.push({ ref: it.ref })
      continue
    }
    const seq = Number(seqText)
    if (it.status !== null && !rpc.feira.isStatus(it.status)) return null
    if (!isHint(it.statusSeq) || !isHint(it.editSeq)) return null
    if (it.status === null && it.statusSeq !== null) return null
    if ((it.statusSeq !== null && it.statusSeq <= seq) || (it.editSeq !== null && it.editSeq <= seq)) return null
    items.push({ ref: it.ref, status: it.status, statusSeq: it.statusSeq, editSeq: it.editSeq })
  }
  if (!isPlain(body.authors)) return null
  const wanted = new Set(items.map((i) => i.ref.split(':')[0]))
  const got = Object.keys(body.authors)
  if (got.length !== wanted.size || !got.every((k) => wanted.has(k))) return null
  const authors = {}
  for (const k of got) {
    const h = body.authors[k]
    const page = pageHintOf(h, HINT_KEYS)
    if (page === null || !isHint(h.profileSeq) || !isHint(h.usernameSeq)) return null
    authors[k] = { profileSeq: h.profileSeq, usernameSeq: h.usernameSeq, ...page }
  }
  return { items, next: body.next, authors, indexing: body.indexing, complete: body.complete }
}

// Items: <= 20 distinct refs, one per engager. Authors: exactly one hint per
// item author, as in validTopic.
export function validEngagers (body, ref, kind) {
  if (!hasExactKeys(body, ENGAGERS_KEYS)) return null
  if (!isRef(body.ref) || (ref !== undefined && body.ref !== ref)) return null
  if (kind !== undefined && body.kind !== kind) return null
  const items = refList(body.items, ENGAGERS_MAX)
  if (items === null) return null
  const wanted = new Set(items.map((r) => r.split(':')[0]))
  if (wanted.size !== items.length) return null
  if (body.next !== null && !isCursor(body.next)) return null
  if (!isCount(body.total) || body.total < items.length) return null
  if (typeof body.indexing !== 'boolean' || typeof body.complete !== 'boolean') return null
  const authors = validAuthors(body.authors)
  if (authors === null) return null
  const got = Object.keys(authors)
  if (got.length !== wanted.size || !got.every((k) => wanted.has(k))) return null
  return {
    ref: body.ref,
    kind: body.kind,
    items,
    next: body.next,
    total: body.total,
    authors,
    indexing: body.indexing,
    complete: body.complete
  }
}

export function validFollowCounts (body) {
  if (!hasExactKeys(body, FOLLOW_COUNTS_KEYS) || !isFlags(body)) return null
  if (!isCount(body.seguindo) || !isCount(body.seguidores)) return null
  return { seguindo: body.seguindo, seguidores: body.seguidores, indexing: body.indexing, complete: body.complete }
}

// Pointers only: rows with exact keys, lowercase hex64 writers other than
// the owner, positive seqs, <= 64 per list, no repeated show seq or writer
// block, and no writer block both shown and pending.
export function validTestimonials (body, owner = null) {
  if (!hasExactKeys(body, TESTIMONIALS_KEYS) || !isFlags(body)) return null
  if (!Array.isArray(body.shown) || body.shown.length > TESTIMONIALS_MAX) return null
  if (!Array.isArray(body.pending) || body.pending.length > TESTIMONIALS_MAX) return null
  const seqs = new Set()
  const blocks = new Set()
  const shown = []
  for (const row of body.shown) {
    if (!hasExactKeys(row, SHOWN_KEYS) || !isHex64(row.from) || row.from === owner) return null
    if (!isSeq(row.seq) || !isSeq(row.wseq)) return null
    const block = row.from + ':' + row.wseq
    if (seqs.has(row.seq) || blocks.has(block)) return null
    seqs.add(row.seq)
    blocks.add(block)
    shown.push({ seq: row.seq, from: row.from, wseq: row.wseq })
  }
  const pending = []
  for (const row of body.pending) {
    if (!hasExactKeys(row, PENDING_KEYS) || !isHex64(row.from) || row.from === owner) return null
    if (!isSeq(row.seq)) return null
    const block = row.from + ':' + row.seq
    if (blocks.has(block)) return null
    blocks.add(block)
    pending.push({ from: row.from, seq: row.seq })
  }
  return { shown, pending, indexing: body.indexing, complete: body.complete }
}

// Pointer rows for readPointers: `scraps` is mapped to `rows`.
// `owner` is required; `cursor` is the one asked for: a `next` equal to it
// would page forever, so it is dropped and the read is marked incomplete.
export function validScraps (body, owner, cursor = null) {
  if (!isHex64(owner)) return null
  if (!hasExactKeys(body, SCRAPS_KEYS) || !isFlags(body)) return null
  if (!Array.isArray(body.scraps) || body.scraps.length > SCRAPS_MAX) return null
  if (!Array.isArray(body.hides) || body.hides.length > SCRAP_HIDES_MAX) return null
  if (!isHint(body.wall)) return null
  if (body.next !== null && (typeof body.next !== 'string' || !SCRAP_CURSOR.test(body.next))) return null
  const seen = new Set()
  const perAuthor = new Map()
  const rows = []
  for (const row of body.scraps) {
    if (!hasExactKeys(row, SCRAP_ROW_KEYS) || !isHex64(row.author) || row.author === owner) return null
    if (!isSeq(row.seq) || !isHint(row.followSeq)) return null
    const ref = row.author + ':' + row.seq
    if (seen.has(ref)) return null
    seen.add(ref)
    const n = (perAuthor.get(row.author) || 0) + 1
    if (n > SCRAP_PER_WRITER_MAX) return null
    perAuthor.set(row.author, n)
    rows.push({ author: row.author, seq: row.seq, followSeq: row.followSeq })
  }
  const hideSeen = new Set()
  for (const h of body.hides) {
    if (!isSeq(h) || hideSeen.has(h)) return null
    hideSeen.add(h)
  }
  const stuck = body.next !== null && body.next === cursor
  return { rows, hides: body.hides.slice(), wall: body.wall, next: stuck ? null : body.next, indexing: body.indexing, complete: stuck ? false : body.complete }
}

// The pointers of one garden: `on` and `state` are record seqs or null, `helps`
// are neighbours' help records (never null followSeq), `given` the seqs of the
// owner's own help records.
export function validGarden (body, owner) {
  if (!isHex64(owner)) return null
  if (!hasExactKeys(body, GARDEN_KEYS) || !isFlags(body)) return null
  if (!isHint(body.on) || !isHint(body.state)) return null
  if (!Array.isArray(body.helps) || body.helps.length > GARDEN_HELP_ROWS) return null
  if (!Array.isArray(body.given) || body.given.length > GARDEN_HELP_ROWS) return null
  const seen = new Set()
  const helps = []
  for (const row of body.helps) {
    if (!hasExactKeys(row, GARDEN_ROW_KEYS) || !isHex64(row.author) || row.author === owner) return null
    if (!isSeq(row.seq) || !isSeq(row.followSeq)) return null
    const ref = row.author + ':' + row.seq
    if (seen.has(ref)) return null
    seen.add(ref)
    helps.push({ author: row.author, seq: row.seq, followSeq: row.followSeq })
  }
  const givenSeen = new Set()
  for (const g of body.given) {
    if (!isSeq(g) || givenSeen.has(g)) return null
    givenSeen.add(g)
  }
  // The seeder lists nothing for an owner with no `garden` block, so one
  // lookup never names who watered a balcony outside the game.
  if (body.on === null && (body.state !== null || helps.length > 0 || body.given.length > 0)) return null
  return { on: body.on, state: body.state, helps, given: body.given.slice(), indexing: body.indexing, complete: body.complete }
}

// One plain copy of o with exactly `keys` (sorted), each value read once from
// an own enumerable data property, or null: no accessor, symbol or inherited
// key ever answers.
function stallObject (o, keys) {
  if (!isPlain(o) || Object.getOwnPropertySymbols(o).length > 0) return null
  const names = Object.getOwnPropertyNames(o).sort()
  if (names.length !== keys.length || !names.every((k, i) => k === keys[i])) return null
  const out = {}
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(o, k)
    if (!d || !('value' in d) || !d.enumerable) return null
    out[k] = d.value
  }
  return out
}

// A dense plain array of at most `max` data items, copied, or null.
function stallArray (v, max) {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype) return null
  if (Object.getOwnPropertySymbols(v).length > 0) return null
  const ld = Object.getOwnPropertyDescriptor(v, 'length')
  const len = ld && ld.value
  if (!Number.isSafeInteger(len) || len < 0 || len > max) return null
  if (Object.getOwnPropertyNames(v).length !== len + 1) return null
  const out = []
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(v, String(i))
    if (!d || !('value' in d) || !d.enumerable) return null
    out.push(d.value)
  }
  return out
}

// The Barraquinha pointers of one balcony: `decor` the newest decor seq or
// null, `pending` the open mimos to the owner (another giver's gift block and
// that giver's follow of the owner), `shelf` the owner's takes (seq) and the
// gift each names (from, gseq). The seeder's answer is untrusted: anything
// off the exact contract is refused whole, never trimmed.
export function validGardenStall (body, owner) {
  try {
    if (!isHex64(owner)) return null
    const b = stallObject(body, GARDEN_STALL_KEYS)
    if (b === null || typeof b.indexing !== 'boolean' || typeof b.complete !== 'boolean' || !isHint(b.decor)) return null
    const pendingRows = stallArray(b.pending, GARDEN_GIFT_ROWS)
    const shelfRows = stallArray(b.shelf, GARDEN_SHELF_ROWS)
    if (pendingRows === null || shelfRows === null) return null
    const seen = new Set()
    const pending = []
    for (const raw of pendingRows) {
      const row = stallObject(raw, GARDEN_PENDING_KEYS)
      if (row === null || !isHex64(row.author) || row.author === owner || !isSeq(row.seq) || !isSeq(row.followSeq)) return null
      const ref = row.author + ':' + row.seq
      if (seen.has(ref)) return null
      seen.add(ref)
      pending.push({ author: row.author, seq: row.seq, followSeq: row.followSeq })
    }
    const seqs = new Set()
    const shelf = []
    for (const raw of shelfRows) {
      const row = stallObject(raw, GARDEN_SHELF_KEYS)
      if (row === null || !isHex64(row.from) || row.from === owner || !isSeq(row.seq) || !isSeq(row.gseq)) return null
      if (seqs.has(row.seq)) return null
      seqs.add(row.seq)
      shelf.push({ seq: row.seq, from: row.from, gseq: row.gseq })
    }
    return { decor: b.decor, pending, shelf, indexing: b.indexing, complete: b.complete }
  } catch {
    return null
  }
}

// One page of the street, a walk of the followed keys in ascending order:
// item keys strictly ascending after the cursor, and `next` (the last key
// examined) at or after the last item, so following `next` always moves
// forward. A `next` equal to the cursor sent reads as the end.
export function validGardenStreet (body, cursor = null) {
  if (!hasExactKeys(body, GARDEN_STREET_KEYS) || !isFlags(body)) return null
  if (!Array.isArray(body.items) || body.items.length > GARDEN_STREET_PAGE) return null
  if (body.next !== null && !isHex64(body.next)) return null
  let last = cursor
  const items = []
  for (const it of body.items) {
    if (!hasExactKeys(it, GARDEN_STREET_ITEM_KEYS) || !isHex64(it.key)) return null
    if (last !== null && !(it.key > last)) return null
    if (!isSeq(it.on) || !isHint(it.state)) return null
    last = it.key
    items.push({ key: it.key, on: it.on, state: it.state })
  }
  if (body.next !== null && last !== null && body.next < last) return null
  const stuck = body.next !== null && body.next === cursor
  return { items, next: stuck ? null : body.next, indexing: body.indexing, complete: stuck ? false : body.complete }
}

// Tolerant: unknown keys are ignored, the known ones are checked. `about` and
// `mood` are the seq of the author's latest profile-about and mood record, or
// null (a key a seeder does not send yet reads as null). The node re-reads
// the record itself.
export function validProfile (body) {
  if (!isPlain(body) || !isFlags(body)) return null
  const about = body.about === undefined ? null : body.about
  const mood = body.mood === undefined ? null : body.mood
  // `visits` is the seq of the author's latest visits record, or null.
  const visits = body.visits === undefined ? null : body.visits
  // `garden` is the seq of the author's latest `garden` flag record, on or
  // off (a peek tells which), or null; the state seq is on /index/garden.
  const garden = body.garden === undefined ? null : body.garden
  if (!isHint(about) || !isHint(mood) || !isHint(visits) || !isHint(garden)) return null
  const out = { about, mood, visits, garden, indexing: body.indexing, complete: body.complete }
  // Fãs and Melhores amigos: strict when present, null when absent.
  let fans = null
  if (body.fans !== undefined && body.fans !== null) {
    if (!hasExactKeys(body.fans, FANS_COUNT_KEYS) || !isCount(body.fans.count) || typeof body.fans.indexing !== 'boolean') return null
    fans = { count: body.fans.count, indexing: body.fans.indexing }
  }
  let top = null
  if (body.top !== undefined && body.top !== null) {
    const t = body.top
    if (!hasExactKeys(t, TOP_KEYS) || !isSeq(t.seq) || !isPlain(t.back)) return null
    const keys = Object.keys(t.back)
    if (keys.length > TOP_MAX) return null
    const back = {}
    for (const k of keys) {
      if (!isHex64(k) || !isHint(t.back[k])) return null
      back[k] = t.back[k]
    }
    top = { seq: t.seq, back }
  }
  return { ...out, fans, top }
}

// Same rows, cursor and flags as validFollows, without a `kind`.
export function validFans (body, author, cursor = null) {
  if (!isPlain(body) || Object.prototype.hasOwnProperty.call(body, 'kind')) return null
  const ok = validFollows({ ...body, kind: 'seguidores' }, author, 'seguidores', cursor)
  if (ok === null) return null
  const { kind, ...rest } = ok
  return rest
}

// Poll totals: one count per option (2..4, or `count` when the caller knows
// the poll), or [] while the seeder is still indexing (indexing true, complete
// false). Claims only: nothing here is verified.
export function validPoll (body, count) {
  if (!hasExactKeys(body, POLL_KEYS) || !isFlags(body)) return null
  const t = body.totals
  if (!Array.isArray(t)) return null
  if (t.length === 0) {
    if (body.indexing !== true || body.complete !== false) return null
    return { totals: [], indexing: true, complete: false }
  }
  if (t.length < 2 || t.length > 4 || (count !== undefined && t.length !== count)) return null
  for (let i = 0; i < t.length; i++) if (!Object.prototype.hasOwnProperty.call(t, i) || !isCount(t[i])) return null
  return { totals: t.slice(), indexing: body.indexing, complete: body.complete }
}

// Voter pointers of one option: the rows, order, cursor and `next` rules of
// validFollows, with one author hint per item key (the node verifies each
// block).
export function validPollVoters (body, cursor = null) {
  if (!hasExactKeys(body, POLL_VOTERS_KEYS) || !isFlags(body)) return null
  const list = body.items
  if (!Array.isArray(list) || list.length > FOLLOWS_MAX) return null
  const seen = new Set()
  const items = []
  let prev = isFollowCursor(cursor) ? cursor : null
  for (const it of list) {
    if (!hasExactKeys(it, FOLLOW_ITEM_KEYS) || !isHex64(it.key)) return null
    if (!isSeq(it.seq) || !isCanonicalIso(it.at) || seen.has(it.key)) return null
    const t = followT(it.at)
    if (prev !== null && !(t < prev.atMs || (t === prev.atMs && it.key > prev.key))) return null
    prev = { atMs: t, key: it.key }
    seen.add(it.key)
    items.push({ key: it.key, seq: it.seq, at: it.at })
  }
  if (body.next !== null) {
    if (!isFollowCursor(body.next) || items.length === 0) return null
    const last = items[items.length - 1]
    if (body.next.key !== last.key || body.next.atMs !== followT(last.at)) return null
  }
  if (!isCount(body.total) || body.total < items.length) return null
  const authors = validAuthors(body.authors)
  if (authors === null) return null
  const got = Object.keys(authors)
  if (got.length !== seen.size || !got.every((k) => seen.has(k))) return null
  return {
    items,
    next: body.next === null ? null : { atMs: body.next.atMs, key: body.next.key },
    total: body.total,
    authors,
    indexing: body.indexing,
    complete: body.complete
  }
}

export function validFollowPair (body) {
  if (!hasExactKeys(body, FOLLOW_PAIR_KEYS) || typeof body.indexing !== 'boolean' || !isHint(body.seq)) return null
  return { seq: body.seq, indexing: body.indexing }
}

// The follow index order: the time clamped at 0, newest first, then key.
function followT (at) {
  const t = Date.parse(at)
  return t > 0 ? t : 0
}

// Items: <= 20, one per distinct key, never the author itself, each strictly
// after the previous one (or the request cursor) in the index order. `next`
// must name the last row: a cursor that pointed anywhere else could send the
// reader backwards and page forever. Authors: exactly one hint per item key,
// as in validTopic.
export function validFollows (body, author, kind, cursor = null) {
  if (!hasExactKeys(body, FOLLOWS_KEYS) || !isFlags(body)) return null
  if (!isHex64(body.author) || (author !== undefined && body.author !== author)) return null
  if (!isFollowKind(body.kind) || (kind !== undefined && body.kind !== kind)) return null
  const list = body.items
  if (!Array.isArray(list) || list.length > FOLLOWS_MAX) return null
  const seen = new Set()
  const items = []
  let prev = isFollowCursor(cursor) ? cursor : null
  for (const it of list) {
    if (!hasExactKeys(it, FOLLOW_ITEM_KEYS) || !isHex64(it.key) || it.key === body.author) return null
    if (!isSeq(it.seq) || !isCanonicalIso(it.at) || seen.has(it.key)) return null
    const t = followT(it.at)
    if (prev !== null && !(t < prev.atMs || (t === prev.atMs && it.key > prev.key))) return null
    prev = { atMs: t, key: it.key }
    seen.add(it.key)
    items.push({ key: it.key, seq: it.seq, at: it.at })
  }
  if (body.next !== null) {
    if (!isFollowCursor(body.next) || items.length === 0) return null
    const last = items[items.length - 1]
    if (body.next.key !== last.key || body.next.atMs !== followT(last.at)) return null
  }
  if (!isCount(body.total) || body.total < items.length) return null
  const authors = validAuthors(body.authors)
  if (authors === null) return null
  const got = Object.keys(authors)
  if (got.length !== seen.size || !got.every((k) => seen.has(k))) return null
  return {
    author: body.author,
    kind: body.kind,
    items,
    next: body.next === null ? null : { atMs: body.next.atMs, key: body.next.key },
    total: body.total,
    authors,
    indexing: body.indexing,
    complete: body.complete
  }
}

// Members: <= 20 distinct authors with exact keys, order kept (the seeder's
// ranking), never both hints null.
export function validSearch (body) {
  if (!hasExactKeys(body, SEARCH_KEYS)) return null
  if (typeof body.complete !== 'boolean' || typeof body.indexing !== 'boolean' || typeof body.more !== 'boolean') return null
  const list = body.members
  if (!Array.isArray(list) || list.length > SEARCH_MAX) return null
  const seen = new Set()
  const members = []
  for (const m of list) {
    const hint = pageHintOf(m, HIT_KEYS)
    if (hint === null || !isHex64(m.author) || seen.has(m.author)) return null
    if (!isHint(m.profileSeq) || !isHint(m.usernameSeq)) return null
    if (m.profileSeq === null && m.usernameSeq === null) return null
    seen.add(m.author)
    members.push({ author: m.author, profileSeq: m.profileSeq, usernameSeq: m.usernameSeq, ...hint })
  }
  return { members, more: body.more, indexing: body.indexing, complete: body.complete }
}

const isName = (n) => n === null || (typeof n === 'string' && n.length >= 1 && n.length <= GROUP_NAME_MAX * 2 && [...n].length <= GROUP_NAME_MAX)
const isFlags = (body) => typeof body.indexing === 'boolean' && typeof body.complete === 'boolean'

// `after`: the cursor asked for; every key must come after it. Writers:
// <= 64, distinct, ascending by key, exact keys. A private group has no name.
export function validGroup (body, after = null) {
  if (!hasExactKeys(body, GROUP_KEYS) || !isFlags(body) || typeof body.rootServed !== 'boolean' || typeof body.attached !== 'boolean') return null
  if (body.kind !== null && body.kind !== 'group' && body.kind !== 'community') return null
  if (body.visibility !== null && body.visibility !== 'public' && body.visibility !== 'private') return null
  if (body.join !== null && body.join !== 'open' && body.join !== 'approval') return null
  if (!isName(body.name) || (body.visibility === 'private' && body.name !== null)) return null
  for (const k of ['creator', 'community', 'next']) if (body[k] !== null && !isHex64(body[k])) return null
  const list = body.writers
  if (!Array.isArray(list) || list.length > GROUP_WRITERS_MAX) return null
  let prev = after
  const writers = []
  for (const w of list) {
    const exact = hasExactKeys(w, WRITER_KEYS)
    if (!exact && !hasExactKeys(w, WRITER_KEYS_OLD)) return null
    if (!isHex64(w.key) || !isHex64(w.diary) || typeof w.left !== 'boolean') return null
    if (!isCount(w.length) || !isSeq(w.seq)) return null
    if (exact && (!isCount(w.signed) || w.signed < w.length)) return null
    if (prev !== null && w.key <= prev) return null
    prev = w.key
    writers.push({ key: w.key, diary: w.diary, length: w.length, signed: exact ? w.signed : w.length, seq: w.seq, left: w.left })
  }
  return {
    kind: body.kind,
    visibility: body.visibility,
    join: body.join,
    name: body.name,
    creator: body.creator,
    rootServed: body.rootServed,
    community: body.community,
    attached: body.attached,
    writers,
    next: body.next,
    indexing: body.indexing,
    complete: body.complete
  }
}

// One row per group of the diary, <= 64, distinct.
export function validGroups (body) {
  if (!hasExactKeys(body, GROUPS_KEYS) || !isFlags(body)) return null
  const list = body.groups
  if (!Array.isArray(list) || list.length > GROUPS_MAX) return null
  const seen = new Set()
  const groups = []
  for (const r of list) {
    if (!hasExactKeys(r, GROUPS_ROW_KEYS) || !isHex64(r.group) || !isHex64(r.writer)) return null
    if (!isSeq(r.seq) || typeof r.left !== 'boolean' || seen.has(r.group)) return null
    seen.add(r.group)
    groups.push({ group: r.group, writer: r.writer, seq: r.seq, left: r.left })
  }
  return { groups, indexing: body.indexing, complete: body.complete }
}

function hitRows (list, max) {
  if (!Array.isArray(list) || list.length > max) return null
  const seen = new Set()
  const out = []
  for (const h of list) {
    if (!hasExactKeys(h, GROUP_HIT_KEYS) || !isHex64(h.group) || !isName(h.name) || !isCount(h.writerCount) || seen.has(h.group)) return null
    seen.add(h.group)
    out.push({ group: h.group, name: h.name, writerCount: h.writerCount })
  }
  return out
}

// <= 20 public groups, distinct.
export function validGroupSearch (body) {
  if (!hasExactKeys(body, GROUP_SEARCH_KEYS) || !isFlags(body) || typeof body.more !== 'boolean') return null
  const groups = hitRows(body.groups, GROUP_SEARCH_MAX)
  return groups === null ? null : { groups, more: body.more, indexing: body.indexing, complete: body.complete }
}

export function validGroupImages (body, keys) {
  const list = groupKeysInput(keys)
  if (list === null || !hasExactKeys(body, ['images', 'indexing']) || typeof body.indexing !== 'boolean') return null
  if (!Array.isArray(body.images) || body.images.length > list.length) return null
  const images = new Map()
  for (const row of body.images) {
    if (!hasExactKeys(row, ['author', 'group', 'image']) || !isHex64(row.author) ||
      !list.includes(row.group) || images.has(row.group) || !validGroupImage(row.image) || row.image.mime !== 'image/jpeg') return null
    images.set(row.group, { image: { ...row.image }, author: row.author })
  }
  return images
}

export function validGroupAbouts (body, keys) {
  const list = groupKeysInput(keys)
  if (list === null || !hasExactKeys(body, ['abouts', 'indexing']) || typeof body.indexing !== 'boolean') return null
  if (!Array.isArray(body.abouts) || body.abouts.length > list.length) return null
  const abouts = new Map()
  for (const row of body.abouts) {
    if (!hasExactKeys(row, ['about', 'group']) || !list.includes(row.group) || abouts.has(row.group)) return null
    const { about } = row
    if (typeof about !== 'string' || about.length === 0 || about.length > rpc.MAX_GROUP_ABOUT * 2 ||
      /[\n\r\v\f\u0085\u2028\u2029]/.test(about) || [...about].length > rpc.MAX_GROUP_ABOUT) return null
    abouts.set(row.group, about)
  }
  return abouts
}

// A discovery row names a public group, so both names are required.
function publicRowOk (r, keys) {
  if (!hasExactKeys(r, keys)) return false
  if (!isHex64(r.group) || !isHex64(r.creator) || !isHex64(r.community)) return false
  if (r.name === null || !isName(r.name) || r.communityName === null || !isName(r.communityName)) return false
  return isCount(r.writerCount) && r.writerCount >= 1
}

// The largest time a Date holds.
const MAX_DATE_MS = 8640000000000000
const isCreated = (v) => isCount(v) && v <= MAX_DATE_MS

// The key each order sorts by (down), or null when the row cannot be in it.
function browseRank (r, order) {
  if (order === 'members') {
    if (r.active !== null || (r.created !== null && !isCreated(r.created))) return null
    return r.writerCount
  }
  if (order === 'recent') {
    if (r.active !== null || !isCreated(r.created)) return null
    return r.created
  }
  if (r.created !== null && !isCreated(r.created)) return null
  if (!isCount(r.active) || r.active < 1 || r.active > r.writerCount) return null
  return r.active
}

// <= 20 public groups, distinct, in the order asked for: its key down, ties
// by group key up; 'recent' holds at most 2 groups of one creator. A list
// out of order is malformed, not re-sorted: the seeder chose the page.
export function validGroupBrowse (body, order) {
  if (!BROWSE_ORDERS.includes(order)) return null
  if (!hasExactKeys(body, GROUP_BROWSE_KEYS) || !isFlags(body) || typeof body.more !== 'boolean') return null
  const list = body.groups
  if (!Array.isArray(list) || list.length > GROUP_BROWSE_MAX) return null
  const seen = new Set()
  const perCreator = new Map()
  const groups = []
  let prev = null
  for (const r of list) {
    if (!publicRowOk(r, GROUP_BROWSE_ROW_KEYS) || seen.has(r.group)) return null
    const rank = browseRank(r, order)
    if (rank === null) return null
    if (prev !== null && (rank > prev.rank || (rank === prev.rank && r.group <= prev.group))) return null
    if (order === 'recent') {
      const n = (perCreator.get(r.creator) || 0) + 1
      if (n > 2) return null
      perCreator.set(r.creator, n)
    }
    seen.add(r.group)
    prev = { rank, group: r.group }
    groups.push({
      group: r.group,
      name: r.name,
      creator: r.creator,
      community: r.community,
      communityName: r.communityName,
      writerCount: r.writerCount,
      created: r.created,
      active: r.active
    })
  }
  return { groups, more: body.more, indexing: body.indexing, complete: body.complete }
}

// <= 32 public groups of one diary, ascending by group key and after the
// cursor asked for. `hidden`: the diary turned the list off, so no rows.
export function validPublicGroups (body, after = null) {
  if (after !== null && !isHex64(after)) return null
  if (!hasExactKeys(body, PUBLIC_GROUPS_KEYS) || !isFlags(body) || typeof body.hidden !== 'boolean') return null
  if (body.next !== null && !isHex64(body.next)) return null
  const list = body.groups
  if (!Array.isArray(list) || list.length > PUBLIC_GROUPS_PAGE) return null
  if (body.hidden && (list.length !== 0 || body.next !== null)) return null
  let prev = after
  const groups = []
  for (const r of list) {
    if (!publicRowOk(r, PUBLIC_GROUPS_ROW_KEYS)) return null
    if (prev !== null && r.group <= prev) return null
    prev = r.group
    groups.push({
      group: r.group,
      name: r.name,
      creator: r.creator,
      community: r.community,
      communityName: r.communityName,
      writerCount: r.writerCount
    })
  }
  if (!nextOk(body.next, groups)) return null
  return { groups, next: body.next, hidden: body.hidden, indexing: body.indexing, complete: body.complete }
}

// <= 10 tags, distinct, authors down, ties by tag up.
export function validTopicTrend (body) {
  if (!hasExactKeys(body, TOPIC_TREND_KEYS) || !isFlags(body)) return null
  const list = body.topics
  if (!Array.isArray(list) || list.length > TOPIC_TREND_MAX) return null
  const seen = new Set()
  const topics = []
  let prev = null
  for (const t of list) {
    if (!hasExactKeys(t, TOPIC_TREND_ROW_KEYS)) return null
    if (typeof t.tag !== 'string' || !TREND_TAG.test(t.tag) || seen.has(t.tag)) return null
    if (!isCount(t.authors) || t.authors < 1) return null
    if (prev !== null && (t.authors > prev.authors || (t.authors === prev.authors && t.tag <= prev.tag))) return null
    seen.add(t.tag)
    prev = t
    topics.push({ tag: t.tag, authors: t.authors })
  }
  return { topics, indexing: body.indexing, complete: body.complete }
}

// `next` must name the page's last row: a cursor that pointed anywhere else
// could send the reader backwards and page forever.
function nextOk (next, groups) {
  return next === null || (groups.length > 0 && next === groups[groups.length - 1].group)
}

function communityRows (list, cursor = null) {
  if (!Array.isArray(list) || list.length > COMMUNITY_GROUPS_MAX) return null
  let prev = cursor
  const groups = []
  for (const r of list) {
    if (!hasExactKeys(r, COMMUNITY_ROW_KEYS) || !isHex64(r.group)) return null
    if (prev !== null && r.group <= prev) return null
    if (r.join !== 'open' && r.join !== 'approval') return null
    if (r.visibility === 'private') {
      if (r.name !== null || r.writerCount !== null) return null
    } else if (r.visibility !== 'public' || !isName(r.name) || !isCount(r.writerCount)) return null
    prev = r.group
    groups.push({ group: r.group, join: r.join, name: r.name, visibility: r.visibility, writerCount: r.writerCount })
  }
  return groups
}

export function validCommunity (body) {
  if (!hasExactKeys(body, COMMUNITY_KEYS) || !isFlags(body) || !isName(body.name)) return null
  if (body.join !== null && body.join !== 'open' && body.join !== 'approval') return null
  if (body.creator !== null && !isHex64(body.creator)) return null
  if (!isCount(body.members) || (body.next !== null && !isHex64(body.next))) return null
  const groups = communityRows(body.groups)
  if (groups === null || !nextOk(body.next, groups)) return null
  return { name: body.name, join: body.join, creator: body.creator, members: body.members, groups, next: body.next, indexing: body.indexing, complete: body.complete }
}

export function validCommunityGroups (body, cursor) {
  if (!isHex64(cursor) || !hasExactKeys(body, COMMUNITY_GROUPS_KEYS) || !isFlags(body)) return null
  if (body.next !== null && !isHex64(body.next)) return null
  const groups = communityRows(body.groups, cursor)
  return groups === null || !nextOk(body.next, groups) ? null : { groups, next: body.next, indexing: body.indexing, complete: body.complete }
}

// A listed row always shows a name and counts at least one member.
const isShownName = (n) => n !== null && isName(n)
const isMembers = (n) => isCount(n) && n >= 1

// A standalone group row: exact keys, so a `community` (or any other) key
// makes it malformed.
function discoverGroupRowOk (r) {
  return hasExactKeys(r, DISCOVER_GROUP_ROW_KEYS) && isHex64(r.group) && isHex64(r.creator) &&
    isShownName(r.name) && isMembers(r.writerCount)
}

function discoverCommunityRowOk (r) {
  return hasExactKeys(r, DISCOVER_COMMUNITY_ROW_KEYS) && isHex64(r.community) && isHex64(r.creator) &&
    isShownName(r.name) && isMembers(r.members) && (r.join === 'open' || r.join === 'approval')
}

function communityRank (r, order) {
  if (order === 'members') return r.created === null || isCreated(r.created) ? r.members : null
  return isCreated(r.created) ? r.created : null
}

// Rows in the order asked for: its rank down, ties by key up, distinct, and
// 'recent' at most 2 per creator. A list out of order is malformed, not
// re-sorted: the seeder chose the page.
function rankedRows (list, order, keyName, rowOk, rankOf, copy) {
  if (!Array.isArray(list) || list.length > GROUP_BROWSE_MAX) return null
  const seen = new Set()
  const perCreator = new Map()
  const rows = []
  let prev = null
  for (const r of list) {
    if (!rowOk(r)) return null
    const key = r[keyName]
    const rank = rankOf(r, order)
    if (rank === null || seen.has(key)) return null
    if (prev !== null && (rank > prev.rank || (rank === prev.rank && key <= prev.key))) return null
    if (order === 'recent') {
      const n = (perCreator.get(r.creator) || 0) + 1
      if (n > 2) return null
      perCreator.set(r.creator, n)
    }
    seen.add(key)
    prev = { rank, key }
    rows.push(copy(r))
  }
  return rows
}

// The seeder lists a trending standalone group only with at least 2 active
// diaries (TREND_MIN_ACTIVE).
const DISCOVER_TREND_MIN_ACTIVE = 2

function discoverRank (r, order) {
  if (order === 'trending' && !(isCount(r.active) && r.active >= DISCOVER_TREND_MIN_ACTIVE)) return null
  return browseRank(r, order)
}

// <= 20 public standalone groups in the order asked for, with the rules of
// validGroupBrowse, and trending rows with at least 2 active diaries.
export function validDiscoverGroups (body, order) {
  if (!BROWSE_ORDERS.includes(order)) return null
  if (!hasExactKeys(body, DISCOVER_GROUPS_KEYS) || !isFlags(body) || typeof body.more !== 'boolean') return null
  const groups = rankedRows(body.groups, order, 'group', discoverGroupRowOk, discoverRank, (r) => ({
    group: r.group,
    name: r.name,
    creator: r.creator,
    writerCount: r.writerCount,
    created: r.created,
    active: r.active
  }))
  return groups === null ? null : { groups, more: body.more, indexing: body.indexing, complete: body.complete }
}

// <= 20 public communities, by members or by created (never null there).
export function validDiscoverCommunities (body, order) {
  if (!COMMUNITY_ORDERS.includes(order)) return null
  if (!hasExactKeys(body, DISCOVER_COMMUNITIES_KEYS) || !isFlags(body) || typeof body.more !== 'boolean') return null
  const communities = rankedRows(body.communities, order, 'community', discoverCommunityRowOk, communityRank, (r) => ({
    community: r.community,
    name: r.name,
    creator: r.creator,
    join: r.join,
    members: r.members,
    created: r.created
  }))
  return communities === null ? null : { communities, more: body.more, indexing: body.indexing, complete: body.complete }
}

// Two lists of <= 20. A root is a group or a community, never both, so a
// key listed twice anywhere in the answer is malformed. The rank (an exact
// name first) depends on the seeder's folding and is not checked here.
export function validDiscoverSearch (body) {
  if (!hasExactKeys(body, DISCOVER_SEARCH_KEYS) || !isFlags(body)) return null
  if (typeof body.moreGroups !== 'boolean' || typeof body.moreCommunities !== 'boolean') return null
  const { groups: g, communities: c } = body
  if (!Array.isArray(g) || g.length > GROUP_SEARCH_MAX || !Array.isArray(c) || c.length > GROUP_SEARCH_MAX) return null
  const seen = new Set()
  const groups = []
  for (const r of g) {
    if (!hasExactKeys(r, DISCOVER_SEARCH_GROUP_KEYS) || !isHex64(r.group) || !isHex64(r.creator) || !isShownName(r.name) || !isMembers(r.writerCount) || seen.has(r.group)) return null
    seen.add(r.group)
    groups.push({ group: r.group, name: r.name, creator: r.creator, writerCount: r.writerCount })
  }
  const communities = []
  for (const r of c) {
    if (!hasExactKeys(r, DISCOVER_SEARCH_COMMUNITY_KEYS) || !isHex64(r.community) || !isHex64(r.creator) || !isShownName(r.name) || !isMembers(r.members) || seen.has(r.community)) return null
    seen.add(r.community)
    communities.push({ community: r.community, name: r.name, creator: r.creator, members: r.members })
  }
  return { groups, communities, moreGroups: body.moreGroups, moreCommunities: body.moreCommunities, indexing: body.indexing, complete: body.complete }
}

// <= 32 open standalone groups of one diary, ascending by group key and
// after the cursor asked for. The seeder names a `next` only after a full
// page, and only as that page's last key. `hidden`: no rows, no next.
export function validDiscoverOf (body, after = null) {
  if (after !== null && !isHex64(after)) return null
  if (!hasExactKeys(body, DISCOVER_OF_KEYS) || !isFlags(body) || typeof body.hidden !== 'boolean') return null
  if (body.next !== null && !isHex64(body.next)) return null
  const list = body.groups
  if (!Array.isArray(list) || list.length > PUBLIC_GROUPS_PAGE) return null
  if (body.hidden && (list.length !== 0 || body.next !== null)) return null
  let prev = after
  const groups = []
  for (const r of list) {
    if (!hasExactKeys(r, DISCOVER_OF_ROW_KEYS) || !isHex64(r.group) || !isHex64(r.creator) || !isShownName(r.name) || !isMembers(r.writerCount)) return null
    if (prev !== null && r.group <= prev) return null
    prev = r.group
    groups.push({ group: r.group, name: r.name, creator: r.creator, writerCount: r.writerCount })
  }
  if (!nextOk(body.next, groups) || (body.next !== null && groups.length !== PUBLIC_GROUPS_PAGE)) return null
  return { groups, next: body.next, hidden: body.hidden, indexing: body.indexing, complete: body.complete }
}

// --- fetchers ---

export function fetchPost (ref, cursor = null, deps = {}) {
  const url = postUrl(ref, cursor)
  const r = url === null ? null : inputRef(ref)
  return run(url, (body) => validPostIndex(body, r), deps)
}

export function fetchRoda (ref, cursor = null, deps = {}) {
  const url = rodaUrl(ref, cursor)
  const r = url === null ? null : inputRef(ref)
  return run(url, (body) => validRoda(body, r), deps)
}

export function fetchCounts (refs, deps = {}) {
  const asked = countsInput(refs)
  const url = asked === null ? null : resolveUrl('/index/counts/' + asked.join(','))
  return run(url, (body) => validCounts(body, asked), deps)
}

// An older seeder answers 404 ('not-found').
export function fetchEdits (refs, deps = {}) {
  const asked = countsInput(refs)
  return run(editsUrl(refs), (body) => validEdits(body, asked), deps)
}

// The edit pointers for a page of refs, or none when the index cannot say
// (an older seeder, a failed read): the posts then show as first written.
export async function readEdits (refs, deps = {}) {
  if (refs.length === 0) return {}
  const res = await fetchEdits(refs, deps)
  return res.ok ? res.value.edits : {}
}

// --- member cache ---
// Only complete successful member pages are cached (5 min, 256 entries,
// oldest dropped), keyed by lowercase author + before; callers always get
// fresh copies. Concurrent asks for one key share one request. Failures,
// incomplete pages, counts and post pages are never cached. invalidateMember
// bumps the author's epoch so a request already out cannot refill it.

const memberCache = new Map()
const memberInflight = new Map()
const memberEpochs = new Map()
let memberPending = []
// A batch 404 (route absent, or a first entry over the body cap) sends this
// installation's batches to single GETs for MEMBERS_RETRY_MS; another
// installation, or the end of that window, tries the batch route again.
const MEMBERS_RETRY_MS = 5 * 60 * 1000
let membersOff = null

function membersBlocked (base, now) {
  return membersOff !== null && membersOff.base === base && now < membersOff.until
}

// Coalesce first-page misses before entering the shared request scheduler.
function queueMember (author, deps) {
  return new Promise((resolve) => {
    const pending = memberPending
    pending.push({ author, deps, resolve })
    if (pending.length === 1) {
      Promise.resolve().then(() => {
        if (memberPending !== pending) return
        memberPending = []
        const byAuthor = new Map()
        for (const w of pending) {
          if (!byAuthor.has(w.author)) byAuthor.set(w.author, [])
          byAuthor.get(w.author).push(w)
        }
        const groups = [...byAuthor.values()]
        for (let i = 0; i < groups.length; i += MEMBERS_MAX) fetchMemberBatch(groups.slice(i, i + MEMBERS_MAX))
      })
    }
  })
}

function fetchMemberSingle (waiters) {
  const { author, deps } = waiters[0]
  run(memberUrl(author), validMemberIndex, deps).then((res) => {
    for (const w of waiters) w.resolve(res)
  })
}

async function fetchMemberBatch (groups) {
  const base = VITRINE ? null : resolveUrl('/index/members/')
  const clock = makeClock(groups[0][0].deps)
  if (groups.length === 1 || VITRINE || membersBlocked(base, clock.now())) {
    for (const waiters of groups) fetchMemberSingle(waiters)
    return
  }
  const g = gen
  const authors = groups.map((waiters) => waiters[0].author)
  const url = resolveUrl('/index/members/' + authors.join(','))
  const res = await run(url, (body) => {
    if (!hasExactKeys(body, ['members']) || !Array.isArray(body.members) || body.members.length === 0 || body.members.length > groups.length) return null
    return body.members.map((entry) => {
      if (entry === null) return { ok: false, reason: 'not-found' }
      const value = validMemberIndex(entry)
      return value === null ? { ok: false, reason: 'malformed' } : { ok: true, value }
    })
  }, groups[0][0].deps)
  // A 429 already waited and retried like any index GET (getJson). A 404 or
  // an unreadable envelope says nothing about each author: ask one by one.
  if (!res.ok && (res.reason === 'not-found' || res.reason === 'malformed')) {
    if (res.reason === 'not-found' && g === gen) membersOff = { base, until: clock.now() + MEMBERS_RETRY_MS }
    for (const waiters of groups) fetchMemberSingle(waiters)
    return
  }
  for (let i = 0; i < groups.length; i++) {
    // The body cap can omit trailing authors; only those need another GET.
    if (res.ok && i >= res.value.length) fetchMemberSingle(groups[i])
    else for (const w of groups[i]) w.resolve(res.ok ? res.value[i] : res)
  }
}

function copyMember (v) {
  return { ...v, posts: v.posts.slice() }
}

function copyResult (res) {
  return res.ok ? { ok: true, value: copyMember(res.value) } : { ...res }
}

function cacheMember (key, value, at) {
  memberCache.delete(key)
  memberCache.set(key, { at, value: copyMember(value) })
  while (memberCache.size > MEMBER_CACHE_MAX) memberCache.delete(memberCache.keys().next().value)
}

// Membro's refresh: the next fetchMember for `author` goes to the index.
// Leaves the pacer and the cooldown alone.
export function invalidateMember (author) {
  const a = inputAuthor(author)
  if (a === null) return
  memberEpochs.set(a, (memberEpochs.get(a) || 0) + 1)
  const prefix = a + '/'
  for (const k of [...memberCache.keys()]) if (k.startsWith(prefix)) memberCache.delete(k)
  for (const k of [...memberInflight.keys()]) if (k.startsWith(prefix)) memberInflight.delete(k)
}

export function fetchMember (author, before = null, deps = {}) {
  const url = memberUrl(author, before)
  const validate = (body) => validMemberIndex(body, before)
  if (url === null) return run(url, validate, deps)
  const a = inputAuthor(author)
  const key = a + '/' + (before === null ? '' : String(before))
  const clock = makeClock(deps)
  const hit = memberCache.get(key)
  if (hit) {
    const age = clock.now() - hit.at
    if (age >= 0 && age < MEMBER_TTL_MS) return Promise.resolve({ ok: true, value: copyMember(hit.value) })
    memberCache.delete(key)
  }
  let p = memberInflight.get(key)
  if (!p) {
    const g = gen
    const epoch = memberEpochs.get(a) || 0
    const request = before === null ? queueMember(a, deps) : run(url, validate, deps)
    p = request.then((res) => {
      if (memberInflight.get(key) === p) memberInflight.delete(key)
      if (res.ok && res.value.complete === true && g === gen && (memberEpochs.get(a) || 0) === epoch) {
        cacheMember(key, res.value, clock.now())
      }
      return res
    })
    memberInflight.set(key, p)
  }
  return p.then(copyResult)
}

// One result per input author, in order, including duplicate and invalid authors.
export function fetchMembers (authors, deps = {}) {
  if (!Array.isArray(authors)) return Promise.resolve({ ok: false, reason: 'invalid-input' })
  return Promise.all(authors.map((author) => fetchMember(author, null, deps)))
}

// An explicit refresh must reach the index: a cached page can carry seq hints
// (or a visible author) that no longer hold.
export function refetchMember (author, deps = {}) {
  invalidateMember(author)
  return fetchMember(author, null, deps)
}

export function fetchTopic (path, cursor = null, deps = {}) {
  return run(topicUrl(path, cursor), validTopic, deps)
}

export function fetchSearch (segment, deps = {}) {
  return run(searchUrl(segment), validSearch, deps)
}

// Never cached: a like or repost can be undone at any time.
export function fetchEngagers (kind, ref, cursor = null, deps = {}) {
  const url = engagersUrl(kind, ref, cursor)
  const r = url === null ? null : inputRef(ref)
  return run(url, (body) => validEngagers(body, r, kind), deps)
}

export function fetchFollowCounts (author, deps = {}) {
  return run(followCountsUrl(author), validFollowCounts, deps)
}

export function fetchTestimonials (owner, deps = {}) {
  const url = testimonialsUrl(owner)
  const o = url === null ? null : inputAuthor(owner)
  return run(url, (body) => validTestimonials(body, o), deps)
}

export function fetchScraps (owner, cursor = null, deps = {}) {
  const url = scrapsUrl(owner, cursor)
  const o = url === null ? null : inputAuthor(owner)
  return run(url, (body) => validScraps(body, o, cursor), deps)
}

export function fetchGarden (owner, deps = {}) {
  const url = gardenUrl(owner)
  return run(url, (body) => validGarden(body, owner), deps)
}

// A 400 or 404 (a seeder from before the Barraquinha) is an ordinary
// failure: the caller reads it as no stall.
export function fetchGardenStall (owner, deps = {}) {
  const url = gardenStallUrl(owner)
  return run(url, (body) => validGardenStall(body, owner), deps)
}

export function fetchGardenStreet (owner, cursor = null, deps = {}) {
  const url = gardenStreetUrl(owner, cursor)
  return run(url, (body) => validGardenStreet(body, cursor), deps)
}

export function fetchProfile (author, deps = {}) {
  return run(profileUrl(author), validProfile, deps)
}

export function fetchEvents (author, before = null, deps = {}) {
  return run(eventsUrl(author, before), (body) => validEvents(body, before), deps)
}

export function fetchFollowPair (author, target, deps = {}) {
  return run(followPairUrl(author, target), validFollowPair, deps)
}

// `count` is the poll's own option count (2..4, from the verified post): the
// totals must have exactly that many entries, so the caller always passes it.
export function fetchPoll (author, seq, count, deps = {}) {
  const sized = Number.isInteger(count) && count >= 2 && count <= 4
  return run(sized ? pollUrl(author, seq) : null, (body) => validPoll(body, count), deps)
}

export function fetchPollVoters (author, seq, pick, cursor = null, deps = {}) {
  return run(pollVotersUrl(author, seq, pick, cursor), (body) => validPollVoters(body, cursor), deps)
}

export function fetchFans (author, cursor = null, deps = {}) {
  const url = fansUrl(author, cursor)
  const a = url === null ? null : inputAuthor(author)
  return run(url, (body) => validFans(body, a, cursor), deps)
}

export function fetchFollows (author, kind, cursor = null, deps = {}) {
  const url = followsUrl(author, kind, cursor)
  const a = url === null ? null : inputAuthor(author)
  return run(url, (body) => validFollows(body, a, kind, cursor), deps)
}

// Never cached: membership and writers change with every join or leave.
export function fetchGroup (group, after = null, deps = {}) {
  const url = groupUrl(group, after)
  const a = url === null || after === null ? null : inputAuthor(after)
  return run(url, (body) => validGroup(body, a), deps)
}

export function fetchGroups (diary, deps = {}) {
  return run(groupsUrl(diary), validGroups, deps)
}

export function fetchCommunity (community, deps = {}) {
  return run(communityUrl(community), validCommunity, deps)
}

export function fetchCommunityGroups (community, cursor, deps = {}) {
  const url = communityGroupsUrl(community, cursor)
  const after = url === null ? null : inputAuthor(cursor)
  return run(url, (body) => validCommunityGroups(body, after), deps)
}

// Optional hints: older seeders and doubtful responses leave images absent.
export async function fetchGroupImages (keys, deps = {}) {
  const list = groupKeysInput(keys)
  const result = await run(groupImagesUrl(list), (body) => validGroupImages(body, list), deps)
  return result.ok ? result.value : new Map()
}

export async function fetchGroupAbouts (keys, deps = {}) {
  const list = groupKeysInput(keys)
  const result = await run(groupAboutsUrl(list), (body) => validGroupAbouts(body, list), deps)
  return result.ok ? result.value : new Map()
}

// The discover routes: never cached, no fallback to the legacy ones (a 404
// from an older seeder stays 'not-found').
export function fetchDiscoverGroups (order, deps = {}) {
  return run(discoverGroupsUrl(order), (body) => validDiscoverGroups(body, order), deps)
}

export function fetchDiscoverCommunities (order, deps = {}) {
  return run(discoverCommunitiesUrl(order), (body) => validDiscoverCommunities(body, order), deps)
}

export function fetchDiscoverSearch (path, deps = {}) {
  return run(discoverSearchUrl(path), validDiscoverSearch, deps)
}

export function fetchStandaloneGroupsOf (diary, after = null, deps = {}) {
  const url = discoverOfUrl(diary, after)
  const a = url === null || after === null ? null : inputAuthor(after)
  return run(url, (body) => validDiscoverOf(body, a), deps)
}

export function fetchTopicTrend (deps = {}) {
  return run(topicTrendUrl(), validTopicTrend, deps)
}

// Never cached: a status or an edit changes what a listing shows.
export function fetchFeira (query, deps = {}) {
  return run(feiraUrl(query), (body) => validFeira(body), deps)
}

export function fetchFeiraAuthor (author, cursor = null, deps = {}) {
  const url = feiraAuthorUrl(author, cursor)
  const a = url === null ? null : inputAuthor(author)
  return run(url, (body) => validFeira(body, { author: a }), deps)
}

export function fetchFeiraRatings (author, cursor = null, deps = {}) {
  return run(feiraRatingsUrl(author, cursor), (body) => validFeira(body, { ratings: true }), deps)
}

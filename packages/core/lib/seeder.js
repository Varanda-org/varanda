// Seeder: an always-on, certificate-gated replicator (docs/protocol.md
// sections 1, 3, 4 and 5). A log is kept only when its block 0 is a valid
// member certificate for the trusted association; until then its block 0 is
// fetched through the quarantine store and never opened in the main store.
//
// Media cores (lib/media.js) ride on the same invariants through a TWO-WAY
// binding: a media core K is kept only while (1) an admitted, gated,
// non-blocked diary D wants K AND (2) K's block 0 is a valid media header
// naming that same D (fetched through the quarantine like a diary's block 0).
// D wants the cores of its latest MAX_MEDIA_CORES `media-core` records, plus
// at most MAX_MEDIA_KEPT older declared cores that a live record of D (a
// post, profile avatar, cover, preview or listing nobody deleted or hid)
// still shows, the avatar's first and then the newest declarations: at most
// MAX_MEDIA_BOUND cores per diary, whatever D writes. The seeder learns both
// from a scan of D's own blocks, never trusting a peer's word. Until a scan
// has read D up to its signed length (a hole, a restart, growth not read
// yet) or while D is irregular for media, the older cores already bound
// stay (at most MAX_MEDIA_KEPT of them) and none is added: a tombstone not
// read yet may be the one that frees a core, never the one that wants it.
// Past that cap the cores a record read so far shows stay first, so a core
// whose only live record sits past a hole can be dropped meanwhile; it comes
// back (fetched again from a peer that still holds it) once the scan
// catches up.
// Either side alone admits nothing: a diary cannot pull in a core it does
// not own, and a core cannot attach itself to a diary that never declared
// it. Every stored media core is listed in admitted.json (`media: { K: {
// diary, seq } }`, written by the same serialized writer) and purged exactly
// like a diary: persisted before it is opened in the main store, purged
// before it leaves the file, dropped with its diary, on a fork, over the
// media quota, or when D no longer wants it. Media keys NEVER travel on the
// admission channel ('varanda/admission/1'): no announce, no `have`, no new
// message type. A new type would be a bad message for every peer from before
// this change (they disconnect on it) and the `have` inventory is capped at
// MAX_INVENTORY entries that members read as diaries; readers fetch media
// over HTTP (apps/cli/lib/seed-ws.js) through mediaRead, and the swarm serves
// K's discovery key like any other admitted core.
//
// Engagement index (lib/engagement-index.js): an IN-MEMORY index of replies,
// quotes, likes, reposts, post lists and profile/username seq hints, rebuilt
// at every start and on re-admission after incoming edges were removed,
// from the served diaries by a scan of their own blocks (the
// seeder never trusts a peer's word about what a diary says). It runs on its
// OWN cursor and queue (`indexed`, _indexQueue), separate from the media-core
// scan, so indexing never delays media admission. The index is bounded
// (records, targets and per-diary quotas): at a cap a diary's cursor PAUSES
// at the refused seq, never skipping, and resumes when a drop frees room.
// Every answer carries `indexing` (the startup or rebuild pass has not
// finished) and `complete` (no cursor behind or paused), so a reader
// never mistakes a partial index for the whole truth. A dropped, purged or
// blocked diary leaves the index the moment its drop starts, and reads filter
// out any author that is not served, gated and unblocked. Trust model: the
// index only says WHERE TO LOOK (refs, seq hints, counts); nodes fetch and
// verify the content from the diaries themselves (indexPost, indexRoda,
// indexEngagers, indexCounts, indexMember, indexTestimonials back the /index
// routes of apps/cli/lib/seed-ws.js).
//
// Name index (lib/name-index.js): fed by the same scan, the folded tokens of
// each served author's newest display name and its verified @nome. Like the
// engagement index it only says WHERE TO LOOK: a member re-reads and
// verifies every name from the diary at the returned seq hints. The @nome's
// signature and issuer delegation are verified once per index pass (never
// per record, never at query time); the @nome issuer's revocation is checked
// at every query against the current snapshot, so a revoked issuer stops
// matching without a rescan, and a diary whose re-gate after a newly revoked
// issuer is still pending (block 0's verdict) is held out of results. Its
// cap refuses a new author like the engagement caps: the cursor pauses and
// resumes when a drop frees room. indexSearch backs /index/search.
// Topic search index (lib/topic-index.js, issue #81): which public posts
// contain which whole words, in memory only and rebuilt like the engagement
// index, but on ITS OWN cursor and queue (`topicIndexed`, _topicQueue).
// It is not folded into _runIndex because the engagement add is NOT
// idempotent (engagement-index.js counts every accepted call, so re-reading a
// block paused for search would double count), and docs/protocol.md already
// separates scans so one cannot stall another. So a search pause never sets
// entry.indexPaused, never changes indexPost/indexCounts/indexMember or the
// engagement `complete` flag, and an engagement rebuild never rescans search
// (a search posting has no edge from another diary). The search cursor
// pauses at a capacity refusal like the engagement one and resumes when a
// drop frees room. A dropped diary leaves the search index synchronously in
// _drop, before its purge starts (the removal deadline of "conteúdo listado
// sai do índice"). Same trust model: a hit is a hint `<author>:<seq>`, the
// node reads and verifies the post itself (indexTopic backs the
// /index/topic route of apps/cli/lib/seed-ws.js).
//
// Feira index (lib/feira-index.js, docs/protocol.md "Feira"): listings,
// their edits and statuses, and consented ratings, in memory only, on a
// cursor and queue of its own (`feiraIndexed`, _feiraQueue). STATE (the
// status and current edit of every live listing) is folded before any
// search admission, and a refused search add is skipped rather than
// paused, so a cap never stops a later status or tombstone from applying.
// A dropped diary leaves in _drop, a closed or moved page as soon as the
// name index learns it. Hits are hints `<author>:<seq>`; listingPublic
// reads the blocks through postBlock's live discipline.
//
// Group cores (lib/group.js, docs/protocol.md section 10) ride on the media
// invariants with the same TWO-WAY binding: a writer core W is kept only
// once an admitted, gated, non-blocked diary D holds a live `group-join`
// naming W AND W's block 0 is a group-writer header naming that group and D;
// a root G once its block 0 is a valid group header and some admitted,
// unblocked diary joins G (the diary its header names counts only through
// its own join for writer G: _rootBound). Per group, the writers of one
// diary that count are the ones its slot walk counts (lib/group.js
// slotWalk, over its group-join and group-cut records): at most
// MAX_GROUP_WRITERS_PER_DIARY live and MAX_FROZEN_WRITERS_PER_DIARY frozen,
// plus a stub of each of the up to MAX_WRITER_RELEASES_PER_DIARY writers it
// released (liveGroupJoins). Listed in admitted.json (`groups: { K: { diary,
// group, seq, cut, clearedFrom, clearedTo } }`), persisted before the open,
// purged before un-listing.
// Leaving (a join turned off) NEVER purges: it only marks the writer as
// left in the group index (lib/group-index.js), so the moderation record of
// a departed member stays verifiable, and a counted writer whose join is
// off is still admitted. A writer its diary cut keeps its blocks below the
// cut and, past it, only its group-leave and group-key blocks, which the
// fold still counts and readers read past a hole (_cutGroupCore): the rest
// is fetched, read and cleared, and the quota counts what is kept. A writer
// cut at 0 (released, or cut at 0 while counted once the releases are
// spent) is such a stub: block 0, its leaves and its key blocks, also a
// replaced boxless writer of a private group, which readers
// then reject by its header. Purges happen for a dropped or blocked diary,
// a root its blocked or revoked creator bound, a root key in the blocklist snapshot, a fork or the
// quota.
// A writer D joins to G whose block 0 can never count for (G, D) (any
// header refusal but a box mismatch or an oversized block; never a root) is
// kept as a header stub (#350): one row per (G, K) in admitted.json
// `headerStubs`, and K's block 0 alone in the main store unless K already
// has another role there. A diary or media core fetched for such a join (a
// member certificate or a media header) is refused; one already served
// here becomes a listing-only row, as its block 0 is verified. Listed on the
// groups channel only to peers announcing CAP_HEADER_STUBS, so their reads
// stop waiting for K; at most MAX_HEADER_STUBS_PER_DIARY rows per diary and
// maxHeaderStubs in all ('stub-full' past them, nothing evicted).
// Group keys never travel on the admission channel; members learn writer
// sets over 'varanda/groups/1' (lib/groups-net.js) and the /index routes.
//
// Direct messages (docs/protocol.md section 11), only with the `dm` option:
// the pool of sealed drops (lib/dm-pool.js) under <dataDir>/dm-pool/, the
// anonymous 'varanda/dm/1' channel and the 'varanda/dm-stamp/1' channel on
// every peer. The postage key is asked of dm.postage.get() only when a peer
// opens the stamp channel or puts a drop, never in start(), so a seeder that
// nobody writes to never makes one. Stamps are issued under the current key
// only; a drop is accepted under the current or the previous one. The daily
// stamp budget per diary is kept in <dataDir>/dm-stamps.json for the current
// and the previous Brasília day only, so the file is no activity log.
// Blob stamps (media chunks) are issued on the same stamp channel when
// dm.blobPostage is given: a SEPARATE key pair with its own kid and rotation
// list (one key for both would let a blob request mint a DM stamp), and a
// separate daily budget per diary in <dataDir>/blob-stamps.json, so blob
// issuance never spends the DM allowance.
// A history copy (docs/protocol.md section 11) buys blob stamps of kind 'copy'
// on the same channel: signed by the blob key, charged to a weekly budget per
// diary and Brasília ISO week (dm.copyStampsPerWeek = COPY_STAMPS_PER_WEEK) in
// <dataDir>/copy-stamps.json, never to the daily blob one and the reverse.
// With dm.blobPostage the seeder also keeps the blob pool (lib/blob-pool.js)
// under <dataDir>/blobs/, at most dm.blobBytes bytes, answers the anonymous
// 'varanda/blob/1' channel (lib/blob-net.js) on every peer and hands
// complete blobs' chunks to the HTTP /blob route through blobChunk(). The
// pool is swept on the DM tick and closed with the seeder.
// The quiet visit lane comes with dm as well: the anonymous
// 'varanda/visit/1' channel (lib/dm-net.js with VISIT_PROTOCOL) on every
// peer and its own pool under <dataDir>/visit-pool/, VISIT_POOL_MAX drops,
// kept VISIT_RETENTION_MS (3 days) with spent stamps remembered as long as
// the DM pool does, the DM stamps and kids. A visit pool that fails to open
// fails start() (fail closed: without it a stamp could be spent twice). A stored visit ping opens no
// wake (dm.onNotice below), and a full visit pool refuses visit puts only.
// A stamp spent in either pool is refused by the other. Swept on the DM tick.
// Both lanes also come as 'varanda/dm/2' and 'varanda/visit/2' with buckets
// (docs/protocol.md section 11): the same pools, each drop stored with a tag
// from the put's bucket, a page filtered by the buckets asked for, the bits
// from the served count (lib/dm.js bucketBits) once per channel.
// Each peer with the DM lanes also gets 'varanda/dm-notice/1'
// (lib/dm-notice-net.js): after a put, the member hands over a box sealed to
// the account service (lib/dm-notice.js) and dm.onNotice(box) passes it on.
// The window is per socket and only a NEW drop stored on that socket's DM
// lanes (v1 or v2, never a visit, never a repeated put) opens one wake, for
// DM_NOTICE_TTL_MS: a drop id read from the pool, or a retry, wakes nobody.
// The seeder holds no key for the box and never opens it.
const fs = require('#fs')
const path = require('#path')
const process = require('#process')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const Hypercore = require('hypercore')
const Verifier = require('hypercore/lib/verifier')
const {
  normalizeHex,
  certForKey,
  UNSUPPORTED_CERT_VERSION,
  loadKeyPairFile,
  saveKeyPairFile,
  seederCertForKey,
  seederCertExpiry,
  SEEDER_RECHECK_MS
} = require('./cert')
// Called through the module object (not destructured) so tests can count the
// username verifications (as lib/username.js).
const cert = require('./cert')
const {
  topicFor,
  generateNoiseKeyPair,
  createSwarm,
  joinAndFlush,
  startRediscovery,
  attachAdmission,
  watchContiguous,
  watchFork,
  startQuarantineFetch,
  MAX_CONNECTIONS,
  MAX_INVENTORY,
  CAP_DISCOVERY,
  CAP_WRITER_CUTS,
  CAP_PEER_PROOF,
  CAP_HEADER_STUBS
} = require('./net')
const { addressGroup, createSlots, PROBATION_MS } = require('./peer-slots')
const { verifyPeerProof, MAX_PROOFS_PER_DIARY } = require('./peer-proof')
const { createAnnounceRelay, RELAY_ANNOUNCE_BURST, RELAY_ANNOUNCE_RATE } = require('./announce-relay')
const { attachDiscovery, newViewId, MAX_DISCOVERY_LIMIT } = require('./discovery-net')
const {
  openStore,
  lockHeld,
  openReplica,
  openMediaReplica,
  openQuarantine,
  removeQuarantine,
  purgeReplica,
  readConfig,
  writeConfig,
  readJson,
  writeJsonAtomic,
  readBlocklist,
  hasUnreadableBlocklist,
  writeBlocklist,
  readHiddenList,
  writeHiddenList,
  readRevokedSeeders,
  writeRevokedSeeders
} = require('./store')
const { createBlocklistState, verifySnapshot, compareSnapshots, parseHiddenRef, MAX_HIDDEN_POSTS } = require('./blocklist')
const { attachBlocklist, PROTOCOL_HIDDEN, PROTOCOL_REVOKED_SEEDERS } = require('./blocklist-net')
const { createRevokedSeedersState, compareRevokedSeeders, verifyRevokedSeeders } = require('./seeder-revocations')
const { createNoticeIndex } = require('./notices')
const { noteGrowth, countActive, weekBefore } = require('./activity')
const { DM_STAMPS_PER_DAY, DM_STAMP_PROTOCOL, VISIT_PROTOCOL, DM_PROTOCOL_V2, VISIT_PROTOCOL_V2, VISIT_POOL_MAX, bucketBits, decodeDrop } = require('./dm')
const { tagFor } = require('./dm-pool')
const { createDmPool, VISIT_POOL_DIR, VISIT_RETENTION_MS, VISIT_TOKEN_RETENTION_MS } = require('./dm-pool')
const { attachDm } = require('./dm-net')
const { attachDmStamp } = require('./dm-stamp-net')
const { createNoticeWindow } = require('./dm-notice')
const { attachDmNotice } = require('./dm-notice-net')
const dmPostage = require('./dm-postage')
const { createBlobPool } = require('./blob-pool')
const { attachBlob } = require('./blob-net')
const { BLOB_CHUNK_BYTES, BLOB_POOL_BYTES } = require('./blob')
const { attachNotices, attachNoticesV2, attachNoticesV3 } = require('./notices-net')
const { createPostNoticeIndex } = require('./post-notices')
const { CANCEL_KINDS, pushCancel, pushCandidates, pushName, PUSH_MAX_AGE_MS } = require('./push-events')
const {
  genesisReason,
  validRecordCopy,
  hasPostStill,
  decodeBlock,
  MAX_BLOCK_BYTES,
  MAX_LOG_BLOCKS,
  MAX_LOG_BYTES,
  MAX_MEDIA_BLOCKS,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_ITEM_BLOCKS,
  MAX_MEDIA_PER_POST,
  MAX_MEDIA_CORES,
  MEDIA_BLOCK_BYTES,
  MAX_GROUP_WRITERS,
  MAX_GROUPS_PER_DIARY,
  MAX_GROUP_WRITERS_PER_DIARY,
  MAX_FROZEN_WRITERS_PER_DIARY,
  MAX_WRITER_RELEASES_PER_DIARY,
  MAX_TOP_FRIENDS,
  PAGE_KEYS
} = require('./records')
const { validateMediaHeader, latestMediaCores, keptMediaCores, MAX_MEDIA_BOUND } = require('./media')
const { validateGroupHeader, validateWriterHeader, validateGroupRecord, groupJoins, slotWalkState, slotWalkStep, isStandaloneHeader } = require('./group')
const { createGroupIndex } = require('./group-index')
const { createGroupHint, createGroupHintBudget, noticeFor, noticeName, validateGroupNotice, MAX_NOTICE_RECIPIENTS } = require('./group-notice')
const { createGroupActivity } = require('./group-activity')
const { advertisedHeld, peerAnswered, peerOffers, askHeld, nextHeld } = require('./sparse-held')
const { attachGroups } = require('./groups-net')
const { presentState, presentLength, clearDeleted, downloadExcept, downloadExceptPages, pageTargets, hiddenPostsOnly, deletedRanges, liveMediaRefs, shownMedia, GROUP_HISTORY_TYPES } = require('./deletion')
const { createEngagementIndex } = require('./engagement-index')
const { createNameIndex } = require('./name-index')
const { verifyRoster } = require('./page')
const { verifyClose, verifyMoved } = require('./page-lifecycle')
const { parseQuery } = require('./search-text')
const { createTopicIndex, QUERY_RE, tokensOf } = require('./topic-index')
const { createTopicTrend } = require('./topic-trend')
const { createFeiraIndex } = require('./feira-index')
// verifyConsent is read off the module at each call (_feiraConsent), so a
// test can count the checks a rescan repeats.
const listingLib = require('./listing')
const { foldListings } = listingLib
const { foldShare, newestShare, foldCover, newestCover, POST_SHARES_PER_DIARY } = require('./post-share')
const { foldEdit, newestEdit, withText } = require('./post-edit')
const { pickAltAsync, postAltOf } = require('./post-alt')
const { MAX_FUTURE_MS } = require('./feed')
const { MOMENT_TTL_MS, MOMENT_SKEW_MS } = require('./moments')
const { DEFAULT_STORAGE_BYTES, coreCharge, memberCapFor, createStorageBudget } = require('./storage-budget')
const { feira, mentionTokens, MENTION_MAX } = require('@varanda/rpc')
const { UsageError } = require('./errors')
const clock = require('./clock')
const {
  FrameGuard,
  frameDeadlineFor,
  frameVictims,
  MAX_HANDSHAKE_FRAME,
  MAX_HANDSHAKE_BYTES,
  MAX_EXTERNAL_FRAME,
  FRAME_DEADLINE_CAP_MS,
  FRAME_DEADLINE_BASE_MS,
  FRAME_MIN_BYTES_PER_S,
  MAX_FRAME_MEMORY,
  SMALL_FRAME_BYTES,
  FRAME_EVICT_MIN_AGE_MS
} = require('./frame-guard')

const GATE_TIMEOUT_MS = 15000
const REDISCOVER_MS = 10000
// A diary scan whose block read fails is retried after this delay, at most
// this many times in a row (moving past a block resets the count): without
// it a fully contiguous log (no further growth to re-queue the scan) would
// stay pending, and its pages incomplete, for the life of the process.
const SCAN_RETRY_MS = 2000
const SCAN_RETRIES_MAX = 8
// Diaries prepared at once (_prepareDiary decodes every stored block of
// one diary into memory): at start every surviving diary is served
// together, and unbounded the peak heap is the sum of all of them.
const PREPARE_CONCURRENCY = 2

// A delete whose target is a page-* record has no effect (lib/deletion.js
// fold, docs/protocol.md §12): the seeder's own bookkeeping follows it.
function isPageType (type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(PAGE_KEYS, type)
}
// Tombstones queued for an incremental irregular media memo update; more
// before the memo is next used rebuild it (bounds the queue of a regular
// diary, which never uses it).
const TOMB_NEW_MAX = 1024
const KEY_FILE = 'seeder-key.json'
const CERT_FILE = 'seeder-cert.json'
const ADMITTED_FILE = 'admitted.json'
const DM_STAMPS_FILE = 'dm-stamps.json'
const BLOB_STAMPS_FILE = 'blob-stamps.json'
// The weekly allowance of a history copy (docs/protocol.md section 11), kept
// like blob-stamps.json but per Brasília ISO week.
const COPY_STAMPS_FILE = 'copy-stamps.json'
const COPY_STAMP_KEEP_WEEKS = 4
const DM_WEEK = /^[0-9]{4}-W[0-9]{2}$/
const DM_SWEEP_MS = 60000
// How many blocks after a reported topic root groupPostBlock looks at for
// the root's poll: group.post writes the root, its group-topic and its
// group-poll back to back, so the poll sits at seq + 2 unless writes of the
// same device interleave.
const MOD_POLL_SCAN = 16
const DM_STAMP_ROWS_MAX = 100000
const DM_STAMP_ROW_DAYS = 3
const DM_STAMP_KEEP_DAYS = 7
const DM_DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
const DECIMAL = /^[1-9][0-9]*$/
// Per-peer announce limits (H3): a token bucket (ANNOUNCE_RATE per second,
// ANNOUNCE_BURST tokens) checked before any signature is verified, and a cap
// on announces whose certificate fails (MAX_BAD_ANNOUNCES).
const ANNOUNCE_RATE = 10
const ANNOUNCE_BURST = 20
const MAX_BAD_ANNOUNCES = 16

const HEX64 = /^[0-9a-f]{64}$/
const GROUP_META_BYTES = b4a.from('group-meta')
const GROUP_IMAGE_BYTES = b4a.from('group-image')
const GROUP_ABOUT_BYTES = b4a.from('group-about')
const GROUP_CREATE_BYTES = b4a.from('group-create')
const GROUP_LEAVE_BYTES = b4a.from('group-leave')
// The blocks one activity pass of a public group writer reads at most, from
// the end of its log (_scanActivity): only recent posts matter there.
const ACTIVITY_TAIL = 256
// Record types the engagement index reads from a diary's blocks.
// Pending verified ratings (_feiraPend): per target listing, per rater
// (MAX_LISTINGS), per target author, and in total.
const FEIRA_PENDING_PER_TARGET = 200
const FEIRA_PENDING_PER_RATER = 30
const FEIRA_PENDING_PER_AUTHOR = 300
const FEIRA_PENDING_MAX = 5000
// Per rater diary, the first listing-rate seq of each offer id (H1).
const FEIRA_OFFERS_PER_DIARY = 4096
// Least time between two Feira rescans of one diary asked by its deletes;
// it doubles with each rescan up to FEIRA_RESCAN_MAX_MS (_feiraRescanWait).
const FEIRA_RESCAN_MS = 60000
const FEIRA_RESCAN_MAX_MS = 3600000
const FEIRA_TYPES = new Set(['listing', 'listing-edit', 'listing-status', 'listing-rate'])
const INDEX_TYPES = new Set(['post', 'like', 'repost', 'profile', 'username', 'page-roster', 'page-close', 'page-moved', 'testimonial', 'testimonial-show', 'scrap', 'scrap-hide', 'scrap-wall', 'profile-about', 'mood', 'fan', 'top-friends', 'choice', 'visits', 'garden', 'garden-state', 'garden-help', 'garden-decor', 'garden-gift', 'garden-take', 'groups-show', 'search-show'])

// Frame guard for external streams (acceptStream): see lib/frame-guard.js
// for the limits, how they were measured, the frame deadlines and the
// frame memory budget. The seeder is the Noise XX responder, so the guard
// keeps its responder defaults (2 handshake frames of at most
// MAX_HANDSHAKE_FRAME, then frames of at most MAX_EXTERNAL_FRAME) and gets
// the seeder-wide budget below (_frameBudget).

// Frame guard time: the monotonic clock (a wall-clock step must not cut an
// honest frame or extend a deadline) and real timers.
const FRAME_CLOCK = Object.freeze({
  now: () => clock.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer)
})

// An external socket with no incoming data for this long after the handshake
// is dropped (Hypercore keep-alives every 5 s keep a live peer well inside it).
const EXTERNAL_IDLE_MS = 30000
// A displaced external stream handed to the caller's onRefuse (seed-ws closes
// the WebSocket with 1013 and tears it down within its own grace) is
// destroyed here after this long anyway, so a caller that never cleans up
// cannot keep the socket.
const DISPLACED_GRACE_MS = 5000
// The own certificate's lapse while running (#68): an expired one is logged
// again every hour, one close to its end at most once a day, starting 14
// days before it.
const CERT_EXPIRED_LOG_MS = 60 * 60 * 1000
const CERT_EXPIRING_LOG_MS = 24 * 60 * 60 * 1000
const CERT_EXPIRING_WARN_MS = 14 * 24 * 60 * 60 * 1000
// A seeder peer whose certificate lapsed is ended, not destroyed, so a have
// already written to it (the list it delivered) still goes out; the destroy
// after this long bounds a peer that never ends its side.
const SEEDER_DROP_GRACE_MS = 2000

// Discovery (docs/protocol.md "Discovery channel"): pages of the served
// inventory over 'varanda/discovery/1' (lib/discovery-net.js). A page is cut
// from a FROZEN view: the eligible diaries sorted once (recentAt descending,
// then h = hash(bootSalt, key) ascending) and named by a random view id. A
// view is rebuilt at most once per DISCOVERY_REBUILD_MS and only when the
// order changed; views are kept for DISCOVERY_VIEW_TTL_MS, each with at most
// DISCOVERY_VIEW_MAX_KEYS keys. DISCOVERY_VIEWS_KEPT = TTL / rebuild, so a
// view is never evicted by newer ones before its TTL: a traversal that keeps
// its view stays valid for 5 minutes however busy the seeder is. A request
// naming a view that is no longer kept is answered stale, never with a page
// of another order.
const DISCOVERY_REBUILD_MS = 30 * 1000
const DISCOVERY_VIEW_TTL_MS = 5 * 60 * 1000
const DISCOVERY_VIEWS_KEPT = DISCOVERY_VIEW_TTL_MS / DISCOVERY_REBUILD_MS
const DISCOVERY_VIEW_MAX_KEYS = Math.min(4096, MAX_INVENTORY)
// The newest posts and reposts in effect each diary keeps for recentAt: a
// deletion or a repost undo drops its time, so the discovery cursor never
// carries the time of something taken back (all of them gone: 0).
const DISCOVERY_RECENT_KEPT = 8

function noop () {}

// A slot table (lib/peer-slots.js) that follows a limit read at each
// admission, as maxConnections and maxExternal are plain fields a test may
// change on a live seeder. When the limit to apply changes, the table is
// rebuilt with the live entries in their order and with their age, each
// entry's data moving along (data.entry names the new entry). A limit below
// the live count applies as "full" (size), so the excess goes as
// connections close, and a newcomer may still displace one by the usual rules.
function followingSlots (readLimit, { probationMs, isProtected }) {
  let replaying = null
  const now = () => replaying !== null ? replaying : clock.now()
  let table = null
  let tableLimit = 0
  function sized () {
    const live = table === null ? 0 : table.size
    // A limit set to something other than an integer >= 1 at run time
    // counts as 1, so the table never throws or opens up.
    const raw = readLimit()
    const limit = Math.max(Number.isSafeInteger(raw) && raw >= 1 ? raw : 1, live)
    if (table !== null && limit === tableLimit) return table
    const next = createSlots({ limit, probationMs, now, isProtected })
    if (table !== null) {
      for (const e of table.entries()) {
        replaying = e.since
        try {
          const r = next.admit(e.group)
          r.entry.data = e.data
          if (e.data !== null) e.data.entry = r.entry
        } finally {
          replaying = null
        }
      }
    }
    table = next
    tableLimit = limit
    return table
  }
  sized()
  return {
    admit: (group) => sized().admit(group),
    remove: (entry) => table.remove(entry),
    count: (group) => table.count(group),
    entries: () => table.entries(),
    get size () {
      return table.size
    }
  }
}

function remoteKeyHex (socket) {
  return socket && socket.remotePublicKey ? b4a.toString(socket.remotePublicKey, 'hex') : null
}

// A Hypercore 11 diary key is the hash of its one-signer manifest, not the
// signer's public key: a `prove` signer owns the key when this reproduces it.
function diaryManifestKey (signerPublicKey) {
  return Hypercore.key(Verifier.defaultSignerManifest(signerPublicKey))
}

// Below the present length a block that is not local is one a local
// tombstone above it targets (presentLength passes only those holes), even
// before the scan has learned that tombstone: a cursor passes it instead of
// waiting for a block no peer may serve any more. A null read of a local
// block stays a read failure.
async function deletedHole (core, seq) {
  try {
    return !(await core.has(seq))
  } catch {
    return false
  }
}

// The blob ids the valid momentos among a diary's local blocks name, deleted
// or not. A record already cleared, or a block that never arrived, names
// nothing: its blob expires by itself. A read error throws (fail closed).
async function momentBlobIds (core) {
  const ids = new Set()
  for (let i = 1; i < core.length; i++) {
    const raw = await core.get(i, { wait: false, raw: true })
    if (raw === null) continue
    const block = decodeBlock(raw)
    const r = block !== null && block.type === 'moment' ? validRecordCopy(block, i) : null
    if (r !== null) ids.add(r.media.id)
  }
  return ids
}

// How far back from a diary's end recentMomentIds looks: a momento lives
// 24 h, and an honest diary writes far fewer blocks than this in a day.
const MOMENT_SHARE_SCAN = 512

// The ids among `wanted` that a valid momento of this diary dated between
// `since` and `until` also names, reading the last MOMENT_SHARE_SCAN blocks.
// Append order is not time order (a page roster refresh keeps its old `at`),
// so the scan never stops early on an old date. A momento dated after
// `until` is one readers hide (foldMoments), so it shields nothing. A block
// in the window that is not stored yet may be the momento naming the id, so
// it throws like a read error and the caller keeps every id.
async function recentMomentIds (core, wanted, since, until) {
  const found = new Set()
  const stop = Math.max(1, core.length - MOMENT_SHARE_SCAN)
  for (let i = core.length - 1; i >= stop && found.size < wanted.size; i--) {
    const raw = await core.get(i, { wait: false, raw: true })
    if (raw === null) throw new Error('moment scan: block not stored')
    const block = decodeBlock(raw)
    if (block === null || block.type !== 'moment') continue
    const at = typeof block.at === 'string' ? Date.parse(block.at) : NaN
    if (!(at >= since) || at > until) continue
    const r = validRecordCopy(block, i)
    if (r !== null && wanted.has(r.media.id)) found.add(r.media.id)
  }
  return found
}

// Media cores whose deletion counters one diary keeps (a diary entry's
// `media`). At most MAX_MEDIA_BOUND are ever wanted (header comment), and
// all of them can be pinned, so MAX_MEDIA_CORES more slots stay for the
// cores declared since: every honest diary (about one core per device) fits
// with room to spare, while a diary declaring thousands of keys holds at
// most this many cores x MAX_MEDIA_BLOCKS x 2 counter entries, whatever it
// writes.
const MEDIA_TRACK_MAX = MAX_MEDIA_BOUND + MAX_MEDIA_CORES
// Mentions of a name not yet verified when the push cursor passed the post,
// kept in memory to push once the name settles (_pushHold). Oldest first out.
const PUSH_PENDING_MAX = 1024
// Per actor, its own oldest out first, so one member cannot evict everyone
// else's waiting mentions.
const PUSH_PENDING_PER_ACTOR = 32
// A recall (on: false) cancels only a follow, like or repost this seeder
// emitted this recently: comfortably above the account service send delay
// (PUSH_DELAY_MAX_MS, 60 s, apps/cli/lib/account/push-routes.js), after
// which the push is out and a cancel would drop nothing. Bounded, oldest
// out first, and never persisted: after a restart the queued push is
// delivered (no recall), as before recalls existed.
const PUSH_RECALL_MS = 5 * 60 * 1000
const PUSH_RECALL_MAX = 4096

// Fresh counters for a core first declared at seq `since`. Sparse (one entry
// per block actually referenced, never above MAX_MEDIA_BLOCKS), so an honest
// diary costs only the blocks its posts and tombstones name.
function mediaState (since) {
  return { since, last: since, live: new Map(), del: new Map(), dead: 0, ver: 0 }
}

// Starts counting core K, first declared at seq `seq`, in `counts` (a
// diary entry, or the fresh counters of a recount). At the cap the core
// whose latest declaration is oldest is evicted: it falls out of the latest
// set first. An evicted core is never tracked again in this pass (its
// earlier ranges are lost), so mediaRead refuses it (fail closed) until a
// recount (_recountMedia) tracks it again. `pinned` cores (the wanted and
// bound sets, at most MAX_MEDIA_BOUND of the MEDIA_TRACK_MAX slots for an
// honest seeder state) are never evicted; when every slot is pinned the new
// core is the one left untracked, so the map never grows past the cap.
function trackMedia (counts, key, seq, pinned = null) {
  if (counts.media.size >= MEDIA_TRACK_MAX) {
    let oldest = null
    for (const [k, state] of counts.media) {
      if (pinned !== null && pinned.has(k)) continue
      if (oldest === null || state.last < counts.media.get(oldest).last) oldest = k
    }
    if (oldest === null) return
    counts.media.delete(oldest)
  }
  counts.media.set(key, mediaState(seq))
}

// A `media-core` declaration of K at seq, before `declared` (the keys
// declared below seq) learns it.
function countDeclaration (counts, declared, key, seq, pinned = null) {
  if (!declared.has(key)) trackMedia(counts, key, seq, pinned)
  else if (counts.media.has(key)) counts.media.get(key).last = seq
}

// The media a post or profile at seq shows (r its valid copy, or null).
// A descriptor in a core not declared below seq makes the diary irregular:
// honest writers declare a core before using it, and the counters would
// miss it while readers' deletedRanges count every declared core.
// A listing-edit counts only while its root listing is live, as readers'
// liveMediaRefs: `listingRoots` root seq -> the edit seqs counted for it,
// and a tombstone of the root uncounts them all (countTombstone).
//
// A post-thumbs at seq shows the previews of the post it names (r.seq,
// always seq - 1): counted only while that post is live, so a post already
// tombstoned (`counts.deleted`, the scan's tombstones read ahead) never
// counts them. Its ranges are remembered in `thumbsOf` either way, for
// countTombstone: a tombstone of the post deletes them too, listed or not
// (lib/deletion.js, a writer from before the record lists only the
// full-size ranges). The binding to seq - 1 is positional here: the target
// block is not at hand (it may be cleared, the old-writer case), so whatever
// sits there is bound, and readers check that it is a post (feed.js
// postThumbsOf) before they show a preview. A companion to a non-post only
// costs its own writer thumbnails that no reader shows.
//
// A post the association hid (`hiddenSeqs`, #225), the post-thumbs naming
// it and every post-cover naming it count as hidden instead (countHidden),
// whichever arrived first. `coversOf` remembers every cover per post, for a
// hide that comes after the scan passed it (hideCounted).
function countShown (counts, declared, seq, r) {
  if (counts.listingRoots === undefined) counts.listingRoots = new Map()
  if (r !== null && r.type === 'post-thumbs') {
    if (counts.thumbsOf === undefined) counts.thumbsOf = new Map()
    counts.thumbsOf.set(r.seq, shownMedia(r))
  }
  if (r !== null && r.type === 'post-cover') {
    if (counts.coversOf === undefined) counts.coversOf = new Map()
    let covers = counts.coversOf.get(r.seq)
    if (covers === undefined) counts.coversOf.set(r.seq, (covers = new Map()))
    covers.set(seq, shownMedia(r))
  }
  if (hidesMedia(counts, seq, r)) {
    const refs = shownMedia(r)
    for (const { core } of refs) {
      if (!declared.has(core)) counts.mediaIrregular = true
    }
    countHidden(counts, seq, refs)
    return
  }
  if (r !== null && r.type === 'post-thumbs') {
    if (counts.deleted !== undefined && counts.deleted.has(r.seq)) return
  }
  if (r !== null && r.type === 'listing') counts.listingRoots.set(seq, new Set())
  if (r !== null && r.type === 'listing-edit') {
    const edits = counts.listingRoots.get(r.seq)
    if (edits === undefined) return
    edits.add(seq)
  }
  const refs = shownMedia(r)
  const counted = []
  for (const { core, start, blocks } of refs) {
    if (!declared.has(core)) {
      counts.mediaIrregular = true
      continue
    }
    // Remembered for a core evicted from tracking too: coreRefs must still
    // see it shown (it stays wanted), and its tombstone must take it back.
    refBump(counts, core, 1)
    mediaBump(counts.media.get(core), start, blocks, 'live', 1)
    counted.push({ core, start, blocks })
  }
  if (counted.length > 0) counts.mediaRefs.set(seq, counted)
}

// How many counted descriptors of live records show each declared core
// (`coreRefs`, core -> count), whether or not it is tracked: what decides
// which older cores a diary keeps (keptMediaCores). Moves with every
// mediaRefs entry added or removed, so it stays exact without the counters.
function refBump (counts, core, delta) {
  if (counts.coreRefs === undefined) counts.coreRefs = new Map()
  const n = (counts.coreRefs.get(core) || 0) + delta
  if (n > 0) counts.coreRefs.set(core, n)
  else counts.coreRefs.delete(core)
}

// Adds the ranges `media` of one tombstone (undefined: none) to the
// per-core block sets in `sets`, for the cores it holds only.
function addTombRanges (sets, media) {
  if (media === undefined) return
  for (const { core, start, blocks } of media) {
    const set = sets.get(core)
    if (set === undefined) continue
    for (let b = start; b < Math.min(start + blocks, MAX_MEDIA_BLOCKS); b++) set.add(b)
  }
}

// Whether tombstone `record` makes the diary irregular for media: it
// deletes a tombstone (the counters undo one level only, while readers fold
// every level) or lists a range in a core not declared below it (never
// counted). Honest writers do neither. `tombstones` needs only the seqs
// below the record: a target is always lower than its tombstone.
function tombstoneIrregular (declared, tombstones, record) {
  if (tombstones.has(record.seq)) return true
  if (!Array.isArray(record.media)) return false
  return record.media.some(({ core }) => !declared.has(core))
}

// Whether a delete of this target block has no effect (_applyDelete returns
// early, _recountMedia skips it): a follow, a media-core, a page-* record or a
// group history record, the last two only when valid at their seq.
function deleteIgnored (block, seq) {
  if (block.type === 'follow' || block.type === 'media-core') return true
  if (isPageType(block.type) || GROUP_HISTORY_TYPES.has(block.type)) return validRecordCopy(block, seq) !== null
  return false
}

// The media side of tombstone `record` at seq whose target block decoded
// to `block` (null when unreadable): the target's shown media stop
// counting, a deleted tombstone's ranges are re-read from its own block and
// uncounted (a failed read keeps them counted, which refuses more, never
// less), and this tombstone's ranges count (guarded: a scan that retries
// a tombstone must not count it twice).
function countTombstone (counts, seq, record, block) {
  const target = record.seq
  const edits = counts.listingRoots?.get(target)
  counts.listingRoots?.delete(target)
  const thumbs = counts.thumbsOf?.get(target)
  for (const shown of [target, ...(edits || []), ...(thumbs === undefined ? [] : [target + 1])]) {
    const refs = counts.mediaRefs.get(shown)
    if (refs === undefined) continue
    counts.mediaRefs.delete(shown)
    for (const r of refs) {
      refBump(counts, r.core, -1)
      mediaBump(counts.media.get(r.core), r.start, r.blocks, 'live', -1)
    }
  }
  if (counts.mediaTombs.has(target) && block !== null && block.type === 'delete') {
    const prev = validRecordCopy(block, target)
    if (prev !== null) {
      counts.mediaTombs.delete(target)
      countRanges(counts, target, prev.media, -1)
    }
  }
  // The deleted tombstone's thumbnail ranges are given back the same way.
  const prevThumbs = counts.thumbTombs?.get(target)
  if (prevThumbs !== undefined && block !== null && block.type === 'delete') {
    counts.thumbTombs.delete(target)
    countRanges(counts, target, prevThumbs, -1)
  }
  if (!counts.mediaTombs.has(seq) && countRanges(counts, seq, record.media, 1)) counts.mediaTombs.add(seq)
  // The thumbnails of the deleted post are deleted with it: an old writer's
  // tombstone lists only the full-size ranges. Guarded like mediaTombs.
  if (thumbs !== undefined && thumbs.length > 0) {
    if (counts.thumbTombs === undefined) counts.thumbTombs = new Map()
    if (!counts.thumbTombs.has(seq) && countRanges(counts, seq, thumbs, 1)) counts.thumbTombs.set(seq, thumbs)
  }
}

// Per-block counters of one tracked media core (mediaState): `live` how
// many surviving posts/profiles show a block, `del` how many effective
// tombstones list it, `dead` how many blocks have del > 0 and no live
// count, `ver` bumped on every change (mediaRead caches by it). Costs
// O(blocks), and a record's range is at most MAX_MEDIA_ITEM_BLOCKS.
function mediaBump (state, start, blocks, field, delta) {
  if (state === undefined) return
  const end = Math.min(start + blocks, MAX_MEDIA_BLOCKS)
  for (let b = Math.max(start, 0); b < end; b++) {
    const wasDead = state.del.has(b) && !state.live.has(b)
    const counts = state[field]
    const n = (counts.get(b) || 0) + delta
    if (n > 0) counts.set(b, n)
    else counts.delete(b)
    const isDead = state.del.has(b) && !state.live.has(b)
    if (wasDead !== isDead) state.dead += isDead ? 1 : -1
  }
  state.ver++
}

// The deletion state of a diary describes its whole log only once the scan
// has read every block of the signed length: before that, after every
// restart, while a new diary syncs or while a block is missing below
// blocks already stored, a tombstone may still be unread. (The scan skips
// the holes a tombstone explains and stops at any other one, so an unknown
// gap keeps this false until it is filled.)
function scanCaughtUp (entry) {
  return entry.scanned >= entry.core.length
}

// Readers show the avatar of the newest surviving profile, so a delete of
// the newest one must hand the avatar rank back to the version below it:
// `avatars` keeps the last MAX_MEDIA_BOUND profile versions read and not
// deleted. Once every remembered version is deleted the rank is lost
// (avatarCore null, plain newest-first order) until a new profile is read.
function noteAvatar (entry, seq, record) {
  if (!Array.isArray(entry.avatars)) entry.avatars = []
  if (entry.avatars.some((a) => a.seq === seq)) return
  const core = record.avatar !== null && typeof record.avatar === 'object' && typeof record.avatar.core === 'string' ? record.avatar.core : null
  const at = entry.avatars.findIndex((a) => a.seq < seq)
  entry.avatars.splice(at === -1 ? entry.avatars.length : at, 0, { seq, core })
  if (entry.avatars.length > MAX_MEDIA_BOUND) entry.avatars.length = MAX_MEDIA_BOUND
  setAvatar(entry)
}

function forgetAvatar (entry, seq) {
  if (!Array.isArray(entry.avatars)) return
  const at = entry.avatars.findIndex((a) => a.seq === seq)
  if (at === -1) return
  entry.avatars.splice(at, 1)
  setAvatar(entry)
}

function setAvatar (entry) {
  const top = entry.avatars[0]
  entry.avatarSeq = top === undefined ? -1 : top.seq
  entry.avatarCore = top === undefined ? null : top.core
}

// Adds (delta 1) or takes back (delta -1) the media ranges of tombstone
// `seq`. Only cores declared before `seq` count, which is exactly the set
// counted when the upward scan applied it, so taking back is symmetric.
// Returns whether any range counted.
function countRanges (counts, seq, ranges, delta) {
  if (!Array.isArray(ranges)) return false
  let any = false
  for (const { core, start, blocks } of ranges) {
    const state = counts.media.get(core)
    if (state === undefined || state.since >= seq) continue
    mediaBump(state, start, blocks, 'del', delta)
    any = true
  }
  return any
}

// Whether record r at seq shows the media of a hidden post (#225): the post
// itself, its post-thumbs or a post-cover naming it.
function hidesMedia (counts, seq, r) {
  const hidden = counts.hiddenSeqs
  if (!(hidden instanceof Set) || hidden.size === 0 || r === null) return false
  if (r.type === 'post') return hidden.has(seq)
  if (r.type === 'post-thumbs' || r.type === 'post-cover') return hidden.has(r.seq)
  return false
}

// Record seq shows the media of a hidden post (#225): its ranges stop
// counting live (the count the scan gave it, if any) and count as deleted,
// like a tombstone's, so mediaRead refuses them and the media clear drops
// them, while a block a surviving record shows stays live. Counted once
// whatever the order of the hide and the scan (`hiddenMedia` record seq ->
// the ranges counted, guarded as mediaTombs), for the cores tracked from
// a declaration below seq (countRanges). A hide never ends within a serve:
// nothing takes these back, a recount (or the next serve) starts afresh.
function countHidden (counts, seq, ranges) {
  const refs = counts.mediaRefs.get(seq)
  if (refs !== undefined) {
    counts.mediaRefs.delete(seq)
    for (const r of refs) {
      refBump(counts, r.core, -1)
      mediaBump(counts.media.get(r.core), r.start, r.blocks, 'live', -1)
    }
  }
  const list = Array.isArray(ranges) ? ranges : refs
  if (counts.hiddenMedia === undefined) counts.hiddenMedia = new Map()
  if (!counts.hiddenMedia.has(seq) && countRanges(counts, seq, list, 1)) counts.hiddenMedia.set(seq, list)
}

// Post seq was just hidden: what the scan already counted below `end` (its
// cursor) of the post (`ranges`, its media; undefined when unknown), of
// its post-thumbs at seq + 1 and of its covers counts as hidden now. The
// records at or above `end` are counted hidden when the scan reaches them.
function hideCounted (counts, seq, end, ranges) {
  if (seq < end) countHidden(counts, seq, ranges)
  const thumbs = counts.thumbsOf === undefined ? undefined : counts.thumbsOf.get(seq)
  if (thumbs !== undefined && seq + 1 < end) countHidden(counts, seq + 1, thumbs)
  const covers = counts.coversOf === undefined ? undefined : counts.coversOf.get(seq)
  if (covers === undefined) return
  for (const [cover, refs] of covers) {
    if (cover < end) countHidden(counts, cover, refs)
  }
}

// The media each hidden post showed (#225), kept in the diary core's user
// data: once the post's block is cleared, only these ranges say what it
// showed, so a restart still counts them hidden. A version byte, then per
// post, by increasing seq: the seq (uint32 LE), the range count (uint8, 1
// to MAX_MEDIA_PER_POST) and each range as its core key (32 bytes), start
// and blocks (uint32 LE). At most MAX_HIDDEN_POSTS posts (the list's own
// cap; about 200 KiB at worst), only those the adopted list names at the
// write. Anything else decodes as nothing kept. The companion and the
// covers are not kept: their blocks are never cleared by a hide, so the
// scan reads them again.
const HIDDEN_MEDIA_KEY = 'varanda/hidden-media'
const HIDDEN_MEDIA_VERSION = 1
const HIDDEN_RANGE_BYTES = 40
// Per diary core key, one read-merge-write at a time: two hides in one
// process never drop each other's posts.
const hiddenMediaChains = new Map()

function validHiddenRange (r) {
  return r !== null && typeof r === 'object' && typeof r.core === 'string' && HEX64.test(r.core) &&
    Number.isSafeInteger(r.start) && r.start >= 1 && r.start < MAX_MEDIA_BLOCKS &&
    Number.isSafeInteger(r.blocks) && r.blocks >= 1 && r.blocks <= MAX_MEDIA_ITEM_BLOCKS
}

// posts: [seq, ranges] by increasing seq.
function encodeHiddenMedia (posts) {
  const list = []
  let size = 1
  for (const [seq, ranges] of posts) {
    if (list.length >= MAX_HIDDEN_POSTS) break
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > 0xffffffff || !Array.isArray(ranges)) continue
    const valid = ranges.filter(validHiddenRange).slice(0, MAX_MEDIA_PER_POST)
    if (valid.length === 0) continue
    list.push([seq, valid])
    size += 5 + valid.length * HIDDEN_RANGE_BYTES
  }
  const buf = b4a.alloc(size)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  buf[0] = HIDDEN_MEDIA_VERSION
  let at = 1
  for (const [seq, ranges] of list) {
    view.setUint32(at, seq, true)
    buf[at + 4] = ranges.length
    at += 5
    for (const r of ranges) {
      buf.set(b4a.from(r.core, 'hex'), at)
      view.setUint32(at + 32, r.start, true)
      view.setUint32(at + 36, r.blocks, true)
      at += HIDDEN_RANGE_BYTES
    }
  }
  return buf
}

// Strict: one malformed byte and nothing is kept (the hidden posts' media
// are then unknown, as for a post this replica never held).
function decodeHiddenMedia (buf) {
  const out = new Map()
  if (!(buf instanceof Uint8Array) || buf.byteLength < 1 || buf[0] !== HIDDEN_MEDIA_VERSION) return out
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const posts = new Map()
  let at = 1
  let last = 0
  while (at < buf.byteLength) {
    if (posts.size >= MAX_HIDDEN_POSTS || at + 5 > buf.byteLength) return out
    const seq = view.getUint32(at, true)
    const n = buf[at + 4]
    at += 5
    if (seq <= last || n < 1 || n > MAX_MEDIA_PER_POST || at + n * HIDDEN_RANGE_BYTES > buf.byteLength) return out
    const ranges = []
    for (let i = 0; i < n; i++, at += HIDDEN_RANGE_BYTES) {
      const r = { core: b4a.toString(buf.subarray(at, at + 32), 'hex'), start: view.getUint32(at + 32, true), blocks: view.getUint32(at + 36, true) }
      if (!validHiddenRange(r)) return out
      ranges.push(r)
    }
    posts.set(seq, ranges)
    last = seq
  }
  return posts
}

// Never throws.
async function loadHiddenMedia (core) {
  try {
    if (core === null || typeof core !== 'object' || typeof core.getUserData !== 'function') return new Map()
    return decodeHiddenMedia(await core.getUserData(HIDDEN_MEDIA_KEY))
  } catch {
    return new Map()
  }
}

// Keeps `add` (seq -> ranges) for the seqs listed() still names (the
// adopted list, read at the write) and drops every kept seq it no longer
// names (an unhide). Never throws.
function keepHiddenMedia (core, listed, add) {
  if (core === null || typeof core !== 'object' || typeof core.setUserData !== 'function') return Promise.resolve()
  let id = core
  try {
    if (core.key) id = b4a.toString(core.key, 'hex')
  } catch {}
  const prev = hiddenMediaChains.get(id) || Promise.resolve()
  const next = prev.then(async () => {
    const kept = await loadHiddenMedia(core)
    const names = listed()
    const out = new Map()
    for (const [seq, ranges] of [...kept, ...add]) {
      if (names instanceof Set && names.has(seq)) out.set(seq, ranges)
    }
    if (kept.size === 0 && out.size === 0) return
    await core.setUserData(HIDDEN_MEDIA_KEY, encodeHiddenMedia([...out].sort((a, b) => a[0] - b[0])))
  }).catch(noop)
  hiddenMediaChains.set(id, next)
  next.then(() => {
    if (hiddenMediaChains.get(id) === next) hiddenMediaChains.delete(id)
  })
  return next
}

// Per core of `cores`, the blocks `refs` cover as sorted disjoint
// [start, end) intervals (as lib/deletion.js coverage): a survivor check
// then costs O(log R) per block whatever the number R of live records.
function mediaCoverage (refs, cores) {
  const byCore = new Map()
  for (const { core, start, blocks } of refs) {
    if (!cores.has(core)) continue
    let list = byCore.get(core)
    if (list === undefined) byCore.set(core, (list = []))
    list.push([start, start + blocks])
  }
  for (const [core, list] of byCore) {
    list.sort((a, b) => a[0] - b[0])
    const merged = []
    for (const [start, end] of list) {
      const last = merged[merged.length - 1]
      if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end)
      else merged.push([start, end])
    }
    byCore.set(core, merged)
  }
  return byCore
}

function coversBlock (list, b) {
  if (list === undefined) return false
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (list[mid][0] <= b) lo = mid + 1
    else hi = mid
  }
  return lo > 0 && list[lo - 1][1] > b
}

function isPlainObject (x) {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return false
  const proto = Object.getPrototypeOf(x)
  return proto === Object.prototype || proto === null
}

function key8 (hex) {
  return String(hex).slice(0, 8)
}

// Block-0 verdict on a raw block (identical to lib/sync.js): null when block 0
// is a valid member certificate for keyHex under the trusted association.
// opts = { revokedIssuers } of the current blocklist snapshot: a v2
// certificate from a revoked issuer answers 'revoked-issuer' (cert.js
// verifyIssued). `out`, when given, receives the block-0 certificate
// (out.cert) the verdict judged: a revoked-issuer verdict must be recorded
// against that certificate's issuer, never an announced one, so a diary
// holding certificates from two issuers cannot keep its roots served once
// the one in its log is revoked.
function gateVerdict (raw, keyHex, associationHex, opts, out = null) {
  try {
    const block0 = decodeBlock(raw)
    const g = genesisReason(block0)
    if (g !== null) return g
    if (out !== null) out.cert = block0.cert
    const r = certForKey(block0.cert, keyHex, associationHex, opts)
    return r.ok ? null : r.reason
  } catch {
    return 'not-in-log'
  }
}

// LOCAL gate: block 0 already in the main store. Any error is 'not-in-log',
// so a failure can never skip the purge.
async function localVerdict (core, keyHex, associationHex, opts, out = null) {
  try {
    const raw = await core.get(0, { wait: false, raw: true })
    return gateVerdict(raw, keyHex, associationHex, opts, out)
  } catch {
    return 'not-in-log'
  }
}

function givenAssociation (associationKey) {
  if (associationKey === null || associationKey === undefined) return null
  const given = normalizeHex(associationKey)
  if (given === null || given.length !== 64) throw new UsageError('chave da associação inválida')
  return given
}

function configuredAssociation (config, given) {
  if (!isPlainObject(config) || config.role !== 'seeder') throw new Error('diretório não é de um semeador')
  if (typeof config.association !== 'string' || !HEX64.test(config.association)) {
    throw new Error('diretório não é de um semeador')
  }
  if (given !== null && given !== config.association) throw new Error('associação diferente da configurada')
  return config.association
}

// admitted.json as the operator commands read it: the listed entries (any
// key; the caller filters hex64), never throwing on a malformed shape.
function readAdmitted (dataDir) {
  return readAdmittedFile(dataDir).admitted
}

// A persisted media binding { diary, seq } as written by _persist, or null
// for any other shape: a listed core with no usable binding is still a
// stored core to purge at start (reason 'unbound'), never one to serve.
function mediaBinding (value) {
  if (!isPlainObject(value)) return null
  const { diary, seq } = value
  if (typeof diary !== 'string' || !HEX64.test(diary)) return null
  if (!Number.isSafeInteger(seq) || seq < 1) return null
  return { diary, seq }
}

// A persisted group binding { diary, group, seq }, or null (purged at start
// as 'unbound', like an unusable media binding). A root's binding also
// carries `by`, the diary whose join admitted it and whose group budget it
// uses; a file written before `by` existed reads without it (charged to
// nobody, never to the header's diary). `bound: true` records that the
// header's diary bound the root with its own join (_rootBound) while it was
// served: only then does blocking or revoking that diary purge the root.
// `issuer` is the issuer of that diary's verified block-0 certificate, kept
// with `bound` so a later revocation of it still purges the root after the
// creator left for another reason (quota, its own drop). `first` is the seq
// of that diary's first on:true join of the root, which ranks the root's
// goneRoots entry among its creator's (_noteGoneRoot).
function groupBinding (value) {
  if (!isPlainObject(value)) return null
  const { diary, group, seq, by, bound, issuer, first, cut, clearedFrom, clearedTo, unsureFrom, unsureTo } = value
  if (typeof diary !== 'string' || !HEX64.test(diary)) return null
  if (typeof group !== 'string' || !HEX64.test(group)) return null
  if (!Number.isSafeInteger(seq) || seq < 1) return null
  const out = { diary, group, seq }
  if (typeof by === 'string' && HEX64.test(by)) out.by = by
  if (bound === true) out.bound = true
  if (out.bound === true && typeof issuer === 'string' && HEX64.test(issuer)) out.issuer = issuer
  if (out.bound === true && Number.isSafeInteger(first) && first >= 0) out.first = first
  // A writer its diary cut is kept below `cut` and, in [clearedFrom,
  // clearedTo), only its leaves and key blocks (_cutGroupCore); cut 0 is a
  // stub. A range that does not fit the cut reads as nothing cleared yet.
  // [unsureFrom, unsureTo) inside it was read from sparse peers only and is
  // read again; one that does not fit reads as read whole.
  if (Number.isSafeInteger(cut) && cut >= 0) {
    const below = keptBelow(cut)
    const fits = Number.isSafeInteger(clearedFrom) && Number.isSafeInteger(clearedTo) && below <= clearedFrom && clearedFrom <= clearedTo
    out.cut = cut
    out.clearedFrom = fits ? clearedFrom : below
    out.clearedTo = fits ? clearedTo : below
    if (fits && Number.isSafeInteger(unsureFrom) && Number.isSafeInteger(unsureTo) && clearedFrom <= unsureFrom && unsureFrom < unsureTo && unsureTo <= clearedTo) {
      out.unsureFrom = unsureFrom
      out.unsureTo = unsureTo
    }
  }
  return out
}

// Sets k -> v in a denial map. At `soft` entries those whose denial is no
// longer in force (`lifted(k, v)`) go; one still in force never goes, or a
// purged root could return (a root's holder can re-sign its block 0 naming
// another diary, so only the entry keeps it out). false when the map holds
// `hard` entries and nothing was set. goneRoots passes its hard bound as
// `soft` too: it stays above ROOT_CREATORS_MAX for good, and a lifted entry
// still carries the `bound` of a root a member's join admits again. Never
// filled from an announce: revokedCreators holds moderation outcomes, and
// goneRoots the drops of bound roots (_noteGoneRoot, _noteDroppedRoot).
function bounded (map, k, v, lifted, hard = ROOT_DENIALS_HARD, soft = ROOT_CREATORS_MAX) {
  map.delete(k)
  if (map.size >= soft) {
    for (const [ek, ev] of [...map]) if (lifted(ek, ev)) map.delete(ek)
  }
  if (map.size >= hard) return false
  map.set(k, v)
  return true
}

// goneRoots as read from admitted.json: root -> { creator, issuer } (issuer
// null for a block). A plain creator string (the format before issuers were
// kept) reads as { creator, issuer: null }.
function goneRootMap (value) {
  const out = new Map()
  if (!isPlainObject(value)) return out
  for (const [k, v] of Object.entries(value)) {
    if (out.size >= GONE_ROOTS_HARD) break
    if (!HEX64.test(k)) continue
    if (typeof v === 'string' && HEX64.test(v)) out.set(k, { creator: v, issuer: null })
    else if (isPlainObject(v) && typeof v.creator === 'string' && HEX64.test(v.creator)) {
      const issuer = typeof v.issuer === 'string' && HEX64.test(v.issuer) ? v.issuer : null
      const e = { creator: v.creator, issuer }
      if (Number.isSafeInteger(v.first) && v.first >= 0) e.first = v.first
      out.set(k, e)
    }
  }
  return out
}

// Whether goneRoots entry (ka, first fa) ranks before (kb, fb) among one
// creator's: the lower first on:true join, an unknown one last, then the key.
function goneRootBefore (ka, fa, kb, fb) {
  const a = Number.isSafeInteger(fa) ? fa : Infinity
  const b = Number.isSafeInteger(fb) ? fb : Infinity
  return a !== b ? a < b : ka < kb
}

// A bounded map of hex keys to hex values read from admitted.json (at most
// ROOT_CREATORS_MAX entries, the rest ignored).
function hexMap (value) {
  const out = new Map()
  if (!isPlainObject(value)) return out
  for (const [k, v] of Object.entries(value)) {
    if (out.size >= ROOT_DENIALS_HARD) break
    if (HEX64.test(k) && typeof v === 'string' && HEX64.test(v)) out.set(k, v)
  }
  return out
}

// The header fields /index/group answers for a root this seeder verified
// (_groupHeaders), kept after the root itself is purged or refused. A
// private root keeps no name.
function headerRecord (header) {
  const name = header.visibility === 'public' && typeof header.name === 'string' ? header.name : null
  return { kind: header.kind, visibility: header.visibility, join: header.join, name, community: header.community, member: header.member }
}

// groupHeaders as read from admitted.json: only well-formed records, at most
// ROOT_DENIALS_HARD (start prunes those of groups with no core left).
function headerRecordMap (value) {
  const out = new Map()
  if (!isPlainObject(value)) return out
  for (const [k, v] of Object.entries(value)) {
    if (out.size >= ROOT_DENIALS_HARD) break
    if (!HEX64.test(k) || !isPlainObject(v)) continue
    if ((v.kind !== 'group' && v.kind !== 'community') || (v.join !== 'open' && v.join !== 'approval')) continue
    if (v.visibility !== 'public' && v.visibility !== 'private') continue
    if (v.name !== null && (v.visibility !== 'public' || typeof v.name !== 'string' || v.name.length > 1024)) continue
    // A group record names both its parent fields (a community group) or
    // neither (a standalone group, isStandaloneHeader). One without its
    // parent fields was kept for a version 1 root, which the startup re-gate
    // purges, and a mix of null and hex64 is no valid header.
    if (v.kind === 'group' ? !(HEX64.test(v.community) && HEX64.test(v.member)) && !(v.community === null && v.member === null) : (v.community !== null || v.member !== null)) continue
    out.set(k, { kind: v.kind, visibility: v.visibility, join: v.join, name: v.name, community: v.community, member: v.member })
  }
  return out
}

// The issuer a v2 certificate names (lower-case hex), or null.
function issuerOf (cert) {
  const issuer = isPlainObject(cert) && typeof cert.issuer === 'string' ? cert.issuer.toLowerCase() : null
  return issuer !== null && HEX64.test(issuer) ? issuer : null
}

// The maps of admitted.json: `admitted` (diaries), `media` (media cores,
// values normalized through mediaBinding; absent before this version),
// `groups` (group cores through groupBinding; absent reads as {}),
// `revokedCreators` (diary -> the issuer of the certificate it was dropped
// or refused for) and `goneRoots` (root -> { creator, issuer } of the
// block or revocation that purged it, judged on its own against the current
// list); the last two absent read as empty. `denialsLost: true` says a
// denial once found no room in either map (_denialNotKept).
function readAdmittedFile (dataDir) {
  const data = readJson(path.join(dataDir, ADMITTED_FILE), { v: 1, admitted: {} })
  const admitted = isPlainObject(data) && isPlainObject(data.admitted) ? data.admitted : {}
  const media = {}
  if (isPlainObject(data) && isPlainObject(data.media)) {
    for (const [key, value] of Object.entries(data.media)) media[key] = mediaBinding(value)
  }
  const groups = {}
  if (isPlainObject(data) && isPlainObject(data.groups)) {
    for (const [key, value] of Object.entries(data.groups)) groups[key] = groupBinding(value)
  }
  const revokedCreators = hexMap(isPlainObject(data) ? data.revokedCreators : null)
  const goneRoots = goneRootMap(isPlainObject(data) ? data.goneRoots : null)
  const groupHeaders = headerRecordMap(isPlainObject(data) ? data.groupHeaders : null)
  const headerStubs = headerStubRows(isPlainObject(data) ? data.headerStubs : null)
  const denialsLost = isPlainObject(data) && data.denialsLost === true
  return { admitted, media, groups, revokedCreators, goneRoots, groupHeaders, headerStubs, denialsLost }
}

// headerStubs as read from admitted.json: well-formed rows only, one per
// (group, key), the first one kept. Bounded by ROOT_DENIALS_HARD, not by
// maxHeaderStubs: a row past the option still names a core in store/, which
// start() purges before it un-lists the row.
function headerStubRows (value) {
  const out = []
  if (!Array.isArray(value)) return out
  const seen = new Set()
  for (const v of value) {
    if (out.length >= ROOT_DENIALS_HARD) break
    if (!isPlainObject(v)) continue
    const { key, group, diary, seq } = v
    if (typeof key !== 'string' || !HEX64.test(key) || typeof group !== 'string' || !HEX64.test(group)) continue
    if (typeof diary !== 'string' || !HEX64.test(diary) || !Number.isSafeInteger(seq) || seq < 1 || key === group) continue
    if (seen.has(group + ':' + key)) continue
    seen.add(group + ':' + key)
    out.push({ key, group, diary, seq })
  }
  return out
}

// The file as _persist and Seeder.drop write it: `groups`, `revokedCreators`
// and `goneRoots` only when non-empty and `denialsLost` only when true, so a
// seeder without groups keeps its old shape (older builds ignore the key).
function admittedFile (admitted, media, groups, { revokedCreators = new Map(), goneRoots = new Map(), groupHeaders = new Map(), headerStubs = [], denialsLost = false } = {}) {
  const file = { v: 1, admitted, media }
  if (Object.keys(groups).length > 0) file.groups = groups
  if (revokedCreators.size > 0) file.revokedCreators = Object.fromEntries(revokedCreators)
  if (goneRoots.size > 0) {
    file.goneRoots = {}
    for (const [k, { creator, issuer, first }] of goneRoots) {
      const e = issuer === null ? { creator } : { creator, issuer }
      if (Number.isSafeInteger(first)) e.first = first
      file.goneRoots[k] = e
    }
  }
  if (groupHeaders.size > 0) file.groupHeaders = Object.fromEntries(groupHeaders)
  if (headerStubs.length > 0) file.headerStubs = headerStubs.map(({ key, group, diary, seq }) => ({ key, group, diary, seq }))
  if (denialsLost === true) file.denialsLost = true
  return file
}

// Block-0 verdict of a media core (lib/media.js): null when the raw block is
// a valid media header naming diaryHex, else 'header-invalid' (not a header,
// or oversized: decodeBlock refuses it) or 'wrong-diary'.
function mediaVerdict (raw, diaryHex) {
  try {
    const header = decodeBlock(raw)
    if (header === null || validateMediaHeader(header) !== null) return 'header-invalid'
    return header.diary === diaryHex ? null : 'wrong-diary'
  } catch {
    return 'header-invalid'
  }
}

// LOCAL media gate (block 0 already in the main store); any error is
// 'header-invalid', so a failure can never skip the purge.
async function localMediaVerdict (core, diaryHex) {
  try {
    const raw = await core.get(0, { wait: false, raw: true })
    return mediaVerdict(raw, diaryHex)
  } catch {
    return 'header-invalid'
  }
}

// Block-0 verdict of a group core K for group G: a root (K === G) must be a
// valid group header, a writer a valid group-writer header naming G
// ('wrong-group') and the diary ('wrong-diary'). `diary` null accepts any
// root creator (a fresh root admission learns it from the header).
// `visibility` is the root's verified visibility when known (else null): a
// writer's `box` must match it, hex64 in a private group and null in a
// public one, else 'header-invalid' as in the fold and member sync. A
// version 1 header (the validators' 'legacy') is 'header-invalid' too: no
// wire reason of its own, and the startup re-gate purges it. `released`: the
// writer is kept as a stub, cut at 0 (groupWalkCut: released by its diary,
// or cut at 0 while still counted once the releases are spent), so a
// boxless writer of a private group (one its diary replaced) stays as a
// stub, which readers fetch and reject by its header instead of waiting
// for it (#350).
function groupVerdict (raw, key, group, diary, visibility = null, released = false) {
  try {
    const header = decodeBlock(raw)
    if (header === null) return 'header-invalid'
    if (key === group) {
      if (validateGroupHeader(header) !== null) return 'header-invalid'
      return diary === null || header.diary === diary ? null : 'wrong-diary'
    }
    if (validateWriterHeader(header) !== null) return 'header-invalid'
    if (header.group !== group) return 'wrong-group'
    if (header.diary !== diary) return 'wrong-diary'
    if (visibility === 'private' && header.box === null && !released) return 'header-invalid'
    if (visibility === 'public' && header.box !== null) return 'header-invalid'
    return null
  } catch {
    return 'header-invalid'
  }
}

// Whether D's join of writer K for G is kept as a header stub (#350): a
// block 0 that can never count for (G, D), so members still need it to stop
// waiting for K. Its kind (the groupVerdict reason), or null for a block
// refused as before: a root, a missing or oversized block, a member
// certificate or a media header (a diary or media core is never a group
// stub), and a writer header that only fails its box (judged without the
// visibility, so a box mismatch reads as null here).
function stubVerdict (raw, key, group, diary) {
  if (key === group || raw === null || raw === undefined || raw.byteLength > MAX_BLOCK_BYTES) return null
  const block = decodeBlock(raw)
  if (block !== null && (block.type === 'member-cert' || block.type === 'media-header')) return null
  return groupVerdict(raw, key, group, diary)
}

// The diary a valid root header of group K names, or null when block 0 is
// no such header.
function rootCreatorOf (raw, key) {
  if (raw === null || raw === undefined || groupVerdict(raw, key, key, null) !== null) return null
  return decodeBlock(raw).diary
}

// LOCAL group gate (block 0 in the main store): the verdict and the raw
// block; any error is 'header-invalid'.
async function localGroupVerdict (core, key, binding, visibility = null) {
  try {
    const raw = await core.get(0, { wait: false, raw: true })
    return { reason: groupVerdict(raw, key, binding.group, binding.diary, visibility, key !== binding.group && binding.cut === 0), raw }
  } catch {
    return { reason: 'header-invalid', raw: null }
  }
}

// All hints share 64 MiB of estimated retained memory, including each copy
// of C's history and marks. Charging entries and references as well as the
// block base keeps cut-heavy histories inside the same byte budget.
const MAX_GROUP_NOTICE_BYTES = 64 * 1024 * 1024

// Writer cores one diary may hold at a seeder in one group, left ones
// included (leaving never frees a slot): its live and frozen slots, and a
// stub of each released writer (#350).
const MAX_GROUP_HELD_PER_DIARY = MAX_GROUP_WRITERS_PER_DIARY + MAX_FROZEN_WRITERS_PER_DIARY + MAX_WRITER_RELEASES_PER_DIARY
// And across all its groups: its share of the group cores, each released
// writer's stub included. It stays at the live and frozen slots of
// every group (owner decision).
const MAX_GROUP_CORES_PER_DIARY = MAX_GROUPS_PER_DIARY * (MAX_GROUP_WRITERS_PER_DIARY + MAX_FROZEN_WRITERS_PER_DIARY)
// A groups channel page holds at most this many items (lib/group-index.js).
const GROUP_PAGE_MAX = 64
// Header stub rows one diary may hold, over all its groups (#350): one per
// live writer slot.
const MAX_HEADER_STUBS_PER_DIARY = MAX_GROUP_WRITERS_PER_DIARY
// Rows in all (maxHeaderStubs default): the most a member records
// (MAX_HEADER_STUBS in lib/sync.js), so a seeder never lists more.
const MAX_HEADER_STUBS = 256
// Waits before a group core that timed out or found no peer is tried again
// for the same diary, so scans and connections do not restart fetches.
const GROUP_BACKOFF_MS = [2000, 10000, 30000, 60000, 300000, 900000]
// Group admissions (quarantine fetches) in flight at once, in all and per
// diary.
const GROUP_INFLIGHT_MAX = 32
const GROUP_INFLIGHT_PER_DIARY = 2
// How long, in total within GROUP_STALL_WINDOW_MS, a diary's join scan may
// sit caught up with its local blocks behind its signed length before it
// stops holding other diaries' group answers incomplete (_groupScanCounts).
const GROUP_SCAN_STALL_MS = 10000
const GROUP_STALL_WINDOW_MS = 10 * 60 * 1000
// Bound on _revokedCreators and _goneRoots (persisted in admitted.json):
// past ROOT_CREATORS_MAX denials still in force no group root is admitted
// (_rootsClosed), and a live denial is never evicted to make room; each
// map still holds at most ROOT_DENIALS_HARD entries. goneRoots counts the
// distinct creators of its entries recorded with an issuer, and an entry
// recorded with no revoked issuer (_goneRootHeld) does not count, so
// goneRoots has its own, larger hard bound: blocks from account deletion are
// permanent and each blocked creator may have bound up to
// MAX_GROUPS_PER_DIARY roots. Measured on a laptop SSD, 65536 entries make
// admitted.json about 10 to 16 MiB, one rewrite about 70 to 85 ms and one
// load about 65 to 85 ms.
const ROOT_CREATORS_MAX = 4096
const ROOT_DENIALS_HARD = 2 * ROOT_CREATORS_MAX
const GONE_ROOTS_HARD = 16 * ROOT_CREATORS_MAX

// The joins a diary's group cores are kept for, from its newest join per
// writer (lib/group.js groupJoins) and its slot walk per group (lib/group.js
// slotWalk, stepped by the scan: `walks` is group -> walk state). Only the
// writers the walk counts live or frozen, and the root key G once the diary
// joined it (the root always counts), take one of its groups: one diary
// declaring hundreds of writers never takes more than
// MAX_GROUP_WRITERS_PER_DIARY live and MAX_FROZEN_WRITERS_PER_DIARY frozen
// slots of a group. The live joins of its first MAX_GROUPS_PER_DIARY groups
// by diary seq count (the choice of lib/group.js diaryGroupKeys). A counted
// writer whose newest join is off, and a writer the walk released (up to
// MAX_WRITER_RELEASES_PER_DIARY, whatever its join), are kept too, `left`,
// in those groups and in any group the diary has no live join in: the fold
// still counts their records (below the cut, and block 0, leaves and key
// blocks at any cut) and waits for them, but their join never picks a
// group, fetches a root or supports one (a root already held stays by the
// retention rule, _groupSupported). Such a writer is listed by its newest
// on:true join for the group (the walk counts a writer only after one):
// readers check the page item's seq against an on:true join naming it.
// writer -> { group, seq, left }.
function liveGroupJoins (decls, walks = new Map()) {
  const allowed = new Set()
  const released = new Set()
  for (const [group, s] of walks) {
    if (s.rootSlot) allowed.add(group + ':' + group)
    for (const [writer, st] of s.state) {
      if (st === 'live' || st === 'frozen') allowed.add(group + ':' + writer)
      else if (st === 'released') released.add(group + ':' + writer)
    }
  }
  const entries = [...decls].map(([writer, d]) => ({ seq: d.seq, record: { type: 'group-join', group: d.group, writer, on: d.on, at: d.at } }))
  const live = [...groupJoins(entries).values()].sort((a, b) => a.seq - b.seq)
  const groups = new Set()
  const joined = new Set()
  const out = new Map()
  for (const j of live) {
    if (!allowed.has(j.group + ':' + j.writer)) continue
    joined.add(j.group)
    if (!groups.has(j.group)) {
      if (groups.size >= MAX_GROUPS_PER_DIARY) continue
      groups.add(j.group)
    }
    out.set(j.writer, { group: j.group, seq: j.seq, left: false })
  }
  for (const [writer, d] of decls) {
    if (writer === d.group || out.has(writer)) continue
    const pair = d.group + ':' + writer
    if (!released.has(pair) && (d.on || !allowed.has(pair))) continue
    if (joined.has(d.group) && !groups.has(d.group)) continue
    const onSeq = walks.get(d.group).onSeq
    const seq = onSeq === undefined ? undefined : onSeq.get(writer)
    if (seq === undefined) continue
    out.set(writer, { group: d.group, seq, left: true })
  }
  return out
}

// Steps one group-join or group-cut of a diary into its walk for that group
// (`walks`, group -> walk state), each seq once: the scan reads a diary in
// seq order and never steps back. The state also keeps `onSeq`, writer ->
// the seq of its newest on:true join for the group, for the writers the
// walk counts or released only (so no more than the walk's caps per group),
// and `cutAt`, writer -> the earliest `at` (ms) of the diary's marks naming
// it, as the fold bounds a sibling's charter (_charterCutAt), and `left`,
// whether a writer it counted ever turned its join off: kept through a later
// rejoin, as a leave withdraws the creator's other writers' charter whole.
function groupWalkStep (walks, group, e) {
  let s = walks.get(group)
  if (s === undefined) {
    s = slotWalkState()
    s.onSeq = new Map()
    s.cutAt = new Map()
    walks.set(group, s)
  }
  if (e.seq <= s.last) return
  if (e.kind === 'join' && e.on === false && (s.state.has(e.writer) || (e.writer === group && s.rootSlot))) s.left = true
  slotWalkStep(s, e, group)
  if (e.kind === 'cut') {
    const at = Date.parse(e.at)
    s.cutAt.set(e.writer, s.cutAt.has(e.writer) ? Math.min(s.cutAt.get(e.writer), at) : at)
  }
  if (e.kind === 'join' && e.on === true && s.state.has(e.writer)) s.onSeq.set(e.writer, e.seq)
}

// One valid group-join or group-cut record at diary seq `i` folded into the
// entry: a join into the newest join per writer and the root binding (each
// map keeps by seq), and both into the slot walk of its group.
function foldGroupRecord (entry, i, r) {
  if (r.type === 'group-join') {
    const prev = entry.groupDecls.get(r.writer)
    if (prev === undefined || i > prev.seq) entry.groupDecls.set(r.writer, { group: r.group, on: r.on, seq: i, at: r.at })
    const bound = r.writer === r.group ? entry.groupBound.get(r.writer) : undefined
    if (r.on && r.writer === r.group) {
      if (bound !== undefined) {
        if (i > bound.seq) bound.seq = i
        if (i < bound.first) bound.first = i
      } else entry.groupBound.set(r.writer, { group: r.group, seq: i, first: i })
    }
  }
  const e = r.type === 'group-join'
    ? { kind: 'join', writer: r.writer, on: r.on, seq: i }
    : { kind: 'cut', writer: r.writer, cut: r.cut, seq: i, at: r.at }
  let events = entry.groupEvents.get(r.group)
  if (events === undefined) {
    events = []
    entry.groupEvents.set(r.group, events)
  }
  const s = entry.groupWalks.get(r.group)
  if (s === undefined || i > s.last) {
    events.push(e)
    groupWalkStep(entry.groupWalks, r.group, e)
    return
  }
  // A record the scan passed as a hole (a deleted one fetched once, which
  // still counts): placed in seq order, and the walk of its group stepped
  // again from its first record, so the walk is the one a scan that held it
  // would have built.
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (events[mid].seq < i) lo = mid + 1
    else hi = mid
  }
  if (lo < events.length && events[lo].seq === i) return
  events.splice(lo, 0, e)
  const fresh = new Map()
  for (const x of events) groupWalkStep(fresh, r.group, x)
  entry.groupWalks.set(r.group, fresh.get(r.group))
}

// The roots a group notice hint was built bound for (createGroupHint's
// rootBound and community.rootBound), compared to rebuild it on a change.
function noticeBound (rootBound, community) {
  return (rootBound ? 'G' : '-') + (community === null ? '' : community.rootBound ? 'C' : '-')
}

// A lower cut keeps less (the quota) and a release keeps a boxless writer
// (groupVerdict): a join refused before is tried again, once per lower cut
// the walk gives its writer. A cut record lowers it, and so does a late
// join (a deleted hole the scan passed, fetched once): the walk is stepped
// again from its first record, and a cut it had ignored on a writer it did
// not count yet now applies. Only r.writer's cut is compared: a refused join
// was counted when it was gated, so its writer had room at its join. A
// record about another writer changes only the room left there (a late
// join takes some, a late release frees some): the refused writer keeps its
// slot or is over (never awaited), and its own marks apply whatever the
// frozen and release room, so its cut never drops.
function foldGroupWalk (entry, i, r) {
  const before = groupWalkCut(entry.groupWalks, r.group, r.writer)
  foldGroupRecord(entry, i, r)
  const after = groupWalkCut(entry.groupWalks, r.group, r.writer)
  if (after !== null && (before === null || after < before)) entry.groupRefused.delete(r.writer)
}

// The cut a diary's walk for G gives writer W: 0 once released (or cut at 0
// with no release left), its lowest cut while counted, null with none.
function groupWalkCut (walks, group, writer) {
  const s = walks.get(group)
  if (s === undefined || writer === group) return null
  const st = s.state.get(writer)
  if (st === 'released') return 0
  if ((st === 'live' || st === 'frozen') && s.cut.has(writer)) return s.cut.get(writer)
  return null
}

// The blocks of a writer cut at `cut` a seeder keeps in full: those below
// it, block 0 always.
function keptBelow (cut) {
  return Math.max(cut, 1)
}

// Whether a block past a writer's cut stays at the seeder: a group-leave or
// a group-key, which the fold keeps past a cut (lib/group.js bindCores) and
// readers read past a hole (store.js readHeldBlocks).
function keptPastCut (raw) {
  if (raw === null || raw === undefined) return false
  try {
    const block = decodeBlock(raw)
    return block !== null && (block.type === 'group-leave' || block.type === 'group-key')
  } catch {
    return false
  }
}

// Blocks past a cut read per step of _cutGroupCore: what a seeder stores
// beyond what it keeps stays within one chunk.
const CUT_CHUNK = 256
// A chunk past a cut whose fetch has not ended is checked against what its
// peers advertise (_groupPastRange): soon, then less often while a peer is
// connected; a peer joining checks it again at once.
const CUT_POLL_MIN_MS = 100
const CUT_POLL_MAX_MS = 2000
// A range past a cut that sparse peers only fed (binding unsureFrom,
// unsureTo) is read again (_cutGroupCore) at intervals growing from
// REREAD_MIN_MS to REREAD_MAX_MS, until a pass reads each chunk whole, and
// at once when a peer that joins advertises a block there this seeder
// lacks (_rereadIfOffered): checked every REREAD_PEER_MS from its join, so
// that it has synced and answered, up to REREAD_PEER_TRIES times.
const REREAD_PEER_MS = 1000
const REREAD_PEER_TRIES = 10
const REREAD_MIN_MS = 1000
const REREAD_MAX_MS = 5 * 60 * 1000

// Widens range { from, to } (null: none) to cover [from, to).
function widen (range, from, to) {
  if (range === null) return { from, to }
  return { from: Math.min(range.from, from), to: Math.max(range.to, to) }
}

// The held blocks of [from, to) a cut keeps, as [seq, bytes], and the runs
// [start, end) of the others, to clear.
async function cutRange (core, from, to) {
  const keep = []
  const clear = []
  let start = -1
  for (let i = from; i < to; i++) {
    let raw = null
    try {
      raw = await core.get(i, { wait: false, raw: true })
    } catch {}
    if (raw !== null && keptPastCut(raw)) {
      keep.push([i, raw.byteLength])
      if (start !== -1) clear.push([start, i])
      start = -1
    } else if (raw !== null && start === -1) {
      start = i
    }
  }
  if (start !== -1) clear.push([start, to])
  return { keep, clear }
}

// blocklist.json as stored, unwrapped ({ v: 1, snapshot }: store.js
// writeBlocklist), or null.
function readSnapshot (dataDir, options) {
  const data = readBlocklist(dataDir, options)
  return data === null ? null : data.snapshot
}

function storedCore (store, key) {
  return store.storage.hasCore(crypto.discoveryKey(b4a.from(key, 'hex')))
}

function loadSeederKey (dataDir) {
  try {
    return loadKeyPairFile(path.join(dataDir, KEY_FILE))
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('chave do semeador não encontrada (use seed key)')
    throw err
  }
}

function loadSeederCert (dataDir) {
  let cert
  try {
    cert = readJson(path.join(dataDir, CERT_FILE), null)
  } catch {
    throw new Error('certificado do semeador inválido (malformed)')
  }
  if (cert === null) throw new Error('certificado do semeador não encontrado (use seed cert add)')
  return cert
}

// Whether a log throttled to one per `ms` may go out again; a wall clock
// set back releases it at once.
function due (last, now, ms) {
  return last === null || now < last || now - last >= ms
}

const SEEDER_CERT_EXPIRED_MESSAGE = 'certificado do semeador vencido (renove com assoc certify-seeder --valid-days e seed cert add)'

// `atStart`: an expired certificate refuses the start with the renewal
// hint; `seed cert add` keeps the plain reason.
function checkSeederCert (cert, keyPair, associationHex, { atStart = false } = {}) {
  const r = seederCertForKey(cert, b4a.toString(keyPair.publicKey, 'hex'), associationHex)
  if (r.ok) return
  if (atStart && r.reason === 'expired') throw new Error(SEEDER_CERT_EXPIRED_MESSAGE)
  throw new Error('certificado do semeador inválido (' + r.reason + ')')
}

function dmOptions (dm) {
  if (dm === null || dm === undefined) return null
  if (typeof dm !== 'object' || dm.postage === null || typeof dm.postage !== 'object' || typeof dm.postage.get !== 'function') {
    throw new TypeError('dm.postage.get must be a function')
  }
  const { postage, stampsPerDay = DM_STAMPS_PER_DAY, onNotice = noop, visitMax = VISIT_POOL_MAX } = dm
  const { blobPostage = null, blobStampsPerDay = dmPostage.BLOB_STAMPS_PER_DAY, copyStampsPerWeek = dmPostage.COPY_STAMPS_PER_WEEK, blobBytes = BLOB_POOL_BYTES } = dm
  if (!Number.isSafeInteger(stampsPerDay) || stampsPerDay < 1) throw new TypeError('invalid dm.stampsPerDay')
  if (typeof onNotice !== 'function') throw new TypeError('dm.onNotice must be a function')
  if (!Number.isSafeInteger(visitMax) || visitMax < 1) throw new TypeError('invalid dm.visitMax')
  if (blobPostage !== null && (typeof blobPostage !== 'object' || typeof blobPostage.get !== 'function')) {
    throw new TypeError('dm.blobPostage.get must be a function')
  }
  if (blobPostage !== null && blobPostage === postage) throw new TypeError('dm.blobPostage must not be dm.postage')
  if (!Number.isSafeInteger(blobStampsPerDay) || blobStampsPerDay < 1) throw new TypeError('invalid dm.blobStampsPerDay')
  if (!Number.isSafeInteger(copyStampsPerWeek) || copyStampsPerWeek < 1) throw new TypeError('invalid dm.copyStampsPerWeek')
  if (!Number.isSafeInteger(blobBytes) || blobBytes < BLOB_CHUNK_BYTES) throw new TypeError('invalid dm.blobBytes')
  return { postage, stampsPerDay, onNotice, visitMax, blobPostage, blobStampsPerDay, copyStampsPerWeek, blobBytes }
}

// The postage keys usable by the seeder, newest first, at most two (the
// current one and the previous one), each { pub, n, d }; throws on anything
// that is not a key, so a broken key file never issues or accepts a stamp.
// label names the key file in the error ('dm-postage' or 'blob-postage').
function dmPostageKeys (got, label = 'dm-postage') {
  const invalid = () => new Error(label + ' inválido')
  const list = got !== null && typeof got === 'object' && Array.isArray(got.keys) ? got.keys : [got]
  const keys = []
  for (const k of list.slice(0, 2)) {
    if (k === null || typeof k !== 'object') throw invalid()
    const pub = { v: 1, kid: k.kid, n: k.n, e: k.e }
    const parsed = dmPostage.parsePublicKey(pub)
    if (parsed === null || typeof k.d !== 'string' || !DECIMAL.test(k.d)) throw invalid()
    const d = BigInt(k.d)
    if (d >= parsed.n) throw invalid()
    keys.push({ pub, n: parsed.n, d })
  }
  if (keys.length === 0) throw invalid()
  return keys
}

function sharesKid (keys, others) {
  return keys.some((k) => others.some((o) => o.pub.kid === k.pub.kid))
}

function daysBefore (day, n) {
  return new Date(Date.parse(day + 'T00:00:00.000Z') - n * 86400000).toISOString().slice(0, 10)
}

// A diary's row: { 'YYYY-MM-DD': count } with its DM_STAMP_ROW_DAYS most
// recent days only.
function trimStampRow (row) {
  const out = {}
  for (const d of Object.keys(row).sort().reverse().slice(0, DM_STAMP_ROW_DAYS)) out[d] = row[d]
  return out
}

function isCount (n) {
  return Number.isSafeInteger(n) && n >= 0
}

// dm-stamps.json as a Map diary -> row; an unreadable file counts as empty
// (the budget restarts, which costs at most one day of stamps). A v1 file
// ({ diary: { day, count } }) is read as one day per diary. blob-stamps.json
// has the same v2 shape.
function readDmStamps (dataDir, log, name = DM_STAMPS_FILE, reason = 'dm-stamps-unreadable', period = DM_DAY) {
  const out = new Map()
  let file = null
  try {
    file = readJson(path.join(dataDir, name), null)
  } catch {
    log({ event: 'warning', reason })
    return out
  }
  if (file === null) return out
  if (typeof file !== 'object' || (file.v !== 1 && file.v !== 2) || file.days === null || typeof file.days !== 'object') {
    log({ event: 'warning', reason })
    return out
  }
  for (const [key, e] of Object.entries(file.days)) {
    if (out.size >= DM_STAMP_ROWS_MAX) break
    if (!HEX64.test(key) || e === null || typeof e !== 'object') continue
    const row = {}
    if (file.v === 1) {
      if (typeof e.day === 'string' && DM_DAY.test(e.day) && isCount(e.count)) row[e.day] = e.count
    } else {
      for (const [d, n] of Object.entries(e)) {
        if (period.test(d) && isCount(n)) row[d] = n
      }
    }
    if (Object.keys(row).length > 0) out.set(key, trimStampRow(row))
  }
  return out
}

// The reviewable lines of the poll or the event on root post <seq> of group
// core <writerHex>, as foldTopics picks it (the lowest-seq group-poll or
// group-event on the root's own core, after the root: a root carries one or
// the other, the lowest seq decides), looked for in the next MOD_POLL_SCAN
// local blocks of a public group; null when none is found there. A poll
// gives its options, an event its title and, when set, its place. A block not
// local is skipped: moderation never downloads. The mark may stand without a
// group-topic: its text is the author's signed text either way.
async function modRootPoll (core, read, writerHex, seq, root, visibility) {
  if (visibility !== 'public') return null
  const end = Math.min(core.length, seq + 1 + MOD_POLL_SCAN)
  for (let i = seq + 1; i < end; i++) {
    const raw = await read(i)
    if (raw === null) continue
    const r = decodeBlock(raw)
    if (r === null || (r.type !== 'group-poll' && r.type !== 'group-event') || !r.target) continue
    if (r.target.writer !== writerHex || r.target.seq !== seq) continue
    if (validateGroupRecord(r, i, { root, private: false }) !== null) continue
    return r.type === 'group-poll' ? r.options.slice() : eventLines(r)
  }
  return null
}

// The text of a group-event a reviewer reads: its title, then its place.
function eventLines (r) {
  return r.place === '' ? [r.title] : [r.title, r.place]
}

// The bound group cores (key -> { diary, group, seq } or null) with a count
// of the bindings naming each diary, so _groupNames, asked for every diary
// a seeder prepares, is one lookup instead of a walk over every group core.
class GroupBindings extends Map {
  constructor () {
    super()
    this._byDiary = new Map()
  }

  set (key, binding) {
    this._count(super.get(key), -1)
    super.set(key, binding)
    this._count(binding, 1)
    return this
  }

  delete (key) {
    if (!super.has(key)) return false
    this._count(super.get(key), -1)
    return super.delete(key)
  }

  clear () {
    super.clear()
    this._byDiary.clear()
  }

  names (diary) {
    return this._byDiary.has(diary)
  }

  _count (binding, step) {
    if (binding === null || binding === undefined || typeof binding.diary !== 'string') return
    const n = (this._byDiary.get(binding.diary) || 0) + step
    if (n > 0) this._byDiary.set(binding.diary, n)
    else this._byDiary.delete(binding.diary)
  }
}

// Per-phase startup durations (ms, non-negative integers) from the Date.now()
// marks taken at the step boundaries of Seeder#start. Pure: no clock.
function startupPhases (m) {
  // A missing mark (a non-finite difference) counts as 0.
  const d = (a, b) => {
    const ms = Math.trunc(b - a)
    return Number.isFinite(ms) ? Math.max(0, ms) : 0
  }
  return {
    configMs: d(m.t0, m.config),
    storeMs: d(m.config, m.store),
    stateMs: d(m.store, m.state),
    diariesMs: d(m.state, m.diaries),
    mediaMs: d(m.diaries, m.media),
    groupsMs: d(m.media, m.groups),
    prepareMs: d(m.groups, m.prepare),
    swarmMs: d(m.prepare, m.swarm),
    flushMs: d(m.swarm, m.flush),
    totalMs: d(m.t0, m.flush),
    // From the start to the point where external streams are accepted
    // (overlaps the phases above; not part of totalMs's sum).
    acceptingMs: d(m.t0, m.accepting)
  }
}

class Seeder {
  // purgeHook(core), gateHook(key), admitHook(key, step) ('persist' |
  // 'open', awaited right before that admission step; a throw simulates the
  // step failing), regateHook(key, reason) (awaited after a served replica's
  // local block-0 verdict is computed and before it is applied, _gate and
  // _gateGroup) and
  // storeHook() (awaited right after the main store, and
  // its data-dir lock, is acquired), flushHook() (awaited in start()
  // once external streams are accepted, right before the rendezvous
  // joinAndFlush; a throw fails the start) and joinCoresHook() (awaited in
  // the background after ready, right before the per-core joinAndFlush; a
  // throw logs cores-join-failed) are test-only hooks (no CLI flag), as are the injectable limits
  // (maxLogBlocks, maxLogBytes, maxConnections, maxExternal, maxServed,
  // maxAnnounces, announceRate, announceBurst, maxBadAnnounces, maxMedia,
  // maxMediaBlocks, maxMediaBytes; defaults = the constants, maxExternal =
  // half of maxConnections, at least 1, maxMedia = maxServed; maxFrameMemory
  // = MAX_FRAME_MEMORY; frameDeadlineBaseMs and frameDeadlineCapMs = the
  // FRAME_DEADLINE_* constants; frameSmallBytes = SMALL_FRAME_BYTES;
  // frameEvictAgeMs = FRAME_EVICT_MIN_AGE_MS). admitHook and
  // purgeHook also see media keys (admission steps 'persist' / 'open').
  // indexMaxRecords, indexMaxTargets and indexPerAuthorMax bound the
  // engagement index (defaults in engagement-index.js). topicMaxPosts,
  // topicPerAuthorMax, topicMaxTerms and topicMaxPostings bound the topic
  // search index; topicPerAuthorPostingsMax and topicPerAuthorTermsMax are
  // each diary's share of the posting and term budgets, so one diary cannot
  // fill them for everyone (defaults in topic-index.js; no CLI flags).
  // trendMaxPosts and trendPerAuthorMax bound the posts kept for topic
  // trends across all diaries and per diary (defaults in topic-trend.js).
  // feiraMaxEntries, feiraPerAuthorMax, feiraMaxTerms, feiraMaxPostings,
  // feiraMaxRatings and feiraMaxRatingsPerTarget bound the Feira index
  // (defaults in feira-index.js; no CLI flags). feiraRescanMs is the least
  // time between two Feira rescans of one diary after a delete (default
  // FEIRA_RESCAN_MS); it doubles with each rescan up to feiraRescanMaxMs
  // (default FEIRA_RESCAN_MAX_MS).
  // maxGroupCores bounds the group cores (roots and writers; default
  // maxServed) and maxGroupWriters the writers of one group (default
  // MAX_GROUP_WRITERS); maxGroupInflight the group admissions in flight
  // at once (default GROUP_INFLIGHT_MAX); groupScanStallMs the stall bound
  // of _groupScanCounts (default GROUP_SCAN_STALL_MS);
  // groupHeaderTimeoutMs how long an admitted group core may wait for its
  // block 0 in the main store (default GATE_TIMEOUT_MS); admitHook and
  // purgeHook also see group keys. maxHeaderStubs bounds the header stub
  // rows in all (default MAX_HEADER_STUBS). activityTail the blocks one
  // activity pass of a public group core reads at most, from the end of its
  // log (default ACTIVITY_TAIL; _scanActivity).
  // onPush(event) is not a test hook: called synchronously, never awaited,
  // once per recipient of each follow, reply, quote, @mention, like or
  // repost appended to a served diary past its push cursor, and once with
  // { op: 'cancel' } for each such follow, like or repost undone there
  // within PUSH_RECALL_MS of its push (push-events.js shapes both; a throw
  // is ignored). A mention of a name
  // nobody verifiably held then pushes when the name settles, within 24 h.
  // onGroupNotice(event) relays a validated group-notice.js event, only for
  // new blocks whose group and community membership scans are complete (a
  // standalone group scans only its own membership).
  // dm (header comment) is not a test hook either: { postage: { get() },
  // stampsPerDay = DM_STAMPS_PER_DAY, onNotice }. postage.get() resolves to
  // the postage keys, { kid, n, e, d } (decimal strings) or { keys: [...] }
  // newest first; only the first two count. onNotice(box) gets the sealed
  // notice of a wake the socket's window took (header comment), a Buffer of
  // DM_NOTICE_BOX_BYTES never opened here; a throw or a rejection is
  // ignored. null leaves both direct message channels unanswered.
  // blobPostage ({ get() },
  // same shape, a DIFFERENT key file) turns on blob stamps, with
  // blobStampsPerDay = BLOB_STAMPS_PER_DAY, and the blob pool and channel,
  // with blobBytes = BLOB_POOL_BYTES; without it blob requests on the stamp
  // channel are bad messages and no blob channel is opened. visitMax
  // (default VISIT_POOL_MAX) caps the visit pool (header comment).
  // noClear (default: VARANDA_NO_CLEAR=1, the rollout kill switch) keeps
  // the bytes of deleted diary blocks and media ranges: they are only
  // hidden, as before byte deletion.
  // discovery (default true) answers 'varanda/discovery/1' and offers
  // CAP_DISCOVERY and lean hellos on the admission channel; false behaves
  // exactly like a seeder from before discovery (tests and rollback, no CLI
  // flag). discoveryViewTtlMs (= DISCOVERY_VIEW_TTL_MS) and
  // discoveryRebuildMs (= DISCOVERY_REBUILD_MS) are test-only.
  // announceRelay (default true) announces the diaries this seeder serves to
  // every other verified seeder it is connected to (_relayStart), paced by
  // relayBurst (= RELAY_ANNOUNCE_BURST) and relayRate (= RELAY_ANNOUNCE_RATE
  // per second), so a diary reaches a second seeder with its author offline.
  // The receiver applies its own lists, quotas and budget as to any announce.
  // false sends none (tests and rollback, no CLI flag); relayBurst and
  // relayRate are test-only.
  // storageBytes (default DEFAULT_STORAGE_BYTES) is the seeder-wide storage
  // budget over every diary, media core and group core it holds
  // (storage-budget.js; blob, DM and visit pools are bounded apart).
  // Each member gets a fair share of it (memberCapFor: a sixteenth, never
  // less than one diary and its media at their quotas). That floor counts
  // only the latest MAX_MEDIA_CORES cores, so under pressure a diary's
  // extras (_extraMedia: the kept older cores) go first (_shedExtras).
  // storageReserve (null = reserveFor(storageBytes)) and storageMemberCap
  // (null = that fair share) are test-only.
  // certRecheckMs (= SEEDER_RECHECK_MS) and certNow (= Date.now), the period
  // and the wall clock of the certificate tick (_certTick), are test-only.
  // Connection slots (issue #32) are shared by remote address on both caps
  // (lib/peer-slots.js); addressOf(socket) -> host string reads a swarm
  // socket's address (default: its UDX stream's remoteHost) and probationMs
  // (= PROBATION_MS) is the slot probation. Both are test-only.
  constructor ({
    dataDir,
    associationKey = null,
    bootstrap,
    host,
    log = noop,
    purgeHook = null,
    gateHook = null,
    admitHook = null,
    regateHook = null,
    storeHook = null,
    flushHook = null, // test-only (see above)
    joinCoresHook = null, // test-only (see above)
    onPush = null,
    onGroupNotice = null,
    dm = null,
    noClear = null,
    discovery = true,
    discoveryViewTtlMs = DISCOVERY_VIEW_TTL_MS,
    discoveryRebuildMs = DISCOVERY_REBUILD_MS,
    announceRelay = true,
    relayBurst = RELAY_ANNOUNCE_BURST,
    relayRate = RELAY_ANNOUNCE_RATE,
    maxLogBlocks = MAX_LOG_BLOCKS,
    maxLogBytes = MAX_LOG_BYTES,
    maxConnections = MAX_CONNECTIONS,
    maxExternal = null,
    addressOf = null,
    probationMs = PROBATION_MS,
    externalIdleMs = EXTERNAL_IDLE_MS,
    maxFrameMemory = MAX_FRAME_MEMORY,
    frameDeadlineBaseMs = FRAME_DEADLINE_BASE_MS,
    frameDeadlineCapMs = FRAME_DEADLINE_CAP_MS,
    frameSmallBytes = SMALL_FRAME_BYTES,
    frameEvictAgeMs = FRAME_EVICT_MIN_AGE_MS,
    maxServed = MAX_INVENTORY,
    maxAnnounces = MAX_INVENTORY,
    announceRate = ANNOUNCE_RATE,
    announceBurst = ANNOUNCE_BURST,
    maxBadAnnounces = MAX_BAD_ANNOUNCES,
    maxMedia = null,
    maxMediaBlocks = MAX_MEDIA_BLOCKS,
    maxMediaBytes = MAX_MEDIA_BYTES,
    maxGroupCores = null,
    activityTail = ACTIVITY_TAIL,
    maxGroupWriters = MAX_GROUP_WRITERS,
    maxGroupInflight = GROUP_INFLIGHT_MAX,
    maxHeaderStubs = MAX_HEADER_STUBS,
    groupScanStallMs = GROUP_SCAN_STALL_MS,
    groupHeaderTimeoutMs = GATE_TIMEOUT_MS,
    regateTimeoutMs = GATE_TIMEOUT_MS,
    indexMaxRecords = undefined,
    indexMaxTargets = undefined,
    indexPerAuthorMax = undefined,
    topicMaxPosts = undefined,
    topicPerAuthorMax = undefined,
    topicMaxTerms = undefined,
    topicMaxPostings = undefined,
    topicPerAuthorPostingsMax = undefined,
    topicPerAuthorTermsMax = undefined,
    trendMaxPosts = undefined,
    trendPerAuthorMax = undefined,
    feiraMaxEntries = undefined,
    feiraPerAuthorMax = undefined,
    feiraMaxTerms = undefined,
    feiraMaxPostings = undefined,
    feiraMaxRatings = undefined,
    feiraMaxRatingsPerTarget = undefined,
    feiraRescanMs = FEIRA_RESCAN_MS,
    feiraRescanMaxMs = FEIRA_RESCAN_MAX_MS,
    storageBytes = DEFAULT_STORAGE_BYTES,
    storageReserve = null, // test-only (see above)
    storageMemberCap = null, // test-only (see above)
    certRecheckMs = SEEDER_RECHECK_MS, // test-only (see above)
    certNow = Date.now // test-only (see above)
  } = {}) {
    const fullMember = coreCharge({ length: maxLogBlocks, byteLength: maxLogBytes }) +
      MAX_MEDIA_CORES * coreCharge({ length: maxMediaBlocks, byteLength: maxMediaBytes })
    this._storage = createStorageBudget({
      budget: storageBytes,
      reserve: storageReserve,
      memberCap: storageMemberCap === null ? memberCapFor(storageBytes, fullMember) : storageMemberCap
    })
    this._storageDropped = 0 // owners dropped by the budget since start
    this._storagePassQueued = false
    // Off until start() runs its own pass once every survivor is served:
    // a pass earlier would drop a diary before its media and groups are.
    this._storageArmed = false
    this.maxServed = maxServed
    this.maxMedia = maxMedia === null ? maxServed : maxMedia
    this.maxMediaBlocks = maxMediaBlocks
    this.maxMediaBytes = maxMediaBytes
    this.maxGroupCores = maxGroupCores === null ? maxServed : maxGroupCores
    this.activityTail = Number.isSafeInteger(activityTail) && activityTail >= 1 ? activityTail : ACTIVITY_TAIL
    this.maxGroupWriters = maxGroupWriters
    this.maxGroupInflight = maxGroupInflight
    // admitted.json keeps at most ROOT_DENIALS_HARD rows (headerStubRows).
    this.maxHeaderStubs = Math.min(maxHeaderStubs, ROOT_DENIALS_HARD)
    this.groupScanStallMs = groupScanStallMs
    this.groupHeaderTimeoutMs = groupHeaderTimeoutMs
    this.regateTimeoutMs = regateTimeoutMs
    this.maxAnnounces = maxAnnounces
    this.announceRate = announceRate
    this.announceBurst = announceBurst
    this.maxBadAnnounces = maxBadAnnounces
    this.dataDir = dataDir
    this.associationKey = associationKey
    this.bootstrap = bootstrap
    this.host = host
    this.log = log
    this.purgeHook = purgeHook
    this.gateHook = gateHook
    this.admitHook = admitHook
    this.regateHook = regateHook
    this.storeHook = storeHook
    this.flushHook = flushHook
    this.joinCoresHook = joinCoresHook
    if (onPush !== null && typeof onPush !== 'function') throw new TypeError('onPush must be a function or null')
    this.onPush = onPush
    if (onGroupNotice !== null && typeof onGroupNotice !== 'function') throw new TypeError('onGroupNotice must be a function or null')
    this.onGroupNotice = onGroupNotice
    this._dmOpts = dmOptions(dm)
    this._dm = null
    this._visit = null
    this._blob = null
    this._dmTimer = null
    this._dmKeys = []
    this._dmKeysFrom = null
    this._dmStamps = new Map() // diary key -> { day, count }
    this._blobKeys = []
    this._blobKeysFrom = null
    this._blobStamps = new Map() // diary key -> { day: count }, apart from _dmStamps
    this._copyStamps = new Map() // diary key -> { 'YYYY-Www': count }, a history copy's weekly allowance
    this._dmHandles = new Set()
    this._dmStampChannels = new Map() // seeder stamp handle -> { kid, blobKid, socket, release }
    this.noClear = noClear === null ? (process.env || {}).VARANDA_NO_CLEAR === '1' : noClear === true
    // Discovery (DISCOVERY_* constants): the salt of the tie-break hash is
    // new in every process, so a view id or cursor never outlives a restart
    // with a meaning; _discoveryViews holds the frozen views, newest last.
    this.discovery = discovery !== false
    this.discoveryViewTtlMs = discoveryViewTtlMs
    this.discoveryRebuildMs = discoveryRebuildMs
    this.announceRelay = announceRelay !== false
    this.relayBurst = relayBurst
    this.relayRate = relayRate
    this._relayKickQueued = false
    this._bootSalt = crypto.randomBytes(32)
    this._discoveryViews = []
    this._discoveryHandles = new Set()
    this.maxLogBlocks = maxLogBlocks
    this.maxLogBytes = maxLogBytes
    // Two independent caps: maxConnections bounds swarm sockets only and
    // maxExternal bounds external sockets (acceptStream, in-flight handshakes
    // included) only, so neither kind can starve the other.
    if (!Number.isInteger(maxConnections) || maxConnections < 1) throw new TypeError('maxConnections must be an integer >= 1')
    this.maxConnections = maxConnections
    if (maxExternal !== null && (!Number.isInteger(maxExternal) || maxExternal < 1)) {
      throw new TypeError('maxExternal must be an integer >= 1')
    }
    this.maxExternal = maxExternal === null ? Math.max(1, Math.floor(maxConnections / 2)) : maxExternal
    if (addressOf !== null && typeof addressOf !== 'function') throw new TypeError('addressOf must be a function')
    this._addressOf = addressOf || ((socket) => socket.rawStream && socket.rawStream.remoteHost)
    // One slot table per cap. The address of a connection lives only in its
    // entry's group, in memory: it is never logged, stored or exposed. Each
    // entry's data is { socket, onRefuse, entry, displaced, swarm, local }
    // (onRefuse: external streams only; entry: the connection's current
    // entry, see followingSlots; displaced: set once the entry lost its
    // slot; swarm: a swarm socket; local: an external stream acceptStream
    // was told comes from this host).
    const isProtected = (entry) => this._slotProtected(entry)
    this._swarmSlots = followingSlots(() => this.maxConnections, { probationMs, isProtected })
    this._externalSlots = followingSlots(() => this.maxExternal, { probationMs, isProtected })
    // Diary key -> live connections holding a valid `prove` for it.
    this._proofCounts = new Map()
    // Diary key -> connections whose valid `prove` found the diary at
    // MAX_PROOFS_PER_DIARY, oldest first: one takes the place a closing
    // connection frees, so a reconnect is not left out by a stale one.
    this._proofWaiting = new Map()
    // Seeder Noise key (hex) -> the one connection of that seeder whose slot
    // is protected (_slotProtected).
    this._slotSeeders = new Map()
    // Slot data of the local external streams that hold a slot, oldest
    // first (a displaced one leaves at once, in _displace); the oldest
    // within the local share are protected (_localInShare).
    this._localStreams = new Set()
    // Seeder-wide budget of the bytes declared by charged (large,
    // incomplete) frames of external sockets (see FrameGuard), the guards
    // holding a reservation, and the frame deadline parameters.
    this.maxFrameMemory = maxFrameMemory
    this.frameDeadlineBaseMs = frameDeadlineBaseMs
    this.frameDeadlineCapMs = frameDeadlineCapMs
    this.frameSmallBytes = frameSmallBytes
    this.frameEvictAgeMs = frameEvictAgeMs
    this._frameMemory = 0
    this._frameGuards = new Set()
    this._frameBudget = {
      // The newcomer loses: a reservation that does not fit evicts only
      // charged guards that are stalled or below the minimum throughput
      // (never in their first frameEvictAgeMs, never one keeping up), and
      // only when evicting them makes room; otherwise nobody is evicted and
      // the requester alone is refused (frameVictims in frame-guard.js).
      reserve: (n, guard) => {
        const over = this._frameMemory + n - this.maxFrameMemory
        if (over > 0) {
          const victims = frameVictims(this._frameGuards, over, this.frameEvictAgeMs)
          if (victims === null) return false
          for (const victim of victims) victim.evict()
          if (this._frameMemory + n > this.maxFrameMemory) return false
        }
        this._frameMemory += n
        this._frameGuards.add(guard)
        return true
      },
      release: (n, guard) => {
        this._frameMemory -= n
        this._frameGuards.delete(guard)
      }
    }
    // Inactivity deadline for external sockets once the handshake completed:
    // a peer that goes silent (no frame at all) would otherwise keep a
    // WebSocket slot for good. Live peers send Hypercore keep-alives every 5 s.
    this.externalIdleMs = externalIdleMs

    this.association = null
    this.topic = null
    this.store = null
    this.qstore = null
    this.swarm = null
    this.fatal = false
    // Discovery key (hex) -> purges running, and -> replication opens in
    // flight: a peer's request for a key never opens it while its storage
    // is being deleted (_guardReplication).
    this._purgingKeys = new Map()
    this._attaching = new Map()

    // Source of truth after start(): admitted (served) and dropping (being
    // purged); admitted.json is always the union of both (R6.1).
    this._admitted = new Map()
    this._dropping = new Map()
    this._served = new Map() // key -> { core, download, stopFork, stopGrow, gated, gating, dropped }
    this._chains = new Map() // key -> per-key announce chain (R4.7)
    this._inflight = new Map() // key -> the admission step currently running
    this._reserved = new Set() // keys holding a capacity slot mid-admission (M1)
    this._drops = new Map() // key -> promise of the drop (purge) in progress
    // Media cores (header comment): bound (served) and dropping bindings,
    // key -> { diary, seq }; admitted.json `media` is the union of both.
    // Admission steps and drops of media keys share _inflight and _drops
    // (a diary key and a media key are never the same core), so close()
    // and the per-key waits cover both kinds alike.
    this._media = new Map()
    this._mediaDropping = new Map()
    this._mediaServed = new Map() // key -> { core, diary, download, stopFork, stopGrow, stopQuota, dropped }
    this._mediaReserved = new Set() // media keys holding a media slot mid-admission
    this._mediaFetches = new Map() // media key -> quarantine fetch in flight (new peers are attached to it)
    this._scanQueue = Promise.resolve() // diary scans for media-core records run one at a time
    // Group cores (header comment): bound and dropping bindings, key ->
    // { diary, group, seq }; admitted.json `groups` is the union of both.
    // They share _inflight and _drops with diaries and media.
    this._groups = new GroupBindings()
    this._groupsDropping = new Map()
    this._groupServed = new Map() // key -> { core, diary, group, download, stopFork, stopGrow, stopQuota, dropped, headerOk, gating, expected }
    this._groupNoticeBudget = createGroupHintBudget(MAX_GROUP_NOTICE_BYTES)
    this._groupNoticeScan = Promise.resolve()
    this._groupReserved = new Map() // key -> group, holding a group slot mid-admission
    this._groupReservedBy = new Map() // key -> diary whose join is admitting it
    this._groupBackoff = new Map() // 'diary:key' -> { reason, step, until } after 'timeout' / 'no-peers'
    this._groupRefusals = new Map() // 'diary:key' -> last refusal logged ('reason:seq')
    this._groupDeferred = new Set() // diaries with a join waiting for an admission slot
    this._groupStalls = new Map() // diary key -> stall budget of _groupScanCounts, kept across _drop/_serve
    this._goneRoots = new Map() // root key -> { creator, issuer, first? } of a dropped bound root; issuer only from a revocation (persisted)
    this._unrecordedRevoked = new Map() // diary -> issuer that _revokedCreators had no room for (this process only)
    this._denialsLost = false // a denial found no room: roots stay refused (_rootsClosed), also after a restart (admitted.json `denialsLost`)
    this._revokedCreators = new Map() // diary -> issuer it was dropped or refused for (persisted, _creatorGone)
    this._groupFetches = new Map() // group key -> quarantine fetch in flight
    this._groupHeaders = new Map() // root key -> headerRecord of a root this seeder verified, while a core of its group is kept (persisted)
    // Header stubs (#350): group + ':' + key -> { key, group, diary, seq,
    // dropping }, listed only to peers announcing CAP_HEADER_STUBS (persisted
    // as admitted.json `headerStubs`, dropping rows included until purged).
    // _stubCores holds key -> { core, stopFork, ready } for a key held in no
    // other role: block 0 alone, open in the main store, never in _groups.
    this._headerStubs = new Map()
    this._stubCores = new Map()
    this._stubsRestored = false
    this._groupIndex = createGroupIndex({ maxGroups: this.maxGroupCores, maxWritersPerGroup: maxGroupWriters })
    // When each public group writer core last posted ("Em alta"), by core
    // key: a core can be served before its diary's scan adds its index row.
    this._groupActivity = createGroupActivity({ maxWriters: this.maxGroupCores })
    this._groupHandles = new Set()
    this._preparing = 0 // _prepareDiary calls running (at most PREPARE_CONCURRENCY)
    this._prepareWaiters = []
    // Engagement index (header comment): its own scan queue (one diary at a
    // time, never the media scan's), and the keys served at start whose
    // first index pass has not finished yet (null until step 4 of start():
    // `indexing`; set before any entry is served, so a pass queued by
    // growth during start is accounted for).
    this._index = createEngagementIndex({ maxRecords: indexMaxRecords, maxTargets: indexMaxTargets, perAuthorMax: indexPerAuthorMax, onFreed: () => this._scheduleIndexResume() })
    // Name index (header comment): fed by the same scan, same queue.
    this._names = this._createNameIndex()
    this._indexResumeQueued = false
    this._indexQueue = Promise.resolve()
    this._rootScanQueue = Promise.resolve() // public group root scans (the creator's whole log) run one at a time
    // Root -> the writers of its header diary whose charter it reads
    // (_scanCharter), for the scan-behind and gap predicates.
    this._charterScans = new Map()
    this._activityQueue = Promise.resolve() // activity passes (_scanActivity) run one at a time, apart from root scans
    this._indexStartup = null
    // Diaries served at start whose first group scan has not ended: a listed
    // root kept at start only provisionally (a member's live join may keep
    // it) is judged once this set empties (_groupStartupScanned); null when
    // nothing waits.
    this._groupRootStartup = null
    this._indexDropped = new Set()
    this._indexRebuildQueued = false
    // Topic search index (header comment): its own queue and startup set,
    // independent of the engagement index's.
    this._topics = createTopicIndex({ maxPosts: topicMaxPosts, perAuthorMax: topicPerAuthorMax, maxTerms: topicMaxTerms, maxPostings: topicMaxPostings, perAuthorPostingsMax: topicPerAuthorPostingsMax, perAuthorTermsMax: topicPerAuthorTermsMax, onFreed: () => this._scheduleTopicResume() })
    this._trend = createTopicTrend({ maxPosts: trendMaxPosts, perAuthorMax: trendPerAuthorMax })
    this._topicQueue = Promise.resolve()
    this._topicStartup = null
    // Feira index (header comment): its own queue and startup set too.
    this._feira = createFeiraIndex({ maxEntries: feiraMaxEntries, perAuthorMax: feiraPerAuthorMax, maxTerms: feiraMaxTerms, maxPostings: feiraMaxPostings, maxRatings: feiraMaxRatings, maxRatingsPerTarget: feiraMaxRatingsPerTarget })
    this._feiraQueue = Promise.resolve()
    this._feiraRescanMs = feiraRescanMs
    this._feiraRescanMaxMs = feiraRescanMaxMs
    this._feiraStartup = null
    // Verified ratings whose listing is not in STATE yet (_feiraPend):
    // 'rater:seq' -> { target, targetSeq, rater, seq, atMs }, oldest first.
    this._feiraPending = new Map()
    // The same rows for the ratings a diary's listings had when its rescan
    // began, outside the pending caps (they were all in the index, so the
    // index caps bound them), until the rescan pass ends (_feiraRestore).
    this._feiraKept = new Map()
    this._pushQueue = Promise.resolve()
    this._topicResumeQueued = false
    this._writeQueue = Promise.resolve()
    // The admitted.json write queued and not started yet (_persist).
    this._persistQueued = null
    // The signed moderation snapshot (blocklist.js createBlocklistState),
    // created in start() once the data-dir lock is held, and the open
    // blocklist channel of every connection (for the C4 fan-out), then the
    // same for the hidden-posts list (#225, channel 2).
    this._blocklist = null
    this._blocklistHandles = new Set()
    this._hiddenListHandles = new Set()
    // True from a start whose blocklist.json was unreadable or missing with no
    // usable copy to fall back to (a list existed and is lost) until a
    // verified snapshot is adopted: new admissions are refused meanwhile.
    // Decided again at every start: a torn file kept aside by an earlier
    // start and no verified list hold it again.
    this._blocklistHeld = false
    // Follow notices (notices.js): the follower index is in memory only,
    // rebuilt from block 1 by the diary scan on every serve and never
    // persisted; the open notices channel of every connection.
    // isMember reads the live sets (both created above); a follow of a key
    // admitted later is picked up on that author's next serve or restart.
    // Post notices (post-notices.js: replies, quotes, @nome mentions) follow
    // the same lifecycle in their own index, so a mention spammer never
    // touches the follow index's budget; both are paged on
    // varanda/notices/2. varanda/notices/3 adds likes and reposts read from
    // the engagement index (noticeRows), on its own channel because an old
    // client rejects a whole v2 page on an unknown kind; _noticeHandles holds
    // the v1, v2 and v3 channels.
    this._notices = createNoticeIndex({ isMember: (k) => this._admitted.has(k) || this._served.has(k) })
    this._postNotices = this._createPostNoticeIndex()
    // id (actor:seq:token) -> { actor, seq, token, at, added, post }: never
    // persisted, so a restart forgets them (no push, the aviso still shows).
    this._pushPending = new Map()
    // kind:actor:recipient:ref -> emit time (ms) of each follow, like or
    // repost pushed, for recalls (PUSH_RECALL_MS).
    this._pushSent = new Map()
    this._noticeHandles = new Set()
    // Moderation generation: bumped on every adoption that blocks a key or
    // revokes an issuer. A block-0 verdict computed across an await under an
    // older generation is never applied as a pass (_gate re-runs it).
    this._moderationGen = 0
    this._peers = new Set()
    // NoiseSecretStreams from acceptStream (not in swarm.connections) until
    // they close, displaced ones handed to onRefuse included, so close()
    // destroys them all; stats() counts the live slots (_externalSlots).
    this._external = new Set()
    this._keyPair = null
    this._cert = null
    // The association's seeder revocation list (seeder-revocations.js,
    // channel 3), created in start() beside the blocklist, and the open
    // channel 3 handle of every connection (fan-out).
    this._revokedSeeders = null
    this._revokedSeedersHandles = new Set()
    // The certificate tick (_certTick): re-reads seeder-cert.json, logs the
    // own certificate's lapse and sweeps seeder peers.
    this._certRecheckMs = certRecheckMs
    this._certNow = certNow
    this._certTimer = null
    this._certRejected = null // signature of the last seeder-cert.json refused
    this._certWarned = null // signature of the last refused file logged
    this._endingSockets = new WeakSet()
    this._certExpiredLogAt = null
    this._certExpiringLogAt = null
    this._started = false
    this._ready = false
    // External streams (acceptStream) are served from the end of step 5's
    // swarm setup, before the DHT join and flush, like swarm peers, and the
    // background passes start there (_startPasses): until then every index
    // answer says indexing.
    this._accepting = false
    this._passesStarted = false
    this._closing = null
    this._stopRediscovery = null
    this.closed = new Promise((resolve) => { this._resolveClosed = resolve })
  }

  // Shared by `seed key`, `seed cert add` and `seed`: the first of them fixes
  // the seeder's trust root in config.json.
  static ensureConfig (dataDir, associationKey) {
    const given = givenAssociation(associationKey)
    const config = readConfig(dataDir)
    if (config !== null) return configuredAssociation(config, given)
    if (given === null) throw new UsageError('informe --association ou VARANDA_ASSOCIATION')
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    writeConfig(dataDir, { v: 1, role: 'seeder', association: given })
    return given
  }

  // The read-only twin of ensureConfig, for the operator commands (`seed
  // status`, `seed list`, `seed drop`): they never write config.json, so a
  // missing one is not a seeder dir.
  static checkConfig (dataDir, associationKey) {
    const given = givenAssociation(associationKey)
    const config = readConfig(dataDir)
    if (config === null) throw new Error('diretório não é de um semeador')
    return configuredAssociation(config, given)
  }

  // `seed status`: what a start would find, read without the data-dir lock
  // and without opening a store, so it also answers while `seed` runs and
  // writes nothing. `certificate` is 'ok', 'missing' or the reason of
  // seederCertForKey on this clock, without the revoked set (revocation is
  // `revoked`); `running` is whether a live process holds the lock.
  static status (dataDir, associationKey) {
    const association = Seeder.checkConfig(dataDir, associationKey)
    let publicKey = null
    try {
      publicKey = b4a.toString(loadKeyPairFile(path.join(dataDir, KEY_FILE)).publicKey, 'hex')
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    let certificate
    let certificateExpires = null
    try {
      const cert = readJson(path.join(dataDir, CERT_FILE), null)
      certificate = cert === null ? 'missing' : seederCertForKey(cert, publicKey, association).reason || 'ok'
      const expires = certificate === 'ok' || certificate === 'expired' ? seederCertExpiry(cert) : null
      if (Number.isFinite(expires)) certificateExpires = new Date(expires).toISOString()
    } catch {
      certificate = 'malformed'
    }
    const admitted = Object.keys(readAdmitted(dataDir)).filter((key) => HEX64.test(key)).length
    // The stored moderation snapshot, only when it verifies for the
    // association (a start would ignore anything else). Never throws.
    let blocklist = null
    try {
      const snapshot = readSnapshot(dataDir)
      if (snapshot !== null && verifySnapshot(snapshot, association).ok) blocklist = { seq: snapshot.seq, date: snapshot.date }
    } catch {}
    // Whether a start would hold admissions: no usable list and a torn one kept aside.
    let blocklistHeld = false
    try {
      blocklistHeld = blocklist === null && hasUnreadableBlocklist(dataDir)
    } catch {}
    // The stored seeder revocation list, only when it verifies; read with no
    // onUnreadable so nothing is moved aside or restored. Never throws.
    let revokedSeeders = null
    let revoked = false
    try {
      const data = readRevokedSeeders(dataDir)
      const list = data === null ? null : data.snapshot
      if (list !== null && verifyRevokedSeeders(list, association).ok) {
        revokedSeeders = { seq: list.seq, date: list.date, count: list.revokedSeeders.length }
        revoked = publicKey !== null && list.revokedSeeders.includes(publicKey)
      }
    } catch {}
    return { association, publicKey, certificate, certificateExpires, admitted, blocklist, blocklistHeld, revokedSeeders, revoked, running: lockHeld(dataDir) }
  }

  // `seed list`: the admitted logs and their signed sizes, each with the
  // media cores bound to it (`media: [{ key, length, byteLength }]`). It
  // takes the data-dir lock (opens the main store) before reading
  // admitted.json, as start() does, so it runs only while the seeder is
  // stopped. A listed key with no stored core is reported empty and never
  // opened: listing creates no core in the main store. A listed media core
  // whose diary is not listed is not shown (the next start purges it).
  // Group cores are listed the same way under the diary their binding names
  // (`groups: [{ key, group, length, byteLength }]`; a root under its creator).
  static async list (dataDir, associationKey) {
    Seeder.checkConfig(dataDir, associationKey)
    const store = await openStore(dataDir)
    const sizes = async (key, open) => {
      const entry = { key, length: 0, byteLength: 0 }
      if (await storedCore(store, key)) {
        const core = await open(store, key)
        entry.length = core.length
        entry.byteLength = core.byteLength
        await core.close()
      }
      return entry
    }
    try {
      const file = readAdmittedFile(dataDir)
      const admitted = []
      for (const key of Object.keys(file.admitted)) {
        if (!HEX64.test(key)) continue
        const entry = await sizes(key, openReplica)
        entry.media = []
        for (const [k, binding] of Object.entries(file.media)) {
          if (!HEX64.test(k) || binding === null || binding.diary !== key) continue
          entry.media.push(await sizes(k, openMediaReplica))
        }
        entry.groups = []
        for (const [k, binding] of Object.entries(file.groups)) {
          if (!HEX64.test(k) || binding === null || binding.diary !== key) continue
          const g = await sizes(k, openMediaReplica)
          entry.groups.push({ key: k, group: binding.group, length: g.length, byteLength: g.byteLength })
        }
        admitted.push(entry)
      }
      return { admitted }
    } finally {
      await store.close()
    }
  }

  // `seed drop <key>`: removes one log while the seeder is stopped (under
  // the data-dir lock), in the startup-drop order of R6.1: the replica is
  // purged FIRST, and only then the key leaves admitted.json, so every core
  // in the main store stays listed. A diary's media cores go first, the same
  // way (purge, then un-list), and so do its group writer cores (a root
  // stays: other members may still keep it, the next start re-gates it); a
  // media or group key itself may also be dropped. A
  // purge failure throws and leaves the file untouched. It is not a block:
  // the author's next announce runs the full gate again (to keep an author
  // out, block the key with `mod block`), and a dropped media core is bound
  // again by the next scan of its diary.
  static async drop (dataDir, associationKey, key) {
    Seeder.checkConfig(dataDir, associationKey)
    if (typeof key !== 'string' || !HEX64.test(key)) throw new UsageError('chave inválida')
    const store = await openStore(dataDir)
    try {
      const { admitted, media, groups, revokedCreators, goneRoots, groupHeaders, headerStubs, denialsLost } = readAdmittedFile(dataDir)
      const listed = Object.prototype.hasOwnProperty.call(admitted, key)
      const listedMedia = Object.prototype.hasOwnProperty.call(media, key)
      const listedGroup = Object.prototype.hasOwnProperty.call(groups, key)
      const stored = await storedCore(store, key)
      if (!listed && !listedMedia && !listedGroup && !stored) throw new Error('diário não está no semeador')
      const gone = new Set([key])
      for (const [k, binding] of Object.entries(media)) {
        if (HEX64.test(k) && binding !== null && binding.diary === key) gone.add(k)
      }
      for (const [k, binding] of Object.entries(groups)) {
        if (HEX64.test(k) && binding !== null && binding.diary === key && k !== binding.group) gone.add(k)
      }
      for (const k of gone) {
        if (k !== key && await storedCore(store, k)) await purgeReplica(store, k)
      }
      if (stored) await purgeReplica(store, key)
      // Header stub rows of the key (as stub, diary or group) go, and a stub
      // core no row and no other role needs is purged before the write.
      const restStubs = headerStubs.filter((r) => r.key !== key && r.diary !== key && r.group !== key)
      const roles = (k) => gone.has(k) || restStubs.some((r) => r.key === k) ||
        Object.prototype.hasOwnProperty.call(admitted, k) || Object.prototype.hasOwnProperty.call(media, k) || Object.prototype.hasOwnProperty.call(groups, k)
      for (const k of new Set(headerStubs.map((r) => r.key))) {
        if (k !== key && !roles(k) && await storedCore(store, k)) await purgeReplica(store, k)
      }
      if (listed || listedMedia || listedGroup || gone.size > 1 || restStubs.length !== headerStubs.length) {
        const rest = {}
        for (const [k, cert] of Object.entries(admitted)) if (k !== key) rest[k] = cert
        const restMedia = {}
        for (const [k, binding] of Object.entries(media)) if (!gone.has(k)) restMedia[k] = binding
        const restGroups = {}
        for (const [k, binding] of Object.entries(groups)) if (!gone.has(k)) restGroups[k] = binding
        writeJsonAtomic(path.join(dataDir, ADMITTED_FILE), admittedFile(rest, restMedia, restGroups, { revokedCreators, goneRoots, groupHeaders, headerStubs: restStubs, denialsLost }))
      }
      return { key }
    } finally {
      await store.close()
    }
  }

  // Idempotent: an existing key file is returned as is (never overwritten).
  static createKey (dataDir) {
    const file = path.join(dataDir, KEY_FILE)
    try {
      return { publicKey: b4a.toString(loadKeyPairFile(file).publicKey, 'hex') }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    const kp = generateNoiseKeyPair()
    try {
      saveKeyPairFile(file, kp)
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      return { publicKey: b4a.toString(loadKeyPairFile(file).publicKey, 'hex') }
    }
    return { publicKey: b4a.toString(kp.publicKey, 'hex') }
  }

  static addCert (dataDir, certFile, associationHex) {
    let cert
    try {
      cert = JSON.parse(fs.readFileSync(certFile, 'utf8'))
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error('arquivo não encontrado: ' + certFile)
      throw new Error('certificado do semeador inválido (malformed)')
    }
    const keyPair = loadSeederKey(dataDir)
    checkSeederCert(cert, keyPair, associationHex)
    writeJsonAtomic(path.join(dataDir, CERT_FILE), cert, 0o600)
    const expires = seederCertExpiry(cert)
    return { seeder: cert.seeder, expires: Number.isFinite(expires) ? new Date(expires).toISOString() : null }
  }

  admittedKeys () {
    return [...this._admitted.keys()]
  }

  async start () {
    if (this._started) throw new Error('semeador já iniciado')
    this._started = true
    const marks = { t0: Date.now() }

    // Step 1: trust root, Noise key pair and seeder certificate.
    this.association = Seeder.ensureConfig(this.dataDir, this.associationKey)
    this._keyPair = loadSeederKey(this.dataDir)
    this._cert = loadSeederCert(this.dataDir)
    checkSeederCert(this._cert, this._keyPair, this.association, { atStart: true })
    marks.config = Date.now()

    // Step 2: the main store (data-dir lock) FIRST, then the state: a
    // previous seeder process may write admitted.json until it releases the
    // lock, so it is read only once the lock is held. The main store opens
    // BEFORE the quarantine is wiped (R6.2).
    this.store = await openStore(this.dataDir)
    marks.store = Date.now()
    let diariesBefore = 0
    let mediaBefore = 0
    let groupsBefore = 0
    let diariesKept = 0
    let mediaKept = 0
    let groupsKept = 0

    try {
      this._guardReplication()
      if (this.storeHook) await this.storeHook()
      if (this._dmOpts !== null && !this._closing) this._openDm()
      const file = readAdmittedFile(this.dataDir)
      for (const [key, cert] of Object.entries(file.admitted)) {
        if (HEX64.test(key)) this._admitted.set(key, cert)
      }
      // Media bindings (null for an unusable one: purged below as 'unbound').
      for (const [key, binding] of Object.entries(file.media)) {
        if (HEX64.test(key) && !this._admitted.has(key)) this._media.set(key, binding)
      }
      this._revokedCreators = file.revokedCreators
      this._goneRoots = file.goneRoots
      this._groupHeaders = file.groupHeaders
      // The roots whose denials were lost are not known, so admission stays
      // closed until the operator clears the mark with the seeder stopped.
      if (file.denialsLost) this._denialNotKept('admitted.json')
      for (const [key, binding] of Object.entries(file.groups)) {
        if (HEX64.test(key) && !this._admitted.has(key) && !this._media.has(key)) this._groups.set(key, binding)
      }
      // Header stub rows load now, so every persist of steps 3a to 3c keeps
      // them; step 3d judges them.
      for (const r of file.headerStubs) this._headerStubs.set(r.group + ':' + r.key, { ...r, dropping: false })
      // The stored moderation snapshot, read under the lock like
      // admitted.json and kept only when it verifies for the association
      // (createBlocklistState ignores anything else). An unreadable file is
      // read from the copy writeBlocklist keeps; with no copy, new admissions
      // are held until a verified snapshot arrives (serving without knowing
      // what is blocked could hand out a blocked diary). If it cannot be
      // moved aside the start fails.
      let unreadable = false
      const state = createBlocklistState({
        association: this.association,
        load: () => readSnapshot(this.dataDir, {
          onUnreadable: (aside, restored) => {
            unreadable = true
            this.log({ event: 'warning', reason: aside === null ? 'blocklist-missing' : 'blocklist-unreadable', aside, restored })
          }
        }),
        save: (snapshot) => this._saveBlocklist(snapshot),
        // The hidden-posts list (#225) beside it, in hidden-posts.json. An
        // unreadable file with no usable copy reads as absent and holds
        // nothing back: hidden posts may be fetched again until a peer
        // hands the newest list over (channel 2), which hides them again.
        loadHidden: () => {
          const data = readHiddenList(this.dataDir, {
            onUnreadable: (aside, restored) => {
              this.log({ event: 'warning', reason: aside === null ? 'hidden-posts-missing' : 'hidden-posts-unreadable', aside, restored })
            }
          })
          return data === null ? null : data.snapshot
        },
        saveHidden: (list) => this._saveHiddenList(list)
      })
      try {
        await state.ready()
      } catch {
        throw new Error('lista de bloqueio ilegível')
      }
      // Decided once the state is loaded: a copy that does not verify leaves
      // no list either, and a torn file kept aside by an earlier start
      // still says a list existed.
      this._blocklistHeld = (unreadable || hasUnreadableBlocklist(this.dataDir)) && state.current() === null
      this._blocklist = state
      // The seeder revocation list (#68), in revoked-seeders.json, kept only
      // when it verifies. A lost list holds nothing back (no _blocklistHeld):
      // a revoked seeder peer is accepted again until a peer hands the
      // newest list over on channel 3.
      const revoked = createRevokedSeedersState({
        association: this.association,
        load: () => {
          const data = readRevokedSeeders(this.dataDir, {
            onUnreadable: (aside, restored) => {
              this.log({ event: 'warning', reason: aside === null ? 'revoked-seeders-missing' : 'revoked-seeders-unreadable', aside, restored })
            }
          })
          return data === null ? null : data.snapshot
        },
        save: (list) => this._saveRevokedSeeders(list)
      })
      try {
        await revoked.ready()
      } catch {
        throw new Error('lista de semeadores revogados ilegível')
      }
      this._revokedSeeders = revoked
      // Not a reason to refuse the start: this process is how members learn
      // the list, and how a later list that lifts the revocation arrives.
      if (revoked.revoked().has(b4a.toString(this._keyPair.publicKey, 'hex'))) this.log({ event: 'error', reason: 'seeder-revoked' })
      // Stamp rows of diaries already blocked: a stop between a snapshot's
      // save and its prune, or an older build, left them.
      this._dropBlockedStamps()
      this.qstore = await openQuarantine(this.dataDir)

      marks.state = Date.now()
      // Step 3: re-gate every stored replica before anything can serve it.
      // Ready-event core counts are fixed at the end of this step (media at
      // the end of 3b, groups at the end of 3c), all before step 4, so they
      // describe the re-gate alone.
      diariesBefore = this._admitted.size
      const survivors = []
      for (const key of [...this._admitted.keys()]) {
        const core = await openReplica(this.store, key)
        let reason = null
        const judged = {}
        // A blocked author takes the fork path (rejected, purged, un-listed),
        // never _drop: _drop returns for a key not in _served (it is only
        // filled in step 4). A revoked issuer surfaces through localVerdict.
        if (this._isBlocked(key)) {
          reason = 'blocked'
          // A creator both blocked and from a revoked issuer: lifting only
          // the block must not bring back the roots it bound (_noteGoneRoot).
          if (core.fork === 0 && core.contiguousLength > 0 && await localVerdict(core, key, this.association, this._certOpts(), judged) === 'revoked-issuer') {
            this._noteRevokedCreator(key, judged.cert)
          }
        } else if (core.fork !== 0) reason = 'fork'
        else if (core.contiguousLength === 0) reason = 'no-cert'
        else if (this._overQuota(core)) reason = 'quota' // item 5: before any serve/join
        else reason = await localVerdict(core, key, this.association, this._certOpts(), judged)
        if (reason === null && survivors.length < this.maxServed) {
          this._forgetRevoked(key)
          survivors.push([key, core, judged.cert])
          continue
        }
        // Capacity (M1): a listed log beyond maxServed is purged through the
        // same path, so a restart always comes back under the cap.
        if (reason === null) this.log({ event: 'warning', key, reason: 'seeder-full' })
        else this.log({ event: 'rejected', key, reason })
        if (reason === 'revoked-issuer') this._noteRevokedCreator(key, judged.cert)
        try {
          if (reason === 'blocked') await this._purgeMomentBlobs(key)
          await this._purge(key)
        } catch {
          throw new Error('falha ao limpar diário rejeitado: ' + key8(key))
        }
        this._admitted.delete(key)
        await this._persist()
      }

      diariesKept = survivors.length
      marks.diaries = Date.now()
      // Step 3b: re-gate every listed media core the same way, once the
      // diaries are settled: its diary must have survived (else 'unbound'),
      // the core must not be forked, must hold its header, be within the
      // media quota and its block 0 must be a header naming that diary.
      // Failures are purged BEFORE they leave the file (R6.1 order).
      mediaBefore = this._media.size
      const mediaSurvivors = []
      const kept = new Set(survivors.map(([key]) => key))
      for (const [key, binding] of [...this._media]) {
        const diary = binding === null ? null : binding.diary
        let reason = null
        let core = null
        if (diary === null || !kept.has(diary)) reason = 'unbound'
        else {
          core = await openMediaReplica(this.store, key)
          if (core.fork !== 0) reason = 'fork'
          else if (core.contiguousLength === 0) reason = 'no-header'
          else if (this._overMediaQuota(core)) reason = 'quota'
          else reason = await localMediaVerdict(core, diary)
        }
        if (reason === null && mediaSurvivors.length < this.maxMedia) {
          mediaSurvivors.push([key, diary, core])
          continue
        }
        if (reason === null) this.log({ event: 'warning', key, reason: 'media-full' })
        else this.log({ event: 'media-rejected', key, diary, reason })
        try {
          await this._purge(key)
        } catch {
          throw new Error('falha ao limpar mídia rejeitada: ' + key8(key))
        }
        this._media.delete(key)
        await this._persist()
      }

      mediaKept = mediaSurvivors.length
      marks.media = Date.now()
      // Step 3c: listed group cores, the same way (header comment). A writer
      // needs its diary to have survived; a root its creator or a listed
      // writer of the group whose diary survived. A root key in the
      // snapshot takes its group down. The stored block 0 must be the header
      // the binding names.
      groupsBefore = this._groups.size
      const groupSurvivors = []
      const perGroup = new Map()
      let provisionalRoot = false
      const perDiary = new Map() // diary -> { total, roots, groups: Map(group -> writers) }
      // A root's creator supports it only if it bound the root (_rootBound),
      // which its scan tells: until then the root is provisional.
      const supported = (key, binding) => {
        if (key !== binding.group) return kept.has(binding.diary)
        for (const [k, b] of this._groups) {
          if (k !== key && b !== null && b.group === key && kept.has(b.diary)) return true
        }
        // Live joins are known only after the scans, which run after this
        // step: a root admitted through a member's join whose writer never
        // completed would be lost for good if purged now. It stays while
        // any unblocked diary survived, and is judged after the scans.
        for (const d of kept) {
          if (!this._isBlocked(d)) {
            provisionalRoot = true
            return true
          }
        }
        return false
      }
      // Roots whose kept entry is in force are judged before any note of
      // this pass: a note for another root of the same creator may evict
      // that entry (_noteGoneRoot), and the root must still go.
      const heldAtStart = new Map()
      for (const [key, binding] of this._groups) {
        if (binding !== null && key === binding.group && this._goneRootReason(key) !== null) heldAtStart.set(key, this._goneRootReason(key))
      }
      for (const [key, binding] of [...this._groups]) {
        let reason = null
        let core = null
        let raw = null
        if (binding === null || !supported(key, binding)) reason = 'unbound'
        else if (this._isBlocked(binding.group)) reason = 'group-blocked'
        else if (heldAtStart.has(key)) reason = heldAtStart.get(key)
        // An earlier root of this pass may have recorded a revoked issuer
        // (_rootGone) that puts this root's kept entry in force.
        else if (key === binding.group && this._goneRootReason(key) !== null) reason = this._goneRootReason(key)
        else if (key === binding.group && this._rootGone(key) !== null) {
          reason = this._rootGone(key)
          this._noteGoneRoot(key, binding.diary, reason)
        } else {
          core = await openMediaReplica(this.store, key)
          if (core.fork !== 0) reason = 'fork'
          else if (core.contiguousLength === 0) reason = 'no-header'
          else if (this._groupOverQuota(key === binding.group || binding.cut === undefined ? null : binding.cut, core)) reason = 'quota'
          else ({ reason, raw } = await localGroupVerdict(core, key, binding, this._groupVisibility(binding.group)))
        }
        if (reason === null && (groupSurvivors.length >= this.maxGroupCores || (perGroup.get(binding.group) || 0) >= this.maxGroupWriters)) reason = 'group-full'
        // The per-diary budget restored: writers under their diary, roots
        // under the diary charged with them (`by`; none for an old entry).
        const isRoot = reason === null && key === binding.group
        const chargedTo = reason !== null ? null : isRoot ? (binding.by || null) : binding.diary
        let held = null
        if (chargedTo !== null) {
          held = perDiary.get(chargedTo) || { total: 0, roots: 0, groups: new Map() }
          if (held.total >= MAX_GROUP_CORES_PER_DIARY) reason = 'group-full'
          else if (isRoot ? held.roots >= MAX_GROUPS_PER_DIARY : (held.groups.get(binding.group) || 0) >= MAX_GROUP_HELD_PER_DIARY) reason = 'group-full'
        }
        if (reason === null) {
          if (held !== null) {
            held.total++
            if (isRoot) held.roots++
            else held.groups.set(binding.group, (held.groups.get(binding.group) || 0) + 1)
            perDiary.set(chargedTo, held)
          }
          perGroup.set(binding.group, (perGroup.get(binding.group) || 0) + 1)
          groupSurvivors.push([key, binding, core, raw])
          continue
        }
        if (core !== null) await core.close().catch(noop)
        this._noteDroppedRoot(key, binding, reason)
        this.log({ event: 'group-rejected', key, diary: binding === null ? null : binding.diary, group: binding === null ? null : binding.group, reason })
        try {
          await this._purge(key)
        } catch {
          throw new Error('falha ao limpar núcleo de grupo rejeitado: ' + key8(key))
        }
        this._groups.delete(key)
        await this._persist()
      }
      // A later root of the pass above may have recorded its creator's
      // revoked issuer (_rootGone), which puts in force the kept entry of a
      // root already accepted: it goes like a refused one, before anything
      // is served.
      for (let i = groupSurvivors.length - 1; i >= 0; i--) {
        const [key, binding, core] = groupSurvivors[i]
        const reason = key === binding.group ? this._goneRootReason(key) : null
        if (reason === null) continue
        groupSurvivors.splice(i, 1)
        await core.close().catch(noop)
        this._noteDroppedRoot(key, binding, reason)
        this.log({ event: 'group-rejected', key, diary: binding.diary, group: binding.group, reason })
        try {
          await this._purge(key)
        } catch {
          throw new Error('falha ao limpar núcleo de grupo rejeitado: ' + key8(key))
        }
        this._groups.delete(key)
        await this._persist()
      }

      groupsKept = groupSurvivors.length
      // Step 3d: header stub rows (#350), once every other role is settled.
      await this._restoreHeaderStubs(kept)
      marks.groups = Date.now()
      // Step 4: watchers and live downloads (no swarm yet). A persisted
      // binding is served right away: the scan of its diary (from the
      // accepting point of step 5) only confirms or drops it, it never has
      // to rediscover it. The
      // startup set of the engagement index exists BEFORE anything is
      // served: growth during step 5 may already queue an index pass, and
      // a pass that pauses at the cap must still count as covered.
      this._indexStartup = new Set(survivors.map(([key]) => key))
      this._topicStartup = new Set(survivors.map(([key]) => key))
      this._feiraStartup = new Set(survivors.map(([key]) => key))
      if (provisionalRoot) this._groupRootStartup = new Set(survivors.map(([key]) => key))
      // Each diary first clears what its stored tombstones delete (and the
      // ranges they list in its bound media cores), before any download
      // or peer can bring those bytes back.
      for (const [key, core, cert0] of survivors) this._serve(key, core, { regate: false, cert0 })
      await Promise.all(survivors.map(([key]) => this._served.has(key) ? this._served.get(key).prepared : null))
      for (const [key, diary, core] of mediaSurvivors) this._serveMedia(key, diary, core, { headerOk: true })
      await Promise.all(mediaSurvivors.map(([key]) => this._mediaServed.has(key) ? this._mediaServed.get(key).prepared : null))
      for (const [key, binding, core, raw] of groupSurvivors) {
        if (key === binding.group) {
          this._groupIndex.setHeader(key, decodeBlock(raw))
          this._keepGroupHeader(key, decodeBlock(raw))
        }
        this._serveGroup(key, binding, core, { headerOk: true, restored: true })
        if (key === binding.group && !this._served.has(binding.diary)) this._indexKeptRoot(key, false)
      }
      // A writer served after its root's header was first recorded in this
      // loop was gated without the root's visibility. Awaited, so a writer
      // whose box no longer matches is dropped before external streams are
      // accepted below.
      const rechecks = []
      for (const group of new Set(groupSurvivors.map(([, binding]) => binding.group))) {
        const visibility = this._groupVisibility(group)
        if (visibility !== null) rechecks.push(this._recheckGroupBoxes(group, visibility))
      }
      await Promise.all(rechecks)
      for (const k of [...this._groupHeaders.keys()]) this._pruneGroupHeader(k)
      // The storage budget, before the swarm: the runtime pass over the
      // stored signed sizes, so a restart with a smaller budget comes back
      // under it, and its purges finish first (a failure fails the start
      // and keeps the victim listed for the next one).
      this._storageArmed = true
      const servedBefore = [this._served.size, this._mediaServed.size, this._groupServed.size]
      this._storagePass()
      diariesKept -= servedBefore[0] - this._served.size
      mediaKept -= servedBefore[1] - this._mediaServed.size
      groupsKept -= servedBefore[2] - this._groupServed.size
      await Promise.all([...this._drops.values()])
      if (this.fatal) throw new Error('falha ao limpar núcleos na partida')

      marks.prepare = Date.now()
      // Step 5: the swarm, with the seeder's Noise key pair.
      this.topic = topicFor(this.association)
      this.swarm = createSwarm({ bootstrap: this.bootstrap, keyPair: this._keyPair, host: this.host })
      marks.swarm = Date.now()
      this.swarm.on('connection', (socket) => this._onConnection(socket))
      // Every core is re-gated and prepared and the swarm exists: app
      // clients are served from here, as swarm peers already are during the
      // flush. A failure from here on goes through close(), which closes
      // the external streams accepted meanwhile. The background passes start
      // here too, so the index answers fill while the DHT join runs.
      if (!this._closing) {
        this._accepting = true
        this._startPasses()
        this._startCertTimer()
      }
      marks.accepting = Date.now()
      // Only the rendezvous topic is awaited: members find the seeder
      // through it. The discovery key of every surviving core is joined
      // after it, in the background (_joinCores), since that flush grows
      // with the number of cores (over a minute for about 300).
      const startupCores = [
        ...survivors.map(([key, core]) => [this._served, key, core]),
        ...mediaSurvivors.map(([key, , core]) => [this._mediaServed, key, core]),
        ...groupSurvivors.map(([key, , core]) => [this._groupServed, key, core])
      ]
      const done = this.store.findingPeers()
      try {
        if (this.flushHook) await this.flushHook()
        await joinAndFlush(this.swarm, [this.topic])
        marks.flush = Date.now()
        if (this._closing) throw new Error('semeador encerrado')
      } catch (err) {
        done()
        throw err
      }
      this._stopRediscovery = startRediscovery(this.swarm, [this.topic], {
        intervalMs: REDISCOVER_MS,
        hasPeer: () => this.swarm.connections.size > 0
      })
      this._joinCores(startupCores, done)
    } catch (err) {
      await this.close()
      throw err
    }

    const topic = b4a.toString(this.topic, 'hex')
    const admitted = this.admittedKeys()
    this._ready = true
    const phases = startupPhases(marks)
    // kept is the survivors of that re-gate step, less the cores the
    // startup storage pass dropped. dropped is the size before the step
    // minus kept. Both only drop keys the step walked, so dropped is >= 0
    // with no clamp. A diary admitted or dropped while the swarm
    // flushes is not part of these counts.
    const cores = {
      diaries: { kept: diariesKept, dropped: diariesBefore - diariesKept },
      media: { kept: mediaKept, dropped: mediaBefore - mediaKept },
      groups: { kept: groupsKept, dropped: groupsBefore - groupsKept }
    }
    this.log({ event: 'ready', topic, admitted, phases, cores, at: Date.now() })
    return { topic, admitted }
  }

  // Background passes, started (never awaited) at the accepting point of
  // start(): scan every served diary for media-core records, one diary at a
  // time (_scanQueue), and index it on the separate index queue (`indexing`
  // stays true until every diary served at start had its first index pass).
  _startPasses () {
    this._passesStarted = true
    for (const [key, entry] of this._served) {
      this._scanDiary(key, entry)
      this._indexDiary(key, entry)
      this._topicDiary(key, entry)
      this._feiraDiary(key, entry)
    }
  }

  // After the rendezvous flush: the discovery key of every startup survivor
  // ([served map, key, core]) still served, joined and flushed in the
  // background; `done` (the startup findingPeers) is called when that flush
  // settles. A core admitted at runtime joins its own topic once prepared
  // (joinAndFlush skips a joined one) and a dropped one leaves it. A failed
  // flush keeps the topics joined: hyperswarm announces them again on its
  // own refresh.
  _joinCores (startupCores, done) {
    const t0 = Date.now()
    const run = async () => {
      if (this.joinCoresHook) await this.joinCoresHook()
      if (this._closing) return null
      const topics = []
      for (const [served, key, core] of startupCores) {
        const entry = served.get(key)
        if (entry && !entry.dropped) topics.push(core.discoveryKey)
      }
      await joinAndFlush(this.swarm, topics)
      return topics.length
    }
    run().then((topics) => {
      if (topics !== null && !this._closing) this.log({ event: 'cores-joined', topics, ms: Date.now() - t0 })
    }, () => {
      if (!this._closing) this.log({ event: 'cores-join-failed', ms: Date.now() - t0 })
    }).finally(done).catch(noop)
  }

  mediaKeys () {
    return [...this._media.keys()]
  }

  // Whether acceptStream would take a stream now: true from the accepting
  // point of start() (before stats().status turns 'ok') until close().
  accepting () {
    return this._accepting === true && !this._closing
  }

  // Aggregate state for the health endpoint: counts and sizes only, never a
  // key, a certificate, an address or a block. status is 'starting' until
  // start() completes, 'ok' while serving and 'closing' from close() on.
  // activeDay/activeWeek (lib/activity.js) are approximate: a diary first
  // admitted in this run counts once its signed length arrives, a dropped
  // diary leaves the counts at once and a restart zeroes them.
  stats () {
    let blocks = 0
    let bytes = 0
    for (const entry of this._served.values()) {
      blocks += entry.present
      bytes += entry.core.byteLength
    }
    let mediaBytes = 0
    for (const entry of this._mediaServed.values()) mediaBytes += entry.core.byteLength
    const swarm = this.swarm ? this.swarm.connections.size : 0
    const storage = this._storage.stats()
    return {
      status: this._closing ? 'closing' : (this._ready ? 'ok' : 'starting'),
      admitted: this._admitted.size,
      dropping: this._dropping.size,
      ...countActive(this._served.values(), Date.now()),
      blocks,
      bytes,
      connections: swarm + this._externalSlots.size,
      swarm,
      external: this._externalSlots.size,
      maxConnections: this.maxConnections,
      maxExternal: this.maxExternal,
      peers: this._peers.size,
      firewalled: this.swarm ? this.swarm.dht.firewalled : null,
      blocked: this._blocklist ? this._blocklist.blocked().size : 0,
      blocklistSeq: this._blocklist && this._blocklist.current() ? this._blocklist.current().seq : 0,
      blocklistHeld: this._blocklistHeld,
      mediaCores: this._media.size,
      mediaBytes,
      groupCores: this._groups.size,
      storage: { used: storage.used, budget: storage.budget, reserve: storage.reserve, dropped: this._storageDropped },
      indexRecords: this._index.stats().records,
      indexSaturated: this._index.stats().saturated,
      topicPosts: this._topics.stats().posts,
      topicSaturated: this._topics.stats().saturated
    }
  }

  // The Feira counts, kept out of stats(): the /health body and its key
  // list are a contract (apps/cli/lib/health.js), and adding a field there
  // is its own change.
  feiraStats () {
    const s = this._feira.stats()
    return { feiraListings: s.stateListings, feiraIndexed: s.entries, feiraRatings: s.ratings }
  }

  trendStats () {
    const { posts, saturated } = this._trend.stats()
    return { trendPosts: posts, trendSaturated: saturated }
  }

  // (a) The announced certificate is checked synchronously BEFORE anything
  // is queued (review item 1), so a flood of announces never grows memory.
  // The per-peer rate limit runs before the signature check, and a peer
  // whose certificates keep failing is dropped (H3), so a dropped peer
  // costs no further verify.
  admit (key, cert, peer) {
    if (this._closing || peer.seederDropped) return Promise.resolve()
    if (!this._takeAnnounceToken(peer)) {
      this._dropPeer(peer, 'announce-rate')
      return Promise.resolve()
    }
    if (typeof key !== 'string' || !HEX64.test(key)) {
      this._reject(peer, String(key), 'malformed')
      this._badAnnounce(peer)
      return Promise.resolve()
    }
    const r = certForKey(cert, key, this.association, this._certOpts())
    if (!r.ok) {
      this._reject(peer, key, r.reason)
      // A certificate from a revoked issuer is a moderation outcome, like a
      // blocked author: an honest member re-announcing it is not misbehaving.
      if (r.reason !== 'revoked-issuer') this._badAnnounce(peer)
      else {
        // A first refusal is a moderation outcome; the same key again from
        // the same peer is a replay, so it counts like a bad announce.
        if (!peer.revokedSeen) peer.revokedSeen = new Set()
        if (peer.revokedSeen.has(key)) this._badAnnounce(peer)
        else if (peer.revokedSeen.size < 256) peer.revokedSeen.add(key)
      }
      return Promise.resolve()
    }
    // A blocked author is refused before anything is queued or fetched (no
    // quarantine core is opened for it).
    if (this._isBlocked(key)) {
      this._reject(peer, key, 'blocked')
      return Promise.resolve()
    }
    return this._enqueue(key, cert, peer)
  }

  // Token bucket per peer: announceBurst tokens, refilled at announceRate/s.
  _takeAnnounceToken (peer) {
    const now = clock.now() // monotonic: a wall-clock step must not drain the bucket
    if (!peer.announceBucket) peer.announceBucket = { tokens: this.announceBurst, at: now }
    const b = peer.announceBucket
    b.tokens = Math.min(this.announceBurst, b.tokens + (now - b.at) * this.announceRate / 1000)
    b.at = now
    if (b.tokens < 1) return false
    b.tokens -= 1
    return true
  }

  _badAnnounce (peer) {
    peer.badAnnounces = (peer.badAnnounces || 0) + 1
    if (peer.badAnnounces >= this.maxBadAnnounces) this._dropPeer(peer, 'bad-announces')
  }

  _dropPeer (peer, reason) {
    if (peer.seederDropped) return
    peer.seederDropped = true
    this.log({ event: 'peer-dropped', peerKey: peer.peerKey, reason })
    peer.socket.destroy()
  }

  async _admitNow (key, cert, peer, onFetch = noop) {
    if (this._closing) return

    // A drop in progress wins over this announce: its purge completes (and
    // the key leaves dropping) before the key is looked at again, and then
    // only through the full quarantine gate.
    while (this._drops.has(key)) await this._drops.get(key)
    if (this._closing) return

    // The admission step itself is tracked so a drop that starts meanwhile
    // waits for it (and only for it, never for queued announces).
    const work = this._admitGated(key, cert, peer, onFetch)
    this._inflight.set(key, work)
    try {
      return await work
    } finally {
      if (this._inflight.get(key) === work) this._inflight.delete(key)
    }
  }

  // Outcomes marked `shared` do not depend on the announcer's socket, so the
  // per-key queue may hand them to waiters (M2): admitted, and a rejection
  // of a certificate found in block 0.
  async _admitGated (key, cert, peer, onFetch) {
    // (b) already admitted: idempotent answer.
    const served = this._served.get(key)
    if (this._admitted.has(key) && served) {
      const length = served.present
      peer.send({ type: 'admitted', key, length })
      return { type: 'admitted', length, shared: true }
    }
    // The list was lost: nothing new is admitted until a verified one arrives.
    // After (b) on purpose: a diary already served is re-announced by its
    // member on every connection, and a rejection would end that sync.
    if (this._blocklistHeld) return this._reject(peer, key, 'blocklist-pending')
    // Being purged with no drop to wait on: the purge failed and the seeder
    // is closing (fatal); never re-admit over it.
    if (this._dropping.has(key) || this._admitted.has(key)) return
    // A bound (or binding) media core is never a diary: its block 0 is a
    // media header, not a certificate. Refusing here (instead of letting the
    // gate find out) keeps the two admission paths from fetching the same
    // key through the quarantine at once (_admitMedia checks the reverse).
    if (this._media.has(key) || this._mediaDropping.has(key) || this._mediaReserved.has(key) || this._isGroupKey(key) || this._stubCores.has(key)) {
      return this._reject(peer, key, 'not-in-log')
    }
    if (!this._peers.has(peer)) return
    // Inventory cap (review item 4a): a seeder serving MAX_INVENTORY logs
    // could no longer send a valid hello, so it refuses further admissions.
    // The slot is reserved synchronously, before the first await (M1), so
    // concurrent admissions for different keys never overshoot the cap.
    if (this._served.size + this._reserved.size >= this.maxServed) return this._reject(peer, key, 'seeder-full')
    // Storage budget: no block 0 is fetched while nothing could fit.
    if (!this._storage.room() || !this._storage.memberRoom(key)) return this._reject(peer, key, 'storage-full')
    this._reserved.add(key)
    try {
      return await this._admitReserved(key, cert, peer, onFetch)
    } finally {
      this._reserved.delete(key)
      this._storage.unreserve(key)
    }
  }

  async _admitReserved (key, cert, peer, onFetch) {
    // (c) remote gate through the quarantine store, attached to P and to
    // every other announcer of the key queued meanwhile (onFetch, M2), so
    // any honest announcer can supply block 0.
    let res
    try {
      const fetch = startQuarantineFetch(this.qstore, key, [peer.socket], GATE_TIMEOUT_MS)
      onFetch(fetch)
      try {
        res = await fetch.promise
      } finally {
        onFetch(null)
      }
    } catch {
      if (!this._closing) this._fatal(key)
      return
    }
    if (this.gateHook) await this.gateHook(key)
    if (this._closing) return
    if (res.error) return this._reject(peer, key, 'timeout')
    // A snapshot adopted while the fetch ran (C6): _drop cannot reach a key
    // that is not served yet, so every await below is followed by a re-check.
    if (this._isBlocked(key)) return this._reject(peer, key, 'blocked')
    const verdict = gateVerdict(res.raw, key, this.association, this._certOpts())
    if (verdict !== null) {
      const out = this._reject(peer, key, verdict)
      if (verdict !== 'not-in-log' && verdict !== UNSUPPORTED_CERT_VERSION) out.shared = true
      return out
    }
    // Log quota (S3): the signed length and byteLength the quarantine core
    // learned with block 0 are checked before anything is opened in the main
    // store (an oversized block 0 itself is 'not-in-log': decodeBlock refuses
    // it).
    if (this._overQuota(res)) return this._reject(peer, key, 'quota')
    // The signed sizes are charged against the storage budget before
    // anything is persisted, so concurrent admissions never overshoot it.
    if (!this._storage.reserveCharge(key, coreCharge(res), key)) return this._reject(peer, key, 'storage-full')
    // Re-check the cap right before admitting (defence in depth, M1).
    if (this._served.size >= this.maxServed) return this._reject(peer, key, 'seeder-full')

    // (d) admit: persist BEFORE the main store opens the key. A failure after
    // admitted.set (persist throwing, e.g. ENOSPC, or openReplica throwing)
    // rolls the admission back: the key leaves the map, the file is rewritten
    // best-effort and the announcer gets 'admission-failed'; a later announce
    // runs the full gate again. A failure in the open step (S7) may have left
    // the core stored (corestore serves any stored core), so when the storage
    // holds it the replica is purged first; a purge failure is fatal like
    // every other and the key stays listed for the next start to re-gate and
    // purge it. (A core that was never stored is not purged: opening a fresh
    // session only to purge it races with the announcer's replication.)
    this._admitted.set(key, cert)
    let core
    let opening = false
    try {
      if (this.admitHook) await this.admitHook(key, 'persist')
      const before = this._blockedReason(key, res.raw)
      if (before !== null) {
        // Nothing persisted or opened yet: un-admit in memory only.
        this._admitted.delete(key)
        if (this._closing) return
        return this._reject(peer, key, before)
      }
      await this._persist()
      if (this._closing) return
      opening = true
      if (this.admitHook) await this.admitHook(key, 'open')
      core = await openReplica(this.store, key)
    } catch {
      if (opening) {
        try {
          if (await this._stored(key)) await this._purge(key)
        } catch {
          if (!this._closing) this._fatal(key)
          return
        }
      }
      this._admitted.delete(key)
      this._storage.release(key)
      await this._persist().catch(noop)
      if (this._closing) return
      return this._reject(peer, key, 'admission-failed')
    }
    if (this._closing) return
    const after = this._blockedReason(key, res.raw)
    if (after !== null) {
      // Adopted while persisting or opening: the key is listed and its core
      // open but not served. Close, purge (a failure is fatal and keeps it
      // listed for the next start), un-admit, persist, then refuse.
      await core.close().catch(noop)
      try {
        if (await this._stored(key)) {
          if (this._isBlocked(key)) await this._purgeMomentBlobs(key)
          await this._purge(key)
        }
      } catch {
        if (!this._closing) this._fatal(key)
        return
      }
      this._admitted.delete(key)
      this._storage.release(key)
      await this._persist().catch(noop)
      if (this._closing) return
      return this._reject(peer, key, after)
    }
    // The main replica may still be empty here while res.length is the
    // signed length the quarantine verified: the history up to it was
    // written before this admission and must never become a push.
    this._serve(key, core, { regate: true, pushFrom: Math.max(core.length, res.length) })
    // A resumed main-store core already over the quota was dropped inside
    // _serve (rejected sent, purge under way): no join, no admitted (item 6).
    const entry = this._served.get(key)
    if (!entry || entry.dropped) return { type: 'rejected', reason: 'quota' }
    await entry.prepared
    if (this._closing || entry.dropped || this._served.get(key) !== entry) return
    this.swarm.join(core.discoveryKey, { server: true, client: true })
    const length = entry.present
    peer.send({ type: 'admitted', key, length })
    this.log({ event: 'admitted', key, length })
    return { type: 'admitted', length, shared: true }
  }

  _isBlocked (key) {
    return this._blocklist !== null && this._blocklist.blocked().has(key)
  }

  // Options for every certificate check: the revoked issuers of the current
  // snapshot (none before start).
  _certOpts () {
    return { revokedIssuers: this._blocklist ? this._blocklist.revokedIssuers() : new Set() }
  }

  // Re-check of an admission in flight against the snapshot current now:
  // 'blocked', 'revoked-issuer' (block 0 from a now revoked issuer) or null.
  _blockedReason (key, raw) {
    if (this._isBlocked(key)) return 'blocked'
    return gateVerdict(raw, key, this.association, this._certOpts()) === 'revoked-issuer' ? 'revoked-issuer' : null
  }

  _reject (peer, key, reason) {
    peer.send({ type: 'rejected', key, reason })
    this.log({ event: 'rejected', key, reason })
    return { type: 'rejected', reason }
  }

  _overQuota ({ length, byteLength }) {
    return length > this.maxLogBlocks || byteLength > this.maxLogBytes
  }

  // A group core's log quota at admission and restore: the whole log's or,
  // for a writer cut at `cut`, the blocks it keeps below the cut (its bytes
  // and the blocks it keeps past the cut count as they are read,
  // _cutGroupCore).
  _groupOverQuota (cut, { length, byteLength }) {
    if (cut === null) return this._overQuota({ length, byteLength })
    return Math.min(keptBelow(cut), length) > this.maxLogBlocks
  }

  // A group core is charged at most the log quota: a cut writer keeps no
  // more than that of a longer signed log (_groupKeptOver).
  _groupCharge (sizes) {
    return coreCharge(sizes, { maxBytes: this.maxLogBytes, maxBlocks: this.maxLogBlocks })
  }

  // Growth past the storage budget or past a member's fair share queues
  // one drop pass; several appends in the same tick share it.
  _storageCheck () {
    if (!this._storageArmed || this._storagePassQueued || this._closing) return
    if (!this._storage.over() && !this._storage.capOver()) return
    this._storagePassQueued = true
    setImmediate(() => this._storagePass())
  }

  // First the fair shares: a member that its roots alone cannot bring back
  // under its share sheds its extras (_extraMedia), oldest first, before
  // anything else, so a kept core never costs the whole member. Then a
  // member past its share sheds the roots its joins brought in, largest
  // first, and goes itself only when its own cores still pass it
  // (storage-budget.js capVictims). Then the budget: every diary's extras,
  // largest first, then whole owners, roots first, then members, each the
  // largest first, until what is served fits the budget minus its reserve
  // (victims). All of it depends only on the stored signed sizes, the
  // persisted bindings and the admitted.json order, so start() runs the
  // same pass and a restart picks the same victims; a crash
  // mid-purge leaves a victim listed and the next start picks it again.
  // Not a moderation outcome: nothing is noted in revokedCreators, a
  // dropped root its creator bound keeps only that creator in goneRoots, as
  // for any drop (_noteDroppedRoot), and the member may be admitted again
  // once it fits.
  _storagePass () {
    this._storagePassQueued = false
    if (this._closing) return
    let dropped = 0
    const memberCap = this._storage.memberCap
    for (const { member, drop } of this._storage.capVictims()) {
      if (!drop) continue
      this._shedExtras(() => !this._storage.capVictims().some((v) => v.member === member && v.drop), { diary: member })
    }
    for (const { member, bytes, roots, drop, left } of this._storage.capVictims()) {
      this.log({ event: 'warning', key: member, reason: 'storage-member-over', bytes, cap: memberCap })
      for (const root of roots) {
        // An earlier drop's cascade may have taken it already.
        if (!this._groupServed.has(root.key)) continue
        dropped++
        this.log({ event: 'warning', key: root.key, reason: 'storage-full', bytes: root.bytes })
        this._dropGroup(root.key, 'storage-full')
      }
      if (drop) {
        dropped++
        this.log({ event: 'warning', key: member, reason: 'storage-full', bytes: left })
        this._dropOwner(member)
      }
    }
    let warned = false
    const overBudget = () => {
      if (warned) return
      warned = true
      const { used, budget } = this._storage.stats()
      this.log({ event: 'warning', reason: 'storage-over-budget', used, budget })
    }
    if (this._storage.over() && this._extraMedia().length > 0) {
      overBudget()
      this._shedExtras(() => this._storage.stats().served <= this._storage.limit, { order: 'largest' })
    }
    const order = new Map()
    for (const key of this._admitted.keys()) order.set(key, order.size)
    const victims = this._storage.victims((owner) => order.has(owner) ? order.get(owner) : -1)
    if (victims.length > 0) {
      overBudget()
      let fromBudget = 0
      for (const { owner, bytes } of victims) {
        // A drop's cascade can free more than its owner's charge (a root no
        // member supports any longer): stop once what is served fits.
        if (fromBudget > 0 && this._storage.stats().served <= this._storage.limit) break
        fromBudget++
        this.log({ event: 'warning', key: owner, reason: 'storage-full', bytes })
        this._dropOwner(owner)
      }
      dropped += fromBudget
    }
    this._storageDropped += dropped
  }

  // The extras of diary D (null: of every diary): its served bound media
  // cores outside its latest set. Once a scan pass has decided that set
  // (entry.latest not empty), it is the set itself: a core that just fell
  // out of it is an extra even while the new latest core is still being
  // fetched, so that core can take its slot or its share. Before the
  // diary's first pass (start(), which picks its victims from the persisted
  // bindings alone, so a restart sees the same extras) it is every core
  // past the newest MAX_MEDIA_CORES by binding seq (ties to the smaller
  // key).
  _extraMedia (diary = null) {
    const byDiary = new Map()
    for (const [key, binding] of this._media) {
      if (binding === null || !this._mediaServed.has(key)) continue
      if (diary !== null && binding.diary !== diary) continue
      let list = byDiary.get(binding.diary)
      if (list === undefined) byDiary.set(binding.diary, (list = []))
      list.push({ key, diary: binding.diary, seq: binding.seq })
    }
    const out = []
    for (const [owner, list] of byDiary) {
      const entry = this._served.get(owner)
      if (entry !== undefined && Array.isArray(entry.latest) && entry.latest.length > 0) {
        for (const x of list) if (!entry.latest.some((b) => b.key === x.key)) out.push(x)
        continue
      }
      list.sort((a, b) => (b.seq - a.seq) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      for (const x of list.slice(MAX_MEDIA_CORES)) out.push(x)
    }
    return out
  }

  _extrasCharge (diary) {
    let sum = 0
    for (const { key } of this._extraMedia(diary)) sum += coreCharge(this._mediaServed.get(key).core)
    return sum
  }

  // Drops extras (_extraMedia) with storage-full until done() holds, oldest
  // (lowest binding seq) or largest first, ties to the smaller key. Each
  // one is remembered as refused at its seq, so the diary does not fetch it
  // again in this serve (no purge and download loop). `except` is never
  // shed (the core just admitted). Returns done().
  _shedExtras (done, { diary = null, order = 'oldest', except = null } = {}) {
    let ok = done()
    if (ok) return true
    const extras = this._extraMedia(diary).filter((x) => x.key !== except)
    for (const x of extras) x.charge = order === 'largest' ? coreCharge(this._mediaServed.get(x.key).core) : 0
    extras.sort((a, b) => (order === 'largest' ? b.charge - a.charge : a.seq - b.seq) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    // The avatar is the most visible item, so it goes last.
    const avatar = (x) => {
      const e = this._served.get(x.diary)
      return e !== undefined && typeof e.avatarCore === 'string' && e.avatarCore === x.key
    }
    for (const x of [...extras.filter((x) => !avatar(x)), ...extras.filter(avatar)]) {
      if (!this._mediaServed.has(x.key)) continue
      const entry = this._served.get(x.diary)
      if (entry !== undefined && entry.refused instanceof Map) entry.refused.set(x.key, x.seq)
      this._dropMedia(x.key, 'storage-full')
      if ((ok = done())) break
    }
    return ok
  }

  // One owner out by the storage budget: a diary with what it brought, or
  // a root alone.
  _dropOwner (owner) {
    this._drop(owner, 'storage-full')
    // What _drop did not take: a root (its own owner, never a served
    // diary), or the cores of a diary that is no longer served itself.
    for (const key of this._storage.keysOf(owner)) {
      if (this._mediaServed.has(key)) this._dropMedia(key, 'storage-full')
      else if (this._groupServed.has(key)) this._dropGroup(key, 'storage-full')
    }
  }

  _serve (key, core, { regate, cert0 = null, pushFrom = core.length }) {
    // Media scan state (header comment): `scanned` is the next block to read
    // for media-core records (block 0 is the certificate), `decls` the
    // declared cores seen so far (key -> { seq, at }, newest seq; a seq/key
    // list, never the entries), `latest` the latest declared cores, `kept`
    // the older ones a live record shows ([{ key, seq }], decided by the
    // last pass that caught up on a regular diary; null while undecided,
    // _mediaWanted) and `refused` the declarations whose block 0 failed the
    // media gate, or whose fetch timed out outside `latest` (retried only
    // when re-declared at a newer seq, or on the next serve). Index state
    // (header comment): `indexed` is the next block the engagement index
    // reads, `indexPaused` that the index refused a record at that block
    // (cap reached) and the cursor waits there until room is freed. The
    // topic* fields are the same state for the topic search index, on its
    // own cursor. `pushNext` is the next block the push scanner reads: set
    // once here and only ever advanced, never by a rescan or an index
    // rebuild, so a block is pushed at most once per serve and history at
    // serve time never is.
    const entry = {
      core,
      download: null,
      stopFork: noop,
      stopGrow: noop,
      stopQuota: noop,
      gated: !regate,
      headerTimer: null, // the re-gate deadline of a replica served before its block 0 is local
      // The block-0 certificate the gate passed (judged again when the
      // diary is blocked, _drop).
      cert0,
      gating: false,
      dropped: false,
      scanned: 1,
      scanQueued: false,
      scanRetry: null, // pending retry timer of a failed block read
      scanRetries: 0, // failed passes in a row on the same block
      decls: new Map(),
      latest: [],
      kept: null,
      refused: new Map(),
      // Group scan state: `groupDecls` the newest group-join per writer
      // (writer -> { group, on, seq, at }), `groupLive` the joins kept under
      // MAX_GROUPS_PER_DIARY and the slot walk (writer -> { group, seq,
      // left }) and
      // `groupRefused` the joins whose core failed the gate (writer -> seq),
      // `groupBound` the newest on:true join of each root key G naming G
      // itself (G -> { group: G, seq, first }), which keeps binding after a
      // later on:false or a later on:true join of G into another group: one
      // entry per root key, so a creator cannot unbind its own root (and
      // escape its purge) by naming the root key as a writer elsewhere, and
      // the map grows no faster than groupDecls (`first`: the seq of its
      // first on:true join, which ranks its goneRoots entry); and
      // `groupWalks` the slot walk per group (group -> lib/group.js walk
      // state) over its group-join and group-cut records, which picks the
      // writers that count and keeps the newest on:true join of each
      // (groupWalkStep, liveGroupJoins), with `groupEvents` those records
      // per group in seq order, to step a walk again when a deleted one
      // arrives after the scan passed it.
      groupDecls: new Map(),
      groupBound: new Map(),
      groupWalks: new Map(),
      groupEvents: new Map(),
      groupLive: new Map(),
      groupRefused: new Map(),
      // Public share hint, rebuilt by every scan from block 1 (in memory
      // only): `shares` post seq -> the highest valid post-share seq the
      // scan read (lib/post-share.js), `sharesOverflow` that a share of a
      // post past POST_SHARES_PER_DIARY was refused. Tombstones never touch
      // it: postPublic checks the share is live when it reads, so a newer
      // tombstoned share hides the post (fails closed). `covers` post seq ->
      // the highest valid post-cover seq, the same way: a tombstoned newer
      // cover leaves the post without one. `edits` keeps the highest
      // post-edit seq; a tombstoned newer edit hides the post, and past the
      // cap (`editsOverflow`) a post with no recorded edit is hidden too.
      shares: new Map(),
      sharesOverflow: false,
      covers: new Map(),
      edits: new Map(),
      editsOverflow: false,
      indexed: 1,
      indexQueued: false,
      indexPaused: false,
      indexRetry: null,
      indexReadFailures: 0,
      topicIndexed: 1,
      topicQueued: false,
      topicPaused: false,
      topicRetry: null,
      topicReadFailures: 0,
      feiraIndexed: 1,
      feiraClosed: false,
      feiraOffers: new Map(),
      feiraQueued: false,
      feiraRetry: null,
      feiraReadFailures: 0,
      feiraRescan: null,
      feiraRescanAt: null,
      feiraRescanAsked: null,
      feiraRescanLevel: 0,
      feiraRescanLost: false,
      feiraRestore: false,
      // Deletion state, rebuilt by every scan from block 1 (in memory only):
      // `deleted` every seq a scanned tombstone removed (monotone: the index
      // cursors skip them), `tombstones` tombstone seq -> target seq and
      // `effective` its cached fold (what readers hide, for postBlock),
      // `media` tracked media core -> per-block counters (trackMedia,
      // mediaBump; at most MEDIA_TRACK_MAX cores),
      // `mediaRefs` post/profile seq -> the counted media it shows (cores
      // declared below it, tracked or not), `coreRefs` declared core -> how
      // many of those descriptors show it (refBump), `avatars` the last
      // MAX_MEDIA_BOUND profile versions scanned and not deleted, newest
      // first, as { seq, core } (noteAvatar, forgetAvatar), and `avatarCore`
      // the core of the avatar of the newest of them (`avatarSeq`; null
      // without one, or once every remembered version is deleted), ranked
      // first among kept cores,
      // `listingRoots` live listing seq -> its counted edits (countShown),
      // `mediaTombs` the tombstone seqs whose ranges are counted,
      // `mediaIrregular` that the log does something the counters cannot
      // follow (countShown, tombstoneIrregular: mediaRead then refuses all
      // of this diary's media until a re-serve), `mediaRecounts` how many
      // recounts this serve ran and `mediaRecounting` one is running.
      // `pageSeqs` the tombstone targets read as page-* records: never in
      // `deleted` nor `effective` (a delete of one has no effect).
      // `groupSeqs` the same for group-join, group-confirm and group-cut
      // records (docs/protocol.md "Deletion"). `grouped` that the diary is
      // group-bound (it holds a group record, or a group served here names
      // it), and `pageGuard` the download's tombstone target guard, which
      // then fetches each unheld target once (_prepareDiary).
      deleted: new Set(),
      tombstones: new Map(),
      effective: null,
      pageSeqs: new Set(),
      groupSeqs: new Set(),
      grouped: false,
      pageGuard: null,
      media: new Map(),
      mediaRefs: new Map(),
      coreRefs: new Map(),
      avatars: [],
      avatarCore: null,
      avatarSeq: -1,
      listingRoots: new Map(),
      mediaTombs: new Set(),
      // `thumbsOf` post seq -> the previews its post-thumbs shows and
      // `thumbTombs` tombstone seq -> the preview ranges it deleted with
      // the post (countShown, countTombstone).
      thumbsOf: new Map(),
      thumbTombs: new Map(),
      mediaIrregular: false,
      mediaRecounts: 0,
      mediaRecounting: false,
      // Byte deletion (in memory only, recomputed from the stored
      // tombstones at every serve): `gone` the target of every tombstone
      // read so far, effective or not (a hole there is known, so the scans
      // and the present length skip it), `excluded` every seq the readers'
      // fold has deleted in this serve (cleared, and left out of the
      // download; never shrinks, so a seq a later tombstone gives back is
      // not fetched again), `arrived` blocks downloaded above the scan
      // cursor (a tombstone among them is applied before the scan gets
      // there), `mediaStart` media core -> blocks the stored tombstones
      // delete (lib/deletion.js deletedRanges) or only hidden posts show
      // (_hiddenStart), for the cores bound at serve, `present` the
      // present length (lib/deletion.js; replaces
      // contiguousLength, which a clear pulls back) and `prepared` the
      // startup clear, before which nothing is downloaded.
      gone: new Set(),
      // `skipped` the tombstone targets the scan passed as holes, never read
      // in this serve: one a later tombstone gives back may be a live edit
      // the edit pointer never saw (_skippedLive).
      skipped: new Set(),
      excluded: new Set(),
      arrived: new Set(),
      // Posts the association hid (#225, _hidePosts): in `gone`, `excluded`
      // and `deleted` too. Never shrinks in a serve: an unhidden post comes
      // back on the next serve (a restart), when the sets are rebuilt.
      // `hiddenRanges` hidden post seq -> the media its post showed (read
      // from its block, or kept from an earlier run: keepHiddenMedia),
      // `hiddenMedia` record seq -> the ranges counted deleted for a hidden
      // post (countHidden) and `coversOf` post seq -> cover seq -> the
      // ranges that cover shows (countShown).
      hiddenSeqs: new Set(),
      hiddenRanges: new Map(),
      hiddenMedia: new Map(),
      coversOf: new Map(),
      mediaStart: new Map(),
      present: 0,
      // Discovery: `recentAt` the time of the newest post or repost in
      // effect the index scan read (ms, never later than the seeder clock
      // when it was read; 0 until then), `discoveryH` the tie-break hash.
      recentAt: 0,
      recent: [],
      discoveryH: null,
      prepared: null,
      clearing: null,
      clearAgain: false,
      // Irregular media clear without reading tombstones back (_noteTombstone,
      // _mediaGone): `tombMedia` tombstone seq -> the ranges it lists,
      // `tombMax` the highest tombstone seq learned, `tombNew` tombstones
      // learned since `irrMemo` (per-core blocks for one effective set) that
      // only add their own ranges, `irrDirty` that the memo must be rebuilt,
      // and `clearedEffective` the effective set already in `excluded`.
      tombMedia: new Map(),
      tombMax: -1,
      tombNew: [],
      irrDirty: true,
      irrMemo: null,
      clearedEffective: null,
      // Active-diary state (lib/activity.js; in memory only, never persisted
      // or logged): openReplica already awaited core.ready(), so core.length
      // is the stored signed length, and only growth past it counts.
      activityLength: core.length,
      activeAt: null,
      pushNext: pushFrom,
      pushQueued: false,
      pushRetry: null,
      pushReadFailures: 0
    }
    // Log quota on growth (S3): length/byteLength advance on the signed
    // upgrade ('append' fires) before the blocks arrive, so an admitted log
    // that grows past a limit is dropped before it is fetched. Registered
    // BEFORE the growth watcher (listeners run in registration order), and
    // _onGrow checks again, so nothing past the limit is ever advertised.
    const checkQuota = () => {
      if (entry.dropped || this._closing) return
      if (this._overQuota(core)) this._drop(key, 'quota')
      // The signed length grew: the committed follows may miss the new
      // blocks until the scan reaches them, so they are unpublished and
      // the pages they touch say incomplete (lib/notices.js).
      // The same growth marks the diary active (wall clock: the windows are
      // Brasília calendar days). The synchronous call at the end of _serve
      // sees core.length === activityLength, so a restore, a re-gate or a
      // rescan never counts.
      else if (this._served.get(key) === entry) {
        this._notices.markPending(key)
        this._postNotices.markPending(key)
        noteGrowth(entry, core.length, Date.now())
        this._storage.set(key, key, coreCharge(core))
        this._storageCheck()
      }
    }
    core.on('append', checkQuota)
    entry.stopQuota = () => core.off('append', checkQuota)
    entry.stopFork = watchFork(core, (reason) => this._drop(key, reason))
    this._served.set(key, entry)
    // Every serve scans from block 1: rebuild this author's follows from
    // scratch, invisible to pages until the scan reaches the signed length.
    this._notices.removeAuthor(key)
    this._notices.markPending(key)
    this._postNotices.removeAuthor(key)
    this._postNotices.markPending(key)
    checkQuota()
    if (entry.dropped) return
    // A peer that served block 0 to the quarantine and then withholds it
    // from the main store must not hold every group answer incomplete: past
    // the gate timeout the replica goes ('timeout') and the key returns only
    // through a new announce and the full quarantine gate.
    if (regate) {
      entry.headerTimer = setTimeout(() => {
        entry.headerTimer = null
        if (entry.dropped || entry.gated || entry.gating || this._closing || this._served.get(key) !== entry) return
        this._drop(key, 'timeout')
      }, this.regateTimeoutMs)
      if (entry.headerTimer.unref) entry.headerTimer.unref()
    }
    // _prepareDiary re-gates a replica that already holds block 0.
    entry.prepared = this._prepareBounded(key, entry, regate).catch(noop)
  }

  // At serve, before any media download range opens (_prepareMedia): the
  // blocks of the bound cores that only hidden posts (#225), their
  // post-thumbs and their covers show join `mediaStart`, so a restart never
  // fetches back what an earlier run cleared. A post's ranges come from its
  // block while still here, else from what was kept (entry.hiddenRanges);
  // a block a surviving record shows (lib/deletion.js liveMediaRefs) stays
  // out. `raw` is presentState's (raw[i] is block i, record null for a hole).
  _hiddenStart (entry, raw, listed, bound) {
    const recordAt = (seq) => seq < raw.length ? raw[seq].record : null
    const posts = new Set()
    const except = new Set()
    const ranges = []
    for (const seq of listed) {
      if (!Number.isSafeInteger(seq) || seq < 1) continue
      const block = recordAt(seq)
      if (block !== null && block.type !== 'post') continue
      posts.add(seq)
      except.add(seq)
      const copy = block === null ? null : validRecordCopy(block, seq)
      for (const r of copy !== null ? shownMedia(copy) : (entry.hiddenRanges.get(seq) || [])) ranges.push(r)
      const thumbs = validRecordCopy(recordAt(seq + 1), seq + 1)
      if (thumbs !== null && thumbs.type === 'post-thumbs') {
        except.add(seq + 1)
        for (const r of shownMedia(thumbs)) ranges.push(r)
      }
    }
    if (posts.size === 0) return
    for (const { seq, record } of raw) {
      if (record === null || record.type !== 'post-cover') continue
      const copy = validRecordCopy(record, seq)
      if (copy === null || !posts.has(copy.seq)) continue
      except.add(seq)
      for (const r of shownMedia(copy)) ranges.push(r)
    }
    const cores = new Set(bound)
    const live = mediaCoverage(liveMediaRefs(raw, except), cores)
    for (const { core, start, blocks } of ranges) {
      if (!cores.has(core)) continue
      if (!entry.mediaStart.has(core)) entry.mediaStart.set(core, new Set())
      const set = entry.mediaStart.get(core)
      for (let b = start; b < Math.min(start + blocks, MAX_MEDIA_BLOCKS); b++) {
        if (!coversBlock(live.get(core), b)) set.add(b)
      }
    }
  }

  // The download starts inside _prepareDiary, after the clear, so waiting
  // here keeps a diary's deleted bytes from being fetched back.
  async _prepareBounded (key, entry, regate) {
    while (this._preparing >= PREPARE_CONCURRENCY) {
      await new Promise((resolve) => this._prepareWaiters.push(resolve))
    }
    this._preparing++
    try {
      if (entry.dropped || this._closing || this._served.get(key) !== entry) return
      await this._prepareDiary(key, entry, regate)
    } finally {
      this._preparing--
      const next = this._prepareWaiters.shift()
      if (next) next()
    }
  }

  // Local reads only (lib/deletion.js presentState walks every stored
  // block, past holes too): learn the stored tombstones, clear the blocks
  // their fold deletes, and only then start the download (one range per
  // gap, so no peer is asked for a deleted block) and the growth watcher.
  async _prepareDiary (key, entry, regate) {
    const core = entry.core
    const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
    // The media of the posts the list hides (#225) as an earlier run kept
    // them (keepHiddenMedia): their blocks are cleared, so nothing else
    // says what they showed. A seq the list no longer names is left out
    // (an unhide), and dropped from the user data at the next write.
    const listed = this._blocklist === null ? undefined : this._blocklist.hiddenPosts().get(key)
    if (listed !== undefined) {
      const kept = await loadHiddenMedia(core)
      if (stale()) return
      for (const [seq, ranges] of kept) {
        if (listed.has(seq)) entry.hiddenRanges.set(seq, ranges)
      }
    }
    let state = null
    try {
      state = await presentState(core)
    } catch {}
    if (stale()) return
    if (state !== null) {
      if (state.grouped) entry.grouped = true
      for (const { seq, record } of state.raw) {
        const r = record !== null && record.type === 'delete' ? validRecordCopy(record, seq) : null
        if (r === null) continue
        this._noteTombstone(entry, seq, r)
        entry.tombstones.set(seq, r.seq)
        entry.gone.add(r.seq)
        // Above a hole no tombstone explains, the scan cannot reach it yet.
        if (seq >= state.present) entry.arrived.add(seq)
      }
      entry.effective = null
      const bound = []
      for (const [k, binding] of this._media) if (binding !== null && binding.diary === key) bound.push(k)
      for (const r of deletedRanges(state.raw, bound)) {
        if (!entry.mediaStart.has(r.core)) entry.mediaStart.set(r.core, new Set())
        const blocks = entry.mediaStart.get(r.core)
        for (let b = r.start; b < Math.min(r.start + r.blocks, MAX_MEDIA_BLOCKS); b++) blocks.add(b)
      }
      if (listed !== undefined && bound.length > 0) this._hiddenStart(entry, state.raw, listed, bound)
      // Only the sets above are kept: the decoded blocks go before the
      // clear and the present walk, which may wait on the disk a while.
      state = null
    }
    for (const seq of this._effectiveDeleted(entry)) entry.excluded.add(seq)
    // Hidden posts join the clear below and never enter the download.
    await this._hidePosts(key, entry, { clear: false })
    if (stale()) return
    // A page diary, and a group-bound one, keeps an unheld tombstone target
    // in the download until it is read once (lib/deletion.js
    // downloadExceptPages, docs/protocol.md §12): a group record is then
    // kept and folded (_pageArrived), anything else is cleared. The held
    // targets are read before the clear below, so a cleared one is not
    // fetched back.
    if (!entry.grouped && this._groupNames(key)) entry.grouped = true
    const pageGuard = pageTargets(core, { groupBound: entry.grouped })
    entry.pageGuard = pageGuard
    if (!this.noClear) {
      try {
        // The roster probe settles later (the download is told): it must not
        // hold a PREPARE_CONCURRENCY slot.
        await pageGuard.excludable(entry.excluded, { wait: false })
      } catch {}
      if (stale()) return
      try {
        await clearDeleted(core, entry.excluded, this._hiddenClearRule(entry))
      } catch {}
    }
    let present = 0
    try {
      present = await presentLength(core, entry.gone)
    } catch {}
    if (stale()) return
    entry.present = Math.max(entry.present, present)
    entry.download = this._downloader(core, entry.excluded, pageGuard, this._hiddenClearRule(entry))
    // Growth is measured on the present length (has() only: no block is
    // read here, the scan reads each one). A block arriving above the scan
    // cursor queues a pass, which applies a tombstone among such blocks
    // even when an unknown hole stops it (_applyArrived).
    let running = false
    let again = false
    let above = false
    const check = async () => {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        do {
          again = false
          const len = await presentLength(core, entry.gone, entry.present)
          if (stale()) return
          const arrivedAbove = above
          above = false
          this._onPresent(key, entry, len, arrivedAbove)
        } while (again)
      } catch {} finally {
        running = false
      }
    }
    const onAppend = () => { check() }
    const onDownload = (index) => {
      if (index >= entry.scanned) entry.arrived.add(index)
      if (index > entry.scanned) above = true
      // A tombstone target the scan skipped as a hole: a page-* one leaves
      // the deleted bookkeeping and reaches the name index.
      if (index < entry.scanned && entry.gone.has(index)) this._pageArrived(key, entry, index).catch(noop)
      check()
    }
    core.on('append', onAppend)
    core.on('download', onDownload)
    entry.stopGrow = () => {
      core.off('append', onAppend)
      core.off('download', onDownload)
      pageGuard.destroy()
    }
    // A replica opened for re-gating may already hold block 0.
    if (regate && entry.present >= 1) this._onGrow(key, entry, entry.present)
    if (entry.present > entry.pushNext) this._pushDiary(key, entry)
  }

  // The live download of a diary or media core minus `deleted`
  // (lib/deletion.js downloadExcept: update() clears and re-ranges). With
  // noClear every block is downloaded and kept, as before byte deletion.
  // `mayClear`: the clear rule of a diary with hidden posts (_hiddenClearRule).
  _downloader (core, deleted, pageGuard = null, mayClear = null) {
    if (!this.noClear) return pageGuard !== null ? downloadExceptPages(core, deleted, { guard: pageGuard, mayClear }) : downloadExcept(core, deleted, { mayClear })
    const range = core.download({ start: 0, end: -1 })
    return { update: async () => [], destroy: () => range.destroy(), idle: async () => {} }
  }

  // Growth goes through _onGrow; a block that arrived above the scan
  // cursor without growth only queues a scan (the block AT the cursor is
  // the one a running or retrying pass reads).
  _onPresent (key, entry, length, above) {
    if (length > entry.present) return this._onGrow(key, entry, length)
    if (above && entry.gated) this._scanDiary(key, entry)
  }

  // `length` is a present length: it only ever raises entry.present.
  _onGrow (key, entry, length) {
    if (entry.dropped || this._closing) return
    if (!(entry.present >= length)) entry.present = length
    if (this._overQuota(entry.core)) return this._drop(key, 'quota')
    if (!entry.gated) {
      // Re-gate on arrival: the main store may have received a different
      // block 0 than the quarantine did. Not before block 0 is local.
      if (entry.gating || !(entry.present >= 1)) return
      entry.gating = true
      this._gate(key, entry)
      return
    }
    this._broadcastHave(key, entry.present)
    this._scanDiary(key, entry)
    this._indexDiary(key, entry)
    this._topicDiary(key, entry)
    this._feiraDiary(key, entry)
    this._pushDiary(key, entry)
  }

  // Local gate of a served, not yet gated replica. The verdict is computed
  // across an await with the revoked issuers current at call time, while
  // _onBlocklistAdopted only re-checks entries already gated: a snapshot
  // adopted in between would otherwise let a stale pass mark the entry gated
  // and advertise a diary from a now revoked issuer for good (block 0 is
  // never re-checked on later growth). So a pass is applied only when no
  // moderation adoption happened meanwhile; otherwise the gate runs again
  // with the then-current snapshot (entry.gating stays true throughout, so
  // _onGrow never starts a second one).
  _gate (key, entry) {
    const gen = this._moderationGen
    const judged = {}
    localVerdict(entry.core, key, this.association, this._certOpts(), judged).then(async (reason) => {
      if (this.regateHook) await this.regateHook(key, reason)
      if (entry.dropped || this._closing) {
        entry.gating = false
        return
      }
      if (reason === null && this._isBlocked(key)) reason = 'blocked'
      if (reason === null && gen !== this._moderationGen) return this._gate(key, entry)
      entry.gating = false
      if (reason !== null) return this._drop(key, reason, judged.cert)
      entry.gated = true
      entry.cert0 = judged.cert
      clearTimeout(entry.headerTimer)
      entry.headerTimer = null
      this._forgetRevoked(key)
      this._broadcastHave(key, entry.present)
      this._relayKick()
      this._scanDiary(key, entry)
      this._indexDiary(key, entry)
      this._topicDiary(key, entry)
      this._feiraDiary(key, entry)
      if (entry.feiraRescanLost) {
        entry.feiraRescanLost = false
        this._feiraRescanSoon(key, entry)
      }
      // Growth during the gate returned early from _onGrow.
      this._pushDiary(key, entry)
    }).catch(() => {
      // Only a throwing test hook gets here: fail closed (never gated).
      entry.gating = false
      if (!entry.dropped && !this._closing) this._drop(key, 'not-in-log')
    })
  }

  _broadcastHave (key, length) {
    for (const peer of this._peers) peer.send({ type: 'have', key, length })
    this.log({ event: 'have', key, length })
  }

  _stopEntry (entry) {
    if (entry.groupNotice) entry.groupNotice.hint.incomplete()
    clearTimeout(entry.headerTimer)
    entry.headerTimer = null
    clearTimeout(entry.indexRetry)
    entry.indexRetry = null
    clearTimeout(entry.topicRetry)
    entry.topicRetry = null
    clearTimeout(entry.feiraRetry)
    entry.feiraRetry = null
    clearTimeout(entry.feiraRescan)
    entry.feiraRescan = null
    clearTimeout(entry.pushRetry)
    entry.pushRetry = null
    clearTimeout(entry.rootRetry)
    entry.rootRetry = null
    clearTimeout(entry.charterRetry)
    entry.charterRetry = null
    clearTimeout(entry.actRetry)
    entry.actRetry = null
    entry.stopFork()
    entry.stopGrow()
    entry.stopQuota()
    if (entry.scanRetry) {
      clearTimeout(entry.scanRetry)
      entry.scanRetry = null
    }
    try {
      if (entry.download) entry.download.destroy()
    } catch {}
  }

  // Runtime drop (R6.1): the key stays persisted (in dropping) until its
  // purge succeeds. The drop wins over announces: it runs right away (after
  // an admission step that is mid-flight for the key, never after queued
  // announces), and every announce for the key waits for it (_admitNow).
  // `judgedCert` is the block-0 certificate a 'revoked-issuer' verdict
  // judged (_noteRevokedCreator).
  _drop (key, reason, judgedCert = null) {
    const entry = this._served.get(key)
    if (!entry || entry.dropped || this._closing) return
    entry.dropped = true
    this._served.delete(key)
    this._notices.removeAuthor(key)
    this._postNotices.removeAuthor(key)
    this._pushForget((e) => e.actor === key)
    const cert = this._admitted.get(key)
    this._admitted.delete(key)
    this._dropping.set(key, cert)
    this._storage.leave(key)
    this._stopEntry(entry)
    // The diary leaves the engagement index NOW, before the purge even
    // starts: none of its edges, engagements or hints is readable from here
    // on. The room it frees resumes any cursor paused at the cap.
    // The name index too; an entry freed there resumes a cursor paused at
    // its cap (removeDiary only calls onFreed when engagement room shrinks).
    if (this._names.remove(key)) this._scheduleIndexResume()
    this._index.removeDiary(key, () => {
      // A pending rebuild already covers these removals. Never evict a key
      // and silently forget lost edges: rebuild at the bound instead.
      if (this._indexRebuildQueued) return
      this._indexDropped.add(key)
      if (this._indexDropped.size >= MAX_INVENTORY) this._rebuildIndex()
    })
    if (this._indexStartup !== null) this._indexStartup.delete(key)
    this._groupStartupScanned(key)
    // Same deadline for the topic search index: synchronous, before the
    // purge, on every drop path (blocked, fork, quota, revoked issuer, failed
    // gate, blocklist adoption). No timer.
    this._topics.removeDiary(key)
    this._trend?.removeDiary(key)
    if (this._topicStartup !== null) this._topicStartup.delete(key)
    // Ratings this diary's listings received were verified when added and
    // their raters are never scanned again: they wait for a re-admission.
    if (this._feira) {
      for (const row of [...this._feira.ratingsFor(key), ...this._feiraTakeKept(key)]) this._feiraPend(row.target, row.targetSeq, row.rater, row.seq, row.atMs)
      this._feira.removeDiary(key)
      this._feiraForget(key, false)
    }
    if (this._feiraStartup) this._feiraStartup.delete(key)
    // A diary's media cores go with it (one side of the binding is gone); a
    // media admission in flight for it rolls itself back (_mediaStillWanted).
    for (const [k, m] of [...this._mediaServed]) {
      if (m.diary === key) this._dropMedia(k, reason)
    }
    // Its group writers too; a root stays while another diary keeps it.
    const rootRows = this._boundRootRows(key)
    this._groupIndex.removeDiary(key)
    this._forgetGroupAttempts(key)
    if (reason === 'revoked-issuer' && this._revokedCreators) this._noteRevokedCreator(key, judgedCert)
    // A blocked creator whose block-0 issuer is also revoked: noted before
    // its roots go, so lifting only the block does not let the roots it
    // bound back in while the issuer stays revoked.
    if (reason === 'blocked' && this._revokedCreators && entry.cert0 && certForKey(entry.cert0, key, this.association, this._certOpts()).reason === 'revoked-issuer') {
      this._noteRevokedCreator(key, entry.cert0)
    }
    for (const [k, g] of [...this._groupServed]) {
      if (g.diary === key && k !== g.group) this._dropGroup(k, reason)
    }
    this._dropHeaderStubsOf(key, reason)
    this._dropUnsupportedRoots()
    for (const [k, row] of rootRows) this._indexKeptRoot(k, row.left)
    if (this.swarm) {
      try {
        this.swarm.leave(entry.core.discoveryKey).catch(noop)
      } catch {}
    }
    for (const peer of this._peers) peer.send({ type: 'rejected', key, reason })
    this.log({ event: 'rejected', key, reason })
    const inflight = this._inflight.get(key) || null
    const drop = (async () => {
      if (inflight) await inflight.catch(noop)
      try {
        // A blocked key can settle on another reason first (revoked-issuer).
        if (reason === 'blocked' || this._isBlocked(key)) await this._purgeMomentBlobs(key)
        await this._purge(key)
      } catch {
        if (!this._closing) this._fatal(key)
        return
      }
      this._dropping.delete(key)
      this._storage.release(key)
      await this._persist()
    })()
    const tracked = drop.catch(noop).then(() => {
      if (this._drops.get(key) === tracked) this._drops.delete(key)
    })
    this._drops.set(key, tracked)
  }

  // ---- Media cores (header comment) ------------------------------------

  _overMediaQuota ({ length, byteLength }) {
    return length > this.maxMediaBlocks || byteLength > this.maxMediaBytes
  }

  // Queues a scan of a gated diary for media-core records. Scans run one at
  // a time across all diaries (_scanQueue) and at most one is queued per
  // diary; a scan walks the local blocks from the diary's cursor up to its
  // signed length, skipping the holes a tombstone explains and stopping at
  // any other (checking again before it ends), so growth during a scan is
  // not lost.
  _scanDiary (key, entry) {
    if (entry.scanQueued || entry.dropped || !entry.gated || this._closing) return
    entry.scanQueued = true
    const run = () => this._runScan(key, entry)
    this._scanQueue = this._scanQueue.then(run, run).catch(noop)
  }

  async _runScan (key, entry) {
    entry.scanQueued = false
    const core = entry.core
    const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
    // Without it a new declaration evicts the tracked core declared longest
    // ago, which is exactly a kept core, and mediaRead refuses an untracked one.
    const pinned = this._mediaPinned(key, entry)
    while (!entry.dropped && !this._closing && entry.scanned < core.length) {
      const i = entry.scanned
      // Below the present length a block is local or a known hole, so it
      // is read right away; above it, only once has() says it is local.
      let local = i < entry.present
      if (!local) {
        try {
          local = await core.has(i)
        } catch {}
      }
      let raw = null
      if (local) {
        try {
          raw = await core.get(i, { wait: false, raw: true })
        } catch {}
      }
      // The read suspended this scan: a drop, close or re-serve meanwhile
      // (all call _notices.removeAuthor) makes this entry stale, and a fold
      // for it would be an orphan (edge budget held for good) or, after a
      // re-serve, a seq high-water mark the new scan's records fall under.
      // Nothing below touches the index for a stale entry.
      if (stale()) return
      if (raw === null && entry.gone.has(i)) {
        entry.skipped.add(i)
        entry.scanned = i + 1
        entry.scanRetries = 0
        // A hidden post already cleared: counted hidden from the ranges
        // read before its clear (none known: nothing to refuse).
        if (entry.hiddenSeqs.has(i)) countHidden(entry, i, entry.hiddenRanges.get(i))
        continue
      }
      // A hole no tombstone explains: its arrival queues the scan again.
      if (!local) break
      if (raw === null) {
        // Below the present length a hole is one a local tombstone above it
        // targets (presentLength), possibly cleared by every peer before
        // this replica opened: learn that tombstone now, or no pass ever
        // gets past the hole (_applyArrived only runs after an unknown one).
        for (let b = i + 1; b < entry.present; b++) entry.arrived.add(b)
        await this._applyArrived(key, entry)
        if (stale()) return
        if (entry.gone.has(i)) continue
        this._retryScan(key, entry)
        return
      }
      const block = decodeBlock(raw)
      if (block !== null && block.type === 'delete') {
        const r = validRecordCopy(block, i)
        if (r !== null && tombstoneIrregular(entry.decls, entry.tombstones, r)) entry.mediaIrregular = true
        if (r !== null && !entry.tombstones.has(i)) {
          this._noteTombstone(entry, i, r)
          entry.tombstones.set(i, r.seq)
          entry.effective = null
        }
        if (r !== null) entry.gone.add(r.seq)
        if (r !== null && !entry.deleted.has(i)) {
          const done = await this._applyDelete(key, entry, i, r)
          if (entry.dropped || this._closing || this._served.get(key) !== entry) return
          if (!done) {
            this._retryScan(key, entry)
            return
          }
        }
        // Only now: `scanned` feeds the `complete` flags, which must not
        // turn true while this tombstone's target is still indexed.
        entry.scanned = i + 1
        entry.scanRetries = 0
        continue
      }
      entry.scanned = i + 1
      // Reset only once the scan moves past a block: a tombstone whose
      // apply keeps failing reads fine every pass and would never hit the cap.
      entry.scanRetries = 0
      if (block === null) continue
      if (entry.gone.has(i) && isPageType(block.type)) {
        const r = validRecordCopy(block, i)
        if (r !== null) this._notePage(key, entry, i, r)
        continue
      }
      if (GROUP_HISTORY_TYPES.has(block.type) && (!entry.grouped || entry.gone.has(i)) && validRecordCopy(block, i) !== null) {
        if (entry.gone.has(i)) this._noteGroupKept(entry, i)
        else this._markGroupBound(entry)
      }
      if (block.type === 'follow') {
        const r = validRecordCopy(block, i)
        if (r !== null) this._notices.foldFollow(key, i, r)
        continue
      }
      if (block.type === 'post-share') {
        const r = validRecordCopy(block, i)
        if (r !== null && !foldShare(entry.shares, r.seq, i, { maxPosts: POST_SHARES_PER_DIARY })) entry.sharesOverflow = true
        continue
      }
      if (block.type === 'post-edit') {
        const r = validRecordCopy(block, i)
        if (r !== null && !foldEdit(entry.edits, r.seq, i)) entry.editsOverflow = true
        continue
      }
      // A cover shows its image like an avatar (shownMedia): counted live
      // so a tombstone never frees a range a live cover still shows. A
      // cover past the cap is only left out: it is never consent.
      if (block.type === 'post-cover') {
        const r = validRecordCopy(block, i)
        if (r !== null) foldCover(entry.covers, r.seq, i)
        countShown(entry, entry.decls, i, r)
        continue
      }
      // The previews of the post right before it: counted live like the
      // post's own photos, and not at all when that post is already deleted.
      if (block.type === 'post-thumbs') {
        countShown(entry, entry.decls, i, validRecordCopy(block, i))
        continue
      }
      if (block.type === 'group-join' || block.type === 'group-cut') {
        const r = validRecordCopy(block, i)
        if (r !== null) foldGroupWalk(entry, i, r)
        continue
      }
      // Folded here, not in _runIndex: that queue pauses at capacity and
      // would leave mention targets unknown while the scan commits.
      if (block.type === 'username') {
        const r = validRecordCopy(block, i)
        if (r !== null) this._postNotices.foldUsername(key, i, r)
        continue
      }
      // A listing and its edit show photos too (shownMedia): a tombstone
      // must never free a range a live listing still shows.
      if (block.type === 'post' || block.type === 'profile' || block.type === 'listing' || block.type === 'listing-edit') {
        const r = validRecordCopy(block, i)
        if (r !== null && r.type === 'post' && !entry.hiddenSeqs.has(i)) this._postNotices.foldPost(key, i, r)
        // A hidden post's block still here (noClear, or it arrived after
        // the hide): its ranges are kept for the run after its clear.
        if (r !== null && r.type === 'post' && entry.hiddenSeqs.has(i) && !entry.hiddenRanges.has(i)) {
          entry.hiddenRanges.set(i, shownMedia(r))
          this._keepHidden(key, entry, [i])
        }
        // A deleted version still held (noClear, a failed clear) is not shown.
        if (r !== null && r.type === 'profile' && !entry.deleted.has(i)) noteAvatar(entry, i, r)
        countShown(entry, entry.decls, i, r)
        continue
      }
      if (block.type !== 'media-core') continue
      const record = validRecordCopy(block, i)
      if (record === null || record.key === key) continue
      // Counters only for declared cores, from their first declaration on
      // (honest writers declare a core before using it), and for at most
      // MEDIA_TRACK_MAX of them: memory never grows with the number of
      // declarations or tombstones. A core declared before but no longer
      // tracked was evicted and stays untracked.
      const prev = entry.decls.get(record.key)
      countDeclaration(entry, entry.decls, record.key, i, pinned)
      if (prev === undefined || i > prev.seq) entry.decls.set(record.key, { seq: i, at: record.at })
    }
    if (stale()) return
    // Stopped at an unknown hole: tombstones that arrived above it are
    // applied now, never after the hole is filled (it may be a deleted
    // block no peer serves any more). One whose target is the hole lets
    // the next pass skip it.
    if (entry.scanned < core.length) {
      await this._applyArrived(key, entry)
      if (stale()) return
      if (entry.gone.has(entry.scanned)) this._scanDiary(key, entry)
    }
    for (const index of entry.arrived) {
      if (index < entry.scanned) entry.arrived.delete(index)
    }
    // The loop stops at an unknown hole, while the signed length advances
    // before the blocks arrive: publishing a prefix could hide a later
    // unfollow, so only a fold that reached the signed length is committed
    // (a pending author's edges are unpublished, and the pages it may touch
    // say `incomplete`: lib/notices.js).
    if (entry.scanned >= core.length) {
      this._notices.commit(key)
      this._postNotices.settle(key)
    } else {
      this._notices.markPending(key)
      this._postNotices.markPending(key)
    }
    const entries = [...entry.decls].map(([k, { seq, at }]) => ({ seq, record: { type: 'media-core', key: k, at } }))
    entry.latest = latestMediaCores(entries, key, MAX_MEDIA_CORES)
    // Decided only once every tombstone and hide of the log is counted: a
    // pass behind a hole may not have read the record that frees a core.
    entry.kept = scanCaughtUp(entry) && !entry.mediaIrregular
      ? keptMediaCores(entry.latest, entry.decls, entry.coreRefs || new Map(), { first: entry.avatarCore ?? null })
      : null
    // The memo is bounded by MAX_MEDIA_BOUND even while undecided (a diary
    // may stay irregular for good and keep declaring cores that fail the
    // header gate). Undecided, it keeps the cores the counts read so far
    // would keep: a pass behind a hole then keeps the damping of the cores
    // most likely kept (_admitMediaReserved), and a memo trimmed meanwhile
    // costs at most one more fetch once decided.
    const kept = entry.kept !== null
      ? entry.kept
      : keptMediaCores(entry.latest, entry.decls, entry.coreRefs || new Map(), { first: entry.avatarCore ?? null })
    const memo = new Set([...entry.latest, ...kept].map((b) => b.key))
    for (const k of [...entry.refused.keys()]) {
      if (!memo.has(k)) entry.refused.delete(k)
    }
    this._reconcileMedia(key, entry)
    entry.groupLive = liveGroupJoins(entry.groupDecls, entry.groupWalks)
    this._reconcileGroups(key, entry)
    this._groupStartupScanned(key)
    if (scanCaughtUp(entry) && !entry.mediaIrregular && entry.mediaRecounts < MEDIA_TRACK_MAX &&
      [...this._mediaWanted(key, entry).keys()].some((k) => !entry.media.has(k))) {
      await this._recountMedia(key, entry)
      if (stale()) return
    }
    // Never behind an index pass paused at a cap, and never holding up the
    // scan queue.
    this._scheduleClear(key, entry)
    let present = entry.present
    try {
      present = await presentLength(core, entry.gone, entry.present)
    } catch {}
    if (!stale() && present > entry.present) this._onGrow(key, entry, present)
  }

  // Applies the tombstones among the blocks that arrived above the scan
  // cursor (or were stored above a hole at serve) to the indexes and to
  // what is cleared. Their media counters wait for the scan: it counts each
  // tombstone once all the declarations below it are known.
  async _applyArrived (key, entry) {
    const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
    for (const index of [...entry.arrived].sort((a, b) => a - b)) {
      entry.arrived.delete(index)
      if (index < entry.scanned) continue
      let raw = null
      try {
        if (await entry.core.has(index)) raw = await entry.core.get(index, { wait: false, raw: true })
      } catch {}
      if (stale()) return
      const block = raw === null ? null : decodeBlock(raw)
      const r = block !== null && block.type === 'delete' ? validRecordCopy(block, index) : null
      if (r === null) continue
      if (!entry.tombstones.has(index)) {
        this._noteTombstone(entry, index, r)
        entry.tombstones.set(index, r.seq)
        entry.effective = null
      }
      entry.gone.add(r.seq)
      if (!entry.deleted.has(index)) await this._applyDelete(key, entry, index, r, { media: false })
      if (stale()) return
    }
  }

  // One clear at a time per diary; requests made while one runs coalesce
  // into a single next run (an update re-ranges the whole download, so a
  // stream of tombstones must not re-range once per scan pass).
  _scheduleClear (key, entry) {
    if (entry.clearing) {
      entry.clearAgain = true
      return
    }
    const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
    entry.clearing = (async () => {
      try {
        do {
          entry.clearAgain = false
          await this._clearDiary(key, entry)
        } while (entry.clearAgain && !stale())
      } finally {
        entry.clearing = null
      }
    })().catch(noop)
  }

  // Clears the diary blocks the readers' fold deletes (never block 0 nor a
  // tombstone: lib/deletion.js clearDeleted) and takes them out of the
  // download, then the media blocks of the cores bound to this diary.
  // A pass that learned no tombstone keeps the same cached effective set,
  // so the walk over it is skipped (excluded never shrinks). Under the kill
  // switch nothing is cleared, so the media side does not run at all.
  async _clearDiary (key, entry) {
    let changed = false
    const effective = this._effectiveDeleted(entry)
    if (entry.clearedEffective !== effective) {
      for (const seq of effective) {
        if (seq > 0 && !entry.excluded.has(seq)) {
          entry.excluded.add(seq)
          changed = true
        }
      }
      entry.clearedEffective = effective
    }
    if (changed && entry.download) {
      try {
        await entry.download.update(entry.excluded)
      } catch {}
    }
    if (entry.dropped || this._closing || this._served.get(key) !== entry) return
    if (this.noClear) return
    await this._clearMedia(key, entry)
  }

  // Records what the irregular media clear needs from a tombstone just
  // learned, so _mediaGone never reads tombstones back from disk. A new
  // highest tombstone whose target is not a tombstone changes no earlier
  // one's effect and only adds its own ranges to the memo; any other
  // (learned out of order, or deleting a tombstone) rebuilds it.
  _noteTombstone (entry, seq, r) {
    if (Array.isArray(r.media) && r.media.length > 0) entry.tombMedia.set(seq, r.media)
    if (seq <= entry.tombMax || entry.tombstones.has(r.seq) || entry.tombNew.length >= TOMB_NEW_MAX) {
      entry.irrDirty = true
      entry.tombNew = []
    } else if (!entry.irrDirty) {
      entry.tombNew.push(seq)
    }
    entry.tombMax = Math.max(entry.tombMax, seq)
  }

  // The media blocks of core K that diary D deletes, or null while that is
  // not known: for a regular diary the blocks its counters say are listed
  // by an effective tombstone and shown by no survivor (once its scan
  // caught up); for an irregular one every block an effective tombstone of
  // the readers' fold lists, survivors or not (self-only: its media is
  // refused anyway), from the ranges kept when each tombstone was learned
  // (_noteTombstone), memoized per effective set and grown incrementally.
  // The returned sets are shared: callers only read them.
  async _mediaGone (key, entry, cores) {
    const out = new Map()
    if (entry.mediaIrregular) {
      const deleted = this._effectiveDeleted(entry)
      let memo = entry.irrMemo
      if (memo === null || entry.irrDirty) {
        memo = entry.irrMemo = { effective: deleted, sets: new Map() }
        entry.irrDirty = false
        entry.tombNew = []
      } else if (memo.effective !== deleted) {
        for (const seq of entry.tombNew) addTombRanges(memo.sets, entry.tombMedia.get(seq))
        entry.tombNew = []
        memo.effective = deleted
      }
      const missing = new Map()
      for (const k of cores) if (!memo.sets.has(k)) missing.set(k, new Set())
      if (missing.size > 0) {
        for (const [seq, media] of entry.tombMedia) {
          if (!deleted.has(seq)) addTombRanges(missing, media)
        }
        for (const [k, set] of missing) memo.sets.set(k, set)
      }
      for (const k of cores) out.set(k, memo.sets.get(k))
      return out
    }
    for (const k of cores) out.set(k, new Set())
    if (!scanCaughtUp(entry) || entry.mediaRecounting) return null
    for (const k of cores) {
      const state = entry.media.get(k)
      if (state === undefined || state.dead === 0) continue
      const set = out.get(k)
      for (const b of state.del.keys()) {
        if (!state.live.has(b)) set.add(b)
      }
    }
    return out
  }

  // Never a core bound to another diary: only the served cores whose
  // binding names this one.
  async _clearMedia (key, entry) {
    const cores = []
    for (const [k, m] of this._mediaServed) {
      const binding = this._media.get(k)
      if (!m.dropped && m.diary === key && binding && binding.diary === key) cores.push(k)
    }
    if (cores.length === 0) return
    // The irregular blocks depend only on the effective set (and the core):
    // a core already cleared for this set has nothing new to exclude.
    const effective = entry.mediaIrregular ? this._effectiveDeleted(entry) : null
    if (effective !== null && cores.every((k) => this._mediaServed.get(k).clearedFor === effective)) return
    const gone = await this._mediaGone(key, entry, cores)
    if (gone === null) return
    for (const k of cores) {
      const m = this._mediaServed.get(k)
      if (!m || m.dropped || m.diary !== key) continue
      if (effective !== null) {
        if (m.clearedFor === effective) continue
        m.clearedFor = effective
      }
      let changed = false
      for (const b of gone.get(k)) {
        if (b > 0 && !m.excluded.has(b)) {
          m.excluded.add(b)
          changed = true
        }
      }
      if (changed && m.download) {
        try {
          await m.download.update(m.excluded)
        } catch {}
      }
    }
  }

  // A wanted core evicted from tracking (more than MEDIA_TRACK_MAX cores over
  // the diary's life) would stay refused for good: re-declared by an honest
  // member, or kept because a live record still shows it. Recount the media
  // counters from block 1 with the wanted and bound sets pinned
  // (_mediaPinned), so every one of them is tracked from its first
  // declaration. Same rules as the scan, media state only (indexes,
  // topics and notices are left alone), local reads only. It runs on the
  // scan queue at the end of a pass, so no scan of this diary moves
  // `scanned` meanwhile, and mediaRead stays closed until it ends. At most
  // MEDIA_TRACK_MAX recounts per serve; a failed read keeps the old
  // counters (the core stays refused).
  async _recountMedia (key, entry) {
    entry.mediaRecounts++
    entry.mediaRecounting = true
    try {
      const pinned = this._mediaPinned(key, entry)
      // The live sets, read as the loop goes: a post hidden while this runs
      // counts hidden from there on, and below for the blocks already read.
      const hiddenSeqs = entry.hiddenSeqs instanceof Set ? entry.hiddenSeqs : new Set()
      const hiddenRanges = entry.hiddenRanges instanceof Map ? entry.hiddenRanges : new Map()
      const counts = { media: new Map(), mediaRefs: new Map(), coreRefs: new Map(), listingRoots: new Map(), mediaTombs: new Set(), thumbsOf: new Map(), thumbTombs: new Map(), hiddenSeqs, hiddenMedia: new Map(), coversOf: new Map(), mediaIrregular: false }
      const declared = new Set()
      const end = entry.scanned
      const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
      const read = async (i) => {
        try {
          return await entry.core.get(i, { wait: false, raw: true })
        } catch {
          return null
        }
      }
      for (let i = 1; i < end; i++) {
        const raw = await read(i)
        if (stale()) return
        // A block cleared or never fetched because a tombstone deletes it,
        // or a hidden post (counted hidden as in the scan).
        if (raw === null && entry.gone.has(i)) {
          if (hiddenSeqs.has(i)) countHidden(counts, i, hiddenRanges.get(i))
          continue
        }
        if (raw === null) return
        const block = decodeBlock(raw)
        if (block === null) continue
        if (block.type === 'delete') {
          const r = validRecordCopy(block, i)
          if (r === null) continue
          if (tombstoneIrregular(declared, entry.tombstones, r)) counts.mediaIrregular = true
          const targetRaw = await read(r.seq)
          if (stale()) return
          const target = targetRaw === null ? null : decodeBlock(targetRaw)
          // The same targets _applyDelete leaves alone (a delete has no effect on them).
          if (target !== null && deleteIgnored(target, r.seq)) continue
          countTombstone(counts, i, r, target)
        } else if (block.type === 'post' || block.type === 'profile' || block.type === 'post-cover' || block.type === 'post-thumbs' || block.type === 'listing' || block.type === 'listing-edit') {
          countShown(counts, declared, i, validRecordCopy(block, i))
        } else if (block.type === 'media-core') {
          const record = validRecordCopy(block, i)
          if (record === null || record.key === key) continue
          countDeclaration(counts, declared, record.key, i, pinned)
          declared.add(record.key)
        }
      }
      for (const seq of hiddenSeqs) hideCounted(counts, seq, end, hiddenRanges.get(seq))
      entry.media = counts.media
      entry.mediaRefs = counts.mediaRefs
      entry.coreRefs = counts.coreRefs
      entry.listingRoots = counts.listingRoots
      entry.mediaTombs = counts.mediaTombs
      entry.thumbsOf = counts.thumbsOf
      entry.thumbTombs = counts.thumbTombs
      entry.hiddenMedia = counts.hiddenMedia
      entry.coversOf = counts.coversOf
      if (counts.mediaIrregular) entry.mediaIrregular = true
    } finally {
      entry.mediaRecounting = false
    }
  }

  // Pending until a pass commits; the read is retried a bounded number of
  // times, as growth alone may never re-queue the scan.
  _retryScan (key, entry) {
    this._notices.markPending(key)
    this._postNotices.markPending(key)
    if (entry.scanRetry === null && entry.scanRetries < SCAN_RETRIES_MAX) {
      entry.scanRetries++
      entry.scanRetry = setTimeout(() => {
        entry.scanRetry = null
        this._scanDiary(key, entry)
      }, SCAN_RETRY_MS)
      entry.scanRetry.unref()
    } else if (entry.scanRetry === null) {
      // Out of retries: the diary's first group scan gave up.
      this._groupStartupScanned(key)
    }
  }

  // A tombstone found by the scan (docs/protocol.md): its target leaves the
  // engagement, topic, name and post notice indexes, and the index cursors skip it from
  // now on. The scan walks upwards, so a later tombstone that deletes this
  // one takes back only its media ranges, never the index removal (self-only
  // residual: honest writers never tombstone a tombstone; postBlock follows
  // the readers' fold instead, see _effectiveDeleted). A follow or
  // media-core target is left alone: writers never emit one, and the
  // follow fold and media bindings do not apply deletions yet. Returns false
  // when the scan must retry this tombstone before moving past it. `media`
  // false (a tombstone above the scan cursor, _applyArrived) leaves the
  // media counters to the scan, which applies it again on reaching it.
  async _applyDelete (key, entry, seq, record, { media = true } = {}) {
    const target = record.seq
    let raw = null
    try {
      raw = await entry.core.get(target, { wait: false, raw: true })
    } catch {}
    if (entry.dropped || this._closing || this._served.get(key) !== entry) return true
    const block = raw === null ? null : decodeBlock(raw)
    if (block !== null && (block.type === 'follow' || block.type === 'media-core')) return true
    // A page-* target: the delete has no effect. One not held yet is
    // taken back out of `deleted` when it arrives (_notePage).
    if (block !== null && isPageType(block.type)) {
      const copy = validRecordCopy(block, target)
      if (copy !== null) {
        this._notePage(key, entry, target, copy)
        return true
      }
    }
    // A group history target: the delete has no effect either. One not
    // held yet is folded when it arrives (_pageArrived).
    if (block !== null && GROUP_HISTORY_TYPES.has(block.type) && validRecordCopy(block, target) !== null) {
      this._noteGroupKept(entry, target)
      return true
    }
    entry.deleted.add(target)
    forgetAvatar(entry, target)
    this._forgetRecent(entry, (r) => r.seq === target)
    if (media) countTombstone(entry, seq, record, block)
    this._index.removeRecord(key, target)
    this._topics.removePost(key, target)
    this._trend?.removePost(key, target)
    this._postNotices.removePost(key, target)
    this._pushForget((e) => e.actor === key && e.seq === target)
    // Removing a block a paused cursor never indexed (the refused one, or a
    // later one) frees nothing, so onFreed never fires: resume this diary's
    // pass so it skips the deleted seq instead of staying paused.
    if (entry.indexPaused && target >= entry.indexed) {
      entry.indexPaused = false
      this._indexDiary(key, entry)
    }
    if (entry.topicPaused && target >= entry.topicIndexed) {
      entry.topicPaused = false
      this._topicDiary(key, entry)
    }
    // The surviving profile is read BEFORE the name is forgotten: forget()
    // succeeds only once, so a failed read after it would leave the account
    // nameless for good while the scan reports complete. A failed read here
    // leaves the name alone and has the scan retry this tombstone.
    let copy = null
    if (block === null || block.type === 'profile') {
      const { profileSeq } = this._index.hints(key)
      if (profileSeq !== null && profileSeq !== target && !entry.deleted.has(profileSeq)) {
        let prev = null
        try {
          prev = await entry.core.get(profileSeq, { wait: false, raw: true })
        } catch {}
        if (entry.dropped || this._closing || this._served.get(key) !== entry) return true
        if (prev === null) return false
        const decoded = decodeBlock(prev)
        const c = decoded === null ? null : validRecordCopy(decoded, profileSeq)
        if (c !== null && c.type === 'profile' && !entry.deleted.has(profileSeq)) copy = { seq: profileSeq, record: c }
      }
    }
    if (!this._names.forget(key, target)) return true
    if (copy !== null) this._names.note(key, copy.seq, copy.record)
    return true
  }

  // Posts the association hid (#225, blocklist.js hiddenPostMap): left out
  // of the download, cleared like a deleted block (unless noClear) and
  // taken out of every index, the avisos and discovery, while the rest of
  // the diary is served as before. Only a post is hidden: a listed seq this
  // replica holds as another record stays; one it does not hold is never
  // fetched. `clear: false` when the caller clears `excluded` itself.
  //
  // Its media go too (countHidden): the photos, link thumbnail, previews
  // (the post-thumbs at seq + 1) and covers (post-cover) that only hidden
  // posts show are refused by mediaRead and cleared from the media cores,
  // while a block a surviving record shows stays. The post's ranges are
  // read from its block and kept in the diary's user data before the
  // block is cleared (keepHiddenMedia), so a restart still refuses them.
  // A listed post this replica never held, with nothing kept from an
  // earlier run, shows media nobody here knows: nothing is refused for it
  // (no fetch to learn them; its companion and covers still are).
  async _hidePosts (key, entry, { clear = true } = {}) {
    const seqs = this._blocklist === null ? undefined : this._blocklist.hiddenPosts().get(key)
    if (seqs === undefined) return
    const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
    const fresh = new Set()
    const read = []
    for (const seq of seqs) {
      if (seq < 1 || entry.hiddenSeqs.has(seq)) continue
      let raw = null
      try {
        if (await entry.core.has(seq)) raw = await entry.core.get(seq, { wait: false, raw: true })
      } catch {}
      if (stale()) return
      const block = raw === null ? null : decodeBlock(raw)
      if (block !== null && block.type !== 'post') continue
      if (block !== null) {
        entry.hiddenRanges.set(seq, shownMedia(validRecordCopy(block, seq)))
        read.push(seq)
      }
      entry.hiddenSeqs.add(seq)
      entry.excluded.add(seq)
      entry.gone.add(seq)
      fresh.add(seq)
      hideCounted(entry, seq, entry.scanned, entry.hiddenRanges.get(seq))
      if (entry.deleted.has(seq)) continue
      entry.deleted.add(seq)
      this._forgetRecent(entry, (r) => r.seq === seq)
      this._index.removeRecord(key, seq)
      this._topics.removePost(key, seq)
      this._trend?.removePost(key, seq)
      this._postNotices.removePost(key, seq)
      this._pushForget((e) => e.actor === key && e.seq === seq)
    }
    // Kept before any clear of the blocks they were read from.
    if (read.length > 0) await this._keepHidden(key, entry, read)
    if (stale() || fresh.size === 0 || !clear) return
    // The hide moved coreRefs, but entry.kept is the last pass's decision:
    // without a new pass end a core only the hidden post showed stays bound
    // and the one that should take its kept slot stays out until the diary
    // grows. A caught-up pass reads nothing and only runs that end. Not for
    // `clear: false` (prepare): the first scan follows it anyway.
    this._scanDiary(key, entry)
    if (entry.download) {
      try {
        await entry.download.update(entry.excluded)
      } catch {}
    }
    if (stale()) return
    // The media blocks the hide left with no live record (_clearMedia;
    // nothing under noClear, as for a tombstone).
    this._scheduleClear(key, entry)
    if (this.noClear) return
    try {
      await clearDeleted(entry.core, fresh, this._hiddenClearRule(entry))
    } catch {}
  }

  // A seq only the hidden-posts list names is cleared while it holds a post
  // (lib/deletion.js hiddenPostsOnly), as on member nodes: one that arrived
  // after _hidePosts found it missing may hold another record.
  _hiddenClearRule (entry) {
    return hiddenPostsOnly(() => this._effectiveDeleted(entry), () => entry.hiddenSeqs)
  }

  // Keeps the media of hidden posts `seqs` of diary `key` (entry.hiddenRanges)
  // in its core's user data, for the seqs the adopted list still names.
  // Never throws.
  _keepHidden (key, entry, seqs) {
    const add = new Map()
    for (const seq of seqs) {
      const ranges = entry.hiddenRanges.get(seq)
      if (ranges !== undefined && ranges.length > 0) add.set(seq, ranges)
    }
    if (add.size === 0) return Promise.resolve()
    return keepHiddenMedia(entry.core, () => this._blocklist === null ? undefined : this._blocklist.hiddenPosts().get(key), add)
  }

  // Whether block `seq` of served diary `key` reads as a hidden post (#225)
  // on this seeder's read paths, whether or not its bytes are still here
  // (noClear, a failed clear, the clear still running): listed in
  // `hiddenSeqs` (kept until the next serve, as an unhide waits for it), or
  // by the adopted list before _hidePosts has marked it. With `raw`, a
  // listed seq holding another record is not hidden, as in _hidePosts.
  _hiddenHere (key, entry, seq, raw = null) {
    if (entry.hiddenSeqs.has(seq)) return true
    const seqs = this._blocklist === null ? undefined : this._blocklist.hiddenPosts().get(key)
    if (seqs === undefined || !seqs.has(seq)) return false
    const block = raw === null ? null : decodeBlock(raw)
    return block === null || block.type === 'post'
  }

  // Whether any block of [start, start + blocks) of core K is listed by an
  // effective tombstone of diary D and shown by no surviving post or
  // profile of D: O(blocks), whatever the number of tombstones or refs.
  // Per block, unlike lib/deletion.js deletedRanges, which keeps a whole
  // listed range once a survivor overlaps any of it: honest writers only
  // list ranges no survivor overlaps, so both agree for every honest diary,
  // and a hand-made range can only hide its own author's media.
  _mediaDeleted (state, start, blocks) {
    if (state.dead === 0) return false
    for (let b = start; b < start + blocks; b++) {
      if (state.del.has(b) && !state.live.has(b)) return true
    }
    return false
  }

  // The counters mediaRead may trust for core K of diary D, or null (fail
  // closed): D not served, dropped, irregular for media, recounting or its
  // scan not caught up yet, or K not tracked (never declared, or evicted at
  // MEDIA_TRACK_MAX).
  _mediaState (diaryHex, coreHex) {
    const entry = this._served.get(diaryHex)
    if (!entry || entry.dropped || entry.mediaIrregular || entry.mediaRecounting || !scanCaughtUp(entry)) return null
    return entry.media.get(coreHex) || null
  }

  // The seqs readers hide (lib/deletion.js): from the highest tombstone
  // down, one takes effect only if no effective tombstone deleted it. Unlike
  // `deleted`, a tombstone deleted by a later one gives its target back, so
  // moderation sees exactly what readers show. Cached until a tombstone is
  // added. Tombstones are learned out of order (stored ones at serve,
  // arrivals above the scan cursor), so the seqs are sorted first.
  _effectiveDeleted (entry) {
    if (entry.effective === null) {
      const out = new Set()
      const seqs = Array.from(entry.tombstones.keys()).sort((a, b) => a - b)
      for (let n = seqs.length - 1; n >= 0; n--) {
        const target = entry.tombstones.get(seqs[n])
        if (!out.has(seqs[n]) && !entry.pageSeqs.has(target) && !entry.groupSeqs.has(target)) out.add(target)
      }
      entry.effective = out
    }
    return entry.effective
  }

  // A tombstone target read as a valid page-* record: the delete has no
  // effect. It leaves `deleted` (the index cursors read it again) and the
  // readers' fold; a cursor that already skipped it as deleted hands it to
  // the name index here (a retry of a noted seq is a no-op there).
  _notePage (key, entry, seq, record) {
    if (entry.pageSeqs.has(seq)) return
    entry.pageSeqs.add(seq)
    entry.effective = null
    const skipped = entry.deleted.delete(seq)
    if (!entry.gated || entry.dropped || this._closing || this._served.get(key) !== entry) return
    if (skipped || seq < entry.indexed) this._names.note(key, seq, record)
  }

  // A tombstone target read as a valid group history record: kept out of
  // `deleted` and `effective`, as a page-* record is.
  _noteGroupKept (entry, seq) {
    this._markGroupBound(entry)
    if (entry.groupSeqs.has(seq)) return
    entry.groupSeqs.add(seq)
    entry.effective = null
    entry.deleted.delete(seq)
  }

  // The diary holds a group record or a served group names it: from now on
  // its download fetches each unheld tombstone target once (_prepareDiary).
  _markGroupBound (entry) {
    if (entry.grouped) return
    entry.grouped = true
    if (entry.pageGuard) entry.pageGuard.setGroupBound(true)
  }

  // Whether a group core served here is bound to `diary` as its writer.
  _groupNames (diary) {
    return this._groups.names(diary)
  }

  // A tombstone target below the scan cursor arrived (the scan passed it
  // as a hole): read it once to learn whether it is a page-* record or a
  // group history record. A group-join or group-cut one is folded into the
  // diary's group bindings and slot walk now, as the scan would have.
  async _pageArrived (key, entry, seq) {
    if (entry.pageSeqs.has(seq) || entry.groupSeqs.has(seq)) return
    let raw = null
    try {
      raw = await entry.core.get(seq, { wait: false, raw: true })
    } catch {}
    if (raw === null || entry.dropped || this._closing || this._served.get(key) !== entry) return
    const block = decodeBlock(raw)
    if (block === null) return
    if (GROUP_HISTORY_TYPES.has(block.type)) {
      const r = validRecordCopy(block, seq)
      if (r === null || entry.groupSeqs.has(seq)) return
      this._noteGroupKept(entry, seq)
      if (r.type !== 'group-join' && r.type !== 'group-cut') return
      foldGroupWalk(entry, seq, r)
      entry.groupLive = liveGroupJoins(entry.groupDecls, entry.groupWalks)
      this._reconcileGroups(key, entry)
      return
    }
    if (!isPageType(block.type)) return
    const r = validRecordCopy(block, seq)
    if (r !== null) this._notePage(key, entry, seq, r)
  }

  // Diary D's first group scan since start ended (or gave up, or D left):
  // once every diary served at start is through, the provisional roots are
  // judged like any root at runtime.
  _groupStartupScanned (key) {
    if (this._groupRootStartup === null) return
    this._groupRootStartup.delete(key)
    if (this._groupRootStartup.size > 0) return
    this._groupRootStartup = null
    this._dropUnsupportedRoots()
  }

  // Brings the media cores of a diary in line with what it wants
  // (_mediaWanted): a bound core it no longer wants is dropped (purge before
  // un-listing), with 'unbound': undeclared, out of the latest set and no
  // longer shown by a live record (decided), or past the MAX_MEDIA_KEPT
  // older cores. Wanted ones not yet bound are admitted. A core bound to
  // ANOTHER diary is left alone (its header can name only one diary; a
  // declaration for someone else's core binds nothing).
  _reconcileMedia (diary, entry) {
    if (entry.dropped || !entry.gated || this._closing) return
    const bound = []
    for (const [k, binding] of this._media) {
      if (binding !== null && binding.diary === diary) bound.push(k)
    }
    const wanted = this._mediaWanted(diary, entry, bound)
    for (const [k, binding] of [...this._media]) {
      if (binding === null || binding.diary !== diary) continue
      if (!wanted.has(k)) this._dropMedia(k, 'unbound')
      else if (binding.seq !== wanted.get(k)) {
        binding.seq = wanted.get(k)
        this._persist().catch(noop)
      }
    }
    if (this._isBlocked(diary)) return
    for (const [k, seq] of wanted) {
      if (this._media.has(k) || this._mediaDropping.has(k)) continue
      if (this._inflight.has(k) || this._mediaReserved.has(k)) continue
      const refused = entry.refused.get(k)
      if (refused !== undefined && refused === seq) continue
      this._admitMedia(diary, entry, k, seq).catch(noop)
    }
  }

  // A new peer may be the one holding a wanted core: its socket joins every
  // quarantine fetch in flight (addSocket refuses a closed or already
  // attached socket by itself), and every served, gated diary with pending
  // bindings tries them again.
  _retryMedia (peer) {
    if (peer && peer.socket && !peer.seederDropped) {
      for (const fetch of this._mediaFetches.values()) fetch.addSocket(peer.socket)
    }
    for (const [key, entry] of this._served) {
      if (entry.gated && entry.latest.length > 0) this._reconcileMedia(key, entry)
    }
  }

  // The cores diary D wants, core -> declaration seq (header comment): its
  // latest set plus the kept older cores. Decided (entry.kept, set by a
  // pass that caught up on a regular diary) while that still holds;
  // otherwise only the older cores already bound (`bound`, the keys whose
  // binding names D; computed when not given) are held, referenced first,
  // at most MAX_MEDIA_KEPT, and none is added ("referenced" by what the scan
  // read so far: one shown only past a hole may go, and returns once the
  // scan catches up). That covers the start before
  // the first pass (_retryMedia waits for it, the bindings step 3b served
  // stay), a pass stopped behind an unknown hole, growth not scanned yet,
  // and an irregular diary (mediaRead still refuses its media). A missing
  // coreRefs counts as empty and a missing kept as undecided.
  _mediaWanted (diary, entry, bound = null) {
    const wanted = new Map()
    for (const { key, seq } of entry.latest) wanted.set(key, seq)
    let kept
    if (Array.isArray(entry.kept) && scanCaughtUp(entry) && !entry.mediaIrregular) {
      kept = entry.kept
    } else {
      let held = bound
      if (held === null) {
        held = []
        if (this._media instanceof Map) {
          for (const [k, binding] of this._media) {
            if (binding !== null && binding.diary === diary) held.push(k)
          }
        }
      }
      const refs = entry.coreRefs instanceof Map ? entry.coreRefs : new Map()
      kept = keptMediaCores(entry.latest, entry.decls, refs, { held, first: entry.avatarCore ?? null })
    }
    for (const { key, seq } of kept) {
      if (!wanted.has(key)) wanted.set(key, seq)
    }
    return wanted
  }

  // The cores whose counters a scan or a recount never evicts: the latest
  // set, a non-null entry.kept and every core bound to D. Built from what
  // the entry has, so a hand-made one with only `latest` works too.
  _mediaPinned (diary, entry) {
    const pinned = new Set()
    if (Array.isArray(entry.latest)) for (const b of entry.latest) pinned.add(b.key)
    if (Array.isArray(entry.kept)) for (const b of entry.kept) pinned.add(b.key)
    if (this._media instanceof Map) {
      for (const [k, binding] of this._media) {
        if (binding !== null && binding.diary === diary) pinned.add(k)
      }
    }
    return pinned
  }

  // Whether admitting K for D still makes sense after an await: D served and
  // gated, not blocked, still wanting K (a binding written meanwhile is
  // held while undecided), and K not a diary (admitted, dropping or being
  // gated as one).
  _mediaStillWanted (diary, entry, key) {
    if (entry.dropped || !entry.gated || this._served.get(diary) !== entry) return false
    if (this._isBlocked(diary)) return false
    if (!this._mediaWanted(diary, entry).has(key)) return false
    return !(this._admitted.has(key) || this._dropping.has(key) || this._reserved.has(key) || this._chains.has(key) || this._isGroupKey(key) || this._stubCores.has(key))
  }

  // Open sockets of every connected peer (swarm and external): the quarantine
  // fetch of a media core is attached to all of them, since nothing on the
  // admission channel says who holds it.
  _peerSockets () {
    const sockets = []
    for (const peer of this._peers) {
      const s = peer.socket
      if (s && !s.destroyed && !s.destroying && !peer.seederDropped && !sockets.includes(s)) sockets.push(s)
    }
    return sockets
  }

  _rejectMedia (key, diary, reason) {
    this.log({ event: 'media-rejected', key, diary, reason })
  }

  // Admission of media core K declared by diary D (header comment, "two-way
  // binding"), mirroring _admitGated/_admitReserved: synchronous checks and
  // slot reservation first, then the quarantine gate, then persist BEFORE
  // open, then serve and join. A failure here is never fatal for D: the
  // declaration is retried on D's next growth or the next peer (bounded by
  // those triggers), except a block 0 that failed the header gate, which is
  // retried only when re-declared.
  //
  // A core of D's latest set comes before D's extras (_extraMedia). Another
  // diary's extra is shed only after the new core is served, so a failed
  // attempt never costs another diary anything. D's own extras may go
  // earlier, for D's share (below): an attempt that fails after that
  // (persist, open, late fork, quota or unbound) has already shed them.
  // With no free media slot a latest core reserves one over maxMedia only
  // while the extras back the overshoot (_mediaSlot); once it is served
  // (_admitMediaReserved) an extra gives its slot, D's first, then any
  // diary's, oldest first. The member's share is likewise shed only after
  // the fetch, when the charge is known: a share D's extras alone fill lets
  // the fetch go on.
  async _admitMedia (diary, entry, key, seq) {
    if (this._closing) return
    if (!this._mediaStillWanted(diary, entry, key)) return
    const latest = entry.latest.some((b) => b.key === key)
    if (!this._mediaSlot(latest, this._mediaServed.size + this._mediaReserved.size)) return this._rejectMedia(key, diary, 'media-full')
    if (!this._storage.room()) return this._rejectMedia(key, diary, 'storage-full')
    if (!this._storage.memberRoom(diary) &&
      !(latest && this._storage.memberUse(diary, { own: true }) - this._extrasCharge(diary) < this._storage.memberCap)) {
      return this._rejectMedia(key, diary, 'storage-full')
    }
    const sockets = this._peerSockets()
    if (sockets.length === 0) return this._rejectMedia(key, diary, 'no-peers')
    this._mediaReserved.add(key)
    const work = this._admitMediaReserved(diary, entry, key, seq, sockets)
    this._inflight.set(key, work)
    try {
      return await work
    } finally {
      this._mediaReserved.delete(key)
      this._storage.unreserve(key)
      if (this._inflight.get(key) === work) this._inflight.delete(key)
    }
  }

  // Whether one more media core may take a slot when `used` are taken: one
  // under maxMedia, or, for a latest core, one over it while each slot
  // past the cap is backed by an extra to shed once the core is served.
  // A kept core never goes over the cap.
  _mediaSlot (latest, used) {
    const over = used - this.maxMedia
    return over < 0 || (latest && over < this._extraMedia().length)
  }

  async _admitMediaReserved (diary, entry, key, seq, sockets) {
    // A drop of K in progress (it fell out and came back) completes first.
    while (this._drops.has(key)) await this._drops.get(key)
    if (this._closing || !this._mediaStillWanted(diary, entry, key)) return
    // Peers that connect while the fetch runs are attached to it
    // (_retryMedia): the holder of K may arrive after D's declaration.
    let res
    try {
      const fetch = startQuarantineFetch(this.qstore, key, sockets, GATE_TIMEOUT_MS)
      this._mediaFetches.set(key, fetch)
      try {
        res = await fetch.promise
      } finally {
        if (this._mediaFetches.get(key) === fetch) this._mediaFetches.delete(key)
      }
    } catch {
      if (!this._closing) this._fatal(key)
      return
    }
    if (this._closing) return
    if (res.error) {
      // A kept core nobody holds would otherwise cost a full fetch on every
      // growth and every new peer: once per serve, or per re-declaration.
      // A latest core keeps being retried, as its writer is likely online.
      if (!entry.latest.some((b) => b.key === key)) entry.refused.set(key, seq)
      return this._rejectMedia(key, diary, 'timeout')
    }
    if (!this._mediaStillWanted(diary, entry, key)) return
    const verdict = mediaVerdict(res.raw, diary)
    if (verdict !== null) {
      entry.refused.set(key, seq)
      return this._rejectMedia(key, diary, verdict)
    }
    // Media quota at the gate: the signed sizes the quarantine learned with
    // block 0. (The fetch does not expose the fork; it is checked right
    // after the open below, before anything is served.)
    if (this._overMediaQuota(res)) return this._rejectMedia(key, diary, 'quota')
    const charge = coreCharge(res)
    if (!this._storage.reserveCharge(key, charge, diary)) {
      // Refused by D's share alone (the budget fits it): a latest core
      // sheds D's extras, oldest first, but only when it fits without them.
      const shed = entry.latest.some((b) => b.key === key) && this._storage.fits(key, charge) &&
        this._storage.memberUse(diary, { own: true }) - this._extrasCharge(diary) + charge <= this._storage.memberCap &&
        this._shedExtras(() => this._storage.reserveCharge(key, charge, diary), { diary })
      if (!shed) return this._rejectMedia(key, diary, 'storage-full')
    }
    if (!this._mediaSlot(entry.latest.some((b) => b.key === key), this._mediaServed.size)) return this._rejectMedia(key, diary, 'media-full')

    // Persist the binding BEFORE the main store opens K; roll back exactly
    // like a diary admission (a stored core is purged before un-listing; a
    // purge failure is fatal and keeps K listed for the next start).
    this._media.set(key, { diary, seq })
    let core
    let opening = false
    try {
      if (this.admitHook) await this.admitHook(key, 'persist')
      await this._persist()
      if (this._closing) return
      opening = true
      if (this.admitHook) await this.admitHook(key, 'open')
      core = await openMediaReplica(this.store, key)
    } catch {
      if (opening) {
        try {
          if (await this._stored(key)) await this._purge(key)
        } catch {
          if (!this._closing) this._fatal(key)
          return
        }
      }
      this._media.delete(key)
      this._storage.release(key)
      await this._persist().catch(noop)
      if (this._closing) return
      return this._rejectMedia(key, diary, 'admission-failed')
    }
    if (this._closing) return
    let late = null
    if (!this._mediaStillWanted(diary, entry, key)) late = 'unbound'
    else if (core.fork !== 0) late = 'fork'
    else if (this._overMediaQuota(core)) late = 'quota'
    if (late !== null) {
      await core.close().catch(noop)
      try {
        if (await this._stored(key)) await this._purge(key)
      } catch {
        if (!this._closing) this._fatal(key)
        return
      }
      this._media.delete(key)
      this._storage.release(key)
      await this._persist().catch(noop)
      if (this._closing) return
      return this._rejectMedia(key, diary, late)
    }
    this._serveMedia(key, diary, core, { expected: res.raw })
    // D re-declared during the persist or the open, so K may now be only
    // kept: a kept core never goes over the cap, so it sheds nothing and
    // goes itself.
    if (this._mediaServed.size > this.maxMedia && !entry.latest.some((b) => b.key === key)) {
      this._dropMedia(key, 'media-full')
      return
    }
    // Served now, so the slot it took over the cap is freed from an extra
    // (D's first, then any diary's, oldest first, avatar last), never from
    // K. When those extras went meanwhile (a drop or a scan between the
    // check and here, rare) the cap cannot be restored: K itself goes.
    const fits = () => this._mediaServed.size <= this.maxMedia
    if (!this._shedExtras(fits, { diary, except: key }) && !this._shedExtras(fits, { except: key })) {
      this._dropMedia(key, 'media-full')
      return
    }
    const served = this._mediaServed.get(key)
    if (!served || served.dropped) return
    await served.prepared
    if (this._closing || served.dropped || this._mediaServed.get(key) !== served) return
    this.swarm.join(core.discoveryKey, { server: true, client: true })
    this.log({ event: 'media-admitted', key, diary, length: core.contiguousLength })
  }

  // Serving a media core: live download, fork watcher and media quota on
  // growth, no growth broadcast (media keys never reach the admission
  // channel). _stopEntry stops it like a diary entry. `expected` is the
  // block 0 the quarantine fetched (a fresh admission); `headerOk` is true
  // only for a core whose STORED block 0 passed the local gate (a startup
  // survivor), and mediaRead serves nothing before it is (_gateMedia).
  _serveMedia (key, diary, core, { expected = null, headerOk = false } = {}) {
    const entry = {
      core,
      diary,
      download: null,
      stopFork: noop,
      stopGrow: noop,
      stopQuota: noop,
      dropped: false,
      headerOk,
      gating: false,
      expected,
      // The blocks a tombstone of D deletes (cleared and left out of the
      // download; never shrinks) and the clear that runs before the
      // download starts.
      excluded: new Set(),
      prepared: null,
      // The effective set of D whose irregular media blocks are already in
      // `excluded` (_clearMedia).
      clearedFor: null
    }
    const checkQuota = () => {
      if (entry.dropped || this._closing) return
      if (this._overMediaQuota(core)) this._dropMedia(key, 'quota')
      else if (this._mediaServed.get(key) === entry) {
        this._storage.set(key, diary, coreCharge(core))
        this._storageCheck()
      }
    }
    core.on('append', checkQuota)
    entry.stopQuota = () => core.off('append', checkQuota)
    entry.stopFork = watchFork(core, (reason) => this._dropMedia(key, reason))
    this._mediaServed.set(key, entry)
    checkQuota()
    if (entry.dropped) return
    entry.prepared = this._prepareMedia(key, entry).catch(noop)
  }

  // What D's stored tombstones delete (at serve) and, once D's scan caught
  // up, its counters, cleared before the first download range opens.
  async _prepareMedia (key, entry) {
    const core = entry.core
    const stale = () => entry.dropped || this._closing || this._mediaServed.get(key) !== entry
    const d = this._served.get(entry.diary)
    if (d && !d.dropped) {
      if (d.prepared) await d.prepared
      if (stale()) return
      for (const b of d.mediaStart.get(key) || []) entry.excluded.add(b)
      const gone = await this._mediaGone(entry.diary, d, [key])
      if (stale()) return
      if (gone !== null) for (const b of gone.get(key)) entry.excluded.add(b)
    }
    entry.excluded.delete(0)
    if (!this.noClear) {
      try {
        await clearDeleted(core, entry.excluded)
      } catch {}
    }
    if (stale()) return
    entry.download = this._downloader(core, entry.excluded)
    entry.stopGrow = watchContiguous(core, () => this._gateMedia(key, entry))
    if (!entry.headerOk && core.contiguousLength >= 1) this._gateMedia(key, entry)
  }

  // Local re-gate of a served media core, the twin of _gate for diaries: the
  // holder of K's key may have served one block 0 to the quarantine and a
  // different signed fork-0 history to the empty main-store replica
  // (equivocation is invisible until conflicting proofs meet, so the fork
  // watcher cannot see it). Once block 0 is local it must be byte-identical
  // to what the quarantine fetched (else 'fork') and a valid header naming D
  // (else 'header-invalid' / 'wrong-diary'); any failure drops K with the
  // usual purge-before-unlist rules. Only then mediaRead serves K.
  _gateMedia (key, entry) {
    if (entry.dropped || entry.headerOk || entry.gating || this._closing) return
    if (entry.core.contiguousLength < 1) return
    entry.gating = true
    const check = async () => {
      let raw
      try {
        raw = await entry.core.get(0, { wait: false, raw: true })
      } catch {
        return 'header-invalid'
      }
      if (raw === null) return 'header-invalid'
      if (entry.expected !== null && !b4a.equals(raw, entry.expected)) return 'fork'
      return mediaVerdict(raw, entry.diary)
    }
    check().then((reason) => {
      entry.gating = false
      if (entry.dropped || this._closing || this._mediaServed.get(key) !== entry) return
      if (reason !== null) return this._dropMedia(key, reason)
      entry.headerOk = true
      entry.expected = null
    }, () => {
      entry.gating = false
      if (!entry.dropped && !this._closing) this._dropMedia(key, 'header-invalid')
    })
  }

  // Runtime drop of a media core (R6.1 order, as _drop): the binding stays
  // persisted (mediaDropping) until the purge succeeds; a purge failure is
  // fatal and keeps it listed for the next start.
  _dropMedia (key, reason) {
    const entry = this._mediaServed.get(key)
    if (!entry || entry.dropped || this._closing) return
    entry.dropped = true
    this._mediaServed.delete(key)
    const binding = this._media.get(key)
    this._media.delete(key)
    this._mediaDropping.set(key, binding)
    this._storage.leave(key)
    this._stopEntry(entry)
    if (this.swarm) {
      try {
        this.swarm.leave(entry.core.discoveryKey).catch(noop)
      } catch {}
    }
    this.log({ event: 'media-rejected', key, diary: entry.diary, reason })
    const inflight = this._inflight.get(key) || null
    const drop = (async () => {
      if (inflight) await inflight.catch(noop)
      try {
        await this._purge(key)
      } catch {
        if (!this._closing) this._fatal(key)
        return
      }
      this._mediaDropping.delete(key)
      this._storage.release(key)
      await this._persist()
    })()
    const tracked = drop.catch(noop).then(() => {
      if (this._drops.get(key) === tracked) this._drops.delete(key)
    })
    this._drops.set(key, tracked)
  }

  // ---- Group cores (header comment) -------------------------------------

  _isGroupKey (key) {
    return this._groups.has(key) || this._groupsDropping.has(key) || this._groupReserved.has(key)
  }

  // One log line per (diary, key) and refusal: a join retried on every scan,
  // connection and blocklist adoption must not flood the log. A new join
  // (another seq) or another reason is logged again.
  _rejectGroup (key, diary, group, reason, seq = null) {
    const id = diary + ':' + key
    const what = reason + ':' + seq
    if (this._groupRefusals.get(id) === what) return
    this._groupRefusals.set(id, what)
    this.log({ event: 'group-rejected', key, diary, group, reason })
  }

  // 'timeout' and 'no-peers' are remembered per (diary, key): the next try
  // waits GROUP_BACKOFF_MS, longer after each failure in a row.
  // A 'timeout' wait arms one unref'd timer per (diary, key) that retries
  // the join when the wait ends, so a writer missed once is fetched again
  // without waiting for some unrelated peer's hello.
  _groupBackoffHit (diary, key, reason, group = null) {
    const id = diary + ':' + key
    const prev = this._groupBackoff.get(id)
    if (prev !== undefined && prev.timer) clearTimeout(prev.timer)
    const step = prev === undefined ? 0 : Math.min(prev.step + 1, GROUP_BACKOFF_MS.length - 1)
    const b = { reason, step, group, until: Date.now() + GROUP_BACKOFF_MS[step], timer: null }
    this._groupBackoff.set(id, b)
    if (reason !== 'timeout') return
    b.timer = setTimeout(() => {
      b.timer = null
      if (this._closing || this._groupBackoff.get(id) !== b) return
      // Timers may fire a moment before Date.now() reaches `until`: the
      // wait is over now, or the reconcile would skip the join for good.
      b.until = Math.min(b.until, Date.now())
      // A core whose drop (purge) outlasts the wait is skipped by the
      // reconcile while it is dropping: the retry waits for that drop, or
      // it is lost and a step-0 timeout keeps the group's answers
      // incomplete until some unrelated hello.
      const dropping = this._groupsDropping.has(key) ? this._drops.get(key) : undefined
      if (dropping !== undefined) {
        dropping.then(() => {
          if (this._closing || this._groupBackoff.get(id) !== b) return
          this._reconcileDiaries([diary])
        })
        return
      }
      this._reconcileDiaries([diary])
    }, GROUP_BACKOFF_MS[step])
    if (b.timer.unref) b.timer.unref()
  }

  _deleteGroupBackoff (id) {
    const b = this._groupBackoff.get(id)
    if (b === undefined) return
    if (b.timer) clearTimeout(b.timer)
    this._groupBackoff.delete(id)
  }

  // Live joins whose core is missing for a reason that must keep answers
  // about G from looking final: the seeder's own capacity ('group-full':
  // maxGroupCores, maxGroupWriters; 'storage-full' from the budget, not from
  // a member's share, whose wait has no group) or a first timeout not yet retried
  // (_groupJoinStale takes over after the retry). For group G (or any when
  // null) and diary D (or any).
  _groupFullFor (group, diary = null) {
    for (const [id, b] of this._groupBackoff) {
      if (b.group === null || !(b.reason === 'group-full' || b.reason === 'storage-full' || (b.reason === 'timeout' && b.step === 0))) continue
      if (group !== null && b.group !== group) continue
      const d = id.slice(0, 64)
      if (diary !== null && d !== diary) continue
      const key = id.slice(65)
      if (this._groups.has(key)) continue
      const e = this._served.get(d)
      if (!e || e.dropped) continue
      const j = e.groupLive.get(key)
      if (j !== undefined && j.group === b.group && e.groupRefused.get(key) !== j.seq) return true
      if (key === b.group) {
        for (const lj of e.groupLive.values()) if (lj.group === key && !lj.left && e.groupRefused.get(key) !== lj.seq) return true
      }
    }
    return false
  }

  _groupBackingOff (diary, key) {
    const b = this._groupBackoff.get(diary + ':' + key)
    return b !== undefined && Date.now() < b.until
  }

  // Why a root naming diary D cannot be served: 'blocked' (D blocked),
  // 'revoked-issuer' (D was dropped or refused at start for a revoked
  // issuer and is not served again), or null.
  _creatorGone (diary) {
    if (this._isBlocked(diary)) return 'blocked'
    // Judged against the CURRENT list: lifting the revocation lifts this.
    // Only a diary's own block-0 verdict counts: an announce is signed by the
    // issuer alone, so a revoked issuer's key could name any diary.
    const issuer = this._revokedCreators.has(diary) ? this._revokedCreators.get(diary) : this._unrecordedRevoked.get(diary)
    if (issuer !== undefined && !this._served.has(diary) && this._issuerRevoked(issuer)) return 'revoked-issuer'
    return null
  }

  // Whether no group root may be admitted now: a denial map holds
  // ROOT_CREATORS_MAX denials still in force (goneRoots: the distinct
  // creators of its entries recorded with an issuer, _goneRootHeld, since a
  // revocation adds the issuer to every entry of its creator and up to
  // MAX_GROUPS_PER_DIARY entries name one creator), goneRoots holds
  // GONE_ROOTS_HARD in force
  // (the next denial would find no room), or one denial found no room at all
  // (_denialsLost, kept in admitted.json across restarts). Fail
  // closed: an evicted or unrecorded denial would let a purged root come back
  // through any member's join.
  _rootsClosed () {
    if (this._denialsLost) return true
    let n = 0
    if (this._revokedCreators.size >= ROOT_CREATORS_MAX) {
      for (const i of this._revokedCreators.values()) if (this._issuerRevoked(i)) n++
      if (n >= ROOT_CREATORS_MAX) return true
    }
    if (this._goneRoots.size < ROOT_CREATORS_MAX) return false
    const held = new Set()
    for (const e of this._goneRoots.values()) if (this._goneRootHeld(e)) held.add(e.creator)
    if (held.size >= ROOT_CREATORS_MAX) return true
    if (this._goneRoots.size < GONE_ROOTS_HARD) return false
    n = 0
    for (const k of this._goneRoots.keys()) if (this._goneRootReason(k) !== null) n++
    return n >= GONE_ROOTS_HARD
  }

  _denialNotKept (what) {
    if (!this._denialsLost) this.log({ event: 'warning', reason: 'denials-full', what })
    this._denialsLost = true
  }

  _issuerRevoked (issuer) {
    return issuer !== null && this._certOpts().revokedIssuers.has(issuer)
  }

  // Why root K must go: its header's diary bound it (`bound`, set while that
  // diary was served) and is now gone (_creatorGone). A root naming a diary
  // that never bound it only names it: blocking that diary leaves it to the
  // members that keep it (it has no creator).
  // The issuer kept with the binding counts too, so a creator that left
  // first for another reason (quota, its own drop) cannot escape a later
  // revocation of its issuer while a member keeps its root served.
  _rootGone (key) {
    const b = this._groups.get(key)
    if (!b || b.group !== key || b.bound !== true) return null
    const gone = this._creatorGone(b.diary)
    if (gone !== null) return gone
    if (typeof b.issuer === 'string' && !this._served.has(b.diary) && this._issuerRevoked(b.issuer)) {
      // Recorded like a revoked-issuer drop of the creator: the purged root
      // stays refused (goneRoots) whichever member's join names it.
      this._noteRevokedCreator(b.diary, { issuer: b.issuer })
      return 'revoked-issuer'
    }
    return null
  }

  // Why purged root K stays refused, from its own goneRoots entry alone (no
  // other map can have evicted the evidence): its creator is blocked, or the
  // issuer recorded at the purge is revoked under the CURRENT list while the
  // creator is not served again.
  _goneRootReason (key) {
    const e = this._goneRoots.get(key)
    if (e === undefined) return null
    if (this._isBlocked(e.creator)) return 'blocked'
    if (e.issuer !== null && !this._served.has(e.creator) && this._issuerRevoked(e.issuer)) return 'revoked-issuer'
    return null
  }

  // Whether goneRoots entry E holds roots back: in force with a recorded
  // issuer, whether or not that issuer is revoked now. Its creator then
  // counts once toward ROOT_CREATORS_MAX, however many entries name it
  // (_rootsClosed). An entry
  // in force with no recorded issuer (its creator is blocked) is still kept,
  // as only it refuses the root once the root's key signs a block 0 naming
  // another diary, but it does not hold roots back (_rootsClosed): blocks
  // from account deletion are permanent and would otherwise close root
  // admission for good. Those fill goneRoots up to GONE_ROOTS_HARD instead.
  _goneRootHeld (e) {
    if (e.issuer === null) return false
    return this._isBlocked(e.creator) || (!this._served.has(e.creator) && this._issuerRevoked(e.issuer))
  }

  // A purged root of a gone creator stays refused across restarts while the
  // creator stays gone, whichever member's join names it. The creator's
  // revoked issuer is kept whatever the purge reason, and a known issuer is
  // never replaced by none: a creator both blocked and revoked keeps its
  // roots out once only the block is lifted.
  //
  // At most MAX_GROUPS_PER_DIARY entries name one creator, however its roots
  // came to be bound (a hole fetched late, a binding from an older build, a
  // root admitted again through wasGone): one block or revocation writes no
  // more. The kept ones are those with the lowest first on:true join of the
  // creator (`first`; unknown ranks last, the key breaks ties), whatever the
  // order they are noted in, except that an entry whose root is bound again
  // is never evicted. A root past them is still purged, only not
  // remembered: its key holder could then sign a block 0 naming another,
  // unblocked diary, which answers to moderation itself.
  //
  // An entry naming another creator is never replaced: it is what refuses
  // the root once that creator is gone again, and a block 0 that still
  // names this creator is refused by _creatorGone.
  _noteGoneRoot (key, creator, reason) {
    let issuer = this._revokedCreators.get(creator) || this._unrecordedRevoked.get(creator) || null
    const prev = this._goneRoots.get(key)
    if (prev !== undefined && prev.creator !== creator) return
    const same = prev !== undefined
    if (issuer === null && same) issuer = prev.issuer
    const b = this._groups.get(key)
    let first = b && b.group === key && b.diary === creator && Number.isSafeInteger(b.first) ? b.first : null
    if (first === null && same && Number.isSafeInteger(prev.first)) first = prev.first
    if (!same) {
      // An entry whose root is bound again (admitted with a block 0 naming
      // another diary) is what refuses that root once this creator is gone,
      // so it is never the one evicted.
      let n = 0
      let last = null
      for (const [k, e] of this._goneRoots) {
        if (e.creator !== creator) continue
        n++
        if (this._groups.has(k)) continue
        if (last === null || goneRootBefore(last, this._goneRoots.get(last).first, k, e.first)) last = k
      }
      if (n >= MAX_GROUPS_PER_DIARY) {
        if (last === null || !goneRootBefore(key, first, last, this._goneRoots.get(last).first)) return
        this._goneRoots.delete(last)
      }
    }
    const entry = { creator, issuer }
    if (first !== null) entry.first = first
    if (!bounded(this._goneRoots, key, entry, (k) => this._goneRootReason(k) === null, GONE_ROOTS_HARD, GONE_ROOTS_HARD)) this._denialNotKept('goneRoots')
    this._persist().catch(noop)
  }

  // A root its creator bound is dropped for any reason (a fork, its quota,
  // no live join left): a fresh log for its key may come back with a block
  // 0 naming another diary, so the creator is remembered like a purge,
  // under the same per-creator bound. No issuer is recorded (only a
  // revocation of the creator records one, _noteRevokedCreator), so the
  // entry never counts toward ROOT_CREATORS_MAX through a block alone, and
  // it refuses the root only while the creator is gone (_goneRootReason).
  // An entry already kept stays as is.
  _noteDroppedRoot (key, binding, reason) {
    if (!binding || binding.group !== key || binding.bound !== true || this._goneRoots.has(key)) return
    this._noteGoneRoot(key, binding.diary, reason)
  }

  // A moderation outcome: diary D, served or listed, was dropped or refused
  // because its certificate's issuer is revoked. `cert` is the block-0
  // certificate the verdict judged (v2 names its issuer); without an issuer
  // nothing is kept. Nothing is
  // written when the pair is already known.
  _noteRevokedCreator (diary, cert) {
    const issuer = issuerOf(cert)
    if (issuer === null) return
    // Roots already purged for this creator under another reason (a block
    // judged first) take the issuer too, so the denial outlives the block.
    let backfilled = false
    for (const e of this._goneRoots.values()) {
      if (e.creator !== diary || e.issuer !== null) continue
      e.issuer = issuer
      backfilled = true
    }
    if (this._revokedCreators.get(diary) === issuer) {
      if (backfilled) this._persist().catch(noop)
      return
    }
    if (!bounded(this._revokedCreators, diary, issuer, (d, i) => !this._issuerRevoked(i))) {
      // Its bound roots are still purged now (_creatorGone reads this).
      if (this._unrecordedRevoked.size < ROOT_DENIALS_HARD) this._unrecordedRevoked.set(diary, issuer)
      this._denialNotKept('revokedCreators')
    }
    this._persist().catch(noop)
  }

  // D was admitted with a certificate that verifies under the current list
  // (a new certificate, or the revocation lifted): whatever was remembered
  // about a revoked issuer of D no longer holds.
  _forgetRevoked (diary) {
    if (!this._revokedCreators) return
    this._unrecordedRevoked.delete(diary)
    let changed = this._revokedCreators.delete(diary)
    // The entries naming D lose only the stale issuer: one may still refuse
    // a root admitted again with a block 0 naming another diary, once D is
    // blocked.
    for (const e of this._goneRoots.values()) {
      if (e.creator !== diary || e.issuer === null) continue
      e.issuer = null
      changed = true
    }
    if (changed) this._persist().catch(noop)
  }

  // A diary gone forgets its admission memory (bounded by its join set).
  _forgetGroupAttempts (diary) {
    const prefix = diary + ':'
    if (this._groupBackoff) {
      for (const id of [...this._groupBackoff.keys()]) if (id.startsWith(prefix)) this._deleteGroupBackoff(id)
    }
    for (const map of [this._groupRefusals]) {
      if (!map) continue
      for (const id of [...map.keys()]) if (id.startsWith(prefix)) map.delete(id)
    }
    if (this._groupDeferred) this._groupDeferred.delete(diary)
  }

  // Group cores charged to a diary, bound or being admitted: its writers in
  // group G (`inGroup`), the roots its joins admitted (`roots`, by the
  // binding's `by`, never the header's diary, which anyone may name) and
  // both together (`total`). Charges stay after the join is withdrawn, so
  // admitting and withdrawing in a loop cannot fill the seeder's group cores.
  _diaryGroupCores (diary, group) {
    let inGroup = 0
    let roots = 0
    let total = 0
    for (const [k, b] of this._groups) {
      if (b === null) continue
      if (k === b.group) {
        if (b.by !== diary) continue
        roots++
      } else {
        if (b.diary !== diary) continue
        if (b.group === group) inGroup++
      }
      total++
    }
    for (const [k, d] of this._groupReservedBy) {
      const g = this._groupReserved.get(k)
      if (d !== diary || g === undefined || this._groups.has(k)) continue
      if (k === g) roots++
      else if (g === group) inGroup++
      total++
    }
    return { inGroup, roots, total }
  }

  // In-flight group admissions started by a diary.
  _diaryGroupInflight (diary) {
    let n = 0
    for (const d of this._groupReservedBy.values()) if (d === diary) n++
    return n
  }

  // Whether the diary a root's header names bound the root: served,
  // unblocked and with an on:true group-join for writer G in its own diary
  // (any ever, the fold's binding rule). Anyone may name any diary in a
  // header, so only then does that diary support the root or show as its
  // creator. The creator's scan indexes the root as its writer exactly then
  // (_reconcileGroups), and its drop removes that row.
  _rootBound (group, creator) {
    const e = this._served.get(creator)
    if (!e || e.dropped || this._isBlocked(creator)) return false
    const row = this._groupIndex.writer(group)
    return row !== null && row.group === group && row.diary === creator
  }

  // The index rows of the served roots diary D bound, as [root, row].
  _boundRootRows (diary) {
    const out = []
    if (!this._groups) return out
    for (const [k, b] of this._groups) {
      if (b === null || k !== b.group || b.diary !== diary || b.bound !== true || !this._groupServed.has(k)) continue
      const row = this._groupIndex.writer(k)
      if (row !== null && row.group === k && row.diary === diary) out.push([k, row])
    }
    return out
  }

  // A root its creator bound stays listed under that creator, from its
  // binding, while members keep it served after the creator's diary is gone
  // here (quota, capacity, a restart without it): without the row the
  // account service's check of a report on a root post answers 'nao-membro'
  // and both block options are refused. A blocked or revoked creator's
  // bound root is purged instead (_dropUnsupportedRoots), and the root's own
  // drop removes the row.
  _indexKeptRoot (key, left) {
    const b = this._groups.get(key)
    if (!b || b.group !== key || b.bound !== true || !this._groupServed.has(key)) return
    if (this._served.has(b.diary) || this._isBlocked(b.diary)) return
    if (this._groupIndex.writer(key) !== null) return
    if (this._groupIndex.addWriter(key, key, b.diary, b.seq)) this._groupIndex.setLeft(key, left === true)
  }

  // Whether row (diary, key) is a root kept for a creator gone here
  // (_indexKeptRoot): listed although that diary is not visible.
  _keptRootRow (diary, key) {
    const b = this._groups.get(key)
    return !!b && b.group === key && b.bound === true && b.diary === diary &&
      !this._served.has(diary) && !this._isBlocked(diary)
  }

  // Cores bound or being admitted for a group (the root counts: it is the
  // creator's writer). An admission is listed in _groups from persist on
  // while still reserved: each key counts once, or a valid writer would be
  // refused as group-full before the cap is reached.
  _groupCoreCount (group) {
    let n = 0
    for (const b of this._groups.values()) if (b !== null && b.group === group) n++
    for (const [k, g] of this._groupReserved) {
      if (g !== group) continue
      const b = this._groups.get(k)
      if (b === undefined || b === null || b.group !== group) n++
    }
    return n
  }

  // Group cores served or being admitted, each key once.
  _groupCoresInUse () {
    let n = this._groupServed.size
    for (const k of this._groupReserved.keys()) if (!this._groupServed.has(k)) n++
    return n
  }

  // Brings the group cores of a diary in line with its scan: index rows for
  // the cores bound to it (left once no live join names them; leaving never
  // drops a core) and admissions for the joins not yet bound, the writer
  // itself and, for a live join, the group root.
  _reconcileGroups (diary, entry) {
    if (entry.dropped || !entry.gated || this._closing) return
    // Read after the loop: a writer listed before its root would otherwise
    // be judged before the root's row says this diary bound it.
    const charters = []
    for (const [k, b] of [...this._groups]) {
      if (b === null || b.diary !== diary) continue
      // The cut its walk gives a writer, also while its core still opens
      // (_serveGroup reads the binding's).
      if (k !== b.group) this._groupCutScan(k, b, entry)
      if (!this._groupServed.has(k)) continue
      const live = entry.groupLive.get(k)
      const listed = live !== undefined && live.group === b.group
      const bound = listed && !live.left
      // A left writer is listed by its newest on:true join too, so a binding
      // stored with the seq of an off join takes it here. One the scan does
      // not list (its diary named W in another group, the group is past the
      // cap) still gets a row: the walk's newest on:true join of W, once the
      // scan has read it.
      let seq = b.seq
      if (listed) seq = live.seq
      else {
        const s = entry.groupWalks.get(b.group)
        const on = s === undefined || s.onSeq === undefined ? undefined : s.onSeq.get(k)
        if (on !== undefined) seq = on
      }
      if (k === b.group) {
        // A root's row must point at a join in its creator's own diary: the
        // binding may have been persisted with the seq of the member join
        // that admitted it. Binding is any on:true join ever (lib/group.js),
        // so the creator's newest on:true join for G is used even after an
        // on:false; with none, the root is no writer of that diary and is
        // not listed.
        const own = entry.groupBound.get(k)
        if (own === undefined || own.group !== k) continue
        seq = own.seq
        // Kept for when this diary is gone: only a root it bound is its
        // content (_rootGone).
        if (b.bound !== true || b.first !== own.first) {
          b.bound = true
          b.first = own.first
          this._persist().catch(noop)
        }
        // Its block-0 issuer stays with the binding: a revocation adopted
        // after this diary left still purges the root (_rootGone).
        const issuer = issuerOf(entry.cert0)
        if (issuer !== null && b.issuer !== issuer) {
          b.issuer = issuer
          this._persist().catch(noop)
        }
      }
      if (seq !== b.seq) {
        b.seq = seq
        this._persist().catch(noop)
      }
      this._groupIndex.addWriter(b.group, k, diary, b.seq)
      this._groupIndex.setLeft(k, !bound)
      // An off join is a leave (a release by a cut is not): the creator's
      // other writers then give the root's hints nothing (markLeave).
      const walk = entry.groupWalks.get(b.group)
      if (walk !== undefined && walk.left === true) this._groupIndex.markLeave(k)
      if (k !== b.group) charters.push(k)
    }
    for (const k of charters) this._scanCharter(k, this._groupServed.get(k))
    if (this._isBlocked(diary)) return
    const caughtUp = scanCaughtUp(entry)
    if (caughtUp) this._dropUnboundStubRows(diary, entry, false)
    for (const [writer, j] of entry.groupLive) {
      const keys = writer === j.group || j.left ? [writer] : [writer, j.group]
      for (const k of keys) {
        if (k !== j.group && this._stubJoin(diary, entry, k, j)) continue
        if (this._groups.has(k) || this._groupsDropping.has(k)) continue
        if (this._inflight.has(k) || this._groupReserved.has(k)) continue
        const refused = entry.groupRefused.get(k)
        if (refused !== undefined && refused === j.seq) continue
        if (this._groupBackingOff(diary, k)) continue
        this._admitGroup(diary, entry, k, j.group, j.seq).catch(noop)
      }
    }
    // After the join loop, so the new join's admission state is known.
    if (caughtUp) this._dropUnboundStubRows(diary, entry, true)
    this._queueGroupNotices()
  }

  // Once D's scan caught up, a row whose join no longer names K for G goes
  // (K joined to another group); a left join keeps its row, as leaving
  // keeps a writer's core. A row of a held stub core whose new join is
  // unsettled (_stubMoving) stays while that join's admission is in flight
  // or D waits for a slot (`settled`: the join loop already ran), so the
  // admission reads the held core with no fetch. A new join refused or
  // waiting otherwise drops it, and K is fetched again on its retry.
  _dropUnboundStubRows (diary, entry, settled, key = null) {
    for (const [id, r] of [...this._headerStubs]) {
      if (r.diary !== diary || r.dropping || (key !== null && r.key !== key)) continue
      const live = entry.groupLive.get(r.key)
      if (live !== undefined && live.group === r.group) continue
      if (live !== undefined && this._stubMoving(entry, r.key, live) &&
        (!settled || this._inflight.has(r.key) || this._groupDeferred.has(diary))) continue
      this._dropHeaderStub(id, 'unbound')
    }
  }

  // A row of K kept for a moved join (_dropUnboundStubRows) is judged again
  // once an admission of K settled, not at some later unrelated pass: the
  // admission may be another diary's, which kept every diary's row (the
  // in-flight check). Drop only: starting the join again from here would
  // restart an admission that failed with no state set, with no wait.
  _settleStubRows (key) {
    const diaries = new Set()
    for (const r of this._headerStubs.values()) if (r.key === key && !r.dropping) diaries.add(r.diary)
    for (const d of diaries) {
      const e = this._served.get(d)
      if (e === undefined || !e.gated || e.dropped || this._isBlocked(d) || !scanCaughtUp(e)) continue
      this._dropUnboundStubRows(d, e, true, key)
    }
  }

  // Whether K's held stub core waits for the admission of its new join j:
  // no row answers j yet, j is not refused and K is not bound.
  _stubMoving (entry, key, j) {
    if (!this._stubCores.has(key) || this._headerStubs.has(j.group + ':' + key)) return false
    if (entry.groupRefused.get(key) === j.seq) return false
    return !this._groups.has(key) && !this._groupsDropping.has(key)
  }

  // D's join j of writer K, as a header stub: true when a row of D's
  // already answers it (its seq refreshed) or K's block 0 is held
  // elsewhere (a row is listed with no fetch); false leaves the join to the
  // admission path (another diary's row of K never stops D's own binding).
  _stubJoin (diary, entry, key, j) {
    const rec = this._headerStubs.get(j.group + ':' + key)
    if (rec !== undefined) {
      if (rec.diary !== diary) return false
      if (!rec.dropping && rec.seq !== j.seq) {
        rec.seq = j.seq
        this._persist().catch(noop)
      }
      return true
    }
    if (entry.groupRefused.get(key) === j.seq) return false
    if (!this._stubHeldElsewhere(key, j.group, diary)) return false
    // A moved join read before D's scan caught up waits for it: the
    // caught-up pass drops D's old row first, so a diary delivered block by
    // block cannot list K under one group after another.
    if (!scanCaughtUp(entry)) {
      for (const r of this._headerStubs.values()) {
        if (r.diary === diary && r.key === key && r.group !== j.group && !r.dropping) return true
      }
    }
    this._listHeaderStub(diary, entry, key, j.group, j.seq)
    return true
  }

  // A lower cut from the walk applies at once: the scan only adds marks, so
  // the diary's cut is never above it. A higher one, or none, only once the
  // scan caught up with the diary (a cut restored from admitted.json whose
  // block can no longer be read, for example), and what clearing removed is
  // fetched again.
  _groupCutScan (key, b, entry) {
    const cut = groupWalkCut(entry.groupWalks, b.group, key)
    const now = Number.isSafeInteger(b.cut) ? b.cut : null
    const caught = scanCaughtUp(entry)
    if ((cut !== null && (now === null || cut < now)) || (caught && cut !== now)) return this._applyGroupCut(key, b, cut)
    const served = this._groupServed.get(key)
    if (caught && served && !served.dropped && !served.cutConfirmed) {
      served.cutConfirmed = true
      if (served.cut !== null) this._cutGroupCore(key, served)
    }
  }

  // Writer K's cut (null: none) on its binding and, once served, on its
  // entry: the download stops at the new cut, a lower cut reads the blocks
  // now past it (_cutGroupCore), and a higher one or none fetches again what
  // clearing removed below it.
  _applyGroupCut (key, b, cut) {
    const old = Number.isSafeInteger(b.cut) ? b.cut : null
    if (cut === null) {
      delete b.cut
      delete b.clearedFrom
      delete b.clearedTo
      delete b.unsureFrom
      delete b.unsureTo
    } else {
      const below = keptBelow(cut)
      if (old === null) {
        b.clearedFrom = below
        b.clearedTo = below
      } else if (cut > old) {
        b.clearedFrom = Math.max(b.clearedFrom, below)
        b.clearedTo = Math.max(b.clearedTo, b.clearedFrom)
      }
      if (Number.isSafeInteger(b.unsureFrom)) {
        b.unsureFrom = Math.max(b.unsureFrom, b.clearedFrom)
        if (b.unsureFrom >= b.unsureTo) {
          delete b.unsureFrom
          delete b.unsureTo
        }
      }
      b.cut = cut
    }
    this._persist().catch(noop)
    const entry = this._groupServed.get(key)
    if (!entry || entry.dropped) return
    const cutBefore = entry.cut
    entry.cut = cut
    entry.cutConfirmed = true
    entry.rereadAt = null
    entry.rereadLeft = null
    entry.belowBytes = 0
    entry.belowCounted = 0
    for (const [i, bytes] of entry.keptPast) {
      if (cut !== null && i >= b.clearedFrom) continue
      entry.keptPast.delete(i)
      entry.keptPastBytes -= bytes
    }
    // A post at or past the new cut no longer counts: the activity is read
    // again from the tail below it.
    if (cutBefore !== cut) {
      this._groupActivity.removeWriter(key)
      entry.actScanned = 0
      entry.actGen++
      clearTimeout(entry.actRetry)
      entry.actRetry = null
      this._scanActivity(key, entry)
    }
    this._rearmGroupDownload(entry)
    if (cutBefore !== cut) this._scanCharter(key, entry)
    // A boxless writer kept as a stub is judged again once its cut is no
    // longer 0.
    if (old === 0 && cut !== 0) {
      const visibility = this._groupVisibility(entry.group)
      if (visibility !== null) this._recheckGroupBoxes(entry.group, visibility)
    }
    if (cut === null) {
      if (this._overQuota(entry.core)) this._dropGroup(key, 'quota')
      return
    }
    this._cutGroupCore(key, entry)
  }

  _retryGroups (peer) {
    if (peer) {
      if (!peer.socket || peer.seederDropped) return
      for (const fetch of this._groupFetches.values()) fetch.addSocket(peer.socket)
      // A new socket is what a 'no-peers' refusal lacked. Only those
      // diaries reconcile: a connection must not re-run every diary's joins.
      // Expired 'timeout' waits wait for the peer's hello
      // (_retryGroupTimeouts).
      const diaries = new Set()
      for (const [id, b] of [...this._groupBackoff]) {
        if (b.reason !== 'no-peers') continue
        this._deleteGroupBackoff(id)
        diaries.add(id.slice(0, 64))
      }
      this._reconcileDiaries(diaries)
      return
    }
    for (const [key, entry] of this._served) {
      if (entry.gated && entry.groupLive.size > 0) this._reconcileGroups(key, entry)
    }
  }

  // A helloed peer may hold a core whose fetch timed out: each expired
  // 'timeout' wait is retried at most once per wait from a connection, so
  // peers connecting in a loop cannot restart fetches of unservable cores.
  _retryGroupTimeouts () {
    if (this._closing) return
    const diaries = new Set()
    const now = Date.now()
    for (const [id, b] of this._groupBackoff) {
      if (b.reason !== 'timeout' || now < b.until || b.retried) continue
      b.retried = true
      diaries.add(id.slice(0, 64))
    }
    this._reconcileDiaries(diaries)
  }

  _reconcileDiaries (diaries) {
    for (const d of diaries) {
      const e = this._served.get(d)
      if (e && e.gated && !e.dropped) this._reconcileGroups(d, e)
    }
  }

  // A join whose core timed out again on its retry past the first wait is
  // still retried, but no longer holds group answers back: a core nobody
  // serves would otherwise keep every page of its group incomplete. A
  // writer missed once stays pending until that retry; 'group-full' and
  // 'storage-full' never go stale (the seeder's own capacity is the
  // reason: _groupFullFor).
  _groupJoinStale (diary, key) {
    const b = this._groupBackoff.get(diary + ':' + key)
    return b !== undefined && b.reason === 'timeout' && b.step >= 1
  }

  // A core in admission that still holds group answers back.
  _groupReservedCounts (key) {
    const d = this._groupReservedBy.get(key)
    return d === undefined || !this._groupJoinStale(d, key)
  }

  // Whether admitting group core K (the root when K === G) for diary D
  // still makes sense after an await: D served, gated and unblocked, G not
  // blocked, the list not held, D still joining (a writer: a live join
  // naming K for G; the root: any live join for G), and K no diary or media.
  _groupStillWanted (diary, entry, key, group) {
    if (entry.dropped || !entry.gated || this._served.get(diary) !== entry) return false
    if (this._isBlocked(diary) || this._isBlocked(group) || this._blocklistHeld) return false
    if (key === group) {
      let joined = false
      for (const j of entry.groupLive.values()) if (j.group === group && !j.left) joined = true
      if (!joined) return false
    } else {
      const j = entry.groupLive.get(key)
      if (!j || j.group !== group) return false
    }
    return !(this._admitted.has(key) || this._dropping.has(key) || this._reserved.has(key) || this._chains.has(key) ||
      this._media.has(key) || this._mediaDropping.has(key) || this._mediaReserved.has(key))
  }

  // Admission of group core K for D's join, the media steps: synchronous
  // checks and slot, quarantine gate on every peer socket, persist BEFORE
  // open, late checks, serve and join.
  async _admitGroup (diary, entry, key, group, seq) {
    if (this._closing) return
    if (this._isBlocked(group)) return this._rejectGroup(key, diary, group, 'group-blocked', seq)
    // A root already fetched once and naming a still blocked diary is
    // refused without fetching it again; blocklist adoption forgets these.
    if (key === group && this._goneRootReason(key) !== null) return this._rejectGroup(key, diary, group, this._goneRootReason(key), seq)
    if (key === group && this._rootsClosed()) {
      if (this._groupRefusals.get(diary + ':' + key) !== 'denials-full:' + seq) this.log({ event: 'warning', key, reason: 'denials-full' })
      return this._rejectGroup(key, diary, group, 'denials-full', seq)
    }
    if (this._blocklistHeld) return this._rejectGroup(key, diary, group, 'blocklist-pending', seq)
    if (!this._groupStillWanted(diary, entry, key, group)) {
      this._deleteGroupBackoff(diary + ':' + key)
      return
    }
    if (this._groupCoresInUse() >= this.maxGroupCores || this._groupCoreCount(group) >= this.maxGroupWriters) {
      this._groupBackoffHit(diary, key, 'group-full', group)
      return this._rejectGroup(key, diary, group, 'group-full', seq)
    }
    // A root uses the joiner's whole share; its writer, only the joiner's
    // own cores (storage-budget.js memberRoom). Only the seeder's own room
    // holds the group's answers back (_groupFullFor): the share is the
    // member's own limit, like the per-diary caps, so its wait has no group.
    if (!this._storage.room() || !this._storage.memberRoom(diary, { first: key === group })) {
      this._groupBackoffHit(diary, key, 'storage-full', this._storage.room() ? null : group)
      return this._rejectGroup(key, diary, group, 'storage-full', seq)
    }
    // liveGroupJoins already keeps one diary's joins under the caps; this
    // also counts the cores it left (still bound and served).
    const held = this._diaryGroupCores(diary, group)
    if (held.total >= MAX_GROUP_CORES_PER_DIARY ||
      (key === group ? held.roots >= MAX_GROUPS_PER_DIARY : held.inGroup >= MAX_GROUP_HELD_PER_DIARY)) {
      return this._rejectGroup(key, diary, group, 'group-full', seq)
    }
    // Bounded fan-out: scans, connections and blocklist adoptions may ask
    // for every live join at once. Past either limit the join waits; the
    // end of an admission re-runs the waiting diaries (_groupDeferred).
    if (this._groupReserved.size >= this.maxGroupInflight || this._diaryGroupInflight(diary) >= GROUP_INFLIGHT_PER_DIARY) {
      this._groupDeferred.add(diary)
      return
    }
    const sockets = this._peerSockets()
    if (sockets.length === 0) {
      this._groupBackoffHit(diary, key, 'no-peers')
      return this._rejectGroup(key, diary, group, 'no-peers', seq)
    }
    this._groupReserved.set(key, group)
    this._groupReservedBy.set(key, diary)
    // An attempt that sets no new wait of its own ended for good (admitted,
    // refused by its header or size, no longer wanted): an older wait must
    // not keep group answers incomplete for a join already judged.
    const waitBefore = this._groupBackoff.get(diary + ':' + key)
    const work = this._admitGroupReserved(diary, entry, key, group, seq, sockets)
    this._inflight.set(key, work)
    try {
      return await work
    } finally {
      this._groupReserved.delete(key)
      this._groupReservedBy.delete(key)
      this._storage.unreserve(key)
      this._pruneGroupHeader(group)
      // A core admitted for this join and still awaiting its header in the
      // main store keeps the wait (_gateGroup clears it): a header withheld
      // after every quarantine pass must still advance the wait, or the
      // group's pages never stop waiting for it.
      const awaiting = this._groupServed.get(key)
      const kept = awaiting !== undefined && !awaiting.dropped && !awaiting.headerOk && awaiting.by === diary
      if (!kept && waitBefore !== undefined && this._groupBackoff.get(diary + ':' + key) === waitBefore) this._deleteGroupBackoff(diary + ':' + key)
      if (this._inflight.get(key) === work) this._inflight.delete(key)
      // D's join of K moved again while this admission ran: the join loop
      // skipped it (in flight) and no wait or block will start it, so it
      // starts now, before the settle drops the row the held core answers.
      // The failing-write exit names this group, so this cannot loop. A root
      // admission has no join of its own (groupLive is keyed by writer).
      const live = entry.groupLive.get(key)
      if (!this._closing && key !== group && live !== undefined && live.group !== group && this._served.get(diary) === entry && entry.gated && !entry.dropped) this._reconcileGroups(diary, entry)
      if (!this._closing) this._settleStubRows(key)
      this._resumeDeferredGroups()
    }
  }

  // A slot freed: waiting diaries take turns, oldest first (_groupDeferred
  // is a FIFO in insertion order). Each reconciles once; one that still has
  // joins waiting re-queues itself at the tail (_admitGroup), so a few
  // diaries whose joins name unservable cores cannot keep every slot from a
  // later diary. Stops when the slots are full or each waiting diary had
  // its turn.
  _resumeDeferredGroups () {
    if (this._closing) return
    let turns = this._groupDeferred.size
    while (turns-- > 0 && this._groupReserved.size < this.maxGroupInflight) {
      const d = this._groupDeferred.values().next().value
      this._groupDeferred.delete(d)
      const e = this._served.get(d)
      if (e && e.gated && !e.dropped) this._reconcileGroups(d, e)
    }
  }

  // Whether a diary waiting for an admission slot has a live join for G
  // whose cores are not bound yet.
  // `group` null: any group. Joins whose cores went stale (_groupJoinStale)
  // do not count.
  _groupDeferredFor (group) {
    for (const d of this._groupDeferred) {
      if (this._groupDiaryWaiting(d, group)) return true
    }
    return false
  }

  // Whether diary D has a live join (for G, or any when G is null) with a
  // core neither bound nor stale.
  _groupDiaryWaiting (diary, group) {
    const e = this._served.get(diary)
    if (!e || e.dropped) return false
    for (const [writer, j] of e.groupLive) {
      if (group !== null && j.group !== group) continue
      for (const k of writer === j.group || j.left ? [writer] : [writer, j.group]) {
        if (this._groups.has(k) || this._groupJoinStale(diary, k)) continue
        // Only D's own live row answers D's join.
        const rec = this._headerStubs.get(j.group + ':' + k)
        if (rec === undefined || rec.diary !== diary || rec.dropping) return true
      }
    }
    return false
  }

  async _admitGroupReserved (diary, entry, key, group, seq, sockets) {
    while (this._drops.has(key)) await this._drops.get(key)
    if (this._closing || !this._groupStillWanted(diary, entry, key, group)) return
    let res
    // A stub core open in the main store owns the replication channel of its
    // key, so a quarantine fetch of it would never pair: its block 0 is read
    // from the held core instead.
    const stub = this._stubCores.get(key)
    try {
      if (stub !== undefined && stub.ready) res = await this._stubBlock(stub)
      else {
        const fetch = startQuarantineFetch(this.qstore, key, sockets, GATE_TIMEOUT_MS)
        this._groupFetches.set(key, fetch)
        try {
          res = await fetch.promise
        } finally {
          if (this._groupFetches.get(key) === fetch) this._groupFetches.delete(key)
        }
      }
    } catch {
      if (!this._closing) this._fatal(key)
      return
    }
    if (this._closing) return
    if (res.error) {
      this._groupBackoffHit(diary, key, 'timeout', group)
      return this._rejectGroup(key, diary, group, 'timeout', seq)
    }
    if (!this._groupStillWanted(diary, entry, key, group)) return
    const cut = key === group ? null : groupWalkCut(entry.groupWalks, group, key)
    const verdict = groupVerdict(res.raw, key, group, key === group ? null : diary, this._groupVisibility(group), cut === 0)
    if (verdict !== null) {
      const kind = stubVerdict(res.raw, key, group, diary)
      if (kind !== null) return this._admitHeaderStub(diary, entry, key, group, seq, kind, res.raw)
      entry.groupRefused.set(key, seq)
      return this._rejectGroup(key, diary, group, verdict, seq)
    }
    // A root is listed under its creator (the diary its header names).
    const header = decodeBlock(res.raw)
    const owner = key === group ? header.diary : diary
    // A root naming a blocked or revoked diary is that diary's content
    // (_dropUnsupportedRoots). Backed off rather than remembered: unlike
    // block 0 and its size, a block or a revocation can be lifted, and
    // blocklist adoption clears these waits (backoff reason 'blocked').
    // Judged before its header is kept: a purged root's key can sign a new
    // block 0, which must not rewrite /index/group or re-judge writers.
    if (key === group && (this._goneRootReason(key) || this._creatorGone(owner)) !== null) {
      const gone = this._goneRootReason(key) || this._creatorGone(owner)
      // A first sighting is still recorded, so members' writers get a
      // visibility to be judged by; a kept record is never rewritten here.
      if (!this._groupHeaders.has(group)) this._keepGroupHeader(group, header)
      this._groupBackoffHit(diary, key, 'blocked')
      return this._rejectGroup(key, diary, group, gone, seq)
    }
    // Verified here: a root refused or purged from now on still shows its
    // kind on /index/group while members' writers stay served.
    if (key === group) this._keepGroupHeader(group, header)
    // Refusals after a fetch are remembered (this join) or backed off, so a
    // rescan does not fetch the same core again. A writer its diary cut is
    // judged on the blocks it keeps below the cut.
    if (this._groupOverQuota(cut, res)) {
      entry.groupRefused.set(key, seq)
      return this._rejectGroup(key, diary, group, 'quota', seq)
    }
    const charge = this._groupCharge(res)
    if (!this._storage.reserveCharge(key, charge, diary, { first: key === group })) {
      this._groupBackoffHit(diary, key, 'storage-full', this._storage.fits(key, charge) ? null : group)
      return this._rejectGroup(key, diary, group, 'storage-full', seq)
    }
    if (this._groupServed.size >= this.maxGroupCores) {
      this._groupBackoffHit(diary, key, 'group-full', group)
      return this._rejectGroup(key, diary, group, 'group-full', seq)
    }

    // Until the creator's scan rewrites it (_reconcileGroups), a root
    // admitted through a member's join carries that join's seq only as a
    // placeholder: it is never indexed for the creator.
    let ownSeq = seq
    if (owner !== diary) {
      const ownerEntry = this._served.get(owner)
      const own = ownerEntry ? ownerEntry.groupBound.get(key) : undefined
      if (own !== undefined && own.group === key) ownSeq = own.seq
    }
    // A root is charged to the diary whose join admitted it (`by`), never to
    // the diary its header names unless that diary's own join did it.
    // A root purged for its creator and admitted again once the denial was
    // lifted keeps `bound` from that purge, so blocking or revoking the
    // creator again purges it even before the creator is served. Admitted
    // with a block 0 naming another diary, it keeps the entry instead.
    const wasGone = key === group ? this._goneRoots.get(key) : undefined
    const rootBinding = { diary: owner, group, seq: ownSeq, by: diary }
    if (wasGone !== undefined && wasGone.creator === owner) {
      rootBinding.bound = true
      if (wasGone.issuer !== null) rootBinding.issuer = wasGone.issuer
      if (Number.isSafeInteger(wasGone.first)) rootBinding.first = wasGone.first
    }
    const writerBinding = { diary: owner, group, seq: ownSeq }
    if (cut !== null) Object.assign(writerBinding, { cut, clearedFrom: keptBelow(cut), clearedTo: keptBelow(cut) })
    this._groups.set(key, key === group ? rootBinding : writerBinding)
    const ownerServed = this._served.get(owner)
    if (ownerServed && !ownerServed.dropped) this._markGroupBound(ownerServed)
    let core
    let opening = false
    try {
      if (this.admitHook) await this.admitHook(key, 'persist')
      await this._persist()
      if (this._closing) return
      opening = true
      // K's own binding wins over a stub of it: its rows stay (members of
      // the stub's group may never read K's group) but the core is now this
      // binding's, downloaded whole.
      await this._takeFromStub(key)
      if (this.admitHook) await this.admitHook(key, 'open')
      core = await openMediaReplica(this.store, key)
    } catch {
      if (opening) {
        try {
          if (await this._stored(key)) await this._purge(key)
        } catch {
          if (!this._closing) this._fatal(key)
          return
        }
      }
      this._groups.delete(key)
      this._storage.release(key)
      await this._persist().catch(noop)
      if (this._closing) return
      // A wait, as a stub's failed write has: no other state is left, so
      // the next reconcile would start the same admission at once.
      this._groupBackoffHit(diary, key, 'timeout', group)
      return this._rejectGroup(key, diary, group, 'admission-failed', seq)
    }
    if (this._closing) return
    let late = null
    if (this._isBlocked(group)) late = 'group-blocked'
    else if (this._isBlocked(diary)) late = 'blocked'
    else if (key === group && (this._goneRootReason(key) || this._creatorGone(owner)) !== null) late = this._goneRootReason(key) || this._creatorGone(owner)
    else if (key === group && this._rootsClosed()) late = 'denials-full'
    else if (!this._groupStillWanted(diary, entry, key, group)) late = 'unbound'
    else if (core.fork !== 0) late = 'fork'
    else if (this._groupOverQuota(key === group || writerBinding.cut === undefined ? null : writerBinding.cut, core)) late = 'quota'
    if (late === null && this._closing) return
    if (late !== null) {
      await core.close().catch(noop)
      try {
        if (await this._stored(key)) await this._purge(key)
      } catch {
        if (!this._closing) this._fatal(key)
        return
      }
      this._groups.delete(key)
      this._storage.release(key)
      await this._persist().catch(noop)
      if (this._closing) return
      return this._rejectGroup(key, diary, group, late, seq)
    }
    // The (diary, key) backoff stays until the header verifies in the main
    // store (_gateGroup): a core whose block 0 is then withheld keeps
    // growing its wait instead of starting over at every admission.
    this._groupRefusals.delete(diary + ':' + key)
    this._serveGroup(key, { diary: owner, group }, core, { expected: res.raw, by: diary, noticeFrom: Math.max(core.length, res.length) })
    const served = this._groupServed.get(key)
    if (!served || served.dropped) return
    this.swarm.join(core.discoveryKey, { server: true, client: true })
    if (key === group) this._groupIndex.setHeader(group, header)
    // Another diary's join may have admitted it (a root through a member's
    // join) while the owner's scan skipped it as in flight: index it from
    // the owner's scan now, never only when the owner admitted it.
    const ownerEntry = this._served.get(owner)
    if (ownerEntry && !ownerEntry.dropped && ownerEntry.gated) this._reconcileGroups(owner, ownerEntry)
    this.log({ event: 'group-admitted', key, diary: owner, group, length: core.contiguousLength })
    // Its denial was lifted: the root is served again and `bound` came back
    // with it (set above), so the entry is no longer needed. A block 0 that
    // now names another diary leaves the entry: the root is judged by it
    // again (_goneRootReason) once its creator is gone again.
    const still = key === group ? this._goneRoots.get(key) : undefined
    if (still !== undefined && still.creator === owner) {
      this._goneRoots.delete(key)
      this._persist().catch(noop)
    }
  }

  // ---- Header stubs (#350) ---------------------------------------------

  // Start: a row stays while its diary survived, nothing it names is
  // blocked and the caps hold. A key with another role is a listing only;
  // any other is held again when it is unforked, holds block 0 and that
  // block is still a stub for the row. A core no row keeps is purged
  // before its rows leave the file (a purge failure fails the start).
  // A row whose join is gone waits for the first caught-up scan.
  async _restoreHeaderStubs (kept) {
    this._stubsRestored = true
    if (this._headerStubs.size === 0) return
    const gone = new Map() // id -> reason
    for (const [id, r] of this._headerStubs) {
      if (!kept.has(r.diary)) gone.set(id, 'unbound')
      else if (this._isBlocked(r.group)) gone.set(id, 'group-blocked')
      else if (this._isBlocked(r.diary) || this._isBlocked(r.key)) gone.set(id, 'blocked')
    }
    const held = new Map() // key -> core (null when it did not open), keys with no other role
    for (const key of new Set([...this._headerStubs.values()].map((r) => r.key))) {
      if (this._admitted.has(key) || this._media.has(key) || this._groups.has(key)) continue
      let core = null
      let raw = null
      let forked = false
      try {
        core = await openMediaReplica(this.store, key)
        if (core.fork === 0) raw = await core.get(0, { wait: false, raw: true })
        else forked = true
      } catch {}
      const creator = raw === null ? null : rootCreatorOf(raw, key)
      const rootGone = raw === null ? null : this._stubRootGone(key, creator)
      for (const [id, r] of this._headerStubs) {
        if (r.key !== key || gone.has(id)) continue
        if (forked) gone.set(id, 'fork')
        else if (raw === null) gone.set(id, 'no-header')
        else if (rootGone !== null) gone.set(id, rootGone)
        else if (stubVerdict(raw, key, r.group, r.diary) === null) gone.set(id, 'header-invalid')
      }
      held.set(key, { core, creator })
    }
    const perDiary = new Map()
    let total = 0
    for (const [id, r] of this._headerStubs) {
      if (gone.has(id)) continue
      const n = perDiary.get(r.diary) || 0
      if (n >= MAX_HEADER_STUBS_PER_DIARY || total >= this.maxHeaderStubs) {
        gone.set(id, 'stub-full')
        continue
      }
      perDiary.set(r.diary, n + 1)
      total++
    }
    for (const [key, { core, creator }] of held) {
      let needed = false
      for (const [id, r] of this._headerStubs) if (r.key === key && !gone.has(id)) needed = true
      if (needed) {
        this._stubCores.set(key, { core, stopFork: watchFork(core, () => this._stubForked(key)), ready: true, creator })
        continue
      }
      if (core !== null) await core.close().catch(noop)
      try {
        if (await this._stored(key)) await this._purge(key, true)
      } catch {
        throw new Error('falha ao limpar núcleo de grupo rejeitado: ' + key8(key))
      }
    }
    if (gone.size === 0) return
    for (const [id, reason] of gone) {
      const r = this._headerStubs.get(id)
      this._headerStubs.delete(id)
      this.log({ event: 'group-header-stub-dropped', key: r.key, diary: r.diary, group: r.group, reason })
    }
    await this._persist()
  }

  // Block 0 of a held stub core, shaped as a quarantine fetch result.
  async _stubBlock (stub) {
    try {
      const raw = await stub.core.get(0, { wait: false, raw: true })
      // Read after the await: a core that forked meanwhile has a spent fork
      // watch, so no row may be added on it.
      if (raw !== null && stub.core.fork === 0) return { raw, error: null, length: stub.core.length, byteLength: stub.core.byteLength }
    } catch {}
    return { raw: null, error: new Error('no-header'), length: 0, byteLength: 0 }
  }

  // Why K, whose block 0 is a root header naming `creator` (null: not a
  // root header), may not be held as a stub: the root was purged and stays
  // refused (_goneRootReason, whatever block 0 says now), root admission is
  // closed, or the creator is gone. Null when it may.
  _stubRootGone (key, creator) {
    const gone = this._goneRootReason(key)
    if (gone !== null || creator === null) return gone
    if (this._rootsClosed()) return 'denials-full'
    return this._creatorGone(creator)
  }

  // Whether K's block 0 is already held and verified in another role than
  // writer of G for D: a writer or root of another pair, a served diary or a
  // media core. A stub row of such a K is a listing only.
  _stubHeldElsewhere (key, group, diary) {
    const b = this._groups.get(key)
    if (b !== undefined && b !== null && this._groupCoreVisible(key)) return !(b.group === group && b.diary === diary)
    const d = this._served.get(key)
    if (d !== undefined && d.gated && !d.dropped) return true
    const m = this._mediaServed.get(key)
    return m !== undefined && m.headerOk && !m.dropped
  }

  // Whether K's block 0 can be served: held as a stub, or verified in its
  // other role.
  _stubBlockHeld (key) {
    const stub = this._stubCores.get(key)
    if (stub !== undefined) return stub.ready
    if (this._groupCoreVisible(key)) return true
    const d = this._served.get(key)
    if (d !== undefined && d.gated && !d.dropped) return true
    const m = this._mediaServed.get(key)
    return m !== undefined && m.headerOk && !m.dropped
  }

  // Room for one more row of D: the per-diary and total caps count every
  // row, listing-only and dropping ones included. For a row of K under G,
  // one of D's own rows of K under another group is left out: K moved, and
  // it goes when this row is set (_dropMovedStubRows) or is already going.
  // Only one, so a diary holds at most one row past its cap and the seeder
  // one past its own, whatever order rows leave in.
  _stubRoom (diary, key = null, group = null) {
    let mine = 0
    let moved = 0
    for (const r of this._headerStubs.values()) {
      if (r.diary !== diary) continue
      if (key !== null && r.key === key && r.group !== group) moved++
      else mine++
    }
    const out = Math.min(moved, 1)
    mine += moved - out
    return this._headerStubs.size - out < this.maxHeaderStubs && mine < MAX_HEADER_STUBS_PER_DIARY
  }

  // A row for D's join of K in G whose block 0 is already held elsewhere
  // (_stubHeldElsewhere): no fetch, no second copy.
  _listHeaderStub (diary, entry, key, group, seq) {
    if (this._isBlocked(key) || this._isBlocked(diary) || this._isBlocked(group)) return
    if (!this._stubRoom(diary, key, group)) {
      entry.groupRefused.set(key, seq)
      return this._rejectGroup(key, diary, group, 'stub-full', seq)
    }
    this._headerStubs.set(group + ':' + key, { key, group, diary, seq, dropping: false })
    this._persist().catch(noop)
    this.log({ event: 'group-header-stub', key, diary, group, reason: 'held' })
  }

  // D's join of K for G, refused for K's header alone (stubVerdict kind),
  // kept as a header stub. Runs inside K's admission (_inflight, the group
  // slot). The row is persisted BEFORE the core opens; any failure purges
  // what was stored before the row leaves.
  async _admitHeaderStub (diary, entry, key, group, seq, kind, raw) {
    const id = group + ':' + key
    // One row per (G, K), the first diary's: another diary's refused join of
    // K is refused as before.
    if (this._headerStubs.has(id) || this._isBlocked(key)) {
      entry.groupRefused.set(key, seq)
      return this._rejectGroup(key, diary, group, kind, seq)
    }
    // A root purged or refused for its creator is not served again as
    // another group's stub. Backed off, not remembered: a block or a
    // revocation can be lifted (blocklist adoption clears these waits).
    const gone = this._stubRootGone(key, rootCreatorOf(raw, key))
    if (gone !== null) {
      this._groupBackoffHit(diary, key, 'blocked')
      return this._rejectGroup(key, diary, group, gone, seq)
    }
    if (!this._stubRoom(diary, key, group)) {
      entry.groupRefused.set(key, seq)
      return this._rejectGroup(key, diary, group, 'stub-full', seq)
    }
    const rec = { key, group, diary, seq, dropping: false }
    this._headerStubs.set(id, rec)
    if (this._stubCores.has(key)) {
      this._groupRefusals.delete(diary + ':' + key)
      this._dropMovedStubRows(rec)
      await this._persist().catch(noop)
      this.log({ event: 'group-header-stub', key, diary, group, reason: kind })
      return
    }
    let stub = null
    let reason = null
    try {
      await this._persist()
      if (this._closing) return
      const core = await openMediaReplica(this.store, key)
      stub = { core, stopFork: null, ready: false, creator: rootCreatorOf(raw, key) }
      this._stubCores.set(key, stub)
      // Only block 0 is ever requested: nothing past it is downloaded.
      const got = await core.get(0, { raw: true, timeout: this.groupHeaderTimeoutMs })
      if (this._closing) return
      if (core.fork !== 0 || got === null || !b4a.equals(got, raw)) reason = 'fork'
      else if (this._isBlocked(key) || !this._groupStillWanted(diary, entry, key, group) || this._headerStubs.get(id) !== rec) reason = 'unbound'
    } catch {
      if (this._closing) return
      reason = stub === null ? 'admission-failed' : 'timeout'
    }
    if (reason === null) {
      stub.stopFork = watchFork(stub.core, () => this._stubForked(key))
      stub.ready = true
      this._groupRefusals.delete(diary + ':' + key)
      this._dropMovedStubRows(rec)
      this.log({ event: 'group-header-stub', key, diary, group, reason: kind })
      return
    }
    if (stub !== null) {
      if (this._stubCores.get(key) === stub) this._stubCores.delete(key)
      await stub.core.close().catch(noop)
    }
    try {
      if (await this._stored(key)) await this._purge(key, true)
    } catch {
      if (!this._closing) this._fatal(key)
      return
    }
    if (this._headerStubs.get(id) === rec) this._headerStubs.delete(id)
    await this._persist().catch(noop)
    if (this._closing) return
    // A refusal is remembered or backed off, so a reconcile does not fetch,
    // store and purge the same core again: two block 0s are final for this
    // join.
    if (reason === 'fork') entry.groupRefused.set(key, seq)
    else if (reason === 'timeout' || reason === 'admission-failed') this._groupBackoffHit(diary, key, 'timeout', group)
    return this._rejectGroup(key, diary, group, reason, seq)
  }

  // D's other rows of K, kept while K's moved join was admitted
  // (_stubMoving): D has one live join per K, so they go now. The new row
  // still needs the core, so nothing is purged.
  _dropMovedStubRows (rec) {
    for (const [id, r] of [...this._headerStubs]) {
      if (r !== rec && r.diary === rec.diary && r.key === rec.key && !r.dropping) this._dropHeaderStub(id, 'unbound')
    }
  }

  // A held stub core forked: every row of it goes (purged first).
  _stubForked (key) {
    for (const [id, r] of [...this._headerStubs]) if (r.key === key) this._dropHeaderStub(id, 'fork')
  }

  // K's own binding takes its held stub core over: the fork watch and the
  // session close, nothing is purged.
  async _takeFromStub (key) {
    const stub = this._stubCores.get(key)
    if (stub === undefined) return
    this._stubCores.delete(key)
    if (stub.stopFork) stub.stopFork()
    await stub.core.close().catch(noop)
  }

  // One row leaves. Its core, when held as a stub and needed by no other
  // row, is purged BEFORE the row is un-listed (write-ahead order), after
  // any admission or drop of the key in flight.
  _dropHeaderStub (id, reason) {
    const rec = this._headerStubs.get(id)
    if (rec === undefined || rec.dropping) return
    rec.dropping = true
    const key = rec.key
    this.log({ event: 'group-header-stub-dropped', key, diary: rec.diary, group: rec.group, reason })
    const prev = this._drops.get(key)
    // Read now, as _dropGroup does: an admission of K that starts later
    // waits on this drop (_admitGroupReserved), so awaiting it here would
    // park both. With a prev, that earlier drop already awaits any
    // admission running now.
    const inflight = prev ? null : (this._inflight.get(key) || null)
    const drop = (async () => {
      if (prev) await prev
      if (inflight) await inflight.catch(noop)
      // Closing: the row stays listed and the next start judges it again.
      if (this._closing) return
      let needed = false
      for (const r of this._headerStubs.values()) if (r !== rec && r.key === key && !r.dropping) needed = true
      const stub = this._stubCores.get(key)
      if (!needed && stub !== undefined) {
        this._stubCores.delete(key)
        if (stub.stopFork) stub.stopFork()
        await stub.core.close().catch(noop)
        try {
          if (await this._stored(key)) await this._purge(key, true)
        } catch {
          if (!this._closing) this._fatal(key)
          return
        }
      }
      if (this._headerStubs.get(id) === rec) this._headerStubs.delete(id)
      await this._persist()
    })()
    const tracked = drop.catch(noop).then(() => {
      if (this._drops.get(key) === tracked) this._drops.delete(key)
    })
    this._drops.set(key, tracked)
  }

  // Every row D made (D dropped).
  _dropHeaderStubsOf (diary, reason) {
    for (const [id, r] of [...this._headerStubs]) if (r.diary === diary) this._dropHeaderStub(id, reason)
  }

  // K was purged in its other role while rows still list it: they go, and
  // each join is tried again (fetched and stubbed afresh), its pages kept
  // incomplete meanwhile.
  _stubRolePurged (key) {
    // Before step 3d the start settles such a row itself.
    if (!this._stubsRestored) return
    let changed = false
    for (const [id, r] of [...this._headerStubs]) {
      if (r.key !== key || r.dropping || this._stubCores.has(key)) continue
      this._headerStubs.delete(id)
      changed = true
      this.log({ event: 'group-header-stub-dropped', key, diary: r.diary, group: r.group, reason: 'unbound' })
      this._groupBackoffHit(r.diary, key, 'timeout', r.group)
    }
    if (changed) this._persist().catch(noop)
  }

  // Serving a group core: live download, fork watcher, the log quota on
  // every append, no growth broadcast. `expected` and `headerOk` as for
  // media (_serveMedia): a fresh admission is re-gated once block 0 is local.
  _serveGroup (key, { diary, group }, core, { expected = null, headerOk = false, by = diary, restored = false, noticeFrom = core.length } = {}) {
    const binding = this._groups.get(key)
    const cut = key !== group && binding && Number.isSafeInteger(binding.cut) ? binding.cut : null
    const entry = {
      core,
      diary,
      group,
      by,
      headerTimer: null,
      download: null,
      stopFork: noop,
      stopGrow: noop,
      stopQuota: noop,
      dropped: false,
      headerOk,
      gating: false,
      expected,
      noticeFrom,
      groupNotice: null,
      // Whether the root's block 0 is a standalone header (_checkStandalone):
      // null until read, the read's promise meanwhile, then a boolean.
      standalone: null,
      rootScanned: 0,
      rootScanning: false,
      rootDecoded: 0, // blocks a root scan decoded (past the meta/image prefilter)
      rootRetry: null, // the retry of a failed root block read (_retryRootScan)
      rootReadFailures: 0,
      // The charter scan of a writer of the root's header diary
      // (_scanCharter): its own cursor, the limit its folded prefix was read
      // under (undefined while nothing is folded), the kept blocks past a
      // cut read under that limit (`charterPast`), one pass at a time, the
      // retry of a failed read.
      charterScanned: 0,
      charterLimit: undefined,
      charterPast: new Set(),
      charterScanning: false,
      charterRetry: null,
      charterReadFailures: 0,
      // The activity scan (_scanActivity): its cursor, one pass at a time,
      // the retry of a failed read, and `actGen`, bumped when a cut changes
      // so a pass running under the old cut stops.
      actScanned: 0,
      actScanning: false,
      actRetry: null,
      actReadFailures: 0,
      actGen: 0,
      // A writer its diary cut (binding `cut`): its blocks below the cut and,
      // in the range its binding lists as read, only its leaves and key
      // blocks (`keptPast`, seq -> bytes; _cutGroupCore). `cutConfirmed`
      // once the diary's scan gave the cut: one restored from admitted.json
      // clears nothing new before. `belowBytes` the bytes of the blocks below
      // the cut counted so far (`belowCounted` of them), `counted` once the
      // range read was read again in this serve, `past` the fetch of blocks
      // past the cut being read, `cutting`, `cutAgain` and `wake` one pass at
      // a time. A read again of the binding's unsure range (`reread` asked,
      // `rereadAt` the next chunk, `rereadLeft` the chunks still read from
      // sparse peers only in this pass) runs at `rereadTimer`, backing off
      // by `rereadDelay`.
      cut,
      cutConfirmed: !restored,
      keptPast: new Map(),
      keptPastBytes: 0,
      belowBytes: 0,
      belowCounted: 0,
      counted: false,
      past: null,
      cutting: false,
      cutAgain: false,
      wake: null,
      reread: false,
      rereadAt: null,
      rereadLeft: null,
      rereadTimer: null,
      rereadDelay: REREAD_MIN_MS
    }
    const checkQuota = () => {
      if (entry.dropped || this._closing) return
      if (entry.cut !== null) this._cutGroupCore(key, entry)
      else if (this._overQuota(core)) this._dropGroup(key, 'quota')
      if (entry.dropped || this._groupServed.get(key) !== entry) return
      // A root is its own owner: its size is set by its key holder, not by
      // the members whose joins keep it, so it never weighs on a member's
      // place in the drop order. It uses the fair share of the member whose
      // join brought it in (`by`, as the per-diary caps), and past that
      // share it is dropped, never the member.
      const b = this._groups.get(key)
      if (key === group) this._storage.set(key, key, this._groupCharge(core), { member: (b && b.by) || key, first: true })
      else this._storage.set(key, b ? b.diary : diary, this._groupCharge(core))
      this._storageCheck()
    }
    // A block below a cut counts toward the bytes kept, read only while the
    // whole log is over the byte quota.
    const onDownload = (index) => {
      if (entry.cut !== null && index < keptBelow(entry.cut) && core.byteLength > this.maxLogBytes) this._cutGroupCore(key, entry)
    }
    // A peer that joins may hold what sparse peers did not.
    const onPeer = (peer) => {
      if (entry.dropped || this._closing) return
      const b = this._groups.get(key)
      if (b && Number.isSafeInteger(b.unsureFrom)) this._rereadIfOffered(key, entry, peer, REREAD_PEER_TRIES)
    }
    core.on('append', checkQuota)
    core.on('download', onDownload)
    core.on('peer-add', onPeer)
    entry.stopQuota = () => {
      core.off('append', checkQuota)
      core.off('download', onDownload)
      core.off('peer-add', onPeer)
      try {
        if (entry.past) entry.past.range.destroy()
      } catch {}
      if (entry.rereadTimer !== null) clearTimeout(entry.rereadTimer)
      entry.rereadTimer = null
      if (entry.wake !== null) entry.wake()
    }
    entry.stopFork = watchFork(core, (reason) => this._dropGroup(key, reason))
    entry.download = core.download(cut === null ? { start: 0, end: -1 } : { start: 0, end: keptBelow(cut) })
    entry.stopGrow = watchContiguous(core, () => {
      this._gateGroup(key, entry)
      this._scanRoot(key, entry)
      this._scanActivity(key, entry)
    })
    this._groupServed.set(key, entry)
    checkQuota()
    if (entry.dropped) return
    this._armReread(key, entry, REREAD_MIN_MS)
    this._scanRoot(key, entry)
    this._scanActivity(key, entry)
    // A peer that served block 0 to the quarantine and then withholds it
    // from the main store must not keep the group's answers incomplete
    // forever: past the gate timeout the core goes and its join backs off.
    if (!entry.headerOk) {
      entry.headerTimer = setTimeout(() => {
        entry.headerTimer = null
        if (entry.dropped || entry.headerOk || entry.gating || this._closing || this._groupServed.get(key) !== entry) return
        this._dropGroup(key, 'timeout')
        this._groupBackoffHit(entry.by, key, 'timeout', group)
      }, this.groupHeaderTimeoutMs)
      if (entry.headerTimer.unref) entry.headerTimer.unref()
    }
    if (!entry.headerOk && core.contiguousLength >= 1) this._gateGroup(key, entry)
  }

  // The download of a served writer for its cut: the blocks below it, block
  // 0 always, or the whole log without one. A block a pass cleared under a
  // cut that rose meanwhile is fetched again.
  _rearmGroupDownload (entry) {
    try {
      if (entry.download) entry.download.destroy()
      if (entry.past) entry.past.range.destroy()
    } catch {}
    entry.past = null
    entry.download = entry.core.download(entry.cut === null ? { start: 0, end: -1 } : { start: 0, end: keptBelow(entry.cut) })
  }

  // Whether a cut writer keeps more than the log quota: the blocks below its
  // cut, block 0 always, and the leaves and key blocks kept past it, and
  // their bytes. Counted only once the whole log is over the quota.
  _groupKeptOver (entry) {
    const core = entry.core
    if (!this._overQuota(core)) return false
    const blocks = Math.min(keptBelow(entry.cut), core.length) + entry.keptPast.size
    return blocks > this.maxLogBlocks || entry.belowBytes + entry.keptPastBytes > this.maxLogBytes
  }

  // Waits for blocks [from, to) of a cut writer, fetched by one range kept
  // across passes: 'done' once all are local; 'sparse' once every block of
  // it a connected peer advertises is (sparse-held.js advertisedHeld), as
  // when its only sources keep it sparse themselves (another seeder past
  // the same cut), whose fetch would never end; null when another pass was
  // asked for first or the fetch ended without them.
  async _groupPastRange (entry, from, to) {
    let p = entry.past
    if (p !== null && (p.from !== from || p.to !== to || p.failed)) {
      try {
        p.range.destroy()
      } catch {}
      p = null
    }
    if (p === null) {
      const range = entry.core.download({ start: from, end: to })
      const q = { from, to, range, done: false, failed: false, settled: null }
      q.settled = range.done().then(() => { q.done = true }, () => { q.failed = true })
      entry.past = q
      p = q
    }
    const core = entry.core
    // A drop or a close destroys the range, whose done() then never settles,
    // and wakes only a wait already armed: one landing during an await here
    // would park this loop for good, listening on a closed core.
    const gone = () => entry.dropped || this._closing
    let delay = CUT_POLL_MIN_MS
    let held = null
    while (!p.done && !p.failed && !gone()) {
      const all = await advertisedHeld(core, to, from)
      if (gone()) break
      if (all) {
        held = (await core.has(from, to)) ? 'done' : 'sparse'
        break
      }
      if (p.done || p.failed) break
      let timer = null
      let onPeer = null
      const why = await new Promise((resolve) => {
        entry.wake = () => resolve('wake')
        p.settled.then(() => resolve('settled'))
        onPeer = () => resolve('peer')
        core.on('peer-add', onPeer)
        if (core.peers.length > 0) timer = setTimeout(() => resolve('tick'), delay)
      })
      entry.wake = null
      core.off('peer-add', onPeer)
      if (timer !== null) clearTimeout(timer)
      if (why === 'wake') break
      delay = why === 'tick' ? Math.min(delay * 2, CUT_POLL_MAX_MS) : CUT_POLL_MIN_MS
    }
    if (gone()) return null
    if (p.done) held = 'done'
    if (held === null) return null
    // Its blocks no peer advertised would otherwise come later, past the
    // read, and stay.
    if (!p.done) {
      try {
        p.range.destroy()
      } catch {}
    }
    if (entry.past === p) entry.past = null
    return held
  }

  // Reads writer K's unsure range again at once when `peer`, which joined,
  // advertises a block there this seeder lacks, checked REREAD_PEER_MS from
  // now, once it has synced and answered for the range (asked for its
  // bitfield there, as a seeder holding the blocks below the cut sends no
  // want past them), up to `tries` times. Any other peer, a reader that
  // connects or one reconnecting in a loop, leaves the backoff as it is: a
  // writer whose device is gone keeps its unsure range for good.
  _rereadIfOffered (key, entry, peer, tries) {
    const stale = () => entry.dropped || this._closing || this._groupServed.get(key) !== entry || peer.removed === true
    const timer = setTimeout(async () => {
      try {
        const b = this._groups.get(key)
        if (stale() || !b || !Number.isSafeInteger(b.unsureFrom)) return
        if (peer.remoteSynced === true) askHeld(peer, [b.unsureFrom])
        if (!peerAnswered(peer, b.unsureTo, b.unsureFrom)) {
          if (tries > 1) this._rereadIfOffered(key, entry, peer, tries - 1)
          return
        }
        if (!(await peerOffers(entry.core, peer, b.unsureFrom, b.unsureTo)) || stale()) return
        entry.rereadDelay = REREAD_MIN_MS
        this._armReread(key, entry, 0)
      } catch {}
    }, REREAD_PEER_MS)
    if (timer.unref) timer.unref()
  }

  // Arms the next read again of writer K's unsure range in `delay` ms (none
  // without one), replacing any armed before.
  _armReread (key, entry, delay) {
    if (entry.rereadTimer !== null) clearTimeout(entry.rereadTimer)
    entry.rereadTimer = null
    const b = this._groups.get(key)
    if (entry.dropped || this._closing || !b || !Number.isSafeInteger(b.unsureFrom)) return
    entry.rereadTimer = setTimeout(() => {
      entry.rereadTimer = null
      if (entry.dropped || this._closing || this._groupServed.get(key) !== entry) return
      entry.reread = true
      this._cutGroupCore(key, entry)
    }, delay)
    if (entry.rereadTimer.unref) entry.rereadTimer.unref()
  }

  // A writer its diary cut (docs/protocol.md section 10) keeps its blocks
  // below the cut and, from the cut on, its group-leave and group-key blocks
  // only, which every fold still counts there and readers read past a hole:
  // a reader fed by seeders folds as one holding the whole log. The blocks
  // past the cut are fetched a chunk at a time, read, and cleared unless
  // they are one of those (Hypercore keeps the tree nodes the proofs of the
  // kept blocks need). A chunk is listed as read before its blocks go: after
  // a crash in between, the next serve reads the range again and clears
  // what it still holds beyond the kept blocks. A chunk read from sparse
  // peers only (_groupPastRange 'sparse') joins the binding's unsure range,
  // read again chunk by chunk once a peer joins and at growing intervals:
  // a leave or key block those peers lacked comes from a fuller one, and a
  // chunk read whole leaves the range. The quota counts what is kept. One
  // pass at a time; growth or a new cut during a pass runs another.
  _cutGroupCore (key, entry) {
    if (entry.cutting) {
      entry.cutAgain = true
      if (entry.wake !== null) entry.wake()
      return
    }
    entry.cutting = true
    const stale = () => entry.dropped || this._closing || this._groupServed.get(key) !== entry
    const run = async () => {
      for (;;) {
        entry.cutAgain = false
        if (stale()) return
        const cut = entry.cut
        const b = this._groups.get(key)
        if (cut === null || !b || !Number.isSafeInteger(b.clearedFrom)) return
        const core = entry.core
        const below = keptBelow(cut)
        const moved = () => stale() || entry.cut !== cut
        if (!entry.counted) {
          const { keep, clear } = await cutRange(core, b.clearedFrom, b.clearedTo)
          if (moved()) continue
          for (const [start, end] of clear) await core.clear(start, end)
          if (moved()) {
            this._rearmGroupDownload(entry)
            continue
          }
          entry.keptPast = new Map(keep)
          entry.keptPastBytes = keep.reduce((n, [, bytes]) => n + bytes, 0)
          entry.counted = true
          this._charterPastKept(key, entry)
        }
        if (core.byteLength > this.maxLogBytes) {
          const to = Math.min(core.contiguousLength, below)
          while (entry.belowCounted < to) {
            let raw = null
            try {
              raw = await core.get(entry.belowCounted, { wait: false, raw: true })
            } catch {}
            if (moved()) break
            entry.belowBytes += raw === null ? 0 : raw.byteLength
            entry.belowCounted++
          }
          if (moved()) continue
        }
        if (this._groupKeptOver(entry)) {
          // Refused as at admission, or every rescan would fetch it again.
          const owner = this._served.get(entry.diary)
          if (owner && !owner.dropped) owner.groupRefused.set(key, b.seq)
          this._dropGroup(key, 'quota')
          return
        }
        if (!entry.cutConfirmed) return
        // A lower cut first reads down from the range already read, so that
        // range stays one piece; then up to the signed length; then, when
        // asked, the unsure range again.
        const end = Math.min(core.length, MAX_LOG_BLOCKS)
        const down = b.clearedFrom > below
        const unsure = Number.isSafeInteger(b.unsureFrom)
        let from
        let to
        let again = false
        if (down) {
          from = Math.max(below, b.clearedFrom - CUT_CHUNK)
          to = b.clearedFrom
        } else if (b.clearedTo < end) {
          from = b.clearedTo
          to = Math.min(end, from + CUT_CHUNK)
        } else if (entry.reread && unsure) {
          again = true
          from = entry.rereadAt === null ? b.unsureFrom : Math.max(entry.rereadAt, b.unsureFrom)
          to = Math.min(b.unsureTo, from + CUT_CHUNK)
        } else {
          entry.reread = false
          return
        }
        const res = from < to ? await this._groupPastRange(entry, from, to) : 'done'
        if (moved()) continue
        if (res === null) {
          if (entry.cutAgain) continue
          return
        }
        const { keep, clear } = await cutRange(core, from, to)
        if (moved()) continue
        if (again) {
          if (res === 'sparse') entry.rereadLeft = widen(entry.rereadLeft, from, to)
          entry.rereadAt = to
          if (to >= b.unsureTo) {
            const left = entry.rereadLeft
            if (left === null) {
              delete b.unsureFrom
              delete b.unsureTo
            } else {
              b.unsureFrom = left.from
              b.unsureTo = left.to
            }
            entry.reread = false
            entry.rereadAt = null
            entry.rereadLeft = null
            entry.rereadDelay = Math.min(entry.rereadDelay * 2, REREAD_MAX_MS)
            this._armReread(key, entry, entry.rereadDelay)
            this._persist().catch(noop)
          }
        } else {
          if (down) b.clearedFrom = from
          else b.clearedTo = to
          if (res === 'sparse') {
            const u = widen(unsure ? { from: b.unsureFrom, to: b.unsureTo } : null, from, to)
            b.unsureFrom = u.from
            b.unsureTo = u.to
            if (entry.rereadAt !== null) entry.rereadLeft = widen(entry.rereadLeft, from, to)
            if (!unsure) this._armReread(key, entry, entry.rereadDelay)
          }
          try {
            await this._persist()
          } catch (err) {
            entry.counted = false
            throw err
          }
          if (moved()) {
            entry.counted = false
            continue
          }
        }
        for (const [start, end] of clear) await core.clear(start, end)
        if (moved()) {
          entry.counted = false
          this._rearmGroupDownload(entry)
          continue
        }
        for (const [i, bytes] of keep) {
          if (entry.keptPast.has(i)) continue
          entry.keptPast.set(i, bytes)
          entry.keptPastBytes += bytes
        }
        if (keep.length > 0) this._charterPastKept(key, entry)
      }
    }
    run().catch(noop).then(() => {
      entry.cutting = false
      if (entry.cutAgain && !stale()) this._cutGroupCore(key, entry)
    })
  }

  // A cut writer kept more blocks past its cut: a CW whose charter is read
  // reads its leaves there (_scanCharter).
  _charterPastKept (key, entry) {
    if (key !== entry.group && entry.charterLimit !== undefined) this._scanCharter(key, entry)
  }

  // Local re-gate of a served group core, the twin of _gateMedia: block 0
  // in the main store must be byte-identical to the quarantined one (else
  // 'fork') and a header naming the same keys.
  _gateGroup (key, entry) {
    if (entry.dropped || entry.headerOk || entry.gating || this._closing) return
    if (entry.core.contiguousLength < 1) return
    entry.gating = true
    let raw = null
    let visibility = null
    const check = async () => {
      try {
        raw = await entry.core.get(0, { wait: false, raw: true })
      } catch {
        return 'header-invalid'
      }
      if (raw === null) return 'header-invalid'
      if (entry.expected !== null && !b4a.equals(raw, entry.expected)) return 'fork'
      visibility = this._groupVisibility(entry.group)
      return groupVerdict(raw, key, entry.group, entry.diary, visibility, entry.cut === 0)
    }
    check().then(async (reason) => {
      if (this.regateHook) await this.regateHook(key, reason)
      entry.gating = false
      if (entry.dropped || this._closing || this._groupServed.get(key) !== entry) return
      // The root's header may have been recorded while this gate ran, and
      // _recheckGroupBoxes skips a writer not gated yet: check the box
      // against the visibility known now.
      const now = this._groupVisibility(entry.group)
      if (reason === null && now !== visibility) reason = groupVerdict(raw, key, entry.group, entry.diary, now, entry.cut === 0)
      if (reason !== null) return this._dropGroup(key, reason)
      entry.headerOk = true
      entry.expected = null
      clearTimeout(entry.headerTimer)
      entry.headerTimer = null
      this._deleteGroupBackoff(entry.by + ':' + key)
      this._scanRoot(key, entry)
      this._scanActivity(key, entry)
    }, () => {
      entry.gating = false
      if (!entry.dropped && !this._closing) this._dropGroup(key, 'header-invalid')
    })
  }

  // The hint has its own cursors: catalogue scans skip writers and private
  // roots, but either can carry a membership change. Rebuilding a failed
  // hint must read every bound core again without replaying its notices.
  _queueGroupNotices (scope = null) {
    if (this.onGroupNotice === null || this._closing) return
    for (const [group, root] of this._groupServed) {
      if (group !== root.group || root.dropped || !root.headerOk) continue
      const header = this._groupIndex.header(group)
      if (!header || header.kind !== 'group') continue
      const C = header.community
      if (scope !== null && scope !== group && (C === null || scope !== C)) continue
      const community = this._noticeCommunity(group, root, header)
      if (community === undefined) continue
      let state = root.groupNotice
      if (state === null) {
        const rootBound = this._rootBound(group, header.diary)
        state = root.groupNotice = {
          hint: createGroupHint({ group, creator: header.diary, join: header.join, visibility: header.visibility, community, rootBound, budget: this._groupNoticeBudget }),
          // Which roots were bound when the hint was built: a change rebuilds
          // it (the hint answers unknown for an unbound root).
          bound: noticeBound(rootBound, community),
          cursors: new Map(),
          rebuild: false,
          tokens: 4,
          at: clock.now(),
          busy: false,
          again: false,
          // The header's name, then the root's latest group-meta name, for
          // while the index's hints are behind (_noticeName).
          name: noticeName(header.name)
        }
      }
      if (state.busy) {
        state.again = true
        continue
      }
      state.busy = true
      // Cached reads may resolve in microtasks. Give sockets and timers a
      // turn between groups, including passes queued while one is busy.
      this._groupNoticeScan = this._groupNoticeScan.then(() => new Promise((resolve) => setImmediate(resolve))).then(() => this._scanGroupNotices(group, root, header, state)).catch(() => {
        state.hint.incomplete()
        state.rebuild = true
        for (const e of this._groupServed.values()) {
          if (e.group === group || (C !== null && e.group === C)) e.noticeFrom = Math.max(e.noticeFrom, e.core.contiguousLength)
        }
      }).then(() => {
        state.busy = false
        if (!state.again) return
        state.again = false
        this._queueGroupNotices(group)
      })
    }
  }

  // The hint's community config for root G: { key, creator, join } of its
  // parent, null for a standalone group, or undefined while neither is
  // known. The index keeps only a projection of the header, so a group
  // naming no community counts as standalone only once its own block 0 is
  // one isStandaloneHeader accepts; a missing parent never does.
  _noticeCommunity (group, root, header) {
    const C = header.community
    if (C !== null) {
      const parent = this._groupIndex.header(C)
      return parent && parent.kind === 'community' ? { key: C, creator: parent.diary, join: parent.join, rootBound: this._rootBound(C, parent.diary) } : undefined
    }
    if (root.standalone === null) this._checkStandalone(group, root)
    return root.standalone === true ? null : undefined
  }

  // A failed read or a block 0 not held locally leaves the answer unknown,
  // so the next natural pass reads again; only a block read and found to be
  // no standalone header (or no header at all) settles it as false.
  _checkStandalone (group, root) {
    // A throw from get() rejects here too, never inside the caller's pass.
    root.standalone = Promise.resolve().then(() => root.core.get(0, { wait: false, raw: true })).then((raw) => {
      if (raw === null) return null
      let header = null
      try { header = decodeBlock(raw) } catch {}
      return isStandaloneHeader(header)
    }, () => null).then((standalone) => {
      root.standalone = standalone
      if (standalone === true && !root.dropped && !this._closing && this._groupServed.get(group) === root) this._queueGroupNotices(group)
    }).catch(noop)
  }

  _groupNoticeCores (group, C, hint) {
    const cores = new Map()
    let pending = false
    // A standalone group (C null) has only its own cores.
    const scopes = C === null ? [group] : [group, C]
    for (const scope of scopes) {
      if (this._isBlocked(scope) || !this._groupServed.has(scope) ||
        this._groupCoreCount(scope) >= Math.min(this.maxGroupWriters, MAX_GROUP_WRITERS)) hint.incomplete()
    }
    for (const [diary, e] of this._served) {
      for (const scope of scopes) {
        for (const mark of e.groupEvents.get(scope) || []) {
          if (mark.kind === 'cut') hint.mark(diary, mark.writer, mark.cut)
        }
      }
      for (const [writer, join] of e.groupLive) {
        if ((join.group === group || (C !== null && join.group === C)) && !this._groups.has(writer)) hint.incomplete()
      }
    }
    for (const [key, binding] of this._groups) {
      if (!binding || (binding.group !== group && (C === null || binding.group !== C))) continue
      const e = this._groupServed.get(key)
      const diary = this._served.get(binding.diary)
      const row = this._groupIndex.writer(key)
      if (!e || e.dropped || e.core.fork !== 0 || !diary || diary.dropped || this._isBlocked(binding.diary)) {
        hint.incomplete()
        continue
      }
      const uncertain = !diary.gated || !scanCaughtUp(diary)
      if (uncertain && this._groupScanCounts(binding.diary, diary)) {
        pending = true
        continue
      }
      const cut = key !== binding.group && Number.isSafeInteger(binding.cut) ? Math.max(1, binding.cut) : null
      const length = cut === null ? e.core.length : Math.min(cut, e.core.length)
      // `!row` is also the creator guard: the hint trusts header.diary as G's
      // creator, and a root has its index row only once that diary's own join
      // bound it (_reconcileGroups, _indexKeptRoot), so an unbound root stays silent.
      if (!e.headerOk || e.core.contiguousLength < length || !row) {
        if (uncertain) hint.incomplete()
        else pending = true
        continue
      }
      if (uncertain && key === binding.group) hint.incomplete()
      if (row.group !== binding.group || row.diary !== binding.diary) {
        hint.incomplete()
        continue
      }
      if (Number.isSafeInteger(binding.cut)) hint.mark(binding.diary, key, binding.cut)
      cores.set(key, { entry: e, length, cut, uncertain, signed: e.core.length, held: new Set() })
    }
    return pending ? null : cores
  }

  async _scanGroupNotices (group, root, header, state) {
    const C = header.community
    const stale = () => this._closing || root.dropped || this._groupServed.get(group) !== root
    if (stale()) return
    const community = this._noticeCommunity(group, root, header)
    if (community === undefined) return
    // Only the hint cursor rewinds. Notice floors and token buckets survive
    // failures, so rescanning a ban cannot replay earlier messages.
    const rootBound = this._rootBound(group, header.diary)
    if (state.bound !== noticeBound(rootBound, community)) state.rebuild = true
    const rebuild = () => {
      state.hint.incomplete()
      state.hint = createGroupHint({ group, creator: header.diary, join: header.join, visibility: header.visibility, community, rootBound, budget: this._groupNoticeBudget })
      state.bound = noticeBound(rootBound, community)
      for (const cursor of state.cursors.values()) cursor.scanned = 0
      state.name = noticeName(header.name)
      state.rebuild = false
    }
    const rebuilt = state.rebuild
    if (rebuilt) rebuild()
    const discard = () => {
      for (const e of this._groupServed.values()) {
        if (e.group === group || (C !== null && e.group === C)) e.noticeFrom = Math.max(e.noticeFrom, e.core.contiguousLength)
      }
    }
    if (this._groupIncomplete(group) || (C !== null && this._groupIncomplete(C))) {
      discard()
      return
    }
    let cores = this._groupNoticeCores(group, C, state.hint)
    if (cores === null) {
      discard()
      return
    }
    // An unread diary suffix may cut its authority records. Recheck even
    // previously scanned records while that diary is excluded by the budget.
    if ([...cores.values()].some((c) => c.uncertain)) {
      if (!rebuilt) {
        rebuild()
        cores = this._groupNoticeCores(group, C, state.hint)
      }
      state.rebuild = true
    }
    const uncertainWriters = new Set([...cores].filter(([, c]) => c.uncertain).map(([writer]) => writer))
    for (const writer of state.cursors.keys()) {
      if (!cores.has(writer)) state.hint.incomplete()
    }
    const candidates = []
    for (const [writer, { entry: e, length, cut, uncertain, signed, held }] of cores) {
      let cursor = state.cursors.get(writer)
      if (!cursor) {
        cursor = { entry: e, scanned: 0, notice: e.noticeFrom, tokens: 4, at: clock.now() }
        state.cursors.set(writer, cursor)
      }
      if (cursor.entry !== e) {
        state.hint.incomplete()
        continue
      }
      const from = Math.max(e.noticeFrom, cursor.notice)
      cursor.notice = Math.max(cursor.notice, length)
      let messages = 0
      // bindCores keeps leaves and keys beyond a cut's holes. Read those
      // again because a sparse reread can discover one below our cursor.
      // The cut fetch may wait forever, so use held blocks, not its progress.
      const seqs = []
      for (let seq = cursor.scanned; seq < length; seq++) seqs.push(seq)
      if (cut !== null) {
        for (let seq = await nextHeld(e.core, length, signed); seq !== -1; seq = await nextHeld(e.core, seq + 1, signed)) seqs.push(seq)
      }
      for (const seq of seqs) {
        const raw = await e.core.get(seq, { wait: false, raw: true })
        if (stale()) return
        if (raw === null) {
          if (cut !== null && seq >= cut) continue
          state.hint.incomplete()
          state.rebuild = true
          break
        }
        if (seq < length) cursor.scanned = seq + 1
        else held.add(seq)
        let record = null
        try { record = decodeBlock(raw) } catch {}
        const valid = state.hint.add(record, { diary: e.diary, writer, seq, community: C !== null && e.group === C })
        if (valid && seq > 0 && ['group-admit', 'group-ban', 'group-admin', 'group-meta'].includes(record.type)) {
          // An unseen cut can void authority or the node a causal reference
          // orders against. Neither may turn an uncertain member into a yes.
          const refs = [...(record.cuts || []).map((c) => ({ writer: c.writer, seq: c.seq - 1 })), record.seen, record.lifts].filter((r) => r && r.seq > 0)
          if ((uncertain && (cut === null || seq < cut)) || refs.some((r) => uncertainWriters.has(r.writer))) state.hint.incomplete()
        }
        if (valid && writer === group && record.type === 'group-meta') state.name = noticeName(record.name)
        if (uncertain || !valid || seq < from || (cut !== null && seq >= cut) || e.group !== group || !noticeFor(record, { private: header.visibility === 'private' })) continue
        // Each writer can spend at most its burst. Keeping that many per
        // writer also prevents a banned writer from crowding out another.
        if (messages++ < 4) candidates.push({ writer, seq, e, cursor })
      }
    }
    for (const c of cores.values()) {
      if (c.cut === null) continue
      for (let seq = await nextHeld(c.entry.core, c.length, c.signed); seq !== -1; seq = await nextHeld(c.entry.core, seq + 1, c.signed)) {
        if (!c.held.has(seq)) return
      }
    }
    if (stale() || this._groupIncomplete(group) || (C !== null && this._groupIncomplete(C))) return
    const current = this._groupNoticeCores(group, C, state.hint)
    if (current === null || current.size !== cores.size) return
    for (const [writer, c] of current) {
      const cursor = state.cursors.get(writer)
      const before = cores.get(writer)
      if (!cursor || !before || before.entry !== c.entry || cursor.scanned < c.length || before.cut !== c.cut || before.uncertain !== c.uncertain || before.signed !== c.signed) return
    }
    if (candidates.length === 0) return
    const members = state.hint.members()
    if (members === null) return
    const allowed = new Set(members)
    const uncertainDiaries = new Set([...current.values()].filter((c) => c.uncertain).map((c) => c.entry.diary))
    const name = header.visibility === 'private' ? null : this._noticeName(group, state)
    for (const { writer, seq, e, cursor } of candidates) {
      if (!allowed.has(e.diary)) continue
      // Membership alone does not authorize a retired device's new posts.
      const diary = this._served.get(e.diary)
      const marks = diary.groupEvents.get(group) || []
      if (marks.some((m) => m.kind === 'cut' && m.writer === writer && seq >= Math.max(1, m.cut)) ||
        (e.cut !== null && seq >= Math.max(1, e.cut))) continue
      const recipients = members.filter((d) => d !== e.diary && !uncertainDiaries.has(d)).slice(0, MAX_GROUP_WRITERS)
      if (recipients.length === 0 || !this._takeGroupNotice(state, cursor)) continue
      const input = b4a.alloc(72)
      b4a.copy(b4a.from(group, 'hex'), input, 0)
      b4a.copy(b4a.from(writer, 'hex'), input, 32)
      b4a.writeUInt32BE(input, Math.floor(seq / 0x100000000), 64)
      b4a.writeUInt32BE(input, seq % 0x100000000, 68)
      const digest = b4a.alloc(16)
      sodium.crypto_generichash(digest, input, this._keyPair.secretKey)
      const nid = b4a.toString(digest, 'hex')
      for (let i = 0; i < recipients.length; i += MAX_NOTICE_RECIPIENTS) {
        const event = { v: 1, kind: 'group', group, visibility: header.visibility, name, nid, recipients: recipients.slice(i, i + MAX_NOTICE_RECIPIENTS) }
        if (!validateGroupNotice(event)) continue
        try { this.onGroupNotice(event) } catch {}
      }
    }
  }

  // The name a group notice shows: the index's name hint (pickCharter in
  // lib/group-index.js, the root's and the creator's other writers'), or,
  // while those scans are behind, the root's own latest meta.
  _noticeName (group, state) {
    return this._rootScanBehind(group) ? state.name : noticeName(this._groupIndex.nameOf(group))
  }

  _takeGroupNotice (group, writer) {
    const now = clock.now()
    for (const bucket of [group, writer]) {
      bucket.tokens = Math.min(4, bucket.tokens + Math.max(0, now - bucket.at) / 30000)
      bucket.at = now
    }
    if (group.tokens < 1 || writer.tokens < 1) return false
    group.tokens--
    writer.tokens--
    return true
  }

  // Folds the catalogue records of a served community root into the group
  // index, each block once, in log order, up to the contiguous prefix
  // (docs/protocol.md section 10, "Protocol v2 admission and scan"):
  // group-meta, group-image, group-about, group-create (only the
  // community's creator creates groups, so beyond the root only the CWs of
  // its diary are read, by _scanCharter) and group-leave (the catalogue
  // hint then lists the root's creates alone). Only after
  // the header verified locally, so the root's kind is known. A public
  // group's root folds only its group-meta, group-image and group-about; a
  // private root seals them and is not scanned. One pass at a time per root; growth during a pass runs another.
  _scanRoot (key, entry) {
    this._queueGroupNotices(entry.group)
    if (key !== entry.group) return this._scanCharter(key, entry)
    if (!entry.headerOk || entry.rootScanning || entry.dropped || this._closing) return
    const header = this._groupIndex.header(key)
    if (header === null || !this._rootScanned(header)) return
    const community = header.kind === 'community'
    this._syncRootCut(key, header)
    // The header verified only now, or the root grew: its creator's other
    // writers may wait for it.
    for (const k of this._groupIndex.writersOf(key, header.diary)) {
      const e = this._groupServed.get(k)
      if (e) this._scanCharter(k, e)
    }
    if (entry.rootScanned === 0) {
      this._groupIndex.resetRoot(key)
      entry.rootScanned = 1
    }
    this._scanGroupCore(key, entry, (block, i) => {
      const t = block.type
      if (t !== 'group-meta' && t !== 'group-image' && t !== 'group-about' && ((t !== 'group-create' && t !== 'group-leave') || !community)) return
      if (validateGroupRecord(block, i, { root: true, community }) !== null) return
      this._groupIndex.foldRoot(key, block, i)
    }, {
      queued: !community,
      needles: community ? null : [GROUP_META_BYTES, GROUP_IMAGE_BYTES, GROUP_ABOUT_BYTES],
      // A sibling `seen` ranks by the root seq it names only once the root
      // was read past it, and a shown record whose named block was not held
      // when its writer was read gets that block's `at` now (_readAnchors).
      done: () => {
        this._groupIndex.setRootLength(key, entry.rootScanned)
        this._readAnchors(key, entry)
      }
    })
  }

  // Reads, for each shown sibling record naming a root block it had not
  // read, that one block (at most one per field and writer), never the
  // sibling's core again.
  _readAnchors (root, entry) {
    const wanted = this._groupIndex.anchorsWanted(root, entry.rootScanned)
    if (wanted.length === 0) return
    const stale = () => entry.dropped || this._closing || this._groupServed.get(root) !== entry
    const run = async () => {
      for (const { writer, field, seq } of wanted) {
        let raw = null
        try {
          raw = await entry.core.get(seq, { wait: false, raw: true })
        } catch {}
        if (stale()) return
        if (raw === null) continue
        let at = NaN
        try {
          at = Date.parse(decodeBlock(raw).at)
        } catch {}
        this._groupIndex.setAnchorAt(root, writer, field, seq, at)
      }
    }
    run().catch(noop)
  }

  // Whether a mark of the root's creator diary cuts the root itself (a mark
  // the slot walk ignores): the fold then counts no sibling charter.
  _syncRootCut (root, header) {
    const diary = this._served.get(header.diary)
    const events = diary && diary.groupEvents ? diary.groupEvents.get(root) || [] : []
    this._groupIndex.setRootCut(root, events.some((m) => m.kind === 'cut' && m.writer === root))
  }

  // The `at` (ms) of the cut the slot walk applies to writer `key`, null
  // with none, NaN when unknown (a sibling charter hint then counts nothing).
  _charterCutAt (key, entry) {
    if (entry.cut === null || entry.cut === undefined) return null
    const diary = this._served.get(entry.diary)
    const walks = diary ? diary.groupWalks : undefined
    const s = walks ? walks.get(entry.group) : undefined
    if (s === undefined || s.cutAt === undefined || groupWalkCut(walks, entry.group, key) !== entry.cut) return NaN
    const at = s.cutAt.get(key)
    return Number.isFinite(at) ? at : NaN
  }

  // Folds the group-meta, group-image and group-about of writer `key`, and
  // a community CW's group-create and group-leave, into the index (docs/protocol.md section
  // 10, "Seeder hints" and "Catalogue hints"): a core of a
  // scanned root's header diary other than the root, only while that diary
  // bound the root and only below the writer's diary cut, each block once,
  // in log order, on its own cursor. A CW's group-leave counts past the cut
  // too, as in the fold: the ones the cut keeps (`keptPast`,
  // _cutGroupCore) are read after the prefix. A moved cut reads it again from the
  // start; a writer that stops qualifying is forgotten. Private roots are
  // never read. In a community only the CW shapes (group null) validate.
  _scanCharter (key, entry) {
    if (!entry || key === entry.group || entry.dropped || this._closing) return
    const root = entry.group
    const header = this._charterHeader(key, entry)
    if (header === null) return this._forgetCharter(key, entry)
    this._syncRootCut(root, header)
    const limit = this._charterLimit(key, entry)
    // At once, also during a pass or a retry: the running pass sees the new
    // limit (stale) and folds nothing more above a new cut.
    if (entry.charterLimit !== limit) {
      this._groupIndex.resetCharter(root, key)
      entry.charterScanned = 1
      entry.charterPast = new Set()
      entry.charterLimit = limit
      clearTimeout(entry.charterRetry)
      entry.charterRetry = null
    }
    let set = this._charterScans.get(root)
    if (set === undefined) {
      set = new Set()
      this._charterScans.set(root, set)
    }
    set.add(key)
    if (entry.charterScanning || entry.charterRetry) return
    const community = header.kind === 'community'
    if (entry.charterScanned >= Math.min(entry.core.contiguousLength, limit) && !this._charterPastPending(entry, community)) return
    const gone = () => entry.dropped || this._closing || this._groupServed.get(key) !== entry
    const stale = () => gone() || entry.charterLimit !== limit
    entry.charterScanning = true
    let failed = false
    const run = async () => {
      const cutAt = this._charterCutAt(key, entry)
      while (!stale() && entry.charterScanned < Math.min(entry.core.contiguousLength, limit)) {
        const i = entry.charterScanned
        let raw = null
        try {
          raw = await entry.core.get(i, { wait: false, raw: true })
        } catch {}
        if (stale()) return
        if (raw === null) {
          failed = true
          return
        }
        entry.charterScanned = i + 1
        entry.charterReadFailures = 0
        const create = community && (b4a.includes(raw, GROUP_CREATE_BYTES) || b4a.includes(raw, GROUP_LEAVE_BYTES))
        if (!create && !b4a.includes(raw, GROUP_META_BYTES) && !b4a.includes(raw, GROUP_IMAGE_BYTES) && !b4a.includes(raw, GROUP_ABOUT_BYTES)) continue
        let block = null
        try {
          block = decodeBlock(raw)
        } catch {}
        if (block === null || typeof block !== 'object') continue
        const t = block.type
        if (t !== 'group-meta' && t !== 'group-image' && t !== 'group-about' && ((t !== 'group-create' && t !== 'group-leave') || !community)) continue
        if (validateGroupRecord(block, i, { root: false, community }) !== null) continue
        // A leave on a CW retires its generation in the fold, so the
        // catalogue hint lists the root's creates alone from then on.
        if (t === 'group-create' || t === 'group-leave') {
          this._groupIndex.foldCharter(root, key, block, { seq: i })
          continue
        }
        // The `at` of the root block `seen` names bounds the record under a
        // cut (pickCharter in lib/group-index.js); one not held yet is read
        // by the root scan (_readAnchors). undefined: not read.
        let anchorAt
        const seen = block.seen
        if (seen !== null && seen.writer === root) {
          const r = this._groupServed.get(root)
          let anchor = null
          try {
            if (r && seen.seq < r.core.contiguousLength) anchor = await r.core.get(seen.seq, { wait: false, raw: true })
          } catch {}
          if (stale()) return
          if (anchor !== null) {
            anchorAt = NaN
            try {
              anchorAt = Date.parse(decodeBlock(anchor).at)
            } catch {}
          }
        }
        this._groupIndex.foldCharter(root, key, block, { seq: i, anchorAt, cutAt })
      }
      if (stale() || !community) return
      for (const i of this._charterPastUnread(entry)) {
        let raw = null
        try {
          raw = await entry.core.get(i, { wait: false, raw: true })
        } catch {}
        if (stale()) return
        if (raw === null) {
          failed = true
          return
        }
        entry.charterPast.add(i)
        let block = null
        try {
          block = decodeBlock(raw)
        } catch {}
        if (block === null || typeof block !== 'object' || block.type !== 'group-leave') continue
        if (validateGroupRecord(block, i, { root: false, community }) !== null) continue
        this._groupIndex.foldCharter(root, key, block, { seq: i })
      }
    }
    const start = () => run().catch(noop)
    let go
    if (!community) {
      go = this._rootScanQueue.then(start, start)
      this._rootScanQueue = go.catch(noop)
    } else {
      go = start()
    }
    go.then(() => {
      entry.charterScanning = false
      if (gone()) return
      if (failed && entry.charterLimit === limit) return this._retryCharterScan(key, entry)
      this._scanCharter(key, entry)
    })
  }

  // The seqs at or past a CW's charter limit the cut kept (`keptPast`, its
  // leaves and key blocks) that its charter scan has not read, in order.
  _charterPastUnread (entry) {
    const out = []
    if (!entry.keptPast || entry.charterLimit === undefined) return out
    for (const i of entry.keptPast.keys()) {
      if (i >= entry.charterLimit && !(entry.charterPast && entry.charterPast.has(i))) out.push(i)
    }
    return out.sort((a, b) => a - b)
  }

  // Whether a community CW's charter scan has kept blocks past its cut to
  // read (_charterPastUnread).
  _charterPastPending (entry, community) {
    return community && this._charterPastUnread(entry).length > 0
  }

  // The header of the root writer `key` reads the charter of
  // (_scanCharter), or null while it does not qualify: a verified scanned
  // root its header diary bound, `key` a gated writer of that diary in it,
  // nothing blocked.
  _charterHeader (key, entry) {
    const root = entry.group
    if (!entry.headerOk || this._isBlocked(key) || this._isBlocked(root)) return null
    const r = this._groupServed.get(root)
    if (!r || r.dropped || !r.headerOk) return null
    const header = this._groupIndex.header(root)
    if (header === null || !this._rootScanned(header) || header.diary !== entry.diary || !this._rootBound(root, header.diary)) return null
    const row = this._groupIndex.writer(key)
    return row !== null && row.group === root && row.diary === entry.diary && !row.left ? header : null
  }

  // The first seq of writer `key` its diary cut voids, at least 1; Infinity
  // without one. Only the cut the slot walk applies (entry.cut, from
  // groupWalkCut): a cut mark the walk ignores (the writer not live or
  // frozen then) voids nothing in the fold either.
  _charterLimit (key, entry) {
    return entry.cut === null || entry.cut === undefined ? Infinity : Math.max(1, entry.cut)
  }

  // Forgets what writer `key` gave root's charter hints: a cut moved, the
  // writer or its root stopped qualifying, or it is dropped.
  _forgetCharter (key, entry) {
    // Nothing folded: the writer is in no scan set and has no retry.
    if (entry.charterLimit === undefined) return
    const set = this._charterScans.get(entry.group)
    if (set !== undefined) {
      set.delete(key)
      if (set.size === 0) this._charterScans.delete(entry.group)
    }
    this._groupIndex.resetCharter(entry.group, key)
    entry.charterLimit = undefined
    entry.charterScanned = 0
    entry.charterPast = new Set()
    clearTimeout(entry.charterRetry)
    entry.charterRetry = null
  }

  // A dropped root: setHeader(null) already cleared its sources, so its
  // writers read again from the start once a root is served again.
  _forgetCharters (root) {
    const set = this._charterScans.get(root)
    if (set === undefined) return
    for (const k of [...set]) {
      const e = this._groupServed.get(k)
      if (e && e.group === root) this._forgetCharter(k, e)
    }
    this._charterScans.delete(root)
  }

  // As _retryRootScan, for a writer's charter scan.
  _retryCharterScan (key, entry) {
    if (entry.charterRetry || entry.dropped || this._closing || this._groupServed.get(key) !== entry) return
    entry.charterReadFailures = Math.min(entry.charterReadFailures + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.charterReadFailures - 1]
    entry.charterRetry = setTimeout(() => {
      entry.charterRetry = null
      this._scanCharter(key, entry)
    }, delay)
    if (entry.charterRetry.unref) entry.charterRetry.unref()
  }

  // Whether a writer root reads the charter of (_scanCharter) has not read
  // up to `end(entry)` yet.
  _charterBehind (root, end) {
    const set = this._charterScans.get(root)
    if (set === undefined) return false
    const header = this._groupIndex.header(root)
    const community = header !== null && header.kind === 'community'
    for (const k of set) {
      const e = this._groupServed.get(k)
      if (!e || e.dropped || e.group !== root || e.charterLimit === undefined) continue
      const row = this._groupIndex.writer(k)
      if (row === null || row.left) continue
      if (e.charterScanning || e.charterRetry || e.charterScanned < Math.min(end(e), e.charterLimit)) return true
      if (this._charterPastPending(e, community)) return true
    }
    return false
  }

  // Whether a root with this header is scanned: a community's, and a public
  // group's.
  _rootScanned (header) {
    return header.kind === 'community' || (header.kind === 'group' && header.visibility === 'public')
  }

  // `queued`: wait for the other queued scans (a group root holds the
  // creator's whole log). `needles`: raw bytes a block must contain any of to be
  // decoded at all (a prefilter; `fold` stays the real check). `done`: called
  // after each pass that is not stale.
  _scanGroupCore (key, entry, fold, { queued = false, needles = null, done = null } = {}) {
    const stale = () => entry.dropped || this._closing || this._groupServed.get(key) !== entry
    entry.rootScanning = true
    let failed = false
    const run = async () => {
      while (!stale() && entry.rootScanned < entry.core.contiguousLength) {
        const i = entry.rootScanned
        // A read that fails leaves the cursor here (what is folded stays)
        // and _retryRootScan reads it again: growth may never come.
        let raw = null
        try {
          raw = await entry.core.get(i, { wait: false, raw: true })
        } catch {}
        if (stale()) return
        if (raw === null) {
          failed = true
          return
        }
        entry.rootScanned = i + 1
        entry.rootReadFailures = 0
        if (needles !== null && !needles.some((needle) => b4a.includes(raw, needle))) continue
        entry.rootDecoded++
        let block = null
        try {
          block = decodeBlock(raw)
        } catch {}
        if (block === null || typeof block !== 'object') continue
        fold(block, i)
      }
    }
    const start = () => run().catch(noop)
    let go
    if (queued) {
      go = this._rootScanQueue.then(start, start)
      this._rootScanQueue = go.catch(noop)
    } else {
      go = start()
    }
    go.then(() => {
      entry.rootScanning = false
      if (stale()) return
      if (done !== null) done()
      if (failed) return this._retryRootScan(key, entry)
      if (entry.rootScanned < entry.core.contiguousLength) this._scanRoot(key, entry)
    })
  }

  // As _retryIndex: one timer per served core, backoff 2/10/30/60 s; the
  // answers stay incomplete meanwhile (_rootScanBehind).
  _retryRootScan (key, entry) {
    if (entry.rootRetry || entry.dropped || this._closing || this._groupServed.get(key) !== entry) return
    entry.rootReadFailures = Math.min(entry.rootReadFailures + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.rootReadFailures - 1]
    entry.rootRetry = setTimeout(() => {
      entry.rootRetry = null
      this._scanRoot(key, entry)
    }, delay)
    if (entry.rootRetry.unref) entry.rootRetry.unref()
  }

  // Whether the cores of root G are read for activity: a public group's (a
  // community's cores hold no group the trending list shows; a private
  // group's posts are sealed and never read). False while no header of G
  // was verified here.
  _activityGroup (group) {
    if (this._groupVisibility(group) !== 'public') return false
    const kept = this._groupHeaders.get(group)
    const header = kept !== undefined ? kept : this._groupIndex.header(group)
    return header !== null && header !== undefined && header.kind === 'group'
  }

  // The blocks of a served group core its posts may be in: all, or under a
  // cut those below it (past a cut only leaves and key blocks are kept).
  _activityLimit (entry) {
    return entry.cut === null ? Infinity : keptBelow(entry.cut)
  }

  // Records when public group core K last posted (lib/group-activity.js):
  // the validated group-post blocks of at most the last activityTail blocks
  // of its contiguous prefix, history before them never read. One pass at
  // a time per core, every pass on one queue apart from the root scans, and
  // each pass ends at the length it started with: growth meanwhile queues
  // another pass behind the other cores'. A failed read keeps the cursor
  // and retries as _retryRootScan does; answers stay incomplete meanwhile
  // (_activityBehind).
  _scanActivity (key, entry) {
    if (!entry.headerOk || entry.actScanning || entry.actRetry || entry.dropped || this._closing) return
    if (!this._activityGroup(entry.group)) return
    const gone = () => entry.dropped || this._closing || this._groupServed.get(key) !== entry
    const gen = entry.actGen
    const stale = () => gone() || entry.actGen !== gen
    entry.actScanning = true
    let failed = false
    const run = async () => {
      if (stale()) return
      const limit = this._activityLimit(entry)
      const end = Math.min(entry.core.contiguousLength, limit)
      entry.actScanned = Math.max(entry.actScanned, 1, end - this.activityTail)
      while (!stale() && entry.actScanned < end) {
        const i = entry.actScanned
        let raw = null
        try {
          raw = await entry.core.get(i, { wait: false, raw: true })
        } catch {}
        if (stale()) return
        if (raw === null) {
          failed = true
          return
        }
        entry.actScanned = i + 1
        entry.actReadFailures = 0
        let block = null
        try {
          block = decodeBlock(raw)
        } catch {}
        if (block === null || typeof block !== 'object' || block.type !== 'group-post') continue
        if (validateGroupRecord(block, i, { root: key === entry.group, private: false }) !== null) continue
        const t = Date.parse(block.at)
        if (Number.isSafeInteger(t) && t >= 0 && t <= Date.now() + MAX_FUTURE_MS) this._groupActivity.observe(key, t, i)
      }
    }
    const start = () => run().catch(noop)
    const go = this._activityQueue.then(start, start)
    this._activityQueue = go.catch(noop)
    go.then(() => {
      entry.actScanning = false
      if (gone()) return
      if (failed && entry.actGen === gen) return this._retryActivity(key, entry)
      if (entry.actScanned < Math.min(entry.core.contiguousLength, this._activityLimit(entry))) this._scanActivity(key, entry)
    })
  }

  // As _retryRootScan, for the activity scan.
  _retryActivity (key, entry) {
    if (entry.actRetry || entry.dropped || this._closing || this._groupServed.get(key) !== entry) return
    entry.actReadFailures = Math.min(entry.actReadFailures + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.actReadFailures - 1]
    entry.actRetry = setTimeout(() => {
      entry.actRetry = null
      this._scanActivity(key, entry)
    }, delay)
    if (entry.actRetry.unref) entry.actRetry.unref()
  }

  // Whether an activity pass still has to run: a served core of a public
  // group not read up to its contiguous prefix (below its cut), or being
  // read.
  _activityBehind () {
    for (const e of this._groupServed.values()) {
      if (e.dropped || !e.headerOk || !this._activityGroup(e.group)) continue
      if (e.actScanning || e.actScanned < Math.min(e.core.contiguousLength, this._activityLimit(e))) return true
    }
    return false
  }

  // Runtime drop of a group core (R6.1 order, as _dropMedia).
  _dropGroup (key, reason) {
    const entry = this._groupServed.get(key)
    if (!entry || entry.dropped || this._closing) return
    entry.dropped = true
    this._groupServed.delete(key)
    // A core judged before its header verified (fork, quota, blocked) ends
    // its join's wait, as a refusal during admission does; only the header
    // deadline grows it (the timer's _groupBackoffHit reads it).
    if (!entry.headerOk && reason !== 'timeout') this._deleteGroupBackoff(entry.by + ':' + key)
    this._pruneGroupHeader(entry.group)
    const binding = this._groups.get(key)
    this._noteDroppedRoot(key, binding, reason)
    this._groups.delete(key)
    this._groupsDropping.set(key, binding)
    this._storage.leave(key)
    this._stopEntry(entry)
    this._groupIndex.removeWriter(key)
    this._groupActivity.removeWriter(key)
    if (key === entry.group) {
      this._groupIndex.setHeader(key, null)
      this._forgetCharters(key)
    } else {
      this._forgetCharter(key, entry)
    }
    if (this.swarm) {
      try {
        this.swarm.leave(entry.core.discoveryKey).catch(noop)
      } catch {}
    }
    this.log({ event: 'group-rejected', key, diary: entry.diary, group: entry.group, reason })
    const inflight = this._inflight.get(key) || null
    const drop = (async () => {
      if (inflight) await inflight.catch(noop)
      try {
        await this._purge(key)
      } catch {
        if (!this._closing) this._fatal(key)
        return
      }
      this._groupsDropping.delete(key)
      this._storage.release(key)
      await this._persist()
    })()
    const tracked = drop.catch(noop).then(() => {
      if (this._drops.get(key) === tracked) this._drops.delete(key)
    })
    this._drops.set(key, tracked)
  }

  // Whether a core of G is served or being admitted.
  _groupHasCore (group) {
    for (const e of this._groupServed.values()) if (e.group === group && !e.dropped) return true
    for (const g of this._groupReserved.values()) if (g === group) return true
    return false
  }

  // Keeps the header fields of root G (verified through the quarantine or
  // in the main store). Bounded: a record lives only while a core of G is
  // served or being admitted, so stale ones go first; past the bound the
  // record is not kept and G's pages stay incomplete (indexGroup).
  _keepGroupHeader (group, header) {
    if (this._isBlocked(group) || header === null) return
    const rec = headerRecord(header)
    const prev = this._groupHeaders.get(group)
    if (prev !== undefined && prev.kind === rec.kind && prev.visibility === rec.visibility && prev.join === rec.join && prev.name === rec.name &&
      prev.community === rec.community && prev.member === rec.member) return
    const max = this.maxGroupCores + this.maxGroupInflight
    if (prev === undefined && this._groupHeaders.size >= max) {
      for (const k of [...this._groupHeaders.keys()]) this._pruneGroupHeader(k)
      if (this._groupHeaders.size >= max) return
    }
    this._groupHeaders.set(group, rec)
    this._persist().catch(noop)
    if (prev === undefined || prev.visibility !== rec.visibility) this._recheckGroupBoxes(group, rec.visibility).catch(noop)
  }

  // The verified visibility of root G ('public' | 'private'), or null while
  // no header of G was verified here.
  _groupVisibility (group) {
    const kept = this._groupHeaders.get(group)
    if (kept !== undefined) return kept.visibility
    const header = this._groupIndex.header(group)
    return header === null ? null : header.visibility
  }

  // A writer gated before its root's header was known never had its `box`
  // checked: re-read the block 0 of every gated writer of G and drop a
  // mismatch with 'header-invalid', as the gate would have. Resolves once
  // every check has run and any mismatch is dropped (start() awaits it).
  _recheckGroupBoxes (group, visibility) {
    // The root's visibility is known now: its public cores' activity can be
    // read (_scanActivity checks the header itself).
    if (visibility === 'public') {
      for (const [key, entry] of this._groupServed) if (entry.group === group) this._scanActivity(key, entry)
    }
    const checks = []
    for (const [key, entry] of this._groupServed) {
      if (key === group || entry.group !== group || !entry.headerOk || entry.dropped) continue
      const check = async () => {
        let raw = null
        try {
          raw = await entry.core.get(0, { wait: false, raw: true })
        } catch {}
        if (raw === null) return null
        return groupVerdict(raw, key, entry.group, entry.diary, visibility, entry.cut === 0)
      }
      checks.push(check().then((reason) => {
        if (reason === null || entry.dropped || this._closing || this._groupServed.get(key) !== entry) return
        this._dropGroup(key, reason)
      }, noop))
    }
    return Promise.all(checks)
  }

  // A blocked group, or one with no core left here, loses its record.
  _pruneGroupHeader (group) {
    if (!this._groupHeaders.has(group)) return
    if (!this._isBlocked(group) && this._groupHasCore(group)) return
    this._groupHeaders.delete(group)
    this._persist().catch(noop)
  }

  // A root stays while at least one served, unblocked diary still keeps the
  // group: its creator if it bound the root (_rootBound), a diary with a
  // bound writer in it, or a live join.
  _groupSupported (group) {
    const live = (d) => {
      const e = this._served.get(d)
      return !!e && !e.dropped && !this._isBlocked(d)
    }
    for (const [k, b] of this._groups) {
      if (b === null || b.group !== group) continue
      if (k === group ? this._rootBound(group, b.diary) : live(b.diary)) return true
    }
    for (const [d, e] of this._served) {
      if (!live(d)) continue
      for (const j of e.groupLive.values()) if (j.group === group && !j.left) return true
    }
    return false
  }

  // Blocking a group's creator, or revoking the issuer of its certificate,
  // removes the group root at seeders when that diary bound the root (the
  // `bound` bit recorded while it was served): the root's posts and
  // authority records are then the creator's content. A root whose header
  // only names the diary has no creator and stays while members keep it.
  // The purged root stays refused, across restarts, while the creator stays
  // gone (_goneRoots). Members' writers stay under the usual rules.
  _dropUnsupportedRoots () {
    // First every served root whose kept entry (the root admitted again
    // with a block 0 naming another diary) is back in force: it already
    // names the creator, so it is not rewritten, and the notes below may
    // evict it (_noteGoneRoot) once its root is gone.
    this._dropHeldRoots()
    for (const [k, g] of [...this._groupServed]) {
      if (k !== g.group) continue
      const gone = this._rootGone(k)
      if (gone === null) continue
      this._noteGoneRoot(k, g.diary, gone)
      this._dropGroup(k, gone)
    }
    // A purge above may record its creator's revoked issuer
    // (_noteRevokedCreator), which puts in force a kept entry of another
    // served root naming that creator.
    this._dropHeldRoots()
    if (this._groupRootStartup === null) {
      for (const [k, g] of [...this._groupServed]) {
        if (k === g.group && !this._groupSupported(k)) this._dropGroup(k, 'unbound')
      }
    }
    this._dropGoneRootStubs()
  }

  // After the roots: a held stub whose block 0 is a root of a creator now
  // gone goes as that root did (_stubRootGone), whether the creator left
  // in an adoption or later (a re-gate, a drop).
  _dropGoneRootStubs () {
    for (const [id, r] of [...this._headerStubs]) {
      const stub = this._stubCores.get(r.key)
      const gone = stub === undefined || r.dropping ? null : this._stubRootGone(r.key, stub.creator || null)
      if (gone !== null) this._dropHeaderStub(id, gone)
    }
  }

  _dropHeldRoots () {
    for (const [k, g] of [...this._groupServed]) {
      if (k !== g.group) continue
      const held = this._goneRootReason(k)
      if (held !== null) this._dropGroup(k, held)
    }
  }

  // Blocks start..start+blocks-1 of media core K bound to diary D, for the
  // HTTP route: null unless the binding exists, D is admitted and not
  // blocked, D's scan has caught up and tracks K (_mediaState), no block of
  // the range is deleted, start >= 1, the range is within K's signed length
  // and EVERY block is local. `bytes` is the exact total, taken from the last
  // block alone (every earlier block of an item is MEDIA_BLOCK_BYTES, which
  // the stream checks), `blocks` yields each block, read once, with
  // { wait: false }: nothing here ever waits on the network, and
  // a block gone meanwhile (K purged, cleared or closed mid-stream) makes next()
  // reject promptly instead of stalling the response.
  async mediaRead (diaryHex, coreHex, start, blocks) {
    try {
      if (typeof diaryHex !== 'string' || !HEX64.test(diaryHex)) return null
      if (typeof coreHex !== 'string' || !HEX64.test(coreHex)) return null
      const binding = this._media.get(coreHex)
      if (!binding || binding.diary !== diaryHex) return null
      if (!this._admitted.has(diaryHex) || this._isBlocked(diaryHex)) return null
      const entry = this._mediaServed.get(coreHex)
      if (!entry || entry.dropped || !entry.headerOk || this._closing) return null
      const core = entry.core
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(blocks)) return null
      if (start < 1 || blocks < 1 || start + blocks > core.length) return null
      // A tombstone can be applied during any await below: check again after
      // each one, so no byte of a range deleted meanwhile leaves (an early
      // end of the stream makes the route destroy the response).
      // A diary falling behind (it grew, or was re-served) also counts as
      // deleted, so a stream stops while its scan catches up. Recomputed
      // only when K's counters changed, so a long range does not cost
      // O(blocks) per streamed block.
      let seen = null
      let seenVer = -1
      let seenAnswer = false
      const deleted = () => {
        const state = this._mediaState(diaryHex, coreHex)
        if (state === null) return true
        if (state === seen && state.ver === seenVer) return seenAnswer
        seen = state
        seenVer = state.ver
        seenAnswer = this._mediaDeleted(state, start, blocks)
        return seenAnswer
      }
      if (deleted()) return null
      const end = start + blocks
      // One pass over the blocks (#129): an item is MEDIA_BLOCK_BYTES blocks
      // with a shorter last one, so the total needs only the last block,
      // which the stream then reuses. A range whose other blocks are not
      // exactly MEDIA_BLOCK_BYTES (not one item, or a core written by
      // hand) ends the stream with an error, and the route destroys the
      // response instead of sending a wrong length.
      if (!(await core.has(start, end))) return null
      const last = await core.get(end - 1, { wait: false, raw: true })
      if (last === null || deleted()) return null
      const bytes = (blocks - 1) * MEDIA_BLOCK_BYTES + last.byteLength
      const read = async function * () {
        for (let i = start; i < end; i++) {
          if (deleted()) return
          const raw = i === end - 1 ? last : await core.get(i, { wait: false, raw: true })
          // A block cleared because its range was deleted ends the stream
          // like any deletion; any other missing block is an error.
          if (deleted()) return
          if (raw === null) throw new Error('bloco indisponível')
          if (i !== end - 1 && raw.byteLength !== MEDIA_BLOCK_BYTES) throw new Error('bloco de tamanho inesperado')
          yield raw
        }
      }
      return { bytes, blocks: read() }
    } catch {
      return null
    }
  }

  // Raw blocks 0 and `seq` of diary D, for the token-gated loopback route
  // the account service uses to judge a reported post (apps/cli/lib/
  // seed-ws.js, /moderation-post/). A report carries only the reporter's
  // quote; triage must look at what the author actually signed, and this
  // seeder already holds it. Purely local and read-only: nothing here
  // replicates, admits, downloads, decodes, joins the swarm or touches the
  // engagement index. null unless D is admitted, not blocked, served,
  // gated, not dropped and its scan caught up (a tombstone not yet read may
  // delete seq), seq is not deleted, its core is on fork 0,
  // 1 <= seq < length and BOTH blocks are already local ({ wait: false }).
  // Every await may interleave
  // with a drop, a re-gate, a close or a new blocklist snapshot, so after
  // each one the same conditions (plus an unchanged _moderationGen) are
  // checked again; any change answers null. Trust boundary: these are the
  // raw bytes this seeder's own Hypercore verified on arrival, not a
  // portable proof; the caller trusts this process plus its authenticated
  // loopback for authenticity and re-validates only the record's shape.
  // The group-post at block <seq> of served group core <writer> (a member's
  // writer or the root), for the account service's check of a group report
  // (seed-ws.js, /moderation-group-post/): { group, diary, seq, texto,
  // resposta } read from local blocks only, block 0 re-checked as the header
  // the binding names and block <seq> validated as a group-post. null for
  // anything else: not served, header not checked yet, the group or the
  // diary blocked, a block not local, another record type, or a change
  // while it read. The text is the author's signed record, not a quote.
  // A group-poll block of a public group answers the same shape with its
  // options (one per line) as texto and the topic it names as resposta, so
  // a reported poll can be reviewed; in a private group it answers null.
  // A group-event block of a public group answers the same shape with its
  // title and place (one per line) as texto and the root it names as
  // resposta; in a private group it answers null.
  // A reported root post of a public group whose own core holds its poll or
  // its event (modRootPoll) answers its text followed by the poll's options
  // or the event's title and place, one per line, so a report on a root shows
  // what the poll or the event offers too.
  // A group-sealed block of a group whose verified root header says private
  // answers only { sealed: true, writer, diary, group, seq }: the seeder
  // cannot read it and never hands out the envelope (docs/protocol.md
  // section 10, "Sealed reports"). In a private group a plaintext post is
  // not a counted record, so it answers null.
  async groupPostBlock (writerHex, seq) {
    try {
      if (typeof writerHex !== 'string' || !HEX64.test(writerHex)) return null
      if (!Number.isSafeInteger(seq) || seq < 1) return null
      const entry = this._groupServed.get(writerHex)
      const gen = this._moderationGen
      const live = () => !this._closing && this._groupServed.get(writerHex) === entry &&
        entry.headerOk && !entry.dropped && !this._isBlocked(entry.group) &&
        !this._isBlocked(entry.diary) && this._moderationGen === gen
      if (!entry || !live()) return null
      const core = entry.core
      if (core.fork !== 0 || seq >= core.length) return null
      const read = async (i) => {
        if (!(await core.has(i)) || !live()) return null
        const raw = await core.get(i, { wait: false, raw: true })
        return raw && live() ? raw : null
      }
      const visibility = this._groupVisibility(entry.group)
      const block0 = await read(0)
      if (block0 === null || groupVerdict(block0, writerHex, entry.group, entry.diary, visibility) !== null) return null
      const raw = await read(seq)
      if (raw === null) return null
      const record = decodeBlock(raw)
      if (record === null) return null
      const root = writerHex === entry.group
      if (record.type === 'group-sealed') {
        if (visibility !== 'private' || validateGroupRecord(record, seq, { root, private: true }) !== null) return null
        if (!live() || core.fork !== 0 || this._groupVisibility(entry.group) !== 'private') return null
        return { sealed: true, writer: writerHex, diary: entry.diary, group: entry.group, seq }
      }
      if (record.type === 'group-poll') {
        // A forum poll (public groups only, never sealed): the reviewer reads
        // its options as the text, one per line, and the topic it hangs on as
        // `resposta`. A private or not yet known visibility answers null.
        if (visibility !== 'public' || validateGroupRecord(record, seq, { root, private: false }) !== null) return null
        if (!live() || core.fork !== 0 || this._groupVisibility(entry.group) !== 'public') return null
        return {
          group: entry.group,
          diary: entry.diary,
          seq,
          texto: record.options.join('\n'),
          resposta: { writer: record.target.writer, seq: record.target.seq }
        }
      }
      if (record.type === 'group-event') {
        // The event of a root post (public groups only, never sealed): the
        // reviewer reads its title and place, one per line, and the root it
        // hangs on as `resposta`. A private or not yet known visibility
        // answers null.
        if (visibility !== 'public' || validateGroupRecord(record, seq, { root, private: false }) !== null) return null
        if (!live() || core.fork !== 0 || this._groupVisibility(entry.group) !== 'public') return null
        return {
          group: entry.group,
          diary: entry.diary,
          seq,
          texto: eventLines(record).join('\n'),
          resposta: { writer: record.target.writer, seq: record.target.seq }
        }
      }
      if (record.type !== 'group-post') return null
      if (validateGroupRecord(record, seq, { root, private: visibility === 'private' }) !== null) return null
      if (!live() || core.fork !== 0) return null
      const reply = record.replyTo
      // A topic root's title is short; abusive text can sit in its poll, so
      // its options follow the text, as ai/read-post.js reads a diary poll.
      const options = reply ? null : await modRootPoll(core, read, writerHex, seq, root, visibility)
      if (!live() || core.fork !== 0) return null
      return {
        group: entry.group,
        diary: entry.diary,
        seq,
        texto: options === null ? record.text : [record.text, ...options].join('\n'),
        resposta: reply ? { writer: reply.writer, seq: reply.seq } : null
      }
    } catch {
      return null
    }
  }

  async postBlock (diaryHex, seq) {
    try {
      if (typeof diaryHex !== 'string' || !HEX64.test(diaryHex)) return null
      if (!Number.isSafeInteger(seq) || seq < 1) return null
      const entry = this._served.get(diaryHex)
      const gen = this._moderationGen
      const live = () => !this._closing && this._served.get(diaryHex) === entry &&
        entry.gated && !entry.dropped && scanCaughtUp(entry) && this._admitted.has(diaryHex) &&
        !this._isBlocked(diaryHex) && this._moderationGen === gen
      if (!entry || !live()) return null
      const core = entry.core
      // Besides scanCaughtUp: never answer for a block the scan has not read.
      if (core.fork !== 0 || seq >= core.length || seq >= entry.scanned) return null
      if (this._effectiveDeleted(entry).has(seq) || entry.hiddenSeqs.has(seq)) return null
      const read = async (i) => {
        if (!(await core.has(i)) || !live()) return null
        const raw = await core.get(i, { wait: false, raw: true })
        return raw && live() ? raw : null
      }
      const block0 = await read(0)
      if (block0 === null) return null
      const block = await read(seq)
      if (block === null) return null
      // Re-check after the last await (a drop or adoption can run between
      // read() resolving and this line) and re-read the length: it only
      // grows on fork 0, and the answer must describe the core as handed out.
      // A hidden post reads as not held even while its bytes are still here.
      if (!live() || core.fork !== 0 || seq >= core.length || seq >= entry.scanned || this._effectiveDeleted(entry).has(seq)) return null
      if (this._hiddenHere(diaryHex, entry, seq, block)) return null
      return { fork: 0, length: core.length, block0, block }
    } catch {
      return null
    }
  }

  // Whether a block above `seq` that the scan skipped as a tombstoned hole
  // is no longer deleted (its tombstone was itself tombstoned): it may be an
  // edit of the post that entry.edits never folded, so the post's current
  // text is unknown here. An honest writer never revives a block, so for an
  // honest diary every skipped block stays deleted.
  _skippedLive (entry, seq) {
    const skipped = entry.skipped
    if (!(skipped instanceof Set) || skipped.size === 0) return false
    const deleted = this._effectiveDeleted(entry)
    for (const s of skipped) if (s > seq && !deleted.has(s)) return true
    return false
  }

  // The account service's read of a reported post (apps/cli/lib/seed-ws.js,
  // /moderation-post): postBlock of <seq> plus the raw block of its newest
  // edit, so a report is judged on the text readers see (lib/post-edit.js).
  // `edit` is null when the scan recorded no edit of the post, { seq, block }
  // for the newest one, or { seq: null, block: null } when the current text
  // cannot be established here (that edit tombstoned or unreadable, or a post
  // with no recorded edit past the pointer cap): never read as unedited.
  async moderationPost (diaryHex, seq) {
    try {
      if (typeof diaryHex !== 'string' || !HEX64.test(diaryHex)) return null
      const entry = this._served.get(diaryHex)
      if (!entry) return null
      const gen = this._moderationGen
      const editSeq = newestEdit(entry.edits, seq)
      const overflow = entry.editsOverflow
      const got = await this.postBlock(diaryHex, seq)
      if (got === null) return null
      let length = got.length
      let edit = null
      if (editSeq !== null) {
        const e = await this.postBlock(diaryHex, editSeq)
        if (e === null) {
          edit = { seq: null, block: null }
        } else {
          edit = { seq: editSeq, block: e.block }
          length = e.length
        }
      } else if (overflow) {
        edit = { seq: null, block: null }
      }
      // Re-check after the awaits: a drop, a re-serve, a block, a newer edit
      // or a tombstone of the post may have run in between.
      if (this._closing || this._served.get(diaryHex) !== entry || this._moderationGen !== gen) return null
      if (newestEdit(entry.edits, seq) !== editSeq || entry.editsOverflow !== overflow) return null
      if (this._effectiveDeleted(entry).has(seq)) return null
      if (this._skippedLive(entry, seq)) edit = { seq: null, block: null }
      return { fork: 0, length, block0: got.block0, block: got.block, edit }
    } catch {
      return null
    }
  }

  // ---- Engagement index (header comment) --------------------------------

  // Queues an index pass over a gated diary, on the index queue (one diary
  // at a time, at most one queued per diary), never on the media scan queue.
  _indexDiary (key, entry) {
    if (entry.dropped || !entry.gated || this._closing || this._served.get(key) !== entry) return
    if (this._indexDropped.has(key)) this._rebuildIndex()
    if (this._indexRebuildQueued || entry.indexQueued || entry.indexPaused || entry.indexRetry) return
    entry.indexQueued = true
    const run = () => this._runIndex(key, entry)
    this._indexQueue = this._indexQueue.then(run, run).catch(noop)
  }

  // Serialize the reset after outstanding reads: no old scan can add to a
  // cleared index or advance a reset cursor. Requests before this barrier
  // coalesce; requests during its scans can queue at most one more barrier.
  // Mark pending immediately so even reads before the reset are honest.
  _rebuildIndex () {
    if (this._closing || this._indexRebuildQueued) return
    this._indexRebuildQueued = true
    const rebuild = () => {
      if (this._closing) return
      this._index.clear()
      this._names.clear()
      this._indexDropped.clear()
      // The scans are not rerun: their tombstones must still hold incoming
      // likes, reposts, replies and quotes out of the fresh index.
      for (const [key, entry] of this._served) {
        for (const seq of entry.deleted || []) this._index.removeRecord(key, seq)
      }
      // Only gated diaries can start a pass; an ungated one (block 0 not
      // arrived yet) joins when its gate passes, so it must not pin
      // `indexing: true` here.
      this._indexStartup = new Set([...this._served].filter(([, entry]) => entry.gated).map(([key]) => key))
      this._indexRebuildQueued = false
      for (const [key, entry] of this._served) {
        clearTimeout(entry.indexRetry)
        entry.indexRetry = null
        entry.indexReadFailures = 0
        entry.indexPaused = false
        entry.indexQueued = false
        entry.indexed = 1
        this._indexDiary(key, entry)
      }
      this._resetFeira()
    }
    this._indexQueue = this._indexQueue.then(rebuild, rebuild).catch(noop)
  }

  // The name index was cleared: the Feira is rebuilt from block 1 too, so
  // it never keeps a listing of a page the rebuilt name index would close.
  // Queued on the Feira queue, so no pass is half way through a diary.
  _resetFeira () {
    if (this._feira === undefined || this._closing) return
    const reset = () => {
      if (this._closing) return
      for (const key of this._served.keys()) this._feira.removeDiary(key)
      // Every rater is scanned again, so nothing pending is lost.
      this._feiraPending.clear()
      this._feiraKept.clear()
      this._feiraStartup = new Set([...this._served].filter(([, entry]) => entry.gated).map(([key]) => key))
      for (const [key, entry] of this._served) {
        clearTimeout(entry.feiraRetry)
        entry.feiraRetry = null
        entry.feiraReadFailures = 0
        entry.feiraClosed = false
        entry.feiraIndexed = 1
        entry.feiraOffers = new Map()
        entry.feiraRestore = false
        this._feiraDiary(key, entry)
      }
    }
    this._feiraQueue = this._feiraQueue.then(reset, reset).catch(noop)
  }

  // Reads from the index cursor to the present length (a hole below it is
  // a block a tombstone deletes, skipped): each block is
  // decoded once, copied and validated (validRecordCopy) and, when it is one
  // of INDEX_TYPES, handed to the index. A refused add (cap reached) leaves
  // the cursor AT that block and pauses the diary: nothing is ever skipped.
  async _runIndex (key, entry) {
    const core = entry.core
    // A gift's follow rank at the Barraquinha writers cap (engagement-index.js
    // add opts.giftRank): 2 when the addressee follows the writer, 1 when the
    // writer follows the addressee, else 0, read at the scan.
    const giftRank = (writer, to) => {
      try {
        if (this._notices.followSeq(to, writer) !== null) return 2
        return this._notices.followSeq(writer, to) !== null ? 1 : 0
      } catch {
        return 0
      }
    }
    try {
      while (!entry.dropped && !this._closing && entry.gated && this._served.get(key) === entry && entry.indexed < entry.present) {
        const i = entry.indexed
        let raw
        try {
          raw = await core.get(i, { wait: false, raw: true })
        } catch {
          this._retryIndex(key, entry)
          return
        }
        if (entry.dropped || this._closing || this._served.get(key) !== entry) return
        if (raw === null && !entry.gone?.has(i) && !(await deletedHole(core, i))) {
          this._retryIndex(key, entry)
          return
        }
        let block = raw === null ? null : decodeBlock(raw)
        // A page-* block is never deleted (_notePage takes it back out). A
        // tombstoned testimonial-show still held is handed over as removed:
        // the index's removal rule must remember the writer block it showed.
        let removed = false
        if (block !== null && entry.deleted?.has(i) && !isPageType(block.type)) {
          if (block.type === 'testimonial-show') removed = true
          else block = null
        }
        if (block !== null && INDEX_TYPES.has(block.type)) {
          const record = validRecordCopy(block, i)
          // The name index refuses only a new author at its cap: pause like
          // an engagement cap (a retry of the same seq is a no-op there).
          const isPage = record !== null && record.type.startsWith('page-')
          if (record !== null && (isPage || record.type === 'profile' || record.type === 'username') && !this._names.note(key, i, record)) {
            entry.indexPaused = true
            return
          }
          // A closed or moved page leaves the Feira at once.
          if (isPage && this._names.endSeq(key) !== null && this._feira) this._feiraClose(key)
          // Page records only feed the name index's hint.
          if (record !== null && !isPage && !this._index.add(key, i, record, removed ? { removed: true, now: Date.now(), giftRank } : { now: Date.now(), giftRank })) {
            entry.indexPaused = true
            return
          }
          if (record !== null && !removed) this._noteRecent(entry, i, record)
        }
        entry.indexed = i + 1
        entry.indexReadFailures = 0
      }
    } finally {
      entry.indexQueued = false
      // At most one @nome verification per diary per pass (paused included).
      if (this._served.get(key) === entry && !entry.dropped) this._names.settle(key)
      // The first pass over a diary served at start is over once its cursor
      // reached the length, paused at the cap, or failed three retries at
      // the same cursor. A behind cursor still makes `complete` false.
      if (this._indexStartup !== null && (entry.indexPaused || entry.indexReadFailures >= 4 || entry.indexed >= entry.present)) {
        this._indexStartup.delete(key)
      }
    }
  }

  // Failed reads release the queue immediately. One timer per served diary,
  // with backoff capped at 60s; growth cannot bypass an outstanding retry.
  _retryIndex (key, entry) {
    if (entry.indexRetry || entry.dropped || this._closing || this._served.get(key) !== entry) return
    entry.indexReadFailures = Math.min((entry.indexReadFailures || 0) + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.indexReadFailures - 1]
    entry.indexRetry = setTimeout(() => {
      entry.indexRetry = null
      this._indexDiary(key, entry)
    }, delay)
    entry.indexRetry.unref()
  }

  // The name index of this seeder: capped at maxServed authors; a @nome
  // candidate verifies its signature and issuer delegation for the trusted
  // association (revocation is applied per query by indexSearch).
  _createNameIndex () {
    return createNameIndex({
      maxAuthors: this.maxServed,
      verifyUsername: (author, record) => {
        try {
          return cert.verifyUsernameRecord(record, author, this.association).ok === true
        } catch {
          return false
        }
      },
      // The page hint needs the record verified for the author's log, so a
      // shape-valid unsigned copy never labels a person "Página".
      verifyPage: (author, record) => {
        try {
          const verify = record.type === 'page-roster' ? verifyRoster : record.type === 'page-close' ? verifyClose : record.type === 'page-moved' ? verifyMoved : null
          if (verify === null) return false
          return verify(record, author, this.association, this._certOpts()).ok === true
        } catch {
          return false
        }
      }
    })
  }

  // The post notice index: same member predicate as the follow index and the
  // same @nome verification as the name index (revocation is applied per
  // page by issuerUsable).
  _createPostNoticeIndex () {
    return createPostNoticeIndex({
      isMember: (k) => this._admitted.has(k) || this._served.has(k),
      maxAuthors: this.maxServed,
      onOwnersGained: (token, owners) => this._pushSettle(token, owners),
      verifyUsername: (author, record) => {
        try {
          return cert.verifyUsernameRecord(record, author, this.association).ok === true
        } catch {
          return false
        }
      }
    })
  }

  // Many toggles or drops can free capacity in one turn; scan paused diaries
  // only once on the next tick, after all synchronous removals have settled.
  _scheduleIndexResume () {
    if (this._closing || this._indexResumeQueued) return
    this._indexResumeQueued = true
    setImmediate(() => {
      this._indexResumeQueued = false
      this._resumeIndex()
    })
  }

  // Room was freed in the index: every paused diary runs again.
  _resumeIndex () {
    // Saturation of one diary must not prevent another diary resuming, and
    // even at maxTargets an existing-target operation can still fit.
    if (this._closing) return
    for (const [key, entry] of this._served) {
      if (!entry.indexPaused) continue
      entry.indexPaused = false
      this._indexDiary(key, entry)
    }
  }

  // Whether an author may appear in an index answer: served, gated, not
  // dropped, admitted and not blocked (defence in depth over _drop, which
  // already removed it).
  _indexVisible (hex) {
    if (typeof hex !== 'string' || !HEX64.test(hex)) return false
    if (this._isBlocked(hex) || !this._admitted.has(hex)) return false
    const entry = this._served.get(hex)
    return !!entry && entry.gated && !entry.dropped
  }

  // The honesty flags of every answer: `indexing` until the first pass over
  // every diary served at start (or a rebuild) finished; `complete` only
  // while no served diary's cursor is paused or behind its contiguous length,
  // its scan included (a tombstone not yet scanned may delete a listed post).
  _indexFlags () {
    const indexing = !this._passesStarted || this._indexRebuildQueued || this._indexStartup === null || this._indexStartup.size > 0
    let complete = !indexing && !this._closing
    if (complete) {
      for (const entry of this._served.values()) {
        if (!entry.gated || entry.dropped) continue
        if (entry.indexPaused || entry.indexed < entry.present || entry.scanned < entry.present) {
          complete = false
          break
        }
      }
    }
    return { indexing, complete }
  }

  // ---- Discovery (DISCOVERY_* constants) --------------------------------

  // Called by the index scan for every record it reads (not deleted): a
  // post, or a repost in effect, moves the diary's recentAt forward. A date
  // in the future counts as now, so a diary cannot jump the queue by lying
  // about its clock for longer than the wait until that date.
  _noteRecent (entry, seq, record) {
    const to = record.type === 'repost' && record.to ? record.to.author + ':' + record.to.seq : null
    // A repost undo takes back the repost of the same target.
    if (record.type === 'repost' && record.on !== true) {
      this._forgetRecent(entry, (r) => r.to === to)
      return
    }
    if (record.type !== 'post' && record.type !== 'repost') return
    const at = Date.parse(record.at)
    if (!Number.isFinite(at)) return
    const t = Math.max(0, Math.min(at, Date.now()))
    if (!Number.isSafeInteger(t)) return
    // An entry made before this field existed (or by a test) has none yet.
    const kept = Array.isArray(entry.recent) ? entry.recent : []
    const list = kept.filter((r) => r.seq !== seq && (to === null || r.to !== to))
    list.push({ seq, t, to })
    list.sort((a, b) => b.t - a.t)
    if (list.length > DISCOVERY_RECENT_KEPT) list.length = DISCOVERY_RECENT_KEPT
    entry.recent = list
    entry.recentAt = list[0].t
  }

  // Drops the kept posts and reposts `gone` matches and sets recentAt to the
  // newest one left (0 when none is).
  _forgetRecent (entry, gone) {
    if (!Array.isArray(entry.recent) || entry.recent.length === 0) return
    const list = entry.recent.filter((r) => !gone(r))
    if (list.length === entry.recent.length) return
    entry.recent = list
    entry.recentAt = list.length > 0 ? list[0].t : 0
  }

  // Whether a served diary may be offered: gated, admitted, not dropped,
  // not blocked, at least one block past its certificate (present >= 2) and,
  // when a page is answered, not held by a pending re-gate. Checked when a
  // view is built and again for every item of every page, so a diary blocked
  // after the view was frozen is never offered from it. The re-gate hold is
  // transient (every gated diary is held at once when an issuer is revoked,
  // and most are released at once), so it never shapes a view: a view built
  // in that window is not empty, and a page only skips the held diaries.
  _discoveryEntry (key, atBuild = false) {
    const entry = this._served.get(key)
    if (!entry || !entry.gated || entry.dropped || !(entry.present >= 2)) return null
    if (!this._admitted.has(key) || this._isBlocked(key)) return null
    if (!atBuild && this._searchHeld(key)) return null
    return entry
  }

  // The eligible diaries in view order: recentAt descending, then
  // h = hash(bootSalt, key) ascending, at most DISCOVERY_VIEW_MAX_KEYS.
  _discoverySorted () {
    const rows = []
    for (const key of this._served.keys()) {
      const entry = this._discoveryEntry(key, true)
      if (entry === null) continue
      if (entry.discoveryH === null) entry.discoveryH = b4a.toString(crypto.hash([this._bootSalt, b4a.from(key, 'hex')]), 'hex')
      rows.push({ key, t: entry.recentAt, h: entry.discoveryH })
    }
    rows.sort((a, b) => (b.t - a.t) || (a.h < b.h ? -1 : a.h > b.h ? 1 : 0))
    if (rows.length > DISCOVERY_VIEW_MAX_KEYS) rows.length = DISCOVERY_VIEW_MAX_KEYS
    return rows
  }

  _pruneDiscoveryViews (now) {
    this._discoveryViews = this._discoveryViews.filter((v) => now - v.at < this.discoveryViewTtlMs)
  }

  // The newest view, rebuilt when it is at least discoveryRebuildMs old and
  // the order (keys or their times) changed since; an unchanged order keeps
  // the view and its id. An empty newest view (a seeder that just started)
  // is checked again on every first page.
  _discoveryNewest (now) {
    const views = this._discoveryViews
    const newest = views.length > 0 ? views[views.length - 1] : null
    if (newest !== null && newest.keys.length > 0 && now - newest.checkedAt < this.discoveryRebuildMs) return newest
    const rows = this._discoverySorted()
    if (newest !== null && rows.length === newest.keys.length && rows.every((r, i) => r.key === newest.keys[i] && r.t === newest.ts[i])) {
      newest.checkedAt = now
      return newest
    }
    const view = {
      id: newViewId(),
      at: now,
      checkedAt: now,
      keys: rows.map((r) => r.key),
      ts: rows.map((r) => r.t),
      hs: rows.map((r) => r.h)
    }
    views.push(view)
    while (views.length > DISCOVERY_VIEWS_KEPT) views.shift()
    return view
  }

  // The first index of a view strictly after the cursor { t, h } in view
  // order (binary search: the cursor is stateless).
  _discoveryAfter (view, cur) {
    let lo = 0
    let hi = view.keys.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const t = view.ts[mid]
      const atOrBefore = t > cur.t || (t === cur.t && view.hs[mid] <= cur.h)
      if (atOrBefore) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  // One discovery page (the page() of lib/discovery-net.js): { view, items,
  // next, total } from the view the request names, or from the newest view
  // when it names none; { stale: true } when the named view is no longer
  // kept (expired, evicted or from before a restart) or the seeder is not
  // serving. `items` are { key, length } with the present length read now;
  // `next` is the { t, h } of the last item, null at the end of the view;
  // `total` is the view's size.
  discoveryPage ({ after = null, limit = MAX_DISCOVERY_LIMIT, view = null } = {}) {
    if (!this.discovery || !this._passesStarted || this._closing) return { stale: true }
    const now = clock.now()
    this._pruneDiscoveryViews(now)
    const v = view === null ? this._discoveryNewest(now) : this._discoveryViews.find((x) => x.id === view)
    if (!v) return { stale: true }
    const n = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), MAX_DISCOVERY_LIMIT) : MAX_DISCOVERY_LIMIT
    let i = after === null ? 0 : this._discoveryAfter(v, after)
    let last = -1
    const items = []
    for (; i < v.keys.length && items.length < n; i++) {
      const entry = this._discoveryEntry(v.keys[i])
      if (entry === null) continue
      items.push({ key: v.keys[i], length: Math.min(entry.present, MAX_LOG_BLOCKS) })
      last = i
    }
    const next = i < v.keys.length && last >= 0 ? { t: v.ts[last], h: v.hs[last] } : null
    return { view: v.id, items, next, total: v.keys.length }
  }

  // ---- Topic search index (header comment) ------------------------------

  // Queues a search pass over a gated diary on the search queue (one diary
  // at a time, at most one queued per diary). Unlike _indexDiary there is no
  // rebuild branch: a search posting has no edge from another diary, so
  // removeDiary in _drop is enough, and a re-admitted diary is a new entry
  // scanned from block 1.
  _topicDiary (key, entry) {
    if (entry.dropped || !entry.gated || this._closing || this._served.get(key) !== entry) return
    if (entry.topicQueued || entry.topicPaused || entry.topicRetry) return
    entry.topicQueued = true
    const run = () => this._runTopic(key, entry)
    this._topicQueue = this._topicQueue.then(run, run).catch(noop)
  }

  // A deliberate twin of _runIndex (its own cursor `topicIndexed`): a fix
  // to one must be applied to the other. Only post blocks are handed to the
  // search index; a refused add (cap reached) leaves the cursor AT that block
  // and pauses the diary's search cursor only (never entry.indexPaused).
  // Observe trends before search can pause. Both indexes key the post by
  // diary and seq, so resuming at that block counts it only once.
  async _runTopic (key, entry) {
    const core = entry.core
    try {
      while (!entry.dropped && !this._closing && entry.gated && this._served.get(key) === entry && entry.topicIndexed < entry.present) {
        const i = entry.topicIndexed
        let raw
        try {
          raw = await core.get(i, { wait: false, raw: true })
        } catch {
          this._retryTopic(key, entry)
          return
        }
        if (entry.dropped || this._closing || this._served.get(key) !== entry) return
        if (raw === null && !entry.gone?.has(i) && !(await deletedHole(core, i))) {
          this._retryTopic(key, entry)
          return
        }
        const block = raw === null || entry.deleted?.has(i) ? null : decodeBlock(raw)
        if (block !== null && block.type === 'post') {
          const record = validRecordCopy(block, i)
          if (record !== null) {
            this._trend?.observe(key, i, record, Date.now())
            if (!this._topics.add(key, i, record)) {
              entry.topicPaused = true
              return
            }
          }
        }
        entry.topicIndexed = i + 1
        entry.topicReadFailures = 0
      }
    } finally {
      entry.topicQueued = false
      // Same startup accounting as _runIndex, over the search fields.
      if (this._topicStartup !== null && (entry.topicPaused || entry.topicReadFailures >= 4 || entry.topicIndexed >= entry.present)) {
        this._topicStartup.delete(key)
      }
    }
  }

  // As _retryIndex: one timer per served diary, backoff 2/10/30/60 s.
  _retryTopic (key, entry) {
    if (entry.topicRetry || entry.dropped || this._closing || this._served.get(key) !== entry) return
    entry.topicReadFailures = Math.min((entry.topicReadFailures || 0) + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.topicReadFailures - 1]
    entry.topicRetry = setTimeout(() => {
      entry.topicRetry = null
      this._topicDiary(key, entry)
    }, delay)
    entry.topicRetry.unref()
  }

  // ---- Feira index (header comment) ------------------------------------

  // Queues a Feira pass over a gated diary on the Feira queue (one diary at
  // a time, at most one queued per diary). As the search index, a dropped
  // diary leaves in _drop and a re-admitted one is scanned from block 1.
  _feiraDiary (key, entry) {
    // Scan fixtures built on the prototype carry no Feira index.
    if (this._feira === undefined) return
    if (entry.dropped || !entry.gated || this._closing || this._served.get(key) !== entry) return
    if (entry.feiraQueued || entry.feiraRetry) return
    entry.feiraQueued = true
    const run = () => this._runFeira(key, entry)
    this._feiraQueue = this._feiraQueue.then(run, run).catch(noop)
  }

  // A twin of _runTopic (its own cursor `feiraIndexed`) with one deliberate
  // difference: a refused add, update or addRating is SKIPPED and the cursor
  // moves on. Pausing at a cap, as the topic cursor does, would freeze every
  // later status, edit and tombstone of the diary, and STATE (updated before
  // any search admission) must keep folding them.
  async _runFeira (key, entry) {
    const core = entry.core
    const stale = () => entry.dropped || this._closing || this._served.get(key) !== entry
    try {
      while (!stale() && entry.gated && entry.feiraIndexed < entry.present) {
        const i = entry.feiraIndexed
        let raw
        try {
          raw = await core.get(i, { wait: false, raw: true })
        } catch {
          this._retryFeira(key, entry)
          return
        }
        if (stale()) return
        if (raw === null && !entry.gone?.has(i) && !(await deletedHole(core, i))) {
          this._retryFeira(key, entry)
          return
        }
        // A tombstoned rating still claims its offer (H1): on a rescan a later
        // block of the same offer must not become the canonical one.
        if (raw !== null && entry.deleted?.has(i)) this._feiraClaimDeleted(key, entry, i, raw)
        const block = raw === null || entry.deleted?.has(i) ? null : decodeBlock(raw)
        if (block !== null && (block.type === 'page-close' || block.type === 'page-moved') && !entry.feiraClosed) {
          const record = validRecordCopy(block, i)
          if (record !== null && this._feiraPageEnd(key, record)) this._feiraClose(key)
        }
        if (block !== null && !entry.feiraClosed && this._names.endSeq(key) === null && (block.type === 'delete' || FEIRA_TYPES.has(block.type))) {
          const record = validRecordCopy(block, i)
          if (record !== null && record.type === 'delete') {
            await this._feiraDelete(key, entry, record)
            if (stale()) return
          } else if (record !== null) {
            this._feiraRecord(key, i, record)
          }
        }
        entry.feiraIndexed = i + 1
        entry.feiraReadFailures = 0
      }
      if (entry.feiraRestore && !stale() && entry.feiraIndexed >= entry.present) {
        entry.feiraRestore = false
        this._feiraRestore(key)
      }
    } finally {
      entry.feiraQueued = false
      if (this._feiraStartup !== null && (entry.feiraReadFailures >= 4 || entry.feiraIndexed >= entry.present)) {
        this._feiraStartup.delete(key)
      }
    }
  }

  _retryFeira (key, entry) {
    if (entry.feiraRetry || entry.dropped || this._closing || this._served.get(key) !== entry) return
    entry.feiraReadFailures = Math.min((entry.feiraReadFailures || 0) + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.feiraReadFailures - 1]
    entry.feiraRetry = setTimeout(() => {
      entry.feiraRetry = null
      this._feiraDiary(key, entry)
    }, delay)
    entry.feiraRetry.unref()
  }

  // Keeps a verified rating whose listing is not in STATE yet, for
  // _feiraReplay. A newer rate of the same rater for the same listing
  // replaces the older. Bounded per listing (oldest of the others dropped),
  // per rater and per target author (the new row refused), and in total:
  // at the global cap the newest row of the rater holding the most rows
  // goes, so a flood of one rater never pushes out the others' rows.
  _feiraPend (target, targetSeq, rater, seq, atMs) {
    let own = 0
    let oldest = null
    let ofAuthor = 0
    const counts = new Map()
    for (const [id, row] of this._feiraPending) {
      if (row.target === target && row.targetSeq === targetSeq && row.rater === rater) {
        if (row.seq >= seq) return
        this._feiraPending.delete(id)
        continue
      }
      counts.set(row.rater, (counts.get(row.rater) || 0) + 1)
      if (row.target !== target) continue
      ofAuthor++
      if (row.targetSeq !== targetSeq) continue
      own++
      if (oldest === null) oldest = id
    }
    const ofRater = counts.get(rater) || 0
    if (ofRater >= FEIRA_PENDING_PER_RATER || ofAuthor >= FEIRA_PENDING_PER_AUTHOR) return
    if (own >= FEIRA_PENDING_PER_TARGET) {
      const evicted = this._feiraPending.get(oldest).rater
      this._feiraPending.delete(oldest)
      counts.set(evicted, counts.get(evicted) - 1)
    }
    if (this._feiraPending.size >= FEIRA_PENDING_MAX) {
      let top = rater
      let most = ofRater + 1
      for (const [other, n] of counts) {
        if (n > most) {
          top = other
          most = n
        }
      }
      if (top === rater) return
      let newest = null
      for (const [id, row] of this._feiraPending) if (row.rater === top) newest = id
      this._feiraPending.delete(newest)
    }
    this._feiraPending.set(rater + ':' + seq, { target, targetSeq, rater, seq, atMs })
  }

  // Whether a rating of target:targetSeq may wait for its listing: the
  // target is a diary this seeder serves (and its Feira pass has not passed
  // that seq yet) or has admitted. Never for an unknown key (H2).
  _feiraPendable (target, targetSeq) {
    const entry = this._served.get(target)
    if (entry !== undefined) return !entry.dropped && !entry.feiraClosed && entry.feiraIndexed <= targetSeq
    return this._admitted.has(target)
  }

  // A listing entered STATE: its pending ratings are offered again. A row
  // leaves only once addRating took it; one a cap refused waits on.
  _feiraReplay (target, targetSeq) {
    if (this._feiraPending.size === 0) return
    const rows = []
    for (const [id, row] of this._feiraPending) {
      if (row.target === target && row.targetSeq === targetSeq) rows.push([id, row])
    }
    rows.sort((a, b) => a[1].seq - b[1].seq)
    for (const [id, row] of rows) {
      if (this._feira.addRating(target, targetSeq, row.rater, row.seq, row.atMs)) this._feiraPending.delete(id)
    }
  }

  // Per rater diary, the first listing-rate block of an offer id is the
  // canonical one (H1): a later block with the same offer never counts,
  // even once the first is tombstoned. Only consented blocks claim an offer,
  // and a full map refuses new offers instead of dropping old ones: evicting
  // would let a padded diary rewrite a canonical rating.
  // A tombstoned listing-rate whose consent verifies keeps its offer
  // claimed, as when the pass first read it. Never indexed. Never throws.
  _feiraClaimDeleted (key, entry, seq, raw) {
    try {
      const block = decodeBlock(raw)
      if (block === null || block.type !== 'listing-rate') return
      const r = validRecordCopy(block, seq)
      if (r === null || r.to.author === key) return
      if (!this._feiraConsent(entry, key, seq, r)) return
      this._feiraFirstOffer(entry, r.offer, seq)
    } catch {}
  }

  _feiraFirstOffer (entry, offer, seq) {
    if (entry === undefined) return false
    const first = entry.feiraOffers.get(offer)
    if (first !== undefined) return first === seq
    if (entry.feiraOffers.size >= FEIRA_OFFERS_PER_DIARY) return false
    entry.feiraOffers.set(offer, seq)
    return true
  }

  // verifyConsent of the listing-rate `r` at `seq` of diary `key`. Only a
  // consented block claims its offer (feiraOffers, capped and kept across
  // rescans), so a claimed block is never verified twice, and a block whose
  // offer another seq claimed is refused unverified, as _feiraFirstOffer
  // would refuse it. Nothing is kept for a block that fails: a diary of junk
  // ratings holds no state for them.
  _feiraConsent (entry, key, seq, r) {
    const first = entry?.feiraOffers.get(r.offer)
    if (first !== undefined) return first === seq
    return listingLib.verifyConsent({ listingAuthor: r.to.author, listingSeq: r.to.seq, rater: key, offerId: r.offer, consent: r.consent }) === true
  }

  // A diary left: its pending (and kept) rows as rater go, and with
  // `asTarget` (a closed page, which never comes back) those it received too.
  _feiraForget (hex, asTarget) {
    for (const table of [this._feiraPending, this._feiraKept]) {
      for (const [id, row] of table) {
        if (row.rater === hex || (asTarget && row.target === hex)) table.delete(id)
      }
    }
  }

  // Pending (and kept) ratings of one listing, deleted before it entered
  // STATE.
  _feiraUnpendTarget (target, targetSeq) {
    for (const table of [this._feiraPending, this._feiraKept]) {
      for (const [id, row] of table) {
        if (row.target === target && row.targetSeq === targetSeq) table.delete(id)
      }
    }
  }

  // Takes out the kept rows of ratings `target`'s listings received.
  _feiraTakeKept (target) {
    const rows = []
    for (const [id, row] of this._feiraKept) {
      if (row.target !== target) continue
      this._feiraKept.delete(id)
      rows.push(row)
    }
    return rows
  }

  // The rescan pass of `key` reached its present length: each rating its
  // listings had when the rescan began goes back to its listing when that
  // listing is in STATE again, and is dropped otherwise. addRating never
  // adds one twice, so a row the pass already brought back is a no-op.
  _feiraRestore (key) {
    const state = this._feira.state(key)
    for (const row of this._feiraTakeKept(key)) {
      if (state.has(row.targetSeq)) this._feira.addRating(row.target, row.targetSeq, row.rater, row.seq, row.atMs)
    }
  }

  // A page closed or moved: it leaves the Feira for good.
  _feiraClose (key) {
    this._feira.removeDiary(key)
    this._feiraForget(key, true)
    const entry = this._served.get(key)
    if (entry !== undefined) entry.feiraClosed = true
  }

  // A verified page-close or page-moved of the diary itself (the name
  // index's verifyPage rule), read by the Feira pass on its own.
  _feiraPageEnd (key, record) {
    try {
      const verify = record.type === 'page-close' ? verifyClose : record.type === 'page-moved' ? verifyMoved : null
      return verify !== null && verify(record, key, this.association, this._certOpts()).ok === true
    } catch {
      return false
    }
  }

  // The search keys of a listing or edit `r`: copied, bounded, never raw
  // peer text kept past the call (feira-index.js copies them again).
  _feiraKeys (r) {
    const cityKey = feira.cityKey(r.place.city)
    if (cityKey === null) return null
    return { cat: r.cat, uf: r.place.uf, cityKey, tokens: tokensOf(r.title).slice(0, 32) }
  }

  // One valid Feira record at seq of diary `key`, as the fold applies it
  // (lib/listing.js): an edit's unit is checked against the root's kind,
  // reservado on a procura is ignored and a rating counts only with the
  // listing author's consent over that deal.
  _feiraRecord (key, seq, r) {
    const atMs = Math.max(0, Date.parse(r.at) || 0)
    if (r.type === 'listing') {
      if (!this._feira.upsertListing(key, seq, { atMs, kind: r.kind })) return
      const keys = this._feiraKeys(r)
      if (keys !== null) this._feira.add(key, seq, { atMs, kind: r.kind, ...keys })
      this._feiraReplay(key, seq)
      return
    }
    if (r.type === 'listing-rate') {
      const to = r.to
      if (to.author === key) return
      const entry = this._served.get(key)
      if (!this._feiraConsent(entry, key, seq, r)) return
      if (!this._feiraFirstOffer(entry, r.offer, seq)) return
      if (this._feira.addRating(to.author, to.seq, key, seq, atMs)) return
      // Diaries are scanned in no set order: the listing may come later.
      if (!this._feira.state(to.author).has(to.seq) && this._feiraPendable(to.author, to.seq)) this._feiraPend(to.author, to.seq, key, seq, atMs)
      return
    }
    const root = this._feira.state(key).get(r.seq)
    if (root === undefined) return
    if (r.type === 'listing-status') {
      if (root.kind === 'procura' && r.status === 'reservado') return
      this._feira.setStatus(key, r.seq, r.status, seq)
      return
    }
    if (r.type !== 'listing-edit' || !feira.unitAllowed(root.kind, r.price, r.unit)) return
    if (!this._feira.applyEdit(key, r.seq, seq)) return
    const keys = this._feiraKeys(r)
    // A seq below the current edit leaves the newer content in place.
    // A refused update leaves no old search keys behind: STATE keeps the edit.
    if (this._feira.state(key).get(r.seq)?.editSeq !== seq) return
    this._feiraSearchKeys(key, r.seq, keys)
  }

  // New search keys for a listing whose current content changed: update in
  // place, or (refused, or absent after an earlier refusal) drop the old
  // entry and add the new one when it fits. Never leaves old keys behind.
  _feiraSearchKeys (key, seq, keys) {
    const row = this._feira.state(key).get(seq)
    if (keys === null || row === undefined) {
      this._feira.remove(key, seq)
      return
    }
    if (this._feira.update(key, seq, keys)) return
    this._feira.remove(key, seq)
    this._feira.add(key, seq, { atMs: row.atMs, kind: row.kind, ...keys })
  }

  // A tombstone at the Feira cursor. Its target was scanned before it, so
  // STATE already knows it when it is a Feira record. A target that cannot
  // be read any more (cleared) is offered to markDeleted and removeRating
  // as well: both record nothing for a seq they never saw. A deleted edit
  // hands the listing back its previous content, so the search keys of
  // every root whose current edit changed are read again.
  async _feiraDelete (key, entry, record) {
    const target = record.seq
    let raw = null
    try {
      raw = await entry.core.get(target, { wait: false, raw: true })
    } catch {}
    const block = raw === null ? null : decodeBlock(raw)
    if (block !== null && !FEIRA_TYPES.has(block.type)) return
    if (block === null || block.type === 'listing-rate') {
      // The rating may have replaced an older one of the same pair, gone
      // from STATE since: only a rescan of this diary brings it back.
      // removeRating says whether it was indexed, even when the block is
      // cleared or was never downloaded.
      const pending = this._feiraPending.delete(key + ':' + target)
      const kept = this._feiraKept.delete(key + ':' + target)
      if (this._feira.removeRating(key, target) || pending || kept) this._feiraRescanSoon(key, entry)
    }
    if (block !== null && block.type === 'listing-rate') return
    this._feiraUnpendTarget(key, target)
    const before = this._feira.state(key)
    const overflowed = this._feira.actionOverflowed(key, target)
    if (!this._feira.markDeleted(key, target)) return
    // An edit or status window keeps only its newest actions: an older one
    // it dropped is read again by a rescan of this diary. A deleted root,
    // or an action of a window that never dropped one, needs none.
    if (overflowed) this._feiraRescanSoon(key, entry)
    for (const [seq, row] of this._feira.state(key)) {
      const was = before.get(seq)
      if (was === undefined || was.editSeq === row.editSeq) continue
      await this._feiraRekey(key, entry, seq, row.editSeq)
    }
  }

  // Asks one rescan of this diary from block 1, after the pass in flight.
  // A delete it skips (its target is in `deleted`) asks nothing, so a rescan
  // never asks another; requests that come while one waits join it, and
  // two rescans of a diary are apart by the backoff of _feiraRescanWait.
  _feiraRescanSoon (key, entry) {
    if (this._closing) return
    const wait = this._feiraRescanWait(entry, clock.now())
    if (entry.feiraRescan) return
    entry.feiraRescan = setTimeout(() => {
      const rescan = () => {
        entry.feiraRescan = null
        if (entry.dropped || this._closing || this._served.get(key) !== entry) return
        // A re-gate in flight: asked again once the diary is gated.
        if (!entry.gated) {
          entry.feiraRescanLost = true
          return
        }
        this._feiraRescanRan(entry, clock.now())
        // Ratings this diary's listings received are kept aside, outside
        // the pending caps, and go back at the end of the pass.
        for (const row of this._feira.ratingsFor(key)) this._feiraKept.set(row.rater + ':' + row.seq, row)
        entry.feiraRestore = true
        this._feira.removeDiary(key)
        this._feiraForget(key, false)
        clearTimeout(entry.feiraRetry)
        entry.feiraRetry = null
        entry.feiraReadFailures = 0
        entry.feiraClosed = false
        entry.feiraIndexed = 1
        // feiraOffers stays: the same blocks claim the same offers, and a
        // tombstoned first block keeps its claim (H1).
        this._feiraDiary(key, entry)
      }
      this._feiraQueue = this._feiraQueue.then(rescan, rescan).catch(noop)
    }, wait)
    entry.feiraRescan.unref?.()
  }

  // The least gap between two rescans of a diary: feiraRescanMs, doubled by
  // each rescan up to feiraRescanMaxMs, so a member who keeps asking pays
  // ever longer waits.
  _feiraRescanGap (entry) {
    const base = this._feiraRescanMs
    return Math.max(base, Math.min(this._feiraRescanMaxMs, base * 2 ** entry.feiraRescanLevel))
  }

  // Notes a rescan request at `now` and returns its wait. A whole
  // feiraRescanMaxMs with neither a request nor a rescan resets the gap, as
  // for a diary never rescanned.
  _feiraRescanWait (entry, now) {
    const last = Math.max(entry.feiraRescanAsked ?? -Infinity, entry.feiraRescanAt ?? -Infinity)
    if (now - last >= this._feiraRescanMaxMs) {
      entry.feiraRescanLevel = 0
      entry.feiraRescanAt = null
    }
    entry.feiraRescanAsked = now
    if (entry.feiraRescanAt === null) return 0
    return Math.max(0, entry.feiraRescanAt + this._feiraRescanGap(entry) - now)
  }

  // A rescan of the diary starts at `now`: the gap after the next doubles.
  _feiraRescanRan (entry, now) {
    if (entry.feiraRescanAt !== null && this._feiraRescanGap(entry) < this._feiraRescanMaxMs) entry.feiraRescanLevel++
    entry.feiraRescanAt = now
  }

  // Re-reads the content shown for listing `seq` (its edit, or the root)
  // and updates its search keys. An unreadable block takes the listing out
  // of search only; STATE keeps it for its author route and its page.
  async _feiraRekey (key, entry, seq, editSeq) {
    const at = editSeq === null ? seq : editSeq
    let raw = null
    try {
      raw = await entry.core.get(at, { wait: false, raw: true })
    } catch {}
    if (entry.dropped || this._closing || this._served.get(key) !== entry) return
    const block = raw === null ? null : decodeBlock(raw)
    const r = block === null ? null : validRecordCopy(block, at)
    const keys = r === null ? null : this._feiraKeys(r)
    this._feiraSearchKeys(key, seq, keys)
  }

  // Whether `hex` may appear in a Feira answer: the read gate of the other
  // indexes, and never a page the name index knows as closed or moved.
  _feiraVisible (hex) {
    return this._indexVisible(hex) && this._names.endSeq(hex) === null
  }

  // As _topicFlags, over the Feira cursor (it never pauses).
  _feiraFlags () {
    const indexing = !this._passesStarted || this._feiraStartup === null || this._feiraStartup.size > 0
    let complete = !indexing && !this._closing
    if (complete) {
      for (const [key, entry] of this._served) {
        if (!entry.gated || entry.dropped) continue
        if (entry.feiraIndexed < entry.present || entry.scanned < entry.present) {
          complete = false
          break
        }
        // A page the name index has not read to its end may still close.
        if (this._names.hint(key).page === true && (entry.indexPaused || entry.indexed < entry.present)) {
          complete = false
          break
        }
      }
    }
    return { indexing, complete }
  }

  // ---- Web Push (onPush) -----------------------------------------------

  // Queues a push pass over a gated diary on the push queue (one diary at a
  // time, at most one queued per diary). Nothing runs without onPush.
  _pushDiary (key, entry) {
    if (!this.onPush) return
    if (entry.dropped || !entry.gated || this._closing || this._served.get(key) !== entry) return
    if (entry.pushQueued || entry.pushRetry) return
    entry.pushQueued = true
    const run = () => this._runPush(key, entry)
    this._pushQueue = this._pushQueue.then(run, run).catch(noop)
  }

  // Reads from the push cursor to the present length (a hole below it is a
  // deleted block, passed without a push). A failed read of
  // the diary's own block keeps the cursor there and retries; every block
  // read is then passed exactly once, emitted or not (at-most-once: a push
  // is a hint, the in-app notices stay the record).
  async _runPush (key, entry) {
    const core = entry.core
    const live = () => !entry.dropped && !this._closing && entry.gated && this._served.get(key) === entry
    try {
      while (live() && entry.pushNext < entry.present) {
        const i = entry.pushNext
        let raw
        try {
          raw = await core.get(i, { wait: false, raw: true })
        } catch {
          raw = null
        }
        if (!live()) return
        if (raw === null && !entry.gone.has(i) && !(await deletedHole(core, i))) {
          this._retryPush(key, entry)
          return
        }
        entry.pushReadFailures = 0
        const block = raw === null ? null : decodeBlock(raw)
        // A hidden post (#225) whose bytes are still here (noClear, a clear
        // still running) is passed like a deleted one: no push.
        const record = block && !this._hiddenHere(key, entry, i, raw) && validRecordCopy(block, i)
        // The scan may not have applied this tombstone yet (scans run one at
        // a time), so a name settling before it would push a deleted post.
        if (record && record.type === 'delete') this._pushForget((e) => e.actor === key && e.seq === record.seq)
        // Before any await on this block, so a settle that lands while it is
        // read still finds the mentions nobody holds yet.
        const held = record && this.onPush !== null ? this._pushHold(key, i, record, Date.now(), entry) : null
        // Two phases, so a stop while a read is pending never emits part of
        // a block's pushes: A awaits (target posts, the actor name), B only
        // decides and emits, synchronously, then the cursor moves once.
        let survivors = []
        const decided = []
        let name = null
        let now = 0
        if (record) {
          try {
            now = Date.now()
            // Per recipient, the strongest hit whose target is a post the
            // recipient's replica holds (a reply to a block that is not a
            // post falls back to a quote or a mention, as the in-app notice
            // does). A target this replica cannot read yet drops the
            // recipient: a weaker kind would mislabel a reply or a quote.
            for (const c of this._pushCandidatesFor(key, i, record, now)) {
              decided.push(c.recipient)
              for (const hit of [c, ...c.alternates]) {
                if (hit.targetSeq !== null) {
                  const target = await this._pushTargetIsPost(c.recipient, hit.targetSeq)
                  if (!live()) return
                  if (target === null) break
                  if (!target) continue
                }
                survivors.push({ kind: hit.kind, recipient: c.recipient, ref: hit.ref })
                break
              }
            }
            if (survivors.length > 0 || held !== null) {
              name = await this._pushActorName(key, entry)
              if (!live()) return
            }
          } catch {
            // Never thrown by design; if it were, this block emits nothing
            // and the cursor still moves (at-most-once, no retry).
            if (!live()) return
            survivors = []
          }
        }
        if (survivors.length > 0 && this.onPush !== null) {
          // Recipients may have been dropped or blocked, the actor blocked or
          // a name's issuer revoked while the reads were pending: decide
          // again on the current state.
          const still = new Set()
          for (const c of this._pushCandidatesFor(key, i, record, now)) {
            for (const hit of [c, ...c.alternates]) still.add(hit.kind + ':' + c.recipient)
          }
          for (const c of survivors) {
            if (!still.has(c.kind + ':' + c.recipient)) continue
            this._pushNoteSent(c.kind, key, c.recipient, c.ref)
            try {
              this.onPush({ v: 1, kind: c.kind, actor: key, recipient: c.recipient, seq: i, ref: c.ref, name })
            } catch {}
          }
        }
        if (held !== null) this._pushRelease(held, name, decided)
        // An undone follow, like or repost recalls the push the service may
        // still hold queued; it needs no target read, so it is decided here.
        const cancel = record && this.onPush !== null ? this._pushCancelFor(key, i, record, now) : null
        if (cancel !== null) {
          try {
            this.onPush(cancel)
          } catch {}
        }
        entry.pushNext = i + 1
      }
    } finally {
      entry.pushQueued = false
    }
  }

  // The pushes one record of `key` yields on the current state (pure and
  // synchronous: push-events.js). Mentions resolve to the members verifiably
  // holding the name now; a revoked issuer's names never match, as on the
  // notices page. A lookup that throws counts as nobody (push-events.js).
  _pushCandidatesFor (key, seq, record, now) {
    return pushCandidates({
      author: key,
      seq,
      record,
      now,
      isMember: (k) => this._admitted.has(k) || this._served.has(k),
      isBlocked: (k) => this._isBlocked(k),
      holders: (token) => this._pushHolders(token)
    })
  }

  // The members verifiably holding `token` now, a revoked issuer's names
  // never matching, as on the notices page. A throw counts as nobody.
  _pushHolders (token) {
    try {
      const index = this._postNotices
      if (!index || typeof index.holders !== 'function') return []
      const opts = this._certOpts()
      const revoked = opts && opts.revokedIssuers instanceof Set ? opts.revokedIssuers : new Set()
      return index.holders(token, (issuer) => !revoked.has(issuer))
    } catch {
      return []
    }
  }

  // Records each mention of a valid, recent post whose name nobody holds
  // now; null when there is none. The entries of one post share `post`,
  // open while the block is read: a gain reported then waits for
  // _pushRelease, which knows who the normal path decided for.
  // `source` is the served entry whose push pass held it: a re-served diary
  // is a new entry, so what the old one held never pushes (_pushSettleEntry).
  _pushHold (key, seq, record, now, source = null) {
    try {
      if (record.type !== 'post' || typeof record.text !== 'string') return null
      const at = Date.parse(record.at)
      if (!Number.isFinite(at) || now - at > PUSH_MAX_AGE_MS) return null
      let post = null
      for (const token of mentionTokens(record.text, MENTION_MAX)) {
        if (this._pushHolders(token).length > 0) continue
        if (post === null) post = { open: true, name: null, sent: new Set() }
        const id = key + ':' + seq + ':' + token
        this._pushPending.delete(id)
        this._pushPending.set(id, { actor: key, seq, token, at, added: now, post, source })
        let own = 0
        let oldest = null
        for (const [k, e] of this._pushPending) {
          if (e.actor !== key) continue
          if (oldest === null) oldest = k
          own++
        }
        if (own > PUSH_PENDING_PER_ACTOR) this._pushPending.delete(oldest)
        if (this._pushPending.size > PUSH_PENDING_MAX) this._pushPending.delete(this._pushPending.keys().next().value)
      }
      return post
    } catch {
      return null
    }
  }

  // The block passed phase B: every recipient the normal path decided for
  // (pushed, or dropped so a reply or quote is never relabelled) is done for
  // this post, and a name gained while the block was read settles now.
  _pushRelease (post, name, decided) {
    for (const recipient of decided) post.sent.add(recipient)
    post.name = name
    post.open = false
    const now = Date.now()
    for (const [id, entry] of [...this._pushPending]) {
      if (entry.post !== post) continue
      if (this._pushExpired(entry, now)) this._pushPending.delete(id)
      else this._pushSettleEntry(id, entry, this._pushHolders(entry.token))
    }
  }

  // onOwnersGained of the post notice index: a name just verified for
  // `owners` settles the mentions of it the push cursor passed unresolved.
  // Synchronous, like every other emit; a throw in onPush is ignored.
  _pushSettle (token, owners) {
    if (this.onPush === null || this._closing || !Array.isArray(owners)) return
    const now = Date.now()
    for (const [id, entry] of [...this._pushPending]) {
      if (this._pushExpired(entry, now)) {
        this._pushPending.delete(id)
      } else if (entry.token === token && owners.includes(entry.actor)) {
        // The author gained the name: the index dropped the post's mention
        // rows as self-mentions (dropOwnMentions), so no later holder may
        // get a push without an aviso.
        this._pushPending.delete(id)
      } else if (entry.token === token && !entry.post.open) {
        this._pushSettleEntry(id, entry, owners)
      }
    }
  }

  // By the record's `at`, which is author-supplied, and by when it was
  // held, so a future `at` cannot keep an entry past the window either.
  _pushExpired (entry, now) {
    return now - entry.at > PUSH_MAX_AGE_MS || now - entry.added > PUSH_MAX_AGE_MS
  }

  // The gates of a mention push (_pushCandidatesFor) on the current state:
  // a member holding the name under a usable issuer, not the actor, neither
  // side blocked (a throw counts as blocked), and nothing for this post yet.
  // The name is the one the block's own pass read (null if it held none).
  // An entry stays until it expires or is evicted: a name can have several
  // verified holders settling at different times, and post.sent keeps each
  // recipient to one push. It goes once the actor holds the name too (the
  // mention is then a self-mention, with no aviso for anyone).
  _pushSettleEntry (id, entry, recipients) {
    const { actor, seq, token, post } = entry
    // Only while the author is served by the entry that held it (live, as
    // in _runPush), and a deleted post has no aviso either. A re-served
    // diary's deleted set may not be rescanned yet, so its old entries are
    // deleted, never pushed.
    const source = this._served.get(actor)
    if (!source || source !== entry.source || !source.gated || source.dropped || source.deleted.has(seq)) {
      this._pushPending.delete(id)
      return
    }
    const blocked = (k) => {
      try {
        return this._isBlocked(k)
      } catch {
        return true
      }
    }
    const holders = this._pushHolders(token)
    if (holders.includes(actor)) {
      this._pushPending.delete(id)
      return
    }
    for (const recipient of recipients) {
      if (recipient === actor || post.sent.has(recipient) || !holders.includes(recipient)) continue
      if (!this._admitted.has(recipient) && !this._served.has(recipient)) continue
      if (blocked(actor) || blocked(recipient)) continue
      post.sent.add(recipient)
      try {
        this.onPush({ v: 1, kind: 'mention', actor, recipient, seq, ref: actor + ':' + seq, name: post.name })
      } catch {}
    }
  }

  // Deletes the waiting mentions `pred` matches (a dropped actor, a
  // deleted post).
  _pushForget (pred) {
    // A seeder built without the push state (tests use bare prototypes)
    // holds nothing to forget.
    if (!(this._pushPending instanceof Map)) return
    for (const [id, entry] of [...this._pushPending]) {
      if (pred(entry)) this._pushPending.delete(id)
    }
  }

  // Notes a follow, like or repost just emitted, for a recall within
  // PUSH_RECALL_MS. Oldest out first past PUSH_RECALL_MAX.
  _pushNoteSent (kind, actor, recipient, ref) {
    if (!CANCEL_KINDS.includes(kind)) return
    const id = kind + ':' + actor + ':' + recipient + ':' + ref
    this._pushSent.delete(id)
    this._pushSent.set(id, Date.now())
    if (this._pushSent.size > PUSH_RECALL_MAX) this._pushSent.delete(this._pushSent.keys().next().value)
  }

  // The cancel one `on: false` record of `key` yields, or null: only for a
  // push this seeder emitted within PUSH_RECALL_MS, so closing a page (up
  // to thousands of follow-offs) never floods the relay with cancels of
  // nothing. A matched cancel goes out even after a block or a lost
  // membership: it only drops a queued job and carries no content.
  _pushCancelFor (key, seq, record, now) {
    const cancel = pushCancel({ author: key, seq, record, now })
    if (cancel === null) return null
    const id = cancel.kind + ':' + key + ':' + cancel.recipient + ':' + cancel.ref
    const at = this._pushSent.get(id)
    if (at === undefined) return null
    this._pushSent.delete(id)
    return Date.now() - at <= PUSH_RECALL_MS ? cancel : null
  }

  // The engagement index only checks a reference's shape and keeps targets
  // that do not exist: read the target from the recipient's own replica,
  // without waiting, and accept only a valid post there. true: a post.
  // false: no such block in the signed length, a deleted block, or a block
  // that is not a post. null: unknown (no usable replica, not downloaded yet, a failed
  // read).
  async _pushTargetIsPost (recipient, seq) {
    const re = this._served.get(recipient)
    if (!re || re.dropped || !re.gated) return null
    if (seq >= re.core.length) return false
    // A deleted post is no post: avisos skip it too, and its bytes may be
    // cleared (a null read) or still held.
    if (re.deleted.has(seq)) return false
    if (seq >= re.present) return null
    let raw
    try {
      raw = await re.core.get(seq, { wait: false, raw: true })
    } catch {
      return null
    }
    if (this._closing || re.dropped || !re.gated || this._served.get(recipient) !== re) return null
    if (raw === null) return null
    const block = decodeBlock(raw)
    const record = block && validRecordCopy(block, seq)
    return !!record && record.type === 'post'
  }

  // The actor's sanitized profile name (never bio or post text), from the
  // newest profile block the index has seen, or null when it is not held.
  async _pushActorName (key, entry) {
    const ps = this._index.hints(key).profileSeq
    if (!Number.isSafeInteger(ps) || ps < 1 || ps >= entry.present) return null
    let raw
    try {
      raw = await entry.core.get(ps, { wait: false, raw: true })
    } catch {
      return null
    }
    if (raw === null) return null
    const block = decodeBlock(raw)
    const record = block && validRecordCopy(block, ps)
    return record && record.type === 'profile' ? pushName(record.name) : null
  }

  // As _retryIndex: one timer per served diary, backoff 2/10/30/60 s.
  _retryPush (key, entry) {
    if (entry.pushRetry || entry.dropped || this._closing || this._served.get(key) !== entry) return
    entry.pushReadFailures = Math.min(entry.pushReadFailures + 1, 4)
    const delay = [2000, 10000, 30000, 60000][entry.pushReadFailures - 1]
    entry.pushRetry = setTimeout(() => {
      entry.pushRetry = null
      this._pushDiary(key, entry)
    }, delay)
    entry.pushRetry.unref()
  }

  // As _scheduleIndexResume: resume paused search cursors once, next tick.
  _scheduleTopicResume () {
    if (this._closing || this._topicResumeQueued) return
    this._topicResumeQueued = true
    setImmediate(() => {
      this._topicResumeQueued = false
      this._resumeTopic()
    })
  }

  // Room was freed in the search index: every paused search cursor runs again.
  _resumeTopic () {
    if (this._closing) return
    for (const [key, entry] of this._served) {
      if (!entry.topicPaused) continue
      entry.topicPaused = false
      this._topicDiary(key, entry)
    }
  }

  // The search index's honesty flags, as _indexFlags over the search cursor
  // (no rebuild flag: the search index is never rebuilt wholesale).
  _topicFlags () {
    const indexing = !this._passesStarted || this._topicStartup === null || this._topicStartup.size > 0
    let complete = !indexing && !this._closing
    if (complete) {
      for (const entry of this._served.values()) {
        if (!entry.gated || entry.dropped) continue
        if (entry.topicPaused || entry.topicIndexed < entry.present || entry.scanned < entry.present) {
          complete = false
          break
        }
      }
    }
    return { indexing, complete }
  }

  // GET /index/post/<author>/<seq>[/<cursor>]: the thread page of a post,
  // or null for anything unknown (an author not served, gated and unblocked,
  // a post not indexed, a malformed cursor). Hints cover the target, the
  // parent and every listed author; page items are filtered at read time.
  // Totals exclude dropped authors through synchronous removal.
  indexPost (authorHex, seq, cursor = null) {
    try {
      if (!this._indexVisible(authorHex) || !Number.isSafeInteger(seq) || seq < 1) return null
      const page = this._index.post(authorHex + ':' + seq, cursor, (hex) => this._indexVisible(hex))
      if (page === null) return null
      return { ...page, ...this._indexFlags() }
    } catch {
      return null
    }
  }

  // The roda (conversation circle) of a reply: its thread root, the
  // top-level comment under it and that comment's whole subtree flattened,
  // parents before children, paged. Null for anything unknown, as
  // indexPost, and for a post that is not a reply. Each request costs
  // O(min(descendants, RODA_SCAN)) of engagement-index.js and is recomputed
  // for every page; a walk down cut at that bound answers complete false.
  indexRoda (authorHex, seq, cursor = null) {
    try {
      if (!this._indexVisible(authorHex) || !Number.isSafeInteger(seq) || seq < 1) return null
      const page = this._index.roda(authorHex + ':' + seq, cursor, (hex) => this._indexVisible(hex))
      if (page === null) return null
      const flags = this._indexFlags()
      return { ref: page.ref, root: page.root, top: page.top, items: page.items, next: page.next, total: page.total, authors: page.authors, indexing: flags.indexing, complete: flags.complete && !page.truncated }
    } catch {
      return null
    }
  }

  // The likers / reposters page of apps/cli/lib/seed-ws.js: who currently
  // likes or reposts a post, newest first by each engager's own `at`, with a hint
  // per listed engager; null for anything unknown (a kind other than likes
  // or reposts, an author not visible, a post not indexed, a malformed
  // cursor). As in indexTopic, an engager whose re-gate is pending
  // (_searchHeld) is left out and the answer says complete false; a held
  // target author answers null. `total` counts every engager currently on.
  indexEngagers (kind, authorHex, seq, cursor = null) {
    try {
      if (kind !== 'likes' && kind !== 'reposts') return null
      if (!this._indexVisible(authorHex) || !Number.isSafeInteger(seq) || seq < 1) return null
      let held = false
      const visible = (hex) => {
        if (!this._indexVisible(hex)) return false
        if (this._searchHeld(hex)) {
          held = true
          return false
        }
        return true
      }
      const page = this._index.engagers(authorHex + ':' + seq, kind, cursor, visible, Date.now())
      if (page === null) return null
      const flags = this._indexFlags()
      return { ref: page.ref, kind: page.kind, items: page.items, next: page.next, total: page.total, authors: page.authors, indexing: flags.indexing, complete: flags.complete && !held }
    } catch {
      return null
    }
  }

  // The follow edges are public: who follows an author and whom it follows,
  // under the same read gate as indexEngagers. A held author answers null; a
  // held person is left out and the answer says complete false.
  _followsVisible () {
    const state = { held: false }
    state.visible = (hex) => {
      if (!this._indexVisible(hex)) return false
      if (this._searchHeld(hex)) {
        state.held = true
        return false
      }
      return true
    }
    return state
  }

  // GET /index/follows/<author>: both counts, or null for an author the
  // index may not show.
  indexFollowCounts (authorHex) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex)) return null
      const v = this._followsVisible()
      const counts = this._notices.followCounts(authorHex, v.visible)
      const flags = this._indexFlags()
      return { seguindo: counts.seguindo, seguidores: counts.seguidores, indexing: flags.indexing, complete: flags.complete && !v.held && !counts.incomplete }
    } catch {
      return null
    }
  }

  // GET /index/follows/<author>/<kind>[/<atMs>.<key>]: one page of
  // followers or followed accounts, newest first, with a hint per listed
  // key; null for an unknown kind, an author not shown or a malformed cursor.
  // The cursor stays in integer milliseconds (no Date round trip).
  indexFollows (authorHex, kind, cursor = null) {
    try {
      if (kind !== 'seguindo' && kind !== 'seguidores') return null
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex)) return null
      let after = null
      if (cursor !== null) {
        if (typeof cursor !== 'string') return null
        const m = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(cursor)
        if (m === null) return null
        const t = Number(m[1])
        if (!Number.isSafeInteger(t) || t < 0) return null
        after = { t, key: m[2] }
      }
      const v = this._followsVisible()
      const page = this._notices.followsPage({ author: authorHex, kind, after, limit: 20, visible: v.visible })
      const authors = {}
      for (const item of page.items) {
        if (!(item.key in authors)) authors[item.key] = this._index.hints(item.key)
      }
      const flags = this._indexFlags()
      return {
        author: authorHex,
        kind,
        items: page.items.map((it) => ({ key: it.key, seq: it.seq, at: it.at })),
        next: page.next,
        total: page.total,
        authors,
        indexing: flags.indexing,
        complete: flags.complete && !v.held && !page.incomplete
      }
    } catch {
      return null
    }
  }

  // GET /index/fans/<author>[/<atMs>.<key>]: one page of the author's fas,
  // newest first (engagement-index.js fans), with a hint per listed key, the
  // same cursor, flags and gate as indexFollows: null for an author not shown
  // or held, or a malformed cursor; a held fan, or one whose own diary is
  // still pending (_fansShown), is left out and the answer says complete
  // false. seq and at point at the fan's own `fan` block, which
  // the node peeks and verifies.
  indexFans (authorHex, cursor = null) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex)) return null
      let after = null
      if (cursor !== null) {
        if (typeof cursor !== 'string') return null
        const m = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(cursor)
        if (m === null) return null
        const t = Number(m[1])
        if (!Number.isSafeInteger(t) || t < 0) return null
        after = { atMs: t, key: m[2] }
      }
      const v = this._followsVisible()
      const shown = this._fansShown(v)
      const page = this._index.fans(authorHex, { after, visible: shown.visible })
      if (page === null) return null
      const authors = {}
      for (const item of page.items) {
        if (!(item.key in authors)) authors[item.key] = this._index.hints(item.key)
      }
      const flags = this._indexFlags()
      return { author: authorHex, items: page.items, next: page.next, total: page.total, authors, indexing: flags.indexing, complete: flags.complete && !v.held && !shown.left() }
    } catch {
      return null
    }
  }

  // The fan writers the index may list: the follows gate, and only writers
  // whose own diary is fully indexed and scanned. The index publishes a fan
  // operation as soon as it is indexed, with no commit step, so while a
  // writer's diary is pending (paused at a cap, a tombstone scan not run) a
  // superseded `on` could still stand: that writer is left out of the list
  // and the count, and left() tells whether any was (the answer is then not
  // complete). Evaluated lazily, so left() is read after the index call.
  _fansShown (v) {
    let left = false
    return {
      visible: (hex) => {
        if (!v.visible(hex)) return false
        if (this._ownerIndexPending(hex)) {
          left = true
          return false
        }
        return true
      },
      left: () => left
    }
  }

  // GET /index/poll/<author>/<seq>: the votes of one diary poll, { totals,
  // indexing, complete }, totals the votes per option (2..4 integers) over
  // the voters the index may show: the follows gate, and only voters whose
  // own diary is fully indexed and scanned (_fansShown); such a voter left
  // out, or a held one, makes complete false. Totals are seeder claims:
  // the node never trusts them for anything but a hint. While the poll
  // author's own diary is still being indexed or scanned the poll may not
  // exist yet (or be deleted by a tombstone not yet applied): totals is [],
  // indexing true, complete false. Null for an author not shown or held, a
  // post that is not a live poll post (a deleted one included) and a
  // malformed seq. Pointers and counts only: the node re-verifies.
  indexPoll (authorHex, seq) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex) || !Number.isSafeInteger(seq) || seq < 1) return null
      if (this._ownerIndexPending(authorHex)) return { totals: [], indexing: true, complete: false }
      const v = this._followsVisible()
      const shown = this._fansShown(v)
      const got = this._index.pollTotals(authorHex, seq, { visible: shown.visible })
      if (got === null) return null
      const flags = this._indexFlags()
      return { totals: got.totals, indexing: flags.indexing, complete: flags.complete && !v.held && !shown.left() }
    } catch {
      return null
    }
  }

  // GET /index/poll/<author>/<seq>/<pick>[/<atMs>.<key>]: one page of the
  // voters whose live pick on that poll is `pick`, newest first (at most 20
  // rows, the cursor and honesty flags of indexFans), with a hint per voter.
  // seq and at point at the voter's own `choice` block, which the node
  // peeks and verifies. Null as indexPoll does, and for a pick outside the
  // poll's options or a malformed cursor; while the poll author's diary is
  // still pending, no rows and complete false.
  indexPollVoters (authorHex, seq, pick, cursor = null) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex)) return null
      if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(pick) || pick < 0) return null
      let after = null
      if (cursor !== null) {
        if (typeof cursor !== 'string') return null
        const m = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(cursor)
        if (m === null) return null
        const t = Number(m[1])
        if (!Number.isSafeInteger(t) || t < 0) return null
        after = { atMs: t, key: m[2] }
      }
      if (this._ownerIndexPending(authorHex)) return { items: [], next: null, total: 0, authors: {}, indexing: true, complete: false }
      const v = this._followsVisible()
      const shown = this._fansShown(v)
      const page = this._index.pollVoters(authorHex, seq, pick, { after, visible: shown.visible })
      if (page === null) return null
      const authors = {}
      for (const item of page.items) {
        if (!(item.key in authors)) authors[item.key] = this._index.hints(item.key)
      }
      const flags = this._indexFlags()
      return { items: page.items, next: page.next, total: page.total, authors, indexing: flags.indexing, complete: flags.complete && !v.held && !shown.left() }
    } catch {
      return null
    }
  }

  // GET /index/counts/<ref,...>: counts for the refs that are indexed (an
  // unknown ref, or one of an author not visible, is omitted).
  indexCounts (refs) {
    try {
      if (!Array.isArray(refs)) return null
      const visible = (hex) => this._indexVisible(hex)
      return { counts: this._index.counts(refs, visible), ...this._indexFlags() }
    } catch {
      return null
    }
  }

  // GET /index/edits/<ref,...>: where the newest edit of each asked post is,
  // so a reader that holds only the post's block (diary.peek) can read and
  // verify the edit too. null for a post whose newest edit is tombstoned: one
  // pointer cannot tell which older edit is still live, as in postPublic. A
  // ref with no recorded edit is omitted, and past the per-diary cap
  // (`editsOverflow`) the answer says complete false.
  indexEdits (refs) {
    try {
      if (!Array.isArray(refs)) return null
      const edits = {}
      let partial = false
      for (const ref of refs) {
        const at = ref.indexOf(':')
        const author = ref.slice(0, at)
        if (!this._indexVisible(author)) continue
        const entry = this._served.get(author)
        const editSeq = newestEdit(entry.edits, Number(ref.slice(at + 1)))
        if (editSeq !== null) edits[ref] = this._effectiveDeleted(entry).has(editSeq) ? null : editSeq
        else if (entry.editsOverflow) partial = true
      }
      const flags = this._indexFlags()
      return { edits, indexing: flags.indexing, complete: flags.complete && !partial }
    } catch {
      return null
    }
  }

  // GET /index/member/<author>[/<before>]: the timeline page of a served
  // author (posts and reposts currently on, seqs descending), its hints and
  // the length the seeder holds (contiguous); null when not visible.
  indexMember (authorHex, before = null) {
    try {
      if (!this._indexVisible(authorHex)) return null
      if (before !== null && (!Number.isSafeInteger(before) || before < 1)) return null
      const page = this._index.member(authorHex, before) || { profileSeq: null, usernameSeq: null, posts: [], postsTotal: 0 }
      const entry = this._served.get(authorHex)
      return { length: entry.present, ...page, ...this._names.hint(authorHex), ...this._indexFlags() }
    } catch {
      return null
    }
  }

  // GET /index/events/<author>[/<before>]: pointers to the author's event
  // posts (Eventos), { posts: [seq], next, total, indexing, complete }, seqs
  // newest first, strictly below `before` (a seq, exclusive), at most 30 per
  // page; `next` is the `before` of the following page or null. Seqs only:
  // the node reads each block from the diary and verifies it (the shared
  // isEvent, deletion, moderation); the title, place and dates never leave
  // the diary. RSVP totals and voters are the /index/poll routes, picks 0
  // and 1. Null when the author is not visible or held (_searchHeld) or the
  // cursor is malformed. Fails closed while the author's own diary is not
  // fully indexed and scanned (a tombstone may delete a listed post): no
  // rows, indexing true, complete false.
  indexEvents (authorHex, before = null) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex)) return null
      if (before !== null && (!Number.isSafeInteger(before) || before < 1)) return null
      if (this._ownerIndexPending(authorHex)) return { posts: [], next: null, total: 0, indexing: true, complete: false }
      const page = this._index.events(authorHex, before)
      if (page === null) return null
      return { posts: page.posts, next: page.next, total: page.total, ...this._indexFlags() }
    } catch {
      return null
    }
  }

  // GET /index/testimonials/<owner>: pointers to the owner's depoimentos,
  // { shown: [{ seq, from, wseq }], pending: [{ from, seq }], indexing,
  // complete } (engagement-index.js testimonials); null when the owner is
  // not visible. Keys and seqs only: never the text nor the sealed box,
  // which the node reads from the diaries and verifies itself.
  indexTestimonials (ownerHex) {
    try {
      if (!this._indexVisible(ownerHex)) return null
      const lists = this._index.testimonials(ownerHex, Date.now(), (hex) => this._indexVisible(hex))
      if (lists === null) return null
      return { shown: lists.shown, pending: lists.pending, ...this._indexFlags() }
    } catch {
      return null
    }
  }

  // GET /index/scraps/<owner>[/<cursor>]: pointers to the recados of the
  // owner's page, { scraps: [{ author, seq, followSeq }], hides, wall, next,
  // indexing, complete } (engagement-index.js scraps). The wall policy, the
  // owner's hides, the reply exception and the caps are applied here at read
  // time, over visible writers only; followSeq is the seq of the owner's
  // committed live follow of the writer (the follow index), so the node can
  // peek that block instead of asking again. Null when the owner is not
  // visible, held (_searchHeld, as in indexFollows) or the cursor is
  // malformed. A held writer is left out and the answer says complete
  // false, as in indexEngagers. Fails closed while the owner's own diary is
  // not fully indexed and scanned (its wall, hides, originals and follows
  // may be missing): no rows, the hides and wall known so far, complete
  // false. Keys and seqs only: never the text.
  indexScraps (ownerHex, cursor = null) {
    try {
      if (!this._indexVisible(ownerHex) || this._searchHeld(ownerHex)) return null
      const v = this._followsVisible()
      const page = this._index.scraps(ownerHex, Date.now(), {
        visible: v.visible,
        followSeq: (hex) => this._notices.followSeq(ownerHex, hex),
        followed: this._notices.followTargets(ownerHex),
        cursor
      })
      if (page === null) return null
      const flags = this._indexFlags()
      if (this._ownerIndexPending(ownerHex)) {
        return { scraps: [], hides: page.hides, wall: page.wall, next: null, indexing: flags.indexing, complete: false }
      }
      return { scraps: page.rows, hides: page.hides, wall: page.wall, next: page.next, indexing: flags.indexing, complete: flags.complete && !page.truncated && !v.held }
    } catch {
      return null
    }
  }

  // GET /index/garden/<owner>: pointers to the owner's Varandinha, { on,
  // state, helps: [{ author, seq, followSeq }], given: [seq], indexing,
  // complete } (engagement-index.js garden): on and state are the seqs of
  // the newest live `garden` (on or off: the node peeks it) and
  // `garden-state` blocks or null; helps are the neighbours' waterings
  // inside the reader window of now, from visible writers only, each with
  // followSeq, the seq of that HELPER's committed live follow of the owner
  // (a help from someone who does not follow the owner counts for nothing,
  // so it is left out); given are the owner's own help seqs. A balcony that
  // is off, or was never opened, answers state null and no helps or given.
  // A held or hidden writer is left out and the answer says complete false,
  // as it does while the writers cap refused a help that may still be
  // listed (garden hidden) and while the follow index may miss a follow of
  // the owner (followersIncomplete: a pending or capped helper has no
  // followSeq, so its help is left out); a throw there reads incomplete. Null
  // when the owner is not visible or held (_searchHeld), never an empty
  // balcony. Fails closed while the owner's own diary is not fully indexed
  // and scanned (its newest blocks and tombstones may be missing): nothing
  // listed, indexing true, complete false. Keys and seqs only: no pot,
  // plant, date or name, which the node reads from the diaries and verifies.
  indexGarden (ownerHex) {
    try {
      if (!this._indexVisible(ownerHex) || this._searchHeld(ownerHex)) return null
      const v = this._followsVisible()
      const g = this._index.garden(ownerHex, Date.now(), {
        visible: v.visible,
        followSeq: (hex) => this._notices.followSeq(hex, ownerHex)
      })
      if (g === null) return null
      if (this._ownerIndexPending(ownerHex)) return { on: null, state: null, helps: [], given: [], indexing: true, complete: false }
      const flags = this._indexFlags()
      let followsComplete = false
      try { followsComplete = this._notices.followersIncomplete(ownerHex) === false } catch {}
      return { on: g.on, state: g.state, helps: g.helps, given: g.given, indexing: flags.indexing, complete: flags.complete && !g.hidden && !v.held && followsComplete }
    } catch {
      return null
    }
  }

  // GET /index/garden/<owner>/mimos: the Barraquinha and Enfeites pointers
  // of the owner's balcony, { decor, pending: [{ author, seq, followSeq }],
  // shelf: [{ seq, from, gseq }], indexing, complete } (engagement-index.js
  // gardenStall on the seeder clock): decor the newest live `garden-decor`
  // seq above the newest `garden` block that is on, or null; pending the
  // open mimos addressed to the owner, each with followSeq, the seq of the
  // GIVER's committed live follow of the owner (as indexGarden), givers the
  // owner follows first; shelf the owner's live takes of still listable
  // gifts. A balcony that is off, or was never opened, answers decor null
  // and no rows. A held or hidden giver is left out and the answer says
  // complete false, as it does when a list was cut, the writers cap refused
  // a gift (gardenStall hidden) and whenever indexGarden would. Null when
  // the owner is not visible or held. Fails closed while the owner's own
  // diary is not fully indexed and scanned (its takes, decor and tombstones
  // may be missing): nothing listed, indexing true, complete false. Keys and
  // seqs only: no pot, plant or decor id, which the node reads and verifies.
  indexGardenStall (ownerHex) {
    try {
      if (!this._indexVisible(ownerHex) || this._searchHeld(ownerHex)) return null
      const v = this._followsVisible()
      const g = this._index.gardenStall(ownerHex, Date.now(), {
        visible: v.visible,
        followSeq: (hex) => this._notices.followSeq(hex, ownerHex),
        followed: (hex) => this._notices.followSeq(ownerHex, hex) !== null
      })
      if (g === null) return null
      if (this._ownerIndexPending(ownerHex)) return { decor: null, pending: [], shelf: [], indexing: true, complete: false }
      const flags = this._indexFlags()
      let followsComplete = false
      try { followsComplete = this._notices.followersIncomplete(ownerHex) === false } catch {}
      return { decor: g.decor, pending: g.pending, shelf: g.shelf, indexing: flags.indexing, complete: flags.complete && !g.hidden && !v.held && followsComplete }
    } catch {
      return null
    }
  }

  // GET /index/garden/<owner>/rua[/<cursor>]: Varandas da rua, the
  // balconies of the accounts the owner follows that show theirs, { items:
  // [{ key, on, state }], next, indexing, complete } (engagement-index.js
  // gardenStreet): on is the seq of the key's newest live `garden` block,
  // which is on, state its newest `garden-state` seq or null; keys
  // ascending, strictly after the cursor (a key), `next` the cursor of the
  // following page or null. Visible keys only; a held one is left out and
  // the answer says complete false, as it does while the owner's own follows
  // are pending, truncated or capped (followingIncomplete, a throw reading
  // incomplete), since the street may be short. Null when the owner is not visible or
  // held or the cursor is malformed. Fails closed while the owner's own
  // diary is not fully indexed and scanned (an unfollow may be missing): no
  // items, complete false. Keys and seqs only.
  indexGardenStreet (ownerHex, cursor = null) {
    try {
      if (!this._indexVisible(ownerHex) || this._searchHeld(ownerHex)) return null
      const v = this._followsVisible()
      const page = this._index.gardenStreet(ownerHex, this._notices.followTargets(ownerHex), { visible: v.visible, cursor })
      if (page === null) return null
      const flags = this._indexFlags()
      if (this._ownerIndexPending(ownerHex)) return { items: [], next: null, indexing: flags.indexing, complete: false }
      let followsComplete = false
      try { followsComplete = this._notices.followingIncomplete(ownerHex) === false } catch {}
      return { items: page.rows, next: page.next, indexing: flags.indexing, complete: flags.complete && !v.held && followsComplete }
    } catch {
      return null
    }
  }

  // GET /index/profile/<author>: pointers to the author's perfil rico blocks,
  // { about: seq | null, mood: seq | null, fans: { count, indexing }, top:
  // { seq, back: { <friend>: followSeq | null } } | null, visits: seq | null,
  // garden: seq | null, indexing, complete } (engagement-index.js
  // profileExtra, fanCount): the newest live `profile-about`, `mood`,
  // `top-friends`, `visits` and `garden` block (visits and garden are
  // pointers only: the node peeks the block and checks on === true, an off
  // block still has a seq). fans.count is the number
  // of visible fas indexed so far (held ones, and writers whose own diary
  // is pending, left out: _fansShown), a claim like the follower counts;
  // fans.indexing is true while it may still grow (any diary not fully
  // indexed, a held fan, a writer left out). back maps every key of the
  // top-friends block to the seq of that friend's committed live follow of
  // the author, or null (none, a friend not shown or held): the node peeks
  // those blocks. The object is OPEN: later features add pointers and
  // readers ignore keys they do not know. Null when the author is not
  // visible or held (_searchHeld). Fails closed while the author's own diary
  // is not fully indexed and scanned (the newest block may be missing, a
  // tombstone not yet applied): about, mood, top, visits and garden null,
  // fans.indexing, indexing true and complete false. Seqs only: the node reads and verifies
  // the blocks.
  indexProfile (authorHex) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex)) return null
      const v = this._followsVisible()
      const shown = this._fansShown(v)
      const count = this._index.fanCount(authorHex, shown.visible)
      if (this._ownerIndexPending(authorHex)) return { about: null, mood: null, fans: { count, indexing: true }, top: null, visits: null, garden: null, indexing: true, complete: false }
      const { about, mood, top, visits, garden } = this._index.profileExtra(authorHex)
      let pointers = null
      if (top !== null) {
        const back = {}
        for (const key of top.keys.slice(0, MAX_TOP_FRIENDS)) {
          const listed = key !== authorHex && this._indexVisible(key) && !this._searchHeld(key)
          back[key] = listed ? this._notices.followSeq(key, authorHex) : null
        }
        pointers = { seq: top.seq, back }
      }
      const flags = this._indexFlags()
      return { about, mood, fans: { count, indexing: !flags.complete || v.held || shown.left() }, top: pointers, visits, garden, indexing: flags.indexing, complete: true }
    } catch {
      return null
    }
  }

  // Whether the owner's diary is still being indexed or scanned: before
  // the passes start, a rebuild queued or its first pass not over, a cursor paused or
  // behind the present length, or a scan behind it (follows and tombstones).
  _ownerIndexPending (hex) {
    if (!this._passesStarted || this._indexRebuildQueued || this._indexStartup === null || this._indexStartup.has(hex)) return true
    const entry = this._served.get(hex)
    if (!entry) return true
    return entry.indexPaused === true || entry.indexed < entry.present || entry.scanned < entry.present
  }

  // GET /index/follow/<author>/<target>: { seq, indexing }, seq the block
  // of the author's committed live follow of target, or null (no follow,
  // an unfollow, or a target the index may not show or holds); null when
  // the author is not visible or held. A pointer: the node peeks and
  // verifies the block.
  indexFollowSeq (authorHex, targetHex) {
    try {
      if (!this._indexVisible(authorHex) || this._searchHeld(authorHex) || typeof targetHex !== 'string' || !HEX64.test(targetHex)) return null
      const shown = this._indexVisible(targetHex) && !this._searchHeld(targetHex)
      return { seq: shown ? this._notices.followSeq(authorHex, targetHex) : null, indexing: this._indexFlags().indexing }
    } catch {
      return null
    }
  }

  // GET /index/page-end/<author>: the seq of the author's first verified
  // page-close or page-moved the name index noted (null when none); null
  // when not visible. A pointer only: page.feed fetches that block and
  // verifies it itself (docs/protocol.md §12).
  indexPageEnd (authorHex) {
    try {
      if (!this._indexVisible(authorHex)) return null
      return { endSeq: this._names.endSeq(authorHex) }
    } catch {
      return null
    }
  }

  // GET|HEAD /index/topic/<tok>+<tok>[/<cursor>]: refs of visible public
  // posts containing every query token (newest first), a seq hint per listed
  // author (engagement index hints: a hint, not content) and the search
  // index's own honesty flags; null for a malformed query or cursor. The
  // query is never logged. No follow filtering and no ageBand filter (every
  // hosted certificate is 'unchecked', cert.js); visibility is the read gate
  // of the engagement index (_indexVisible), and, as in indexSearch, a diary
  // whose re-gate after a newly revoked issuer is pending (_searchHeld) is
  // left out and the answer says it may be incomplete (complete false).
  indexTopic (path, cursor = null) {
    try {
      if (typeof path !== 'string' || !QUERY_RE.test(path)) return null
      const tokens = [...new Set(path.split('+'))]
      let held = false
      const visible = (hex) => {
        if (!this._indexVisible(hex)) return false
        if (this._searchHeld(hex)) {
          held = true
          return false
        }
        return true
      }
      const page = this._topics.search(tokens, cursor, visible, Date.now())
      if (page === null) return null
      const authors = {}
      for (const ref of page.items) {
        const author = ref.slice(0, ref.indexOf(':'))
        if (!(author in authors)) authors[author] = this._index.hints(author)
      }
      const flags = this._topicFlags()
      return { items: page.items, next: page.next, authors, indexing: flags.indexing, complete: flags.complete && !held }
    } catch {
      return null
    }
  }

  indexTopicTrend () {
    try {
      const gate = this._followsVisible()
      const visible = (hex) => {
        if (!gate.visible(hex)) return false
        const entry = this._served.get(hex)
        // The unread part of a diary may contain its first verified page roster.
        if (entry.indexPaused || entry.indexed < entry.present) {
          gate.held = true
          return false
        }
        return this._names.hint(hex).page !== true
      }
      const topics = this._trend.top(Date.now(), visible)
      const flags = this._topicFlags()
      return { topics, indexing: flags.indexing, complete: flags.complete && !gate.held && !this._trend.stats().saturated }
    } catch {
      return null
    }
  }

  // ---- Feira answers (header comment) ------------------------------------

  // The visibility predicate of one Feira answer and whether it held a
  // diary out (a pending re-gate, as indexTopic).
  _feiraGate () {
    const gate = { held: false }
    gate.visible = (hex) => {
      if (!this._feiraVisible(hex)) return false
      if (this._searchHeld(hex)) {
        gate.held = true
        return false
      }
      return true
    }
    return gate
  }

  // A Feira page with the hints of every listed author and the Feira flags.
  _feiraAnswer (page, gate) {
    const authors = {}
    for (const item of page.items) {
      const author = item.ref.slice(0, item.ref.indexOf(':'))
      if (!(author in authors)) authors[author] = { ...this._index.hints(author), ...this._names.hint(author) }
    }
    const flags = this._feiraFlags()
    return { items: page.items, next: page.next, authors, indexing: flags.indexing, complete: flags.complete && !gate.held }
  }

  // The city (or state) listings of a kind and category, newest first,
  // optionally with every whole word of `tokensPath` ('a+b') in the title;
  // a vendido listing and a procura outside kind 'procura' are left out.
  // Items { ref, status, statusSeq, editSeq } are hints: the reader fetches
  // and verifies the blocks. null for any malformed argument.
  indexFeira (uf, cityKey, kind = 'todos', cat = 'todas', tokensPath = null, cursor = null) {
    try {
      let tokens = []
      if (tokensPath !== null && tokensPath !== undefined && tokensPath !== '') {
        if (typeof tokensPath !== 'string' || !QUERY_RE.test(tokensPath)) return null
        tokens = [...new Set(tokensPath.split('+'))]
      }
      const gate = this._feiraGate()
      const page = this._feira.query({
        uf: uf === null ? undefined : uf,
        cityKey: cityKey === null ? undefined : cityKey,
        kind,
        cat,
        tokens,
        cursor,
        visible: gate.visible,
        now: Date.now()
      })
      if (page === null) return null
      return this._feiraAnswer(page, gate)
    } catch {
      return null
    }
  }

  // Every live listing of one author, vendido included, newest first.
  indexFeiraAuthor (authorHex, cursor = null) {
    try {
      if (!this._feiraVisible(authorHex) || this._searchHeld(authorHex)) return null
      const gate = this._feiraGate()
      const page = this._feira.byAuthor(authorHex, cursor, gate.visible, Date.now())
      if (page === null) return null
      return this._feiraAnswer(page, gate)
    } catch {
      return null
    }
  }

  // The ratings of an author's listings, newest first: refs of the raters'
  // listing-rate blocks, whose consent the scan already checked.
  indexFeiraRatings (authorHex, cursor = null) {
    try {
      if (!this._feiraVisible(authorHex) || this._searchHeld(authorHex)) return null
      const gate = this._feiraGate()
      const page = this._feira.byTarget(authorHex, cursor, gate.visible, Date.now())
      if (page === null) return null
      return this._feiraAnswer(page, gate)
    } catch {
      return null
    }
  }

  // Refs of the newest visible listings, for the sitemap.
  feiraRecent (limit) {
    try {
      const gate = this._feiraGate()
      return this._feira.recent({ limit, visible: gate.visible, now: Date.now() })
    } catch {
      return []
    }
  }

  // A served block decoded and validated, through postBlock's live
  // discipline (scan caught up, not deleted, not blocked), or null.
  async _liveRecord (hex, seq) {
    if (!Number.isSafeInteger(seq) || seq < 1) return null
    const got = await this.postBlock(hex, seq)
    if (got === null) return null
    const block = decodeBlock(got.block)
    return block === null ? null : validRecordCopy(block, seq)
  }

  // The public card of listing `seq` of `hex`: the root folded with its live
  // edit (lib/listing.js), its status from STATE, and the author's display
  // name, verified @nome and page flag. Peer text, returned as stored: the
  // caller renders it with displayText. null for anything that is not a
  // live, scanned listing of a visible diary (a post seq, a deleted root, a
  // blocked diary, a closed or moved page).
  async listingPublic (hex, seq) {
    try {
      if (typeof hex !== 'string' || !HEX64.test(hex) || !Number.isSafeInteger(seq) || seq < 1) return null
      if (!this._feiraVisible(hex) || this._searchHeld(hex)) return null
      const row = this._feira.state(hex).get(seq)
      if (row === undefined) return null
      const root = await this._liveRecord(hex, seq)
      if (root === null || root.type !== 'listing') return null
      const entries = [{ seq, record: root }]
      // The pre-edit root is never published as current: an edit STATE
      // holds that cannot be read makes the card unavailable.
      if (row.editSeq !== null) {
        const edit = await this._liveRecord(hex, row.editSeq)
        if (edit === null || edit.type !== 'listing-edit' || edit.seq !== seq) return null
        entries.push({ seq: row.editSeq, record: edit })
      }
      const item = foldListings(entries).bySeq.get(seq)
      if (item === undefined || item.editSeq !== row.editSeq) return null
      const hints = this._index.hints(hex)
      let name = null
      if (hints.profileSeq !== null) {
        const profile = await this._liveRecord(hex, hints.profileSeq)
        if (profile !== null && profile.type === 'profile' && typeof profile.name === 'string') name = profile.name
      }
      let username = null
      if (hints.usernameSeq !== null) {
        const record = await this._liveRecord(hex, hints.usernameSeq)
        const opts = this._certOpts()
        const revoked = opts && opts.revokedIssuers instanceof Set ? opts.revokedIssuers : new Set()
        if (record !== null && record.type === 'username' && !revoked.has(record.issuer) &&
          cert.verifyUsernameRecord(record, hex, this.association).ok === true) username = record.username
      }
      // Re-read after the awaits: a drop, a block or a close may have run.
      const now = this._feira.state(hex).get(seq)
      if (!this._feiraVisible(hex) || this._searchHeld(hex) || now === undefined || now.editSeq !== row.editSeq) return null
      // An emptied, overflowed edit window leaves the current content unknown
      // (feira-index.js): never publish the root text as current.
      if (now.stale && now.editSeq === null && now.editStale === true) return null
      const entry = this._served.get(hex)
      const hidden = this._effectiveDeleted(entry)
      if (hidden.has(seq) || (row.editSeq !== null && hidden.has(row.editSeq))) return null
      const page = this._names.hint(hex)
      // A stale root's status is unknown (feira-index.js): never guessed.
      return {
        record: item.record,
        editSeq: item.editSeq,
        status: now.stale ? null : now.status,
        statusSeq: now.stale ? null : now.statusSeq,
        name,
        username,
        page: page.page === true
      }
    } catch {
      return null
    }
  }

  // Post `seq` of `hex` for the public page, to people without an account
  // (docs/protocol.md section 2, "Public share"): the post, the author's
  // display name and verified @nome, the share seq that allows it, and the
  // post's cover image (`cover`, from post-cover `coverSeq`; both null when
  // there is none). The latest edit supplies the text and `edited: true`;
  // the caller renders peer text with displayText. null
  // unless the highest share the scan recorded for that post is a live,
  // valid post-share naming it and the post is a live post of a visible,
  // scanned diary, a person's or an open page's (the account service writes
  // a page's share, section 16). Every doubt answers null: a post with no
  // recorded share (past the cap included), a scan or a name index behind,
  // a hold, a block, a closed or moved page, a date too far ahead. A cover
  // in doubt (hidden, naming another post, in a core not bound to this
  // diary) only drops the image: a cover never withdraws the post.
  async postPublic (hex, seq) {
    try {
      if (typeof hex !== 'string' || !HEX64.test(hex) || !Number.isSafeInteger(seq) || seq < 1) return null
      const entry = this._served.get(hex)
      if (!entry || !scanCaughtUp(entry)) return null
      if (!this._feiraVisible(hex) || this._searchHeld(hex)) return null
      // The page close or move comes from the name index, on its own cursor
      // (entry.indexed): until it has read the whole diary a closed page
      // reads as open, so nothing is shown. The bound is the signed length,
      // not the present length, which is raised asynchronously and can lag it.
      if (entry.indexPaused || entry.indexed < entry.core.length) return null
      // A close or move that no longer verifies (its issuer revoked since)
      // leaves endSeq null: the page may be closed, so nothing is shown.
      if (this._names.endUnverified(hex)) return null
      const shareSeq = newestShare(entry.shares, seq)
      if (shareSeq === null) return null
      const share = await this._liveRecord(hex, shareSeq)
      if (share === null || share.type !== 'post-share' || share.seq !== seq) return null
      let record = await this._liveRecord(hex, seq)
      if (record === null || record.type !== 'post') return null
      const editSeq = newestEdit(entry.edits, seq)
      if (editSeq === null && entry.editsOverflow) return null
      if (editSeq !== null) {
        const edit = await this._liveRecord(hex, editSeq)
        if (edit === null || edit.type !== 'post-edit' || edit.seq !== seq) return null
        const shown = withText(record, seq, edit.text)
        // One pointer cannot establish which older edit is still live.
        if (shown === null) return null
        record = shown
      }
      const picked = await pickAltAsync(seq, (s) => this._liveRecord(hex, s))
      let alt = picked === null ? null : postAltOf(record, picked.alt)
      // As the feed: a post dated far ahead is held back until its time.
      const t = Date.parse(record.at)
      if (!Number.isFinite(t) || t - Date.now() > MAX_FUTURE_MS) return null
      const coverSeq = newestCover(entry.covers, seq)
      let cover = null
      if (coverSeq !== null && hasPostStill(record)) {
        const r = await this._liveRecord(hex, coverSeq)
        if (r !== null && r.type === 'post-cover' && r.seq === seq) cover = r.image
      }
      const hints = this._index.hints(hex)
      let name = null
      if (hints.profileSeq !== null) {
        const profile = await this._liveRecord(hex, hints.profileSeq)
        if (profile !== null && profile.type === 'profile' && typeof profile.name === 'string') name = profile.name
      }
      let username = null
      if (hints.usernameSeq !== null) {
        const r = await this._liveRecord(hex, hints.usernameSeq)
        const opts = this._certOpts()
        const revoked = opts && opts.revokedIssuers instanceof Set ? opts.revokedIssuers : new Set()
        if (r !== null && r.type === 'username' && !revoked.has(r.issuer) &&
          cert.verifyUsernameRecord(r, hex, this.association).ok === true) username = r.username
      }
      // Re-read after the awaits: a drop, a re-serve, a block, a hold, a
      // newer share or edit, or a tombstone of the post, share or edit may
      // have run.
      if (this._served.get(hex) !== entry || !scanCaughtUp(entry)) return null
      if (newestShare(entry.shares, seq) !== shareSeq) return null
      if (newestEdit(entry.edits, seq) !== editSeq) return null
      const hidden = this._effectiveDeleted(entry)
      if (hidden.has(seq) || hidden.has(shareSeq) || this._hiddenHere(hex, entry, seq)) return null
      if (editSeq !== null && hidden.has(editSeq)) return null
      if (this._skippedLive(entry, seq)) return null
      if (!this._feiraVisible(hex) || this._searchHeld(hex)) return null
      if (entry.indexPaused || entry.indexed < entry.core.length) return null
      if (this._names.endUnverified(hex)) return null
      // A profile or @nome deleted meanwhile drops only its own field: it
      // does not withdraw the post.
      if (hints.profileSeq !== null && hidden.has(hints.profileSeq)) name = null
      if (hints.usernameSeq !== null && hidden.has(hints.usernameSeq)) username = null
      // The binding is read last: mediaRead serves the image only from a
      // core bound to this diary, so a cover in any other core has no bytes.
      if (cover !== null) {
        const binding = this._media.get(cover.core)
        if (newestCover(entry.covers, seq) !== coverSeq || hidden.has(coverSeq) || !binding || binding.diary !== hex) cover = null
      }
      if (picked !== null && hidden.has(picked.seq)) alt = null
      const result = { record, name, username, shareSeq, cover, coverSeq: cover === null ? null : coverSeq, alt }
      if (editSeq !== null) result.edited = true
      return result
    } catch {
      return null
    }
  }

  // A public link must not reveal posts or membership from the linked key.
  async linkPublic (kind, id) {
    try {
      if (typeof id !== 'string') return null
      if (kind === 'g' || kind === 'c') {
        if (!HEX64.test(id) || this._isBlocked(id) || !this._groupCoreVisible(id)) return null
        const header = this._groupIndex.header(id)
        if (header === null || header.kind !== (kind === 'g' ? 'group' : 'community') ||
          header.visibility !== 'public' || !this._rootBound(id, header.diary)) return null
        if (this._rootScanBehind(id) || this._rootGap(id)) return null
        const name = kind === 'g' ? this._groupIndex.nameOf(id) : this._groupIndex.communityNameOf(id)
        const image = this.groupImagePublic(id)
        return { name, image: image === null ? null : image.image, author: header.diary, about: this.groupAboutPublic(id) }
      }
      if (kind !== 'm' && kind !== 'u') return null
      const visible = (hex) => this._feiraVisible(hex) && !this._searchHeld(hex)
      const usableIssuer = (issuer) => {
        const opts = this._certOpts()
        return !(opts && opts.revokedIssuers instanceof Set && opts.revokedIssuers.has(issuer))
      }
      let requested = null
      let author = id
      if (kind === 'u') {
        requested = (id.startsWith('@') ? id.slice(1) : id).toLowerCase()
        if (!/^[a-z][a-z0-9_]{2,19}$/.test(requested)) return null
        author = this._names.byUsername(requested, visible, usableIssuer)
      }
      if (typeof author !== 'string' || !HEX64.test(author)) return null
      const entry = this._served.get(author)
      if (!entry) return null
      const length = entry.core.length
      const hints = this._index.hints(author)
      // A read must describe one settled diary: even an already indexed
      // change during an await invalidates the earlier fields.
      const current = () => {
        if (this._served.get(author) !== entry || entry.core.length !== length || !scanCaughtUp(entry)) return false
        if (!visible(author) || entry.indexPaused || entry.indexed < entry.core.length) return false
        const page = this._names.hint(author)
        if (page.page !== true || page.closed || page.moved || this._names.endUnverified(author)) return false
        const now = this._index.hints(author)
        if (now.profileSeq !== hints.profileSeq || now.usernameSeq !== hints.usernameSeq) return false
        const hidden = this._effectiveDeleted(entry)
        if (hidden.has(hints.profileSeq) || hidden.has(hints.usernameSeq)) return false
        return requested === null || this._names.byUsername(requested, visible, usableIssuer) === author
      }
      if (!current()) return null
      let name = null
      let bio = null
      let avatar = null
      if (hints.profileSeq !== null) {
        const profile = await this._liveRecord(author, hints.profileSeq)
        if (!current()) return null
        if (profile === null || profile.type !== 'profile') return null
        name = profile.name
        bio = profile.bio
        avatar = profile.avatar ?? null
      }
      let username = null
      if (hints.usernameSeq !== null) {
        const record = await this._liveRecord(author, hints.usernameSeq)
        if (!current()) return null
        if (record !== null && record.type === 'username' && usableIssuer(record.issuer) &&
          cert.verifyUsernameRecord(record, author, this.association).ok === true) username = record.username
      }
      if (requested !== null && username !== requested) return null
      return { name, username, bio, avatar, author }
    } catch {
      return null
    }
  }

  // ---- Group index answers (header comment) ----------------------------

  // A group core an answer may name: served, its header gated, not dropped.
  _groupCoreVisible (key) {
    const e = this._groupServed.get(key)
    return !!e && e.headerOk && !e.dropped
  }

  // The present length (lib/deletion.js): a cleared deleted block is a hole
  // the scan already went past, so contiguousLength alone would read as a
  // gap forever. Never below contiguousLength.
  _scanTop (entry) {
    return Math.max(entry.present || 0, entry.core.contiguousLength)
  }

  // Whether a diary's join scan reached its signed length. The scan stops
  // at the present length while the signed length advances before the blocks
  // arrive, and a join beyond the local prefix is not seen yet (the notices
  // fold commits only at core.length for the same reason).
  _groupScanBehind (entry) {
    return !entry.gated || entry.scanQueued || entry.scanned < this._scanTop(entry) || entry.scanned < entry.core.length
  }

  // Whether a diary's scan holds answers about OTHER diaries' groups
  // incomplete. A member can sign a length and withhold the blocks forever,
  // or release them one at a time just faster than any progress-based
  // bound, or close and reopen the gap over and over, and its scan can only
  // hide its own joins (joins live in the joining diary). So each diary has
  // a budget of groupScanStallMs of time spent caught up with its local
  // prefix while the signed length is ahead (a gap open), summed over every
  // gap within GROUP_STALL_WINDOW_MS: blocks trickling in and gaps closing
  // never refill it. Once spent, the diary stops counting until the window
  // passes. Counting only for groups the diary already joined is unsafe: a
  // join hidden in the gap can name any group.
  // The budget is kept per diary key, not on the served entry, so a diary
  // cannot refill it by getting dropped (a fork) and announcing again.
  // Monotonic clock: a wall-clock step must not end the wait early.
  _groupScanCounts (key, entry) {
    const now = clock.now()
    let s = this._groupStalls.get(key) || null
    if (s !== null && s.out !== null) {
      if (now - s.out < GROUP_STALL_WINDOW_MS) return false
      this._groupStalls.delete(key)
      s = null
    }
    if (s !== null && now - s.from >= GROUP_STALL_WINDOW_MS) {
      s.spent = 0
      s.from = now
      if (s.since !== null) s.since = now
    }
    const behind = this._groupScanBehind(entry)
    const contiguous = this._scanTop(entry)
    // A replica still waiting for its block 0 (a re-gate) spends the budget
    // too: its block 0 can be withheld, and the scan cannot start without it.
    const stalled = behind && (!entry.gated || (contiguous < entry.core.length && !entry.scanQueued && entry.scanned >= contiguous))
    if (s !== null && s.since !== null && !stalled) {
      s.spent += now - s.since
      s.since = null
    }
    if (!behind) return false
    if (!stalled) return true
    if (s === null) s = this._newGroupStall(key, now)
    else if (s.since === null) s.since = now
    if (s.spent + now - s.since < this.groupScanStallMs) return true
    s.out = now
    s.since = null
    return false
  }

  // Budgets of keys no longer stalling within the window go first; past
  // 2 * maxServed entries the oldest of a diary not served goes, so keys
  // announced and dropped in a loop cannot grow the map, and a served
  // diary's budget is never the one evicted.
  _newGroupStall (key, now) {
    const max = 2 * this.maxServed
    if (this._groupStalls.size >= max) {
      for (const [k, s] of [...this._groupStalls]) {
        const done = s.out !== null ? now - s.out >= GROUP_STALL_WINDOW_MS : s.since === null && now - s.from >= GROUP_STALL_WINDOW_MS
        if (done) this._groupStalls.delete(k)
      }
    }
    if (this._groupStalls.size >= max) {
      for (const k of this._groupStalls.keys()) {
        if (this._served.has(k)) continue
        this._groupStalls.delete(k)
        break
      }
    }
    const s = { from: now, since: now, spent: 0, out: null }
    this._groupStalls.set(key, s)
    return s
  }

  // A served group core whose local header check still holds answers back:
  // once its header deadline expired on a retry past the first wait
  // (_groupJoinStale), a core whose block 0 is withheld no longer does.
  _groupHeaderPending (key, e) {
    return !e.dropped && !e.headerOk && !this._groupJoinStale(e.by, key)
  }

  // Group core K is being admitted or still waits for its local header
  // check (answers hide it until then).
  _groupCorePending (key) {
    if (this._groupReserved.has(key)) return true
    const e = this._groupServed.get(key)
    return !!e && !e.dropped && !e.headerOk
  }

  // Any group answer may still miss something: a diary scan is behind, a
  // group core is being admitted or waits for an admission slot, or a served
  // one awaits its header check.
  _groupsUnsettled () {
    if (!this._passesStarted || this._closing) return true
    for (const k of this._groupReserved.keys()) if (this._groupReservedCounts(k)) return true
    if (this._groupDeferredFor(null) || this._groupFullFor(null)) return true
    for (const [k, e] of this._groupServed) {
      if (this._groupHeaderPending(k, e)) return true
      // A community root scan never changes the search.
      const h = k === e.group ? this._groupIndex.header(k) : null
      if (h !== null && h.kind === 'group' && this._rootScanBehind(k)) return true
    }
    for (const [key, entry] of this._served) {
      if (!entry.dropped && this._groupScanCounts(key, entry)) return true
    }
    return false
  }

  // Pages of a group stay incomplete while any diary scan is behind
  // (_groupScanCounts), a core
  // of that group is being admitted or waits for an admission slot
  // (_groupDeferredFor), or a served core of it still waits for
  // its local header check (pages hide it until then).
  _groupIncomplete (group) {
    if (!this._passesStarted || this._closing) return true
    for (const [k, g] of this._groupReserved) if (g === group && this._groupReservedCounts(k)) return true
    if (this._groupDeferredFor(group) || this._groupFullFor(group)) return true
    for (const [k, e] of this._groupServed) {
      if (e.group === group && this._groupHeaderPending(k, e)) return true
    }
    for (const [key, entry] of this._served) {
      if (entry.dropped) continue
      if (this._groupScanCounts(key, entry)) return true
    }
    return false
  }

  // A community's page lists its root and its community writers (CWs):
  // members read them to gate every group of the community.
  _groupPage (group, after, limit) {
    if (typeof group !== 'string' || !HEX64.test(group) || this._isBlocked(group)) return null
    return this._groupIndex.page(group, after, limit, {
      visible: (diary, key) => (this._indexVisible(diary) || this._keptRootRow(diary, key)) && this._groupCoreVisible(key),
      lengthOf: (key) => this._groupServed.get(key).core.contiguousLength,
      // A writer's withheld block must not hold its group's pages
      // incomplete forever: the signed length is reported, never awaited.
      signedOf: (key) => this._groupServed.get(key).core.length
    })
  }

  // The 'varanda/groups/1' answer (groups-net.js page): writers of a group
  // whose diary is visible and whose core is served, in key order. A
  // blocked root answers an empty, final page. `peer`: the admission peer
  // of the channel's socket; only one whose caps carry CAP_HEADER_STUBS also
  // gets the group's header stubs (_withHeaderStubs), any other (caps not
  // known yet, an older node, an in-process caller) exactly the writers.
  groupWriters ({ group, after = null, limit } = {}, peer = null) {
    try {
      if (this._isBlocked(group)) return { items: [], next: null, incomplete: false }
      const page = this._groupPage(group, after, limit)
      if (page === null) return { items: [], next: null, incomplete: true }
      let items = page.items.map(({ key, diary, length, signed, seq }) => ({ key, diary, length, signed, seq }))
      let next = page.next
      if (peer !== null && (peer.remoteCaps & CAP_HEADER_STUBS) !== 0) ({ items, next } = this._withHeaderStubs(group, after, limit, items, next))
      return { items, next, incomplete: this._groupIncomplete(group) }
    } catch {
      return { items: [], next: null, incomplete: true }
    }
  }

  // A writer page with G's header stubs merged in key order: those after
  // `after` and, when the page has a next, before it; cut to the page limit
  // (next then the last key kept). A stub item has length 1 (the member's
  // target and quota) and the seq of its diary's join. One key appears once
  // per group: a key with a writer row of its own in G is never a stub item.
  _withHeaderStubs (group, after, limit, items, next) {
    const stubs = []
    for (const r of this._headerStubs.values()) {
      if (r.group !== group || r.dropping) continue
      if ((after !== null && r.key <= after) || (next !== null && r.key >= next)) continue
      if (!this._indexVisible(r.diary) || this._isBlocked(r.diary) || this._isBlocked(r.key) || !this._stubBlockHeld(r.key)) continue
      // A row kept while its moved join settles (_dropUnboundStubRows)
      // answers no join of G any more.
      const e = this._served.get(r.diary)
      if (e !== undefined && scanCaughtUp(e)) {
        const live = e.groupLive.get(r.key)
        if (live === undefined || live.group !== r.group) continue
      }
      // Hidden only behind a writer item members can see: one still waiting
      // for its header check would leave K with no item at all.
      const own = this._groupIndex.writer(r.key)
      if (own !== null && own.group === group && this._groupCoreVisible(r.key)) continue
      stubs.push({ key: r.key, diary: r.diary, length: 1, signed: 1, seq: r.seq })
    }
    if (stubs.length === 0) return { items, next }
    const n = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, GROUP_PAGE_MAX) : GROUP_PAGE_MAX
    const merged = [...items, ...stubs].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    if (merged.length > n) return { items: merged.slice(0, n), next: merged[n - 1].key }
    return { items: merged, next }
  }

  // GET /index/group/<G>[/<after>]: the root header fields the seeder holds
  // (`name` null for a private root), `rootServed` whether the root core
  // itself is served, the parent community the header names (`community`,
  // null for a community root) and whether that community's catalogue hints
  // attach G (`attached`), and a page of writers (a community's CWs), each
  // with `left`; null for a malformed or blocked group. Hints only. A root
  // this seeder verified keeps its header fields while writers of G stay
  // served after the root was purged or refused (_groupHeaders): the account
  // service needs `kind` to confirm a report against the group. With no
  // header at all while a writer of G is served the page is never complete.
  indexGroup (group, after = null) {
    try {
      const page = this._groupPage(group, after, 64)
      if (page === null) return null
      const rootServed = this._groupCoreVisible(group)
      let header = rootServed ? this._groupIndex.header(group) : null
      // No creator unless the header's diary bound the root (_rootBound).
      if (header !== null && !this._rootBound(group, header.diary)) header.diary = null
      // The renamed name, as the search shows it.
      if (header !== null && header.kind === 'group' && header.visibility === 'public') header.name = this._groupIndex.nameOf(group)
      let writerServed = false
      for (const [k, e] of this._groupServed) {
        if (k !== group && e.group === group && this._groupCoreVisible(k)) {
          writerServed = true
          break
        }
      }
      if (header === null && writerServed && this._groupHeaders.has(group)) header = { ...this._groupHeaders.get(group), diary: null }
      let incomplete = this._groupIncomplete(group) || (header === null && writerServed) || this._rootScanBehind(group)
      const community = header !== null && header.kind === 'group' && typeof header.community === 'string' ? header.community : null
      // `attached` reads the parent's catalogue: it must be settled here
      // before the answer is.
      if (community !== null && this._communityPending(community)) incomplete = true
      const attached = rootServed && this._groupIndex.communityOf(group, (c) => this._communityVisible(c)) !== null
      return { header, rootServed, community, attached, writers: page.items, next: page.next, indexing: !this._passesStarted, complete: !incomplete }
    } catch {
      return null
    }
  }

  indexGroupImages (keys) {
    const images = []
    try {
      if (Array.isArray(keys) && keys.length <= 32) {
        for (const group of new Set(keys)) {
          const shown = this.groupImagePublic(group)
          if (shown !== null) images.push({ group, image: shown.image, author: shown.author })
        }
      }
    } catch {}
    return { images, indexing: !this._passesStarted }
  }

  indexGroupAbouts (keys) {
    const abouts = []
    try {
      if (Array.isArray(keys) && keys.length <= 32) {
        for (const group of new Set(keys)) {
          const about = this.groupAboutPublic(group)
          if (about !== null) abouts.push({ group, about })
        }
      }
    } catch {}
    return { abouts, indexing: !this._passesStarted }
  }

  // Like the indexed name and image, the latest group-about of the root and
  // of its creator's other writers (_scanCharter), without a repair-writer
  // pass, and only from a root its header diary bound.
  groupAboutPublic (root) {
    try {
      if (typeof root !== 'string' || !HEX64.test(root) || this._isBlocked(root) || !this._groupCoreVisible(root)) return null
      const header = this._groupIndex.header(root)
      if (header === null || !this._rootScanned(header) || !this._rootBound(root, header.diary)) return null
      if (this._rootScanBehind(root)) return null
      return this._groupIndex.aboutOf(root)
    } catch {
      return null
    }
  }

  // Like the indexed name, this is the latest record of the root and of its
  // creator's other writers (_scanCharter), without a repair-writer pass.
  // Only a diary that bound the root can be its author.
  groupImagePublic (root) {
    try {
      if (typeof root !== 'string' || !HEX64.test(root) || this._isBlocked(root) || !this._groupCoreVisible(root)) return null
      const header = this._groupIndex.header(root)
      if (header === null || !this._rootScanned(header) || !this._rootBound(root, header.diary)) return null
      if (this._rootScanBehind(root)) return null
      const image = this._groupIndex.imageOf(root)
      return image === null ? null : { image, author: header.diary }
    } catch {
      return null
    }
  }

  // Whether a served community root still has catalogue records to fold, or
  // a public group root has metadata, images or descriptions to fold
  // (_scanRoot), on the root or on a writer of its creator (_scanCharter).
  _rootScanBehind (key) {
    const e = this._groupServed.get(key)
    if (!e || e.dropped || e.group !== key || !e.headerOk) return false
    // A private group root is never scanned: its cursor stays at 0.
    const header = this._groupIndex.header(key)
    if (header === null || !this._rootScanned(header)) return false
    return e.rootScanning || e.rootScanned < e.core.contiguousLength || this._charterBehind(key, (w) => w.core.contiguousLength)
  }

  // Whether a scanned root (a community's or a public group's) is not read
  // up to the length the seeder downloads of it: the whole signed log, or,
  // under a cut, the blocks kept below it (the void blocks above are never
  // fetched), and likewise a writer of its creator below that writer's cut
  // (_scanCharter). A served root missing or dropped while its header is still
  // indexed counts as a gap. A private root is never scanned: false.
  _rootGap (key) {
    const header = this._groupIndex.header(key)
    if (header === null || !this._rootScanned(header)) return false
    const e = this._groupServed.get(key)
    if (!e || e.dropped || e.group !== key) return true
    const end = e.cut === null ? e.core.length : Math.min(keptBelow(e.cut), e.core.length)
    return e.rootScanned < end || this._charterBehind(key, (w) => w.core.length)
  }

  // Whether community C, the parent a group header names, may still change
  // what its catalogue says here: being admitted, its header not verified,
  // its root not scanned yet, or cores of it in admission. A
  // community this seeder neither serves nor admits (or blocks) settles
  // nothing more.
  _communityPending (C) {
    if (this._isBlocked(C)) return false
    if (this._groupIncomplete(C)) return true
    if (!this._groupServed.has(C) && !this._groupReserved.has(C)) return false
    return !this._groupCoreVisible(C) || this._rootScanBehind(C)
  }

  // Whether group root G, named by a create in a community's catalogue, may
  // still change whether it is listed: in admission or its header not
  // verified yet, or its public root still being scanned for metadata or images.
  _catalogueRootPending (G) {
    if (this._isBlocked(G)) return false
    if (this._groupIncomplete(G)) return true
    if (!this._groupServed.has(G) && !this._groupReserved.has(G)) return false
    return !this._groupCoreVisible(G) || this._rootScanBehind(G)
  }

  // Whether community root C may be answered: unblocked, served with its
  // header verified, of kind community and bound by the diary its header
  // names (the fold's binding rule; kept for a creator gone here as a group
  // root is, _keptRootRow).
  _communityVisible (C) {
    if (this._isBlocked(C) || !this._groupCoreVisible(C)) return false
    const header = this._groupIndex.header(C)
    if (header === null || header.kind !== 'community') return false
    return this._rootBound(C, header.diary) || this._keptRootRow(header.diary, C)
  }

  // One page of community C's answer: its display name, join, creator, live
  // members and the groups its catalogue hints attach whose roots are served
  // here, after the exclusive cursor `after`, at most
  // MAX_GROUPS_PER_COMMUNITY, `next` the last listed key when more follow;
  // null for a malformed or blocked key, or one that is no community root
  // here once nothing about it is pending (while its root is being admitted
  // the answer is an empty, incomplete one). An unbound community root lists
  // no groups and is never complete. Hints only: nodes verify with
  // buildCommunity and buildGroup.
  _communityAnswer (C, after) {
    if (typeof C !== 'string' || !HEX64.test(C) || this._isBlocked(C)) return null
    if (after !== null && (typeof after !== 'string' || !HEX64.test(after))) return null
    const header = this._groupCoreVisible(C) ? this._groupIndex.header(C) : null
    if (header !== null && header.kind !== 'community') return null
    if (header === null) {
      if (!this._groupIncomplete(C) && !this._groupHasCore(C)) return null
      return { name: null, join: null, creator: null, members: 0, groups: [], next: null, indexing: !this._passesStarted, complete: false }
    }
    const bound = this._communityVisible(C)
    const visible = (g) => bound && !this._isBlocked(g) && this._groupCoreVisible(g)
    const members = (diary, key) => (this._indexVisible(diary) || this._keptRootRow(diary, key)) && this._groupCoreVisible(key)
    const c = this._groupIndex.community(C, visible, { after, members })
    if (c === null) return null
    let incomplete = !bound || this._groupIncomplete(C) || this._rootScanBehind(C)
    // Every group a create of C names (listed or not) that is served or
    // being admitted here must be settled, writers in admission too.
    for (const G of this._groupIndex.createdIn(C)) {
      if (incomplete) break
      if (this._catalogueRootPending(G)) incomplete = true
    }
    return {
      name: c.name,
      join: c.join,
      creator: bound ? c.creator : null,
      members: c.members,
      groups: c.groups,
      next: c.next,
      indexing: !this._passesStarted,
      complete: !incomplete
    }
  }

  // GET /index/community/<C>: the first page of _communityAnswer.
  indexCommunity (C) {
    try {
      return this._communityAnswer(C, null)
    } catch {
      return null
    }
  }

  // GET /index/community/<C>/groups/<cursor>: the groups after `cursor`.
  indexCommunityGroups (C, cursor) {
    try {
      if (typeof cursor !== 'string' || !HEX64.test(cursor)) return null
      const a = this._communityAnswer(C, cursor)
      return a === null ? null : { groups: a.groups, next: a.next, indexing: a.indexing, complete: a.complete }
    } catch {
      return null
    }
  }

  // GET /index/groups/<D>: the groups a visible diary writes to, one row per
  // group naming its newest live writer (`left` once every join of D in
  // that group is off), at most MAX_GROUPS_PER_DIARY rows; null when not
  // visible.
  indexGroups (diaryHex) {
    try {
      if (!this._indexVisible(diaryHex)) return null
      const groups = this._groupIndex.groupsOf(diaryHex, (group, writer) => !this._isBlocked(group) && this._groupCoreVisible(writer))
      const entry = this._served.get(diaryHex)
      let complete = this._passesStarted && !this._closing && !this._groupScanBehind(entry)
      // A live join whose writer is in admission or awaits its header check
      // is left out of `groups` above: not complete yet.
      for (const writer of entry.groupLive.keys()) {
        if (this._groupCorePending(writer) && !this._groupJoinStale(diaryHex, writer)) complete = false
      }
      if (this._groupDeferred.has(diaryHex) && this._groupDiaryWaiting(diaryHex, null)) complete = false
      if (this._groupFullFor(null, diaryHex)) complete = false
      return { groups, indexing: !this._passesStarted, complete }
    } catch {
      return null
    }
  }

  // GET /index/group-search/<segment>: public groups whose name matches
  // (the root's latest group-meta name, else its header's), each with that
  // name (peer text,
  // rendered by the client through displayText), served roots only, never a
  // blocked one; null for a malformed segment. Nothing about the query is
  // logged.
  indexGroupSearch (segment) {
    try {
      const visible = (group) => !this._isBlocked(group) && this._groupCoreVisible(group)
      const page = this._groupIndex.search(segment, visible)
      if (page === null) return null
      return { groups: page.groups, more: page.more, indexing: !this._passesStarted, complete: !this._groupsUnsettled() }
    } catch {
      return null
    }
  }

  // The filters of the discovery lists: a group and its creator unblocked,
  // its root served; its community answerable (_communityVisible); members
  // counted as _communityAnswer counts them.
  _browseFilters () {
    return {
      visible: (group, creator) => !this._isBlocked(group) && !this._isBlocked(creator) && this._groupCoreVisible(group),
      parent: (C) => this._communityVisible(C),
      members: (diary, key) => (this._indexVisible(diary) || this._keptRootRow(diary, key)) && this._groupCoreVisible(key)
    }
  }

  // _groupsUnsettled ignores community root scans (the search never reads
  // them), but the discovery lists show the community's name and read its
  // group-create records, which also decide which group is its Geral.
  _discoveryUnsettled () {
    if (this._groupsUnsettled()) return true
    for (const [k, e] of this._groupServed) {
      if (k !== e.group) continue
      const h = this._groupIndex.header(k)
      if (h !== null && h.kind === 'community' && this._rootScanBehind(k)) return true
    }
    return false
  }

  // GET /index/group-browse/<order>: public groups attached to a served
  // community, by member count ('members'), creation date ('recent') or the
  // distinct diaries that posted there lately ('trending', open groups
  // only); null for an unknown order. Nothing about the request is logged.
  indexGroupBrowse (order) {
    try {
      const base = this._browseFilters()
      let filters = base
      let unsettled = false
      if (order === 'trending') {
        filters = {
          ...base,
          // A root not read up to what the seeder downloads of it may hold a
          // group-meta that closed the join: until then the folded join may
          // still read as open, so the group is left out and the answer is
          // not complete, as in indexPublicGroups.
          visible: (group, creator) => {
            if (!base.visible(group, creator)) return false
            if (this._rootScanBehind(group) || this._rootGap(group)) {
              unsettled = true
              return false
            }
            return true
          },
          lastActivity: (writer) => this._groupActivity.lastAt(writer),
          // The same writer check as `members`, so active never exceeds the
          // member count. A departed creator kept for the count
          // (_keptRootRow) is not active, nor is a verified Pagina: one
          // owner holds several.
          activeMember: (diary, key) => this._indexVisible(diary) && this._groupCoreVisible(key) && this._names.hint(diary).page !== true
        }
      }
      const page = this._groupIndex.browse(order, Date.now(), filters)
      if (page === null) return null
      const complete = !unsettled && !this._discoveryUnsettled() && (order !== 'trending' || !this._activityBehind())
      return { groups: page.groups, more: page.more, indexing: !this._passesStarted, complete }
    } catch {
      return null
    }
  }

  // GET /index/public-groups/<D>[/<after>]: the open public groups diary D
  // takes part in (its community's Geral left out), for a profile box; null
  // where /index/groups/<D> answers null, so the route's 404 is the same.
  indexPublicGroups (diaryHex, after = null) {
    try {
      const base = this.indexGroups(diaryHex)
      if (base === null) return null
      if (after !== null && (typeof after !== 'string' || !HEX64.test(after))) return null
      const indexing = base.indexing
      const complete = base.complete && !this._ownerIndexPending(diaryHex) && !this._discoveryUnsettled()
      if (this._index.groupsShown(diaryHex) === false) {
        return { groups: [], next: null, hidden: true, indexing, complete }
      }
      // A root not read in order up to what the seeder downloads of it (a
      // scan behind, or a hole below a later block) may hold a group-meta
      // that closed the join: the group is left out and the answer is not
      // complete. publicGroupsOf asks only for a group the list would
      // otherwise show, so a Geral, an approval, a private or an unlisted
      // root never counts.
      let unsettled = false
      const joined = (group, writer) => {
        if (!this._groupCoreVisible(writer)) return false
        if (this._rootScanBehind(group) || this._rootGap(group)) {
          unsettled = true
          return false
        }
        return true
      }
      const page = this._groupIndex.publicGroupsOf(diaryHex, { ...this._browseFilters(), joined, after })
      if (page === null) return null
      return { groups: page.groups, next: page.next, hidden: false, indexing, complete: complete && !unsettled }
    } catch {
      return null
    }
  }

  // The filters of the /index/discover lists. A row names its creator, and
  // anyone may name any diary in a header, so a root lists only when the
  // diary its header names bound it (_rootBound, or kept for a creator gone
  // here, _keptRootRow): a community through _communityVisible, a
  // standalone group by the same rule. The root and its creator unblocked,
  // members counted as in _browseFilters. Whether a group is standalone is
  // its own header's word (group-index), never a catalogue's. The group
  // index passes the header's own diary as creator, so only a missing
  // header needs a check here.
  _discoverFilters () {
    const base = this._browseFilters()
    return {
      visible: (key, creator) => {
        if (!base.visible(key, creator)) return false
        const header = this._groupIndex.header(key)
        if (header === null) return false
        if (header.kind === 'community') return this._communityVisible(key)
        return this._rootBound(key, creator) || this._keptRootRow(creator, key)
      },
      members: base.members
    }
  }

  // GET /index/discover/groups/<order>: public standalone groups (header
  // community and member null) by member count ('members'), creation date
  // ('recent') or the distinct diaries that posted there lately
  // ('trending', open groups only), with the rules of indexGroupBrowse; a
  // community's groups never appear. null for an unknown order. Nothing
  // about the request is logged.
  indexDiscoverGroups (order) {
    try {
      const base = this._discoverFilters()
      let filters = base
      let unsettled = false
      if (order === 'trending') {
        filters = {
          ...base,
          // As in indexGroupBrowse: a root not read in order may hold a
          // group-meta that closed the join.
          visible: (group, creator) => {
            if (!base.visible(group, creator)) return false
            if (this._rootScanBehind(group) || this._rootGap(group)) {
              unsettled = true
              return false
            }
            return true
          },
          lastActivity: (writer) => this._groupActivity.lastAt(writer),
          activeMember: (diary, key) => this._indexVisible(diary) && this._groupCoreVisible(key) && this._names.hint(diary).page !== true
        }
      }
      const page = this._groupIndex.browseStandalone(order, Date.now(), filters)
      if (page === null) return null
      const complete = !unsettled && !this._discoveryUnsettled() && (order !== 'trending' || !this._activityBehind())
      return { groups: page.groups, more: page.more, indexing: !this._passesStarted, complete }
    } catch {
      return null
    }
  }

  // GET /index/discover/communities/<order>: public communities by member
  // count ('members') or creation date ('recent'); null for any other
  // order. Nothing about the request is logged.
  indexDiscoverCommunities (order) {
    try {
      const page = this._groupIndex.browseCommunities(order, Date.now(), this._discoverFilters())
      if (page === null) return null
      return { communities: page.communities, more: page.more, indexing: !this._passesStarted, complete: !this._discoveryUnsettled() }
    } catch {
      return null
    }
  }

  // GET /index/discover/search/<segment>: the standalone groups and the
  // communities whose shown name matches, two capped lists; null for a
  // malformed segment. Nothing about the query is logged.
  indexDiscoverSearch (segment) {
    try {
      const page = this._groupIndex.discoverSearch(segment, this._discoverFilters())
      if (page === null) return null
      return {
        groups: page.groups,
        communities: page.communities,
        moreGroups: page.moreGroups,
        moreCommunities: page.moreCommunities,
        indexing: !this._passesStarted,
        complete: !this._discoveryUnsettled()
      }
    } catch {
      return null
    }
  }

  // GET /index/discover/of/<D>[/<after>]: the open standalone groups diary
  // D takes part in, for a profile box, with the opt-out, cursor and
  // completeness of indexPublicGroups; null where it answers null.
  indexDiscoverGroupsOf (diaryHex, after = null) {
    try {
      const base = this.indexGroups(diaryHex)
      if (base === null) return null
      if (after !== null && (typeof after !== 'string' || !HEX64.test(after))) return null
      const indexing = base.indexing
      // groupsShown reads true until the index folds D's groups-show, so an
      // opted-out diary's groups would list while its index is pending: answer
      // empty then, as every other owner route does.
      if (this._ownerIndexPending(diaryHex)) return { groups: [], next: null, hidden: false, indexing, complete: false }
      const complete = base.complete && !this._discoveryUnsettled()
      if (this._index.groupsShown(diaryHex) === false) {
        return { groups: [], next: null, hidden: true, indexing, complete }
      }
      let unsettled = false
      const joined = (group, writer) => {
        if (!this._groupCoreVisible(writer)) return false
        if (this._rootScanBehind(group) || this._rootGap(group)) {
          unsettled = true
          return false
        }
        return true
      }
      const page = this._groupIndex.standaloneGroupsOf(diaryHex, { ...this._discoverFilters(), joined, after })
      if (page === null) return null
      return { groups: page.groups, next: page.next, hidden: false, indexing, complete: complete && !unsettled }
    } catch {
      return null
    }
  }

  _fatal (key) {
    this.fatal = true
    this.log({ event: 'fatal', key, reason: 'purge-failed' })
    this.close().catch(noop)
  }

  // Whether the main store's storage holds a core for key (never opens one).
  _stored (key) {
    return storedCore(this.store, key)
  }

  // A peer's replication request opens a stored core (corestore
  // _attachMaybe, private API of the exactly pinned corestore; a test fails
  // if it disappears). That open waits for a purge's close but not for its
  // storage delete, and a delete committing mid-open throws inside the
  // protocol stream, outside any handler: the process would exit. So a
  // request for a key under purge is not attached (the peer asking after
  // the delete finds no core, as before), and a purge first lets the opens
  // already in flight for its key settle.
  _guardReplication () {
    const store = this.store
    const attach = store._attachMaybe
    if (typeof attach !== 'function') throw new Error('corestore sem _attachMaybe: proteção da limpeza indisponível')
    store._attachMaybe = (muxer, dk) => {
      const id = b4a.toString(dk, 'hex')
      if (this._purgingKeys.has(id)) return Promise.resolve()
      const p = attach.call(store, muxer, dk)
      let inflight = this._attaching.get(id)
      if (!inflight) this._attaching.set(id, inflight = new Set())
      inflight.add(p)
      const settled = () => {
        inflight.delete(p)
        if (inflight.size === 0 && this._attaching.get(id) === inflight) this._attaching.delete(id)
      }
      p.then(settled, settled)
      return p
    }
  }

  // A blocked diary's momento blobs go before its log, which is what names
  // them: on a failure the diary stays listed and the next start scans it
  // again (the caller's purge failure path). A blob that a recent momento of
  // another listed, unblocked diary also names stays: any record can name
  // any blob id, so a blocked diary naming someone else's media must not
  // remove it early (it expires by itself).
  async _purgeMomentBlobs (key) {
    if (!this._blob) return
    const core = await openReplica(this.store, key)
    let ids
    try {
      ids = await momentBlobIds(core)
    } finally {
      await core.close().catch(noop)
    }
    if (ids.size === 0) return
    for (const id of await this._sharedMomentIds(key, ids)) ids.delete(id)
    if (ids.size > 0) this._blob.purge(ids)
  }

  // The ids among `ids` that a momento of the last day in another listed
  // diary, not blocked and not being dropped, also names. A diary that
  // cannot be read keeps every id: the blobs expire by themselves.
  async _sharedMomentIds (key, ids) {
    const shared = new Set()
    const since = Date.now() - MOMENT_TTL_MS - MOMENT_SKEW_MS
    for (const other of [...this._admitted.keys()]) {
      if (shared.size === ids.size) break
      if (other === key || this._isBlocked(other) || this._dropping.has(other)) continue
      if (this._purgingKeys.has(b4a.toString(crypto.discoveryKey(b4a.from(other, 'hex')), 'hex'))) continue
      let core = null
      try {
        core = await openReplica(this.store, other)
        const wanted = new Set([...ids].filter((id) => !shared.has(id)))
        for (const id of await recentMomentIds(core, wanted, since, Date.now() + MOMENT_SKEW_MS)) shared.add(id)
      } catch {
        return ids
      } finally {
        if (core !== null) await core.close().catch(noop)
      }
    }
    return shared
  }

  // `stub`: the purge of a held stub core, whose rows the caller settles;
  // any other purge un-lists the rows that relied on the purged role.
  async _purge (key, stub = false) {
    const id = b4a.toString(crypto.discoveryKey(b4a.from(key, 'hex')), 'hex')
    this._purgingKeys.set(id, (this._purgingKeys.get(id) || 0) + 1)
    try {
      const inflight = this._attaching.get(id)
      if (inflight) await Promise.allSettled([...inflight])
      if (!this.purgeHook) await purgeReplica(this.store, key)
      else {
        const core = this.store.get({ key: b4a.from(key, 'hex') })
        await core.ready()
        try {
          await this.purgeHook(core)
        } catch (err) {
          await core.close().catch(noop)
          throw err
        }
      }
      if (!stub) this._stubRolePurged(key)
    } finally {
      const n = this._purgingKeys.get(id) - 1
      if (n === 0) this._purgingKeys.delete(id)
      else this._purgingKeys.set(id, n)
    }
  }

  // ONE serialized writer: admitted.json = admitted ∪ dropping, media =
  // media ∪ mediaDropping and groups = groups ∪ groupsDropping (same file,
  // same write). Calls made while a write waits in the queue share it: it
  // reads the state only when it starts, and a full goneRoots makes each
  // write a synchronous rewrite of several MiB.
  _persist () {
    if (this._persistQueued !== null) return this._persistQueued
    const write = () => {
      this._persistQueued = null
      const admitted = {}
      for (const [key, cert] of this._admitted) admitted[key] = cert
      for (const [key, cert] of this._dropping) admitted[key] = cert
      const media = {}
      for (const [key, binding] of this._media) media[key] = binding
      for (const [key, binding] of this._mediaDropping) media[key] = binding
      const groups = {}
      for (const [key, binding] of this._groups) groups[key] = binding
      for (const [key, binding] of this._groupsDropping) groups[key] = binding
      writeJsonAtomic(path.join(this.dataDir, ADMITTED_FILE), admittedFile(admitted, media, groups, { revokedCreators: this._revokedCreators, goneRoots: this._goneRoots, groupHeaders: this._groupHeaders, headerStubs: [...this._headerStubs.values()], denialsLost: this._denialsLost }))
    }
    const next = this._writeQueue.then(write, write)
    this._writeQueue = next.catch(noop)
    this._persistQueued = next
    return next
  }

  // blocklist.json goes through the same serialized writer as
  // admitted.json. The snapshot itself is never added to admitted.json.
  // createBlocklistState.offer re-checks the order inside its own queue and
  // swaps only after this resolves (C5); the write queue alone would not.
  _saveBlocklist (snapshot) {
    const write = () => writeBlocklist(this.dataDir, snapshot)
    const next = this._writeQueue.then(write, write)
    this._writeQueue = next.catch(noop)
    return next
  }

  // hidden-posts.json, through the same writer (#225).
  _saveHiddenList (list) {
    const write = () => writeHiddenList(this.dataDir, list)
    const next = this._writeQueue.then(write, write)
    this._writeQueue = next.catch(noop)
    return next
  }

  _offerBlocklist (snapshot, from) {
    return this._blocklist.offer(snapshot).then((result) => {
      if (result.adopted) this._onBlocklistAdopted(result, from)
      return result
    })
  }

  _offerHiddenList (list, from) {
    return this._blocklist.offerHidden(list).then((result) => {
      if (result.adopted) this._onHiddenListAdopted(result, from)
      return result
    })
  }

  // revoked-seeders.json, through the same writer (#68).
  _saveRevokedSeeders (list) {
    const write = () => writeRevokedSeeders(this.dataDir, list)
    const next = this._writeQueue.then(write, write)
    this._writeQueue = next.catch(noop)
    return next
  }

  _offerRevokedSeeders (list, from) {
    return this._revokedSeeders.offer(list).then((result) => {
      if (result.adopted) this._onRevokedSeedersAdopted(result, from)
      return result
    })
  }

  // A newer seeder revocation list was adopted and saved: every other
  // connection hears of it on channel 3, then the seeder peers are checked
  // again. The sweep waits a turn of the event loop so the have that
  // blocklist-net writes once offer() resolves reaches the sender first.
  _onRevokedSeedersAdopted (result, from) {
    if (this._closing) return
    this.log({ event: 'revoked-seeders', seq: this._revokedSeeders.current().seq })
    for (const handle of this._revokedSeedersHandles) {
      if (handle !== from) handle.announce()
    }
    const removed = result.removed
    // A throw in a setImmediate callback would end the process.
    setImmediate(() => {
      try {
        this._sweepSeederPeers(removed)
      } catch {}
    })
    if (result.added.has(b4a.toString(this._keyPair.publicKey, 'hex'))) this.log({ event: 'error', reason: 'seeder-revoked' })
  }

  // A newer hidden-posts list was adopted and saved (#225): the newly
  // listed posts of served diaries go (_hidePosts, one pass per author takes
  // every listed seq; the diary stays served), then every other connection
  // hears of it on channel 2. A post the list no longer names comes back on
  // the next serve (a restart): hiddenSeqs never shrinks within one.
  _onHiddenListAdopted (result, from) {
    if (this._closing) return
    const authors = new Set()
    for (const ref of result.hiddenAdded) {
      const p = parseHiddenRef(ref)
      if (p !== null) authors.add(p.author)
    }
    for (const author of authors) {
      const entry = this._served.get(author)
      if (entry !== undefined && !entry.dropped) this._hidePosts(author, entry).catch(noop)
    }
    this.log({ event: 'hidden-posts', seq: this._blocklist.currentHidden().seq })
    for (const handle of this._hiddenListHandles) {
      if (handle !== from) handle.announce()
    }
  }

  // A newer snapshot was adopted (and saved): tell every other connection
  // (C4 fan-out), then drop every served diary it now blocks through the
  // crash-safe _drop (purge before un-listing). Admissions in flight
  // re-check after each await (_admitReserved). A key the snapshot unblocks
  // is not re-admitted: the author's next announce runs the normal gate.
  _onBlocklistAdopted (result, from) {
    this._blocklistHeld = false
    if (this._closing) return
    this._relayKick()
    const snapshot = this._blocklist.current()
    // Before anything else: a gate verdict in flight (_gate) must not apply
    // a pass computed against the previous snapshot.
    if (result.added.size > 0 || result.revokedAdded.size > 0) this._moderationGen++
    this.log({ event: 'blocklist', seq: snapshot.seq })
    for (const handle of this._blocklistHandles) {
      if (handle !== from) handle.announce()
    }
    for (const key of [...this._served.keys()]) {
      if (this._isBlocked(key)) this._drop(key, 'blocked')
    }
    // The group map too: this loop alone walks only diaries. A root key in
    // the snapshot takes the root and every writer of its group.
    for (const [k, g] of [...this._groupServed]) {
      if (this._isBlocked(g.group)) this._dropGroup(k, 'group-blocked')
      else if (k !== g.group && this._isBlocked(g.diary)) this._dropGroup(k, 'blocked')
    }
    for (const [id, r] of [...this._headerStubs]) {
      if (this._isBlocked(r.group)) this._dropHeaderStub(id, 'group-blocked')
      else if (this._isBlocked(r.diary) || this._isBlocked(r.key)) this._dropHeaderStub(id, 'blocked')
    }
    for (const k of [...this._groupHeaders.keys()]) this._pruneGroupHeader(k)
    this._dropBlockedStamps()
    this._dropUnsupportedRoots()
    // Joins held while the list was lost may be admitted now, and so may
    // roots refused for naming a diary the new list no longer blocks.
    for (const [id, b] of [...this._groupBackoff]) if (b.reason === 'blocked') this._deleteGroupBackoff(id)
    this._retryGroups(null)
    if (result.revokedAdded.size === 0) return
    // Newly revoked issuers: re-run the local gate on every served replica
    // whose block 0 has been gated. An ungated one is either waiting for
    // block 0 (gated later with the then-current snapshot) or has a verdict
    // in flight, which _gate re-runs because the generation moved.
    for (const [key, entry] of this._served) {
      if (!entry.gated) continue
      // Any failing verdict drops (fail closed): a block 0 that cannot be
      // read now ('not-in-log') would otherwise stay served with gated set,
      // and later growth never re-checks it. An honest author is gated
      // afresh on its next announce.
      // Held out of search until every pending verdict cleared it (indexSearch).
      entry.searchHold = (entry.searchHold || 0) + 1
      const judged = {}
      localVerdict(entry.core, key, this.association, this._certOpts(), judged).then((reason) => {
        if (reason === null) {
          entry.searchHold--
          this._relayKick()
        }
        if (reason === null || entry.dropped || this._closing) return
        if (this._served.get(key) === entry) this._drop(key, reason, judged.cert)
      })
    }
  }

  // Bounded per-key announce queue (R4.7, review item 1): one admission
  // RUNS per key and at most ONE more is QUEUED; any further announce for
  // the key only registers its peer (and its own, already verified,
  // certificate) as a waiter of the queued admission (one slot per peer; the
  // queued announcer itself is answered by its own run). Every queued
  // announcer and waiter is also attached to the quarantine fetch in flight
  // for the key (M2), so any honest announcer can supply block 0. A waiter
  // gets the queued admission's outcome only when it is `shared` (admitted,
  // or a block-0 certificate rejection); after an outcome that depended on
  // another announcer's socket (timeout, not-in-log, admission-failed, none)
  // a still-connected waiter runs its own gate, and a queued announcer that
  // left hands its turn to a connected waiter. Outstanding announces
  // (running, queued or waiting) are also bounded per peer: a peer that
  // would hold more than maxAnnounces distinct keys outstanding is dropped
  // ('announce-limit').
  _enqueue (key, cert, peer) {
    let chain = this._chains.get(key)
    if (!chain) {
      chain = { running: null, queued: null, fetch: null }
      this._chains.set(key, chain)
    }
    if (chain.running === null) {
      if (!this._holdAnnounce(peer, key)) {
        if (this._chains.get(key) === chain) this._chains.delete(key)
        return Promise.resolve()
      }
      return this._runItem(chain, key, { cert, peer, waiters: new Map(), settle: noop })
    }
    if (chain.queued === null) {
      if (!this._holdAnnounce(peer, key)) return Promise.resolve()
      let settle
      const done = new Promise((resolve) => { settle = resolve })
      chain.queued = { cert, peer, waiters: new Map(), settle }
      this._attachToFetch(chain, peer)
      return done
    }
    if (chain.queued.peer === peer || chain.queued.waiters.has(peer)) return Promise.resolve()
    if (!this._holdAnnounce(peer, key)) return Promise.resolve()
    chain.queued.waiters.set(peer, cert)
    this._attachToFetch(chain, peer)
    return Promise.resolve()
  }

  _attachToFetch (chain, peer) {
    if (chain.fetch && this._peers.has(peer) && !peer.seederDropped) chain.fetch.addSocket(peer.socket)
  }

  // peer.announced: key -> number of queue slots (running, queued, waiter)
  // the peer holds for that key; its size is the peer's outstanding keys.
  _holdAnnounce (peer, key) {
    if (!peer.announced) peer.announced = new Map()
    const n = peer.announced.get(key) || 0
    if (n === 0 && peer.announced.size >= this.maxAnnounces) {
      this._dropPeer(peer, 'announce-limit')
      return false
    }
    peer.announced.set(key, n + 1)
    return true
  }

  _releaseAnnounce (peer, key) {
    if (!peer.announced) return
    const n = peer.announced.get(key) || 0
    if (n <= 1) peer.announced.delete(key)
    else peer.announced.set(key, n - 1)
  }

  _runItem (chain, key, item) {
    // A queued announcer that left hands its turn to a connected waiter.
    while (!this._peers.has(item.peer) && item.waiters.size > 0 && !this._closing) {
      this._releaseAnnounce(item.peer, key)
      const [w, wcert] = item.waiters.entries().next().value
      item.waiters.delete(w)
      item.peer = w
      item.cert = wcert
    }
    const onFetch = (fetch) => {
      chain.fetch = fetch
      if (!fetch) return
      for (const w of item.waiters.keys()) this._attachToFetch(chain, w)
      if (chain.queued) {
        this._attachToFetch(chain, chain.queued.peer)
        for (const w of chain.queued.waiters.keys()) this._attachToFetch(chain, w)
      }
    }
    const run = this._admitNow(key, item.cert, item.peer, onFetch).then((outcome) => outcome, () => undefined)
    chain.running = run
    const tail = run.then((outcome) => {
      chain.fetch = null
      this._releaseAnnounce(item.peer, key)
      const shared = !!(outcome && outcome.shared)
      const retry = []
      for (const [w, wcert] of item.waiters) {
        if (this._closing || !this._peers.has(w)) {
          this._releaseAnnounce(w, key)
        } else if (shared) {
          this._releaseAnnounce(w, key)
          if (outcome.type === 'admitted') w.send({ type: 'admitted', key, length: outcome.length })
          else w.send({ type: 'rejected', key, reason: outcome.reason })
        } else {
          retry.push([w, wcert])
        }
      }
      item.settle()
      let next = chain.queued
      chain.queued = null
      chain.running = null
      // Waiters that got no shared outcome keep their slot and gate again:
      // as waiters of the queued admission, or one of them runs next.
      for (const [w, wcert] of retry) {
        if (next === null) next = { cert: wcert, peer: w, waiters: new Map(), settle: noop }
        else if (next.peer === w || next.waiters.has(w)) this._releaseAnnounce(w, key)
        else next.waiters.set(w, wcert)
      }
      if (next) this._runItem(chain, key, next)
      else if (this._chains.get(key) === chain) this._chains.delete(key)
    })
    return tail
  }

  _onConnection (socket) {
    socket.on('error', noop)
    if (this._closing) {
      socket.destroy()
      return
    }
    // Swarm connection cap (S1), before the store replicates the socket,
    // shared by remote address (issue #32): a full table makes room for a
    // newcomer by displacing an unprotected connection of an address that
    // holds more slots (lib/peer-slots.js). External sockets (acceptStream)
    // have their own table (maxExternal), so they never reduce this limit.
    const slot = this._swarmSlots.admit(addressGroup(this._socketAddress(socket)))
    if (slot === null) {
      this.log({ event: 'peer-dropped', peerKey: remoteKeyHex(socket), reason: 'connection-limit' })
      socket.destroy()
      return
    }
    const data = { socket, onRefuse: null, entry: slot.entry, swarm: true }
    slot.entry.data = data
    socket.once('close', () => this._swarmSlots.remove(data.entry))
    this._displace(slot.victim)
    this._attachPeer(socket)
  }

  // A throwing or odd addressOf groups the socket as 'unknown'.
  _socketAddress (socket) {
    try {
      return this._addressOf(socket)
    } catch {
      return null
    }
  }

  // The victim of a slot admission, already out of its table: logged and
  // destroyed. An external stream whose acceptStream call had an onRefuse is
  // handed back to the caller instead, like a refusal, so the client is told
  // to back off (seed-ws closes the WebSocket with 1013): destroying it here
  // would destroy the raw stream too, and ws's createWebSocketStream
  // terminates the socket on destroy, before the close frame goes out.
  _displace (victim) {
    if (victim === null || victim.data === null) return
    const { socket, onRefuse } = victim.data
    victim.data.displaced = true
    // Its socket may stay open for the grace below; it no longer holds a
    // slot, so it must not hold a place in the local share either.
    this._localStreams.delete(victim.data)
    this.log({ event: 'peer-dropped', peerKey: remoteKeyHex(socket), reason: 'connection-displaced' })
    if (typeof onRefuse === 'function') {
      let handed = true
      try {
        onRefuse({ reason: 'connection-displaced' })
      } catch {
        handed = false // a throwing caller cannot be trusted to clean up
      }
      if (handed && !socket.destroyed) {
        const timer = setTimeout(() => socket.destroy(), DISPLACED_GRACE_MS)
        if (timer.unref) timer.unref()
        socket.once('close', () => clearTimeout(timer))
        return
      }
    }
    socket.destroy()
  }

  // Whether a slot entry may not be displaced: an external stream from this
  // host within its share (acceptStream's `local`; one outside it is not
  // protected, not even by a proof), a swarm connection of a seeder whose
  // certificate checked out at hello (one per seeder key), or a member that
  // proved it owns a diary this seeder serves, has gated and does not block
  // or hold. Evaluated when a full table looks for a victim, so a diary
  // dropped or blocked since the proof stops protecting at once.
  _slotProtected (entry) {
    const data = entry.data
    if (data && data.local === true) return this._localInShare(data)
    const socket = data && data.socket
    const peer = socket ? socket._varandaPeer : null
    if (!peer || !this._peers.has(peer)) return false
    if (peer.remoteRole === 'seeder') {
      if (data.swarm !== true || peer.slotSeederOk !== true) return false
      const holder = this._slotSeeders.get(peer.peerKey)
      if (holder === peer) return true
      if (holder && this._peers.has(holder)) return false
      this._slotSeeders.set(peer.peerKey, peer)
      return true
    }
    const key = peer.provenKey
    if (typeof key !== 'string') return false
    const served = this._served.get(key)
    return !!served && served.gated === true && !this._isBlocked(key) && !this._searchHeld(key)
  }

  // Whether a local external stream is among the oldest live ones within
  // the local share, a quarter of maxExternal (at least 1): links the
  // account service opens on request cannot fill the table, and a
  // long-lived link takes a place as soon as older ones close.
  _localInShare (data) {
    const quarter = Math.floor(this.maxExternal / 4)
    const share = Number.isSafeInteger(quarter) && quarter >= 1 ? quarter : 1
    let rank = 0
    for (const d of this._localStreams) {
      if (rank++ >= share) return false
      if (d === data) return true
    }
    return false
  }

  // Admits a member over a raw duplex that is not the swarm (phase 0 spike:
  // a WebSocket). The stream is wrapped as a Noise responder keyed with
  // seeder-key.json, so the member's seeder verification (seederCertForKey
  // on the remote public key) is unchanged; after the handshake the socket
  // follows exactly the same path as a swarm connection (_attachPeer).
  // Returns the NoiseSecretStream, or null when the stream was refused.
  // onRefuse (optional, synchronous): on a capacity refusal the seeder calls
  // onRefuse({ reason: 'connection-limit' }) and does NOT destroy rawStream:
  // ownership moves to the caller, so it can tell the client why (seed-ws
  // closes the WebSocket with 1013) before tearing the transport down.
  // Destroying here would be too early: ws's createWebSocketStream
  // terminates the socket in _destroy, so a close frame queued just before
  // never reaches the client. Without onRefuse the stream is destroyed as
  // before; not-accepting/closing refusals always destroy it.
  // address (optional): the client's address as the caller saw it (seed-ws:
  // the X-Forwarded-For Caddy sets), used only to share the external slots
  // by address; missing or malformed groups as 'unknown'. When the stream is
  // later displaced by a client of an address that holds fewer slots, the
  // seeder calls onRefuse({ reason: 'connection-displaced' }) under the same
  // handoff (and destroys the stream itself DISPLACED_GRACE_MS later anyway);
  // without onRefuse it is destroyed.
  // local (optional): true when the caller knows the client runs on this
  // host (seed-ws: a loopback connection that did not come through the
  // proxy, such as the account service's links); its slot is never
  // displaced while it is among the oldest local streams that hold a slot,
  // within a quarter of maxExternal (at least 1); any other local stream is
  // an unprotected entry of its address, even when its peer sends a valid
  // `prove`.
  acceptStream (rawStream, { handshakeTimeoutMs = 10000, onRefuse = null, address = null, local = false } = {}) {
    rawStream.on('error', noop)
    if (!this._accepting || this._closing) {
      rawStream.destroy()
      return null
    }
    // External cap (maxExternal) BEFORE the handshake: in-flight handshakes
    // count. Swarm sockets have their own table and never count here; the
    // admission is synchronous, so the check and the insertion are atomic.
    const slot = this._externalSlots.admit(addressGroup(address))
    if (slot === null) {
      this.log({ event: 'peer-dropped', peerKey: null, reason: 'connection-limit' })
      // The refused stream is never added to _external, so it takes no slot
      // whichever side ends up destroying it.
      if (typeof onRefuse === 'function') {
        try {
          onRefuse({ reason: 'connection-limit' })
        } catch {
          rawStream.destroy() // a throwing caller cannot be trusted to clean up
        }
      } else {
        rawStream.destroy()
      }
      return null
    }
    const NoiseSecretStream = require('@hyperswarm/secret-stream')
    // The frame guard bounds what an unauthenticated client can make the
    // secret stream allocate (see FrameGuard); swarm sockets keep
    // secret-stream's own behaviour.
    const guard = new FrameGuard(rawStream, {
      onLimit: (reason) => {
        const key = socket.connected && socket.remotePublicKey ? b4a.toString(socket.remotePublicKey, 'hex') : null
        this.log({ event: 'peer-dropped', peerKey: key, reason })
      },
      budget: this._frameBudget,
      clock: FRAME_CLOCK,
      deadlineBaseMs: this.frameDeadlineBaseMs,
      deadlineCapMs: this.frameDeadlineCapMs,
      smallBytes: this.frameSmallBytes
    })
    guard.on('error', noop)
    const socket = new NoiseSecretStream(false, guard, { keyPair: this._keyPair })
    socket.on('error', noop)
    this._external.add(socket)
    const data = { socket, onRefuse: typeof onRefuse === 'function' ? onRefuse : null, entry: slot.entry, local: local === true }
    slot.entry.data = data
    if (data.local) this._localStreams.add(data)
    this._displace(slot.victim)
    // Absolute handshake deadline (never refreshed by incoming bytes).
    let timer = setTimeout(() => {
      timer = null
      socket.destroy()
    }, handshakeTimeoutMs)
    if (timer.unref) timer.unref()
    const clear = () => {
      if (timer === null) return
      clearTimeout(timer)
      timer = null
    }
    const onRawClose = () => { if (!socket.connected) socket.destroy() }
    rawStream.on('close', onRawClose)
    socket.on('close', () => {
      clear()
      this._external.delete(socket)
      this._externalSlots.remove(data.entry)
      this._localStreams.delete(data)
    })
    // The peer key is snapshotted when the admission channel is attached, so
    // _attachPeer never runs before the handshake completes.
    socket.on('connect', () => {
      clear()
      if (socket.remotePublicKey === null || this._closing) {
        socket.destroy()
        return
      }
      // Displaced mid-handshake and handed to onRefuse: never served; the
      // caller (or DISPLACED_GRACE_MS) tears it down.
      if (data.displaced === true) return
      // secret-stream destroys the stream after this long without incoming
      // data (each received chunk refreshes the timer).
      socket.setTimeout(this.externalIdleMs)
      this._attachPeer(socket)
    })
    return socket
  }

  // Everything after the connection cap, shared by swarm and external
  // sockets: replicate the store, then the blocklist channel (right after
  // replicate, before the hello: protomux pairs an incoming open only once
  // this side has opened or registered the protocol, C2), then the
  // admission channel. A peer from before B2 rejects the blocklist open and
  // stays connected (blocklist-net.js header). The hidden-posts list (#225)
  // goes on channel 2 beside it, opened the same way: a peer from before it
  // keeps channel 1. The seeder revocation list (#68) goes on channel 3 the
  // same way.
  _attachPeer (socket) {
    const onDropped = (ev) => this.log(ev)
    this.store.replicate(socket)
    let handle = null
    let hiddenHandle = null
    let revokedHandle = null
    try {
      handle = attachBlocklist(socket, {
        current: () => this._blocklist.current(),
        offer: (snapshot) => this._offerBlocklist(snapshot, handle),
        compare: compareSnapshots,
        log: (ev) => this.log(ev)
      })
      hiddenHandle = attachBlocklist(socket, {
        protocol: PROTOCOL_HIDDEN,
        current: () => this._blocklist.currentHidden(),
        offer: (list) => this._offerHiddenList(list, hiddenHandle),
        compare: compareSnapshots,
        log: (ev) => this.log({ ...ev, list: 'hidden-posts' })
      })
      // Taken from any peer (the publisher connects as a member): only the
      // association's signature counts.
      revokedHandle = attachBlocklist(socket, {
        protocol: PROTOCOL_REVOKED_SEEDERS,
        current: () => this._revokedSeeders.current(),
        offer: (list) => this._offerRevokedSeeders(list, revokedHandle),
        compare: compareRevokedSeeders,
        log: (ev) => this.log({ ...ev, list: 'revoked-seeders' })
      })
    } catch {
      socket.destroy()
      return
    }
    this._blocklistHandles.add(handle)
    this._hiddenListHandles.add(hiddenHandle)
    this._revokedSeedersHandles.add(revokedHandle)
    // One close listener releases every channel handle of this connection:
    // one per channel would pass the emitter's default listener limit.
    const release = []
    socket.once('close', () => {
      for (const fn of release) fn()
    })
    release.push(() => this._blocklistHandles.delete(handle))
    release.push(() => this._hiddenListHandles.delete(hiddenHandle))
    release.push(() => this._revokedSeedersHandles.delete(revokedHandle))
    // Follow notices: only the followers of the diary key this connection
    // proved it owns, and never for a blocked diary. A target not (yet)
    // served or not gated (admission or quarantine window, a re-gate) and a
    // closing seeder still get what the index holds, marked incomplete: an
    // empty page marked final would make followers already committed
    // disappear. A peer that never opens the channel keeps replicating
    // (notices-net.js).
    let notices = null
    try {
      notices = attachNotices(socket, {
        role: 'seeder',
        page: ({ target, after, limit }) => {
          if (this._isBlocked(target)) return { items: [], next: null, incomplete: false }
          const result = this._notices.page({ target, isBlocked: (k) => this._isBlocked(k), after, limit })
          const e = this._served.get(target)
          if (this._closing || !e || !e.gated) result.incomplete = true
          return result
        },
        log: (ev) => this.log(ev)
      })
    } catch {
      socket.destroy()
      return
    }
    this._noticeHandles.add(notices)
    release.push(() => this._noticeHandles.delete(notices))
    // Post notices merged with follows, under the same rules as v1. A
    // revoked issuer's names stop matching at once, as in indexSearch.
    let noticesV2 = null
    try {
      noticesV2 = attachNoticesV2(socket, {
        role: 'seeder',
        page: ({ target, after, limit }) => {
          if (this._isBlocked(target)) return { items: [], next: null, incomplete: false }
          const isBlocked = (k) => this._isBlocked(k)
          const f = this._notices.rowsFor(target, isBlocked)
          const opts = this._certOpts()
          const revoked = opts && opts.revokedIssuers instanceof Set ? opts.revokedIssuers : new Set()
          const result = this._postNotices.pageV2({
            target,
            followRows: f.rows,
            followIncomplete: f.incomplete,
            isBlocked,
            issuerUsable: (i) => !revoked.has(i),
            after,
            limit,
            now: Date.now()
          })
          const e = this._served.get(target)
          if (this._closing || !e || !e.gated) result.incomplete = true
          return result
        },
        log: (ev) => this.log(ev)
      })
    } catch {
      socket.destroy()
      return
    }
    this._noticeHandles.add(noticesV2)
    release.push(() => this._noticeHandles.delete(noticesV2))
    // v2 plus likes and reposts of the target's posts. Engagers go through
    // the likers list's visibility (indexEngagers) before noticeRows' caps,
    // so a hidden or blocked engager never takes a newer row's place.
    let noticesV3 = null
    try {
      noticesV3 = attachNoticesV3(socket, {
        role: 'seeder',
        page: ({ target, after, limit }) => {
          if (this._isBlocked(target)) return { items: [], next: null, incomplete: false }
          const isBlocked = (k) => this._isBlocked(k)
          const f = this._notices.rowsFor(target, isBlocked)
          const opts = this._certOpts()
          const revoked = opts && opts.revokedIssuers instanceof Set ? opts.revokedIssuers : new Set()
          let held = false
          const visible = (hex) => {
            if (!this._indexVisible(hex) || isBlocked(hex)) return false
            if (this._searchHeld(hex)) {
              held = true
              return false
            }
            return true
          }
          const engagement = this._index.noticePage(target, Date.now(), visible)
          const result = this._postNotices.pageV3({
            target,
            followRows: f.rows,
            followIncomplete: f.incomplete,
            engagementRows: engagement.rows,
            // Not stats().saturated: it turns true at the cap before anything
            // is refused and stays on; a refused block pauses that diary's
            // cursor, which _indexFlags already reports (as indexEngagers).
            // noticePage's own flag: its per-request scan cap cut the rows.
            engagementIncomplete: held || engagement.incomplete || !this._indexFlags().complete,
            isBlocked,
            issuerUsable: (i) => !revoked.has(i),
            after,
            limit,
            now: Date.now()
          })
          const e = this._served.get(target)
          if (this._closing || !e || !e.gated) result.incomplete = true
          return result
        },
        log: (ev) => this.log(ev)
      })
    } catch {
      socket.destroy()
      return
    }
    this._noticeHandles.add(noticesV3)
    release.push(() => this._noticeHandles.delete(noticesV3))
    // Direct messages: the anonymous drop channel now, the stamp channel
    // once the peer opens it (the postage key is loaded then, never before).
    // A peer from before them never opens either and stays connected.
    if (this._dm !== null) {
      // Per socket: a member who read a drop id from the pool must not spend
      // the wake of a drop someone else put.
      const noticeWindow = createNoticeWindow({ now: () => clock.now() })
      let dm = null
      try {
        dm = attachDm(socket, {
          role: 'seeder',
          put: (bytes) => this._dmPut(bytes, undefined, noticeWindow),
          page: (q) => this._dm.page(q),
          log: (ev) => this.log(ev)
        })
        const mux = socket.noiseStream.userData
        mux.pair({ protocol: DM_STAMP_PROTOCOL }, () => this._attachDmStamp(socket, release))
      } catch {
        socket.destroy()
        return
      }
      this._dmHandles.add(dm)
      release.push(() => this._dmHandles.delete(dm))
      let visit = null
      try {
        visit = attachDm(socket, {
          role: 'seeder',
          protocol: VISIT_PROTOCOL,
          put: (bytes) => this._visitPut(bytes),
          page: (q) => this._visit.page(q),
          log: (ev) => this.log(ev)
        })
      } catch {
        socket.destroy()
        return
      }
      this._dmHandles.add(visit)
      release.push(() => this._dmHandles.delete(visit))
      // The bucketed lanes next to the v1 ones (an old member never opens
      // them): the bits come from the served count once per channel, and no
      // log line below ever carries a bucket, a tag or the bits.
      const bits = this._dmBucketBits()
      for (const lane of [
        { protocol: DM_PROTOCOL_V2, put: (b, t) => this._dmPut(b, t, noticeWindow), page: (q) => this._dm.page(q) },
        { protocol: VISIT_PROTOCOL_V2, put: (b, t) => this._visitPut(b, t), page: (q) => this._visit.page(q) }
      ]) {
        let h = null
        try {
          h = attachDm(socket, { role: 'seeder', protocol: lane.protocol, bits, put: lane.put, page: lane.page, log: (ev) => this.log(ev) })
        } catch {
          socket.destroy()
          return
        }
        this._dmHandles.add(h)
        release.push(() => this._dmHandles.delete(h))
      }
      let notice = null
      try {
        notice = attachDmNotice(socket, {
          role: 'seeder',
          window: noticeWindow,
          onWake: (box) => this._dmOpts.onNotice(box),
          log: (ev) => this.log(ev)
        })
      } catch {
        socket.destroy()
        return
      }
      this._dmHandles.add(notice)
      release.push(() => this._dmHandles.delete(notice))
      if (this._blob !== null) {
        let blob = null
        try {
          blob = attachBlob(socket, {
            role: 'seeder',
            put: (bytes) => this._blobPut(bytes),
            log: (ev) => this.log(ev)
          })
        } catch {
          socket.destroy()
          return
        }
        this._dmHandles.add(blob)
        release.push(() => this._dmHandles.delete(blob))
      }
    }
    // Groups channel: writer pages from the group index, before the hello
    // like the notices channel (groups-net.js).
    let groups = null
    // Assigned by the admission attach below; read at page time, once the
    // member's open has set its caps.
    let peer = null
    try {
      groups = attachGroups(socket, {
        role: 'seeder',
        page: (q) => this.groupWriters(q, peer),
        log: (ev) => this.log(ev)
      })
    } catch {
      socket.destroy()
      return
    }
    this._groupHandles.add(groups)
    release.push(() => this._groupHandles.delete(groups))
    // Discovery channel: inventory pages, before the hello like the groups
    // channel. Without the option nothing is attached, so a member's open
    // is rejected exactly as by a seeder from before discovery.
    if (this.discovery) {
      // discovery-net.js releases its handle on its own socket close
      // listener: room for exactly that one more (a bounded, known count).
      if (typeof socket.getMaxListeners === 'function' && socket.getMaxListeners() > 0) {
        socket.setMaxListeners(socket.getMaxListeners() + 1)
      }
      let discovery = null
      try {
        discovery = attachDiscovery(socket, {
          role: 'seeder',
          page: (q) => this.discoveryPage(q),
          log: (ev) => this.log(ev)
        })
      } catch {
        socket.destroy()
        return
      }
      this._discoveryHandles.add(discovery)
      release.push(() => this._discoveryHandles.delete(discovery))
    }
    const have = []
    for (const [key, entry] of this._served) {
      // Never more than a valid hello carries (defence in depth, M1).
      if (have.length >= MAX_INVENTORY) break
      have.push({ key, length: entry.gated ? entry.present : 0 })
    }
    try {
      peer = attachAdmission(socket, {
        role: 'seeder',
        cert: this._cert,
        have,
        // A member that asks for no inventory (CAP_NO_INVENTORY) gets a
        // lean hello and pages over discovery instead; any other member
        // gets the full inventory as before.
        // CAP_WRITER_CUTS: this seeder keeps the writers a diary cut.
        // CAP_PEER_PROOF: this seeder accepts `prove` (_onProve).
        caps: (this.discovery ? CAP_DISCOVERY : 0) | CAP_WRITER_CUTS | CAP_PEER_PROOF,
        lean: this.discovery,
        onmessage: (msg, p) => this._onMessage(msg, p),
        onclose: (p) => {
          this._peers.delete(p)
          this._releaseProof(p)
          if (this._slotSeeders.get(p.peerKey) === p) this._slotSeeders.delete(p.peerKey)
          if (p.announceRelay) p.announceRelay.stop()
        },
        oninventory: (p) => this._relayStart(p),
        log: (ev) => { if (ev && ev.event === 'peer-dropped') onDropped(ev) }
      })
    } catch {
      socket.destroy()
      return
    }
    this._peers.add(peer)
    // A new socket may be the one that can supply a wanted media core's
    // block 0: retry the pending bindings (bounded: one attempt per trigger).
    this._retryMedia(peer)
    this._retryGroups(peer)
    // hello resolves null when the peer leaves first: never block on it.
    Promise.resolve(peer.hello).then((hello) => {
      if (!hello || this._closing || !this._peers.has(peer)) return
      this.log({ event: 'peer', role: peer.remoteRole, peerKey: peer.peerKey })
      this._retryGroupTimeouts()
    }, noop)
  }

  // ---- Direct messages (header comment) -------------------------------

  _openDm () {
    this._dmStamps = readDmStamps(this.dataDir, (ev) => this.log(ev))
    if (this._dmOpts.blobPostage !== null) {
      this._blobStamps = readDmStamps(this.dataDir, (ev) => this.log(ev), BLOB_STAMPS_FILE, 'blob-stamps-unreadable')
      this._copyStamps = readDmStamps(this.dataDir, (ev) => this.log(ev), COPY_STAMPS_FILE, 'copy-stamps-unreadable', DM_WEEK)
    }
    this._dm = createDmPool({
      dir: this.dataDir,
      verifyStamp: (kid, token, sig) => this._verifyStamp(kid, token, sig),
      isKidAccepted: (kid) => this._dmKidAccepted(kid),
      spentElsewhere: (h) => this._visit !== null && this._visit.hasSpent(h),
      log: (ev) => this.log(ev)
    })
    // A visit ping wakes nobody: its lanes have no notice window.
    this._visit = createDmPool({
      dir: this.dataDir,
      name: VISIT_POOL_DIR,
      max: this._dmOpts.visitMax,
      retentionMs: VISIT_RETENTION_MS,
      tokenRetentionMs: VISIT_TOKEN_RETENTION_MS,
      verifyStamp: (kid, token, sig) => this._verifyStamp(kid, token, sig),
      isKidAccepted: (kid) => this._dmKidAccepted(kid),
      spentElsewhere: (h) => this._dm.hasSpent(h),
      log: (ev) => this.log(ev)
    })
    if (this._dmOpts.blobPostage !== null) {
      this._blob = createBlobPool({
        dir: this.dataDir,
        maxBytes: this._dmOpts.blobBytes,
        verifyStamp: (kid, token, sig) => this._verifyBlobStamp(kid, token, sig),
        isKidAccepted: (kid) => this._blobKidAccepted(kid),
        // Swept on the DM tick, after the keys its token retention reads.
        sweepMs: 0,
        log: (ev) => this.log(ev)
      })
    }
    this._dmTimer = setInterval(() => { this._dmTick().catch(noop) }, DM_SWEEP_MS)
    if (typeof this._dmTimer.unref === 'function') this._dmTimer.unref()
  }

  // Asks postage.get() every time: the key file rotates on its own clock.
  async _dmPostageKeys () {
    const got = await this._dmOpts.postage.get()
    if (got !== this._dmKeysFrom) {
      this._dmKeys = dmPostageKeys(got)
      this._dmKeysFrom = got
    }
    return this._dmKeys
  }

  // The blob keys, as _dmPostageKeys. A blob key that is also a DM key is
  // refused: it would let a blob request mint a DM stamp.
  async _blobPostageKeys () {
    const { blobPostage } = this._dmOpts
    if (blobPostage === null) throw new Error('blob-postage inválido')
    const got = await blobPostage.get()
    const keys = got === this._blobKeysFrom ? this._blobKeys : dmPostageKeys(got, 'blob-postage')
    if (sharesKid(keys, this._dmKeys)) throw new Error('blob-postage inválido')
    this._blobKeys = keys
    this._blobKeysFrom = got
    return this._blobKeys
  }

  // Current or previous kid only: older stamps are refused, and the pool
  // remembers spent tokens longer than this window (dm-pool.js). A kid that
  // is also a blob key never pays for a drop.
  _verifyStamp (kid, token, sig) {
    if (this._blobKeys.some((k) => k.pub.kid === kid)) return false
    for (const k of this._dmKeys) {
      if (k.pub.kid === kid) return dmPostage.verify(token, sig, k.pub, 'dm')
    }
    return false
  }

  // The blob side of _verifyStamp, for the blob pool: blob keys and the blob
  // domain only, so a DM stamp never pays for a chunk.
  _verifyBlobStamp (kid, token, sig) {
    if (this._dmKeys.some((k) => k.pub.kid === kid)) return false
    for (const k of this._blobKeys) {
      if (k.pub.kid === kid) return dmPostage.verify(token, sig, k.pub, 'blob')
    }
    return false
  }

  // As _dmKidAccepted, for the blob keys.
  _blobKidAccepted (kid) {
    if (!Array.isArray(this._blobKeys) || this._blobKeys.length === 0) return true
    return this._blobKeys.some((k) => k.pub.kid === kid)
  }

  // Whether a spent token's kid can still verify a stamp. Before the keys are
  // loaded nothing is known, so every hash is kept: forgetting one early would
  // let its stamp be spent twice.
  _dmKidAccepted (kid) {
    if (!Array.isArray(this._dmKeys) || this._dmKeys.length === 0) return true
    return this._dmKeys.some((k) => k.pub.kid === kid)
  }

  // A failure of our own (the key file, the disk) throws: dm-net then closes
  // the channel without an ack and the member's put stays uncertain. Only a
  // drop that is itself bad is answered 'invalido', which is final.
  // How many bits of bucket the v2 lanes advertise, from the served count at
  // attach time (a channel keeps the value it opened with).
  _dmBucketBits () {
    return bucketBits(this._served.size)
  }

  // info: { bucket, bits } from a v2 channel, absent on a v1 one. window:
  // the socket's notice window, which a NEW drop opens (a repeated put
  // stored nothing, so it opens no second wake).
  async _dmPut (bytes, info, window = null) {
    try {
      await this._dmPostageKeys()
    } catch (err) {
      this.log({ event: 'dm', reason: 'postage' })
      throw err
    }
    const result = this._dm.submit(bytes, info === undefined ? 0 : tagFor(info.bits, info.bucket))
    const reason = result === 'cheio' ? 'cheio' : result !== null && typeof result === 'object' ? 'guardada' : 'invalido'
    this.log({ event: 'dm', reason })
    if (window !== null && reason === 'guardada' && result.repeated !== true) {
      const drop = decodeDrop(bytes)
      if (drop !== null) window.add(drop.dropId)
    }
    return result
  }

  // As _dmPut, into the visit pool: same keys, its own log event.
  async _visitPut (bytes, info) {
    try {
      await this._dmPostageKeys()
    } catch (err) {
      this.log({ event: 'visit', reason: 'postage' })
      throw err
    }
    const result = this._visit.submit(bytes, info === undefined ? 0 : tagFor(info.bits, info.bucket))
    const reason = result === 'cheio' ? 'cheio' : result !== null && typeof result === 'object' ? 'guardada' : 'invalido'
    this.log({ event: 'visit', reason })
    return result
  }

  // As _dmPut. The DM keys load first: a blob key file holding a DM key is
  // refused against them, so the put throws and stays uncertain. Only the
  // outcome is logged, never the id, the index or the peer.
  async _blobPut (bytes) {
    try {
      await this._dmPostageKeys()
      await this._blobPostageKeys()
    } catch (err) {
      this.log({ event: 'blob', reason: 'postage' })
      throw err
    }
    const result = this._blob.submit(bytes)
    if (result === 'cheio' || result === null) this.log({ event: 'blob', reason: result === null ? 'invalido' : 'cheio' })
    else if (result.complete && result.repeated !== true) this.log({ event: 'blob', reason: 'completo' })
    return result
  }

  // The stored frame of chunk `index` of a complete blob, exactly as stored,
  // or null (no pool, an unknown or incomplete blob, an index out of range, a
  // broken blob, a closed pool). Backs the HTTP /blob route.
  blobChunk (idHex, index) {
    if (this._blob === null || this._closing) return null
    if (typeof idHex !== 'string' || !/^[0-9a-f]{64}$/.test(idHex) || !Number.isSafeInteger(index) || index < 0) return null
    try {
      return this._blob.read(idHex, index)
    } catch {
      return null
    }
  }

  // protomux awaits this pairing call: the stamp channel opens only after
  // the key is known, and a failure leaves the peer's open rejected.
  async _attachDmStamp (socket, release) {
    if (this._closing || socket.destroyed || socket._varandaDmStamp) return
    let key = null
    try {
      key = (await this._dmPostageKeys())[0]
    } catch {
      this.log({ event: 'dm-stamp', reason: 'postage' })
      return
    }
    if (this._closing || socket.destroyed || socket._varandaDmStamp) return
    // A broken blob key file leaves DM stamps working: the channel then has
    // no blob kind, and the tick reopens it once a blob key loads.
    let blobKey = null
    if (this._dmOpts.blobPostage !== null) {
      try {
        blobKey = (await this._blobPostageKeys())[0]
      } catch {
        this.log({ event: 'dm-stamp', reason: 'blob-postage' })
      }
      if (this._closing || socket.destroyed || socket._varandaDmStamp) return
    }
    // attachDmStamp keeps the key it was given for the channel's life, so a
    // channel whose key is no longer current signs nothing ('ruim', no
    // allowance spent) and is closed by the next key refresh (_dmTick); the
    // peer's next open on this socket gets the current key.
    let handle = null
    try {
      handle = attachDmStamp(socket, {
        role: 'seeder',
        postage: {
          publicKey: key.pub,
          sign: (blinded) => {
            const current = this._dmKeys[0]
            if (current === undefined || current.pub.kid !== key.pub.kid) return null
            return dmPostage.sign(blinded, key.n, key.d)
          }
        },
        budget: {
          check: (diary, day) => this._checkStamp(diary, day),
          take: (diary, day) => this._takeStamp(diary, day)
        },
        blobPostage: blobKey === null
          ? undefined
          : {
              publicKey: blobKey.pub,
              sign: (blinded) => {
                const current = this._blobKeys[0]
                if (current === undefined || current.pub.kid !== blobKey.pub.kid) return null
                if (sharesKid([blobKey], this._dmKeys)) return null
                return dmPostage.sign(blinded, blobKey.n, blobKey.d)
              }
            },
        blobBudget: blobKey === null
          ? undefined
          : {
              check: (diary, day) => this._checkStamp(diary, day, 'blob'),
              take: (diary, day) => this._takeStamp(diary, day, 'blob')
            },
        copyBudget: blobKey === null
          ? undefined
          : {
              check: (diary, week) => this._checkStamp(diary, week, 'copy'),
              take: (diary, week) => this._takeStamp(diary, week, 'copy')
            },
        log: (ev) => this.log(ev)
      })
    } catch {
      socket.destroy()
      return
    }
    this._dmHandles.add(handle)
    this._dmStampChannels.set(handle, { kid: key.pub.kid, blobKid: blobKey === null ? null : blobKey.pub.kid, socket, release })
    release.push(() => {
      this._dmHandles.delete(handle)
      this._dmStampChannels.delete(handle)
    })
  }

  // The 60 s tick: the current postage keys first (a rotation closes the
  // stamp channels of an older key), then the pool sweep, whose token
  // retention reads those keys. Keys are refreshed only once a DM peer has
  // loaded them: a seeder no member has used creates no key file. Blob keys
  // are retried on every tick once DM keys are in use, even when their first
  // load failed: a repaired blob key file then reaches the open stamp
  // channels below (a channel without a blob kid is stale once one loads).
  async _dmTick () {
    if (this._dmKeysFrom !== null) {
      try {
        await this._dmPostageKeys()
      } catch {
        this.log({ event: 'dm-stamp', reason: 'postage' })
      }
    }
    if (this._dmOpts.blobPostage !== null && (this._blobKeysFrom !== null || this._dmKeysFrom !== null)) {
      try {
        await this._blobPostageKeys()
      } catch {
        this.log({ event: 'dm-stamp', reason: 'blob-postage' })
      }
    }
    if (this._closing || this._dm === null) return
    const current = this._dmKeys.length > 0 ? this._dmKeys[0].pub.kid : null
    const currentBlob = this._blobKeys.length > 0 ? this._blobKeys[0].pub.kid : null
    for (const [handle, ch] of [...this._dmStampChannels]) {
      const dmFresh = current === null || ch.kid === current
      const blobFresh = currentBlob === null || ch.blobKid === currentBlob
      if (dmFresh && blobFresh) continue
      this._dmStampChannels.delete(handle)
      this._dmHandles.delete(handle)
      try { handle.close() } catch {}
      if (!ch.socket.destroyed) {
        ch.socket.noiseStream.userData.pair({ protocol: DM_STAMP_PROTOCOL }, () => this._attachDmStamp(ch.socket, ch.release))
      }
    }
    try {
      this._dm.sweep()
    } catch {
      this.log({ event: 'warning', reason: 'dm-sweep-failed' })
    }
    if (this._visit !== null) {
      try {
        this._visit.sweep()
      } catch {
        this.log({ event: 'warning', reason: 'visit-sweep-failed' })
      }
    }
    if (this._blob !== null) {
      try {
        this._blob.sweep()
      } catch {
        this.log({ event: 'warning', reason: 'blob-sweep-failed' })
      }
    }
  }

  // A write failure throws: the stamp is then not issued and not counted.
  // Stamps go only to a member diary this seeder admits or serves and that is
  // not blocked; anyone else gets 'teto' and adds no row. Each diary keeps a
  // count per Brasília day for its DM_STAMP_ROW_DAYS most recent days, so a
  // clock stepped forward and back finds the earlier day still charged. Days
  // older than DM_STAMP_KEEP_DAYS before the current one are dropped (the
  // file is no activity log); a clock jump past that window can restore an
  // allowance. Rows are capped: past the cap no new diary gets a row (nor a
  // stamp) until old rows are dropped. kind 'blob' runs the same rules on
  // its own counter, file and daily allowance: neither kind spends the
  // other's.
  _takeStamp (diary, day, kind = 'dm') {
    const { perPeriod, rows, file, keepFrom } = this._stampKind(kind, day)
    if (this._isBlocked(diary) || !(this._admitted.has(diary) || this._served.has(diary))) return false
    const known = rows.get(diary)
    const count = known !== undefined && isCount(known[day]) ? known[day] : 0
    if (count >= perPeriod || keepFrom === null) return false
    const next = new Map()
    for (const [k, row] of rows) {
      const kept = {}
      for (const d of Object.keys(row)) {
        if (d >= keepFrom) kept[d] = row[d]
      }
      if (Object.keys(kept).length > 0) next.set(k, kept)
    }
    if (!next.has(diary) && next.size >= this._dmStampRowsMax()) return false
    next.set(diary, trimStampRow({ ...(next.get(diary) || {}), [day]: count + 1 }))
    writeJsonAtomic(path.join(this.dataDir, file), { v: 2, days: Object.fromEntries(next) }, 0o600)
    if (kind === 'copy') this._copyStamps = next
    else if (kind === 'blob') this._blobStamps = next
    else this._dmStamps = next
    return true
  }

  // One stamp kind's counter table, file, allowance per period and the
  // oldest period kept when `period` is current (null: a malformed period).
  // 'copy' counts per ISO week (a history copy's weekly allowance), the
  // others per day.
  _stampKind (kind, period) {
    if (kind === 'copy') {
      return { perPeriod: this._dmOpts.copyStampsPerWeek, rows: this._copyStamps, file: COPY_STAMPS_FILE, keepFrom: DM_WEEK.test(period) ? weekBefore(period, COPY_STAMP_KEEP_WEEKS) : null }
    }
    const blob = kind === 'blob'
    return {
      perPeriod: blob ? this._dmOpts.blobStampsPerDay : this._dmOpts.stampsPerDay,
      rows: blob ? this._blobStamps : this._dmStamps,
      file: blob ? BLOB_STAMPS_FILE : DM_STAMPS_FILE,
      keepFrom: daysBefore(period, DM_STAMP_KEEP_DAYS)
    }
  }

  // Whether _takeStamp would allow a stamp now, by the same rules, without
  // writing anything: dm-stamp-net asks this before the costly blind
  // signature.
  _checkStamp (diary, day, kind = 'dm') {
    const { perPeriod, rows: table, keepFrom } = this._stampKind(kind, day)
    if (this._isBlocked(diary) || !(this._admitted.has(diary) || this._served.has(diary))) return false
    const known = table.get(diary)
    const count = known !== undefined && isCount(known[day]) ? known[day] : 0
    if (count >= perPeriod || keepFrom === null) return false
    let rows = 0
    let hasRow = false
    for (const [k, row] of table) {
      if (!Object.keys(row).some((d) => d >= keepFrom)) continue
      rows++
      if (k === diary) hasRow = true
    }
    return hasRow || rows < this._dmStampRowsMax()
  }

  // A blocked diary never gets another stamp (_takeStamp), so its rows only
  // name it and hold a slot under the row cap until their period ages out:
  // every row of a diary the current snapshot blocks goes, a file is
  // rewritten only when it held one, and a failed write keeps file and table
  // as they were until the next adoption or start.
  _dropBlockedStamps () {
    if (this._dmOpts === null || this._blocklist === null) return
    const kinds = [['dm', this._dmStamps, DM_STAMPS_FILE], ['blob', this._blobStamps, BLOB_STAMPS_FILE], ['copy', this._copyStamps, COPY_STAMPS_FILE]]
    for (const [kind, rows, file] of kinds) {
      const next = new Map()
      for (const [k, row] of rows) if (!this._isBlocked(k)) next.set(k, row)
      if (next.size === rows.size) continue
      try {
        writeJsonAtomic(path.join(this.dataDir, file), { v: 2, days: Object.fromEntries(next) }, 0o600)
      } catch {
        this.log({ event: 'warning', reason: kind + '-stamps-prune-failed' })
        continue
      }
      if (kind === 'copy') this._copyStamps = next
      else if (kind === 'blob') this._blobStamps = next
      else this._dmStamps = next
    }
  }

  // Room for every diary the seeder may serve, twice over (diaries dropped
  // within the kept days still hold their rows).
  _dmStampRowsMax () {
    return Math.min(DM_STAMP_ROWS_MAX, 2 * this.maxServed)
  }

  _onMessage (msg, peer) {
    if (this._closing) return
    if (msg.type === 'announce') this.admit(msg.key, msg.cert, peer).catch(noop)
    else if (msg.type === 'hello') this._onHelloSlot(peer)
    else if (msg.type === 'prove') this._onProve(msg, peer)
    else if (msg.type === 'rejected' && peer.announceRelay) {
      // Only a diary served here is retired: _drop sends 'rejected' to every
      // peer, and other keys must not use up the relay's cap.
      if (this._served.has(msg.key)) peer.announceRelay.skip(msg.key)
      peer.announceRelay.settle(msg.key)
    } else if (msg.type === 'admitted' && peer.announceRelay) peer.announceRelay.settle(msg.key)
  }

  // A seeder peer whose certificate is valid for its Noise key, not revoked
  // and not expired keeps its connection slot (_slotProtected) and gets the
  // announce relay; checked at its hello, then again by _sweepSeederPeers.
  _onHelloSlot (peer) {
    if (peer.remoteRole !== 'seeder') return
    peer.slotSeederOk = seederCertForKey(peer.remoteCert, peer.peerKey, this.association, this._seederCertOpts()).ok === true
  }

  _seederCertOpts () {
    return { now: this._certNow(), revokedSeeders: this._revokedSeeders === null ? null : this._revokedSeeders.revoked() }
  }

  // Withdraws the hello verdict of every seeder peer whose certificate no
  // longer passes (revoked by a newer list, or expired by the clock) and
  // ends its connection: that stops its announce relay and slot protection,
  // and a reconnect is judged by its own hello. Only ever withdraws, and
  // never looks at a peer that did not say it is a seeder. A seeder refused
  // at hello whose key `removed` (keys a newer list gives back) names, and
  // whose certificate now passes, is disconnected without a drop reason: a
  // connection allows one hello, so only its reconnect is judged again.
  _sweepSeederPeers (removed = null) {
    if (this._closing || this._revokedSeeders === null) return
    const opts = this._seederCertOpts()
    for (const peer of [...this._peers]) {
      if (peer.remoteRole !== 'seeder') continue
      if (peer.slotSeederOk === false) {
        if (removed !== null && removed.has(peer.peerKey) &&
          seederCertForKey(peer.remoteCert, peer.peerKey, this.association, opts).ok) this._endSocket(peer.socket)
        continue
      }
      if (peer.slotSeederOk !== true) continue
      const r = seederCertForKey(peer.remoteCert, peer.peerKey, this.association, opts)
      if (r.ok) continue
      peer.slotSeederOk = false
      if (this._slotSeeders.get(peer.peerKey) === peer) this._slotSeeders.delete(peer.peerKey)
      if (peer.announceRelay) peer.announceRelay.stop()
      const reason = r.reason === 'revoked-seeder' ? 'seeder-revoked' : r.reason === 'expired' ? 'seeder-cert-expired' : 'seeder-cert-invalid'
      // Ended before the embedder's log runs, which is caught per peer: a
      // throwing log must not keep this connection or a later lapsed one open.
      this._endSocket(peer.socket)
      try {
        this.log({ event: 'peer-dropped', peerKey: peer.peerKey, reason })
      } catch {}
    }
  }

  _endSocket (socket) {
    if (!socket || socket.destroyed || this._endingSockets.has(socket)) return
    this._endingSockets.add(socket)
    // No close listener (the connection already holds one per channel):
    // destroying a closed socket does nothing.
    const timer = setTimeout(() => socket.destroy(), SEEDER_DROP_GRACE_MS)
    if (timer.unref) timer.unref()
    try {
      socket.end()
    } catch {
      clearTimeout(timer)
      socket.destroy()
    }
  }

  _startCertTimer () {
    if (this._certTimer !== null) return
    this._certTimer = setInterval(() => {
      try {
        this._certTick()
      } catch {}
    }, this._certRecheckMs)
    if (typeof this._certTimer.unref === 'function') this._certTimer.unref()
  }

  // One pass of the certificate tick: a renewed seeder-cert.json is picked
  // up without a restart, the own certificate's lapse is logged (the seeder
  // keeps serving either way: stats() and /health do not change), and seeder
  // peers are checked again against the clock.
  _certTick () {
    if (this._closing || this._cert === null) return
    const now = this._certNow()
    this._reloadCert(now)
    this._checkOwnCert(now)
    this._sweepSeederPeers()
  }

  // `seed cert add` replaces seeder-cert.json atomically without the data-dir
  // lock. Only new connections carry the new certificate (the hello reads
  // this._cert at attach); open ones keep the hello they had, unless the
  // replaced certificate no longer passed: a peer that connected meanwhile
  // refused that hello and keeps the connection unverified, so every open
  // connection is ended (the same have-preserving way as the sweep) and its
  // redial gets the renewed certificate.
  _reloadCert (now) {
    let file
    try {
      file = readJson(path.join(this.dataDir, CERT_FILE), null)
    } catch {
      return
    }
    if (file === null) return
    const signature = typeof file === 'object' && typeof file.signature === 'string' ? file.signature : ''
    if (signature === this._cert.signature || signature === this._certRejected) return
    const ownKey = b4a.toString(this._keyPair.publicKey, 'hex')
    const r = seederCertForKey(file, ownKey, this.association, { now })
    if (!r.ok) {
      // 'expired' depends on the clock: the same file may pass once the
      // clock steps back, so it is judged again on every tick, warned once.
      if (r.reason !== 'expired') this._certRejected = signature
      if (signature !== this._certWarned) {
        this._certWarned = signature
        this.log({ event: 'warning', reason: 'seeder-cert-rejected', detail: r.reason })
      }
      return
    }
    const lapsed = !seederCertForKey(this._cert, ownKey, this.association, { now }).ok
    this._cert = file
    this._certRejected = null
    this._certWarned = null
    this._certExpiredLogAt = null
    this._certExpiringLogAt = null
    this.log({ event: 'seeder-cert', action: 'reloaded', expires: file.v === 2 ? file.expires : null })
    if (lapsed) for (const peer of [...this._peers]) this._endSocket(peer.socket)
  }

  _checkOwnCert (now) {
    const expires = seederCertExpiry(this._cert)
    if (expires === null) return
    const r = seederCertForKey(this._cert, b4a.toString(this._keyPair.publicKey, 'hex'), this.association, { now })
    if (r.reason === 'expired') {
      if (due(this._certExpiredLogAt, now, CERT_EXPIRED_LOG_MS)) {
        this._certExpiredLogAt = now
        this.log({ event: 'error', reason: 'seeder-cert-expired', expires: this._cert.expires })
      }
    } else if (r.ok && expires - now <= CERT_EXPIRING_WARN_MS && due(this._certExpiringLogAt, now, CERT_EXPIRING_LOG_MS)) {
      this._certExpiringLogAt = now
      this.log({ event: 'warning', reason: 'seeder-cert-expiring', expires: this._cert.expires })
    }
  }

  // Announces this seeder's diaries to another seeder (issue #67), once that
  // peer's inventory is in: its hello was dispatched first (_onHelloSlot set
  // slotSeederOk), and its inventory tells which keys it already holds. Only
  // a seeder whose certificate is bound to its Noise key and our association
  // gets the relay. Nothing here loosens the receiver: it admits each
  // announce through its own lists, quotas and storage budget.
  _relayStart (peer) {
    if (!this.announceRelay || this._closing || !this._peers.has(peer)) return
    if (peer.remoteRole !== 'seeder' || peer.slotSeederOk !== true || peer.announceRelay) return
    peer.announceRelay = createAnnounceRelay({
      send: (msg) => peer.send(msg),
      next: (has) => this._relayNext(peer, has),
      queued: () => peer.queued(),
      burst: this.relayBurst,
      rate: this.relayRate,
      max: this.maxServed
    })
    peer.announceRelay.kick()
  }

  // The next diary to announce to `peer`, picked at send time so every list
  // is looked at again right before the announce. The certificate is the one
  // in the diary's own block 0 that the gate passed, checked again here
  // against the current revoked issuers.
  _relayNext (peer, has) {
    if (this._closing || this._blocklistHeld) return null
    for (const [key, entry] of this._served) {
      if (!entry.gated || entry.dropped || this._dropping.has(key) || !(entry.present >= 1)) continue
      if (!this._admitted.has(key) || this._isBlocked(key) || this._searchHeld(key)) continue
      if (has(key) || peer.remoteHave.get(key) >= 1) continue
      const cert = entry.cert0
      if (!cert || !certForKey(cert, key, this.association, this._certOpts()).ok) {
        peer.announceRelay.skip(key)
        continue
      }
      return { key, cert }
    }
    return null
  }

  // One pass per tick at most, however many diaries became servable in it.
  _relayKick () {
    if (!this.announceRelay || this._relayKickQueued || this._closing) return
    this._relayKickQueued = true
    Promise.resolve().then(() => {
      this._relayKickQueued = false
      if (this._closing) return
      for (const peer of this._peers) if (peer.announceRelay) peer.announceRelay.kick()
    })
  }

  // `prove` (lib/peer-proof.js): a member signs, with its diary key, a
  // payload bound to its own Noise key, so this connection keeps its slot
  // while the diary is served here. Only after a member's hello, at most one
  // per connection; anything else, or a proof that does not verify, is a bad
  // message. A diary already proven on MAX_PROOFS_PER_DIARY live connections
  // does not protect one more, so one diary key cannot shield many
  // connections: the proof waits for a place (_releaseProof). Nothing about
  // the proof is logged.
  _onProve (msg, peer) {
    if (peer.remoteRole !== 'member' || peer.proveSeen === true) {
      peer.badMessage()
      return
    }
    peer.proveSeen = true
    const ok = verifyPeerProof({ noiseHex: peer.peerKey, key: msg.key, signer: msg.signer, sig: msg.sig }, { manifestKey: diaryManifestKey })
    if (!ok) {
      peer.badMessage()
      return
    }
    if (!this._peers.has(peer)) return
    const n = this._proofCounts.get(msg.key) || 0
    if (n >= MAX_PROOFS_PER_DIARY) {
      let waiting = this._proofWaiting.get(msg.key)
      if (!waiting) this._proofWaiting.set(msg.key, (waiting = new Set()))
      waiting.add(peer)
      peer.waitingProof = msg.key
      return
    }
    this._proofCounts.set(msg.key, n + 1)
    peer.provenKey = msg.key
  }

  // Idempotent: a closed connection's proof stops counting for its diary,
  // or passes to the oldest live connection waiting with a proof for it.
  _releaseProof (peer) {
    const waitingKey = peer.waitingProof
    if (typeof waitingKey === 'string') {
      peer.waitingProof = null
      const waiting = this._proofWaiting.get(waitingKey)
      if (waiting) {
        waiting.delete(peer)
        if (waiting.size === 0) this._proofWaiting.delete(waitingKey)
      }
    }
    const key = peer.provenKey
    if (typeof key !== 'string') return
    peer.provenKey = null
    const waiting = this._proofWaiting.get(key)
    if (waiting) {
      let next = null
      for (const w of waiting) {
        waiting.delete(w)
        w.waitingProof = null
        if (this._peers.has(w)) {
          next = w
          break
        }
      }
      if (waiting.size === 0) this._proofWaiting.delete(key)
      if (next !== null) {
        next.provenKey = key
        return
      }
    }
    const n = (this._proofCounts.get(key) || 0) - 1
    if (n > 0) this._proofCounts.set(key, n)
    else this._proofCounts.delete(key)
  }

  // Whether a newly revoked issuer's re-gate of `hex` is still pending
  // (_onBlocklistAdopted): until block 0's verdict clears it, or the diary is
  // dropped, it must not take a search result slot. The verdict is the one
  // the gate uses (block 0's certificate), never the announcement's.
  _searchHeld (hex) {
    const entry = this._served.get(hex)
    return !!entry && entry.searchHold > 0
  }

  // Whether the engagement index may not have folded the diary's newest
  // `search-show` yet (issue #166): its first pass not over, its cursor paused
  // or behind the present length. searchShown reads true until then, so a
  // diary that just left account search is held out instead of listed. The
  // tombstone scan is not waited for: an unread tombstone can only keep an
  // older choice live, and the newest record still wins over it.
  _searchChoicePending (hex) {
    if (!this._passesStarted || this._indexRebuildQueued || this._indexStartup === null || this._indexStartup.has(hex)) return true
    const entry = this._served.get(hex)
    if (!entry) return true
    return entry.indexPaused === true || entry.indexed < entry.present
  }

  // GET /index/search/<segment>: the best members whose display name or
  // verified @nome matches the query, with seq hints, or null for a
  // malformed segment. Purely in memory: no disk, crypto or account service,
  // and nothing about the query is ever logged.
  indexSearch (segment) {
    try {
      const q = parseQuery(segment)
      if (q === null) return null
      const opts = this._certOpts()
      const revoked = opts && opts.revokedIssuers instanceof Set ? opts.revokedIssuers : new Set()
      // A match held by a pending re-gate is left out, and the answer says
      // it may be incomplete (complete false) rather than final.
      let held = false
      const visible = (hex) => {
        if (!this._indexVisible(hex)) return false
        if (this._searchHeld(hex) || this._searchChoicePending(hex)) {
          held = true
          return false
        }
        return this._index.searchShown(hex) !== false
      }
      const page = this._names.search(q, visible, (issuer) => !revoked.has(issuer))
      if (page === null) return null
      const flags = this._indexFlags()
      return { members: page.members, more: page.more, indexing: flags.indexing, complete: flags.complete && !held }
    } catch {
      return null
    }
  }

  close () {
    this._accepting = false
    if (this._closing) return this._closing
    this._closing = (async () => {
      if (this._stopRediscovery) this._stopRediscovery()
      if (this._certTimer !== null) {
        clearInterval(this._certTimer)
        this._certTimer = null
      }
      for (const peer of this._peers) if (peer.announceRelay) peer.announceRelay.stop()
      for (const entry of this._served.values()) this._stopEntry(entry)
      this._served.clear()
      this._trend?.clear()
      this._notices = createNoticeIndex() // nothing of the index outlives close
      this._postNotices = createPostNoticeIndex()
      this._pushPending.clear()
      this._pushSent.clear()
      for (const entry of this._mediaServed.values()) this._stopEntry(entry)
      this._mediaServed.clear()
      for (const entry of this._groupServed.values()) this._stopEntry(entry)
      this._groupServed.clear()
      for (const stub of this._stubCores.values()) if (stub.stopFork) stub.stopFork()
      this._groupIndex.clear()
      this._groupActivity.clear()
      for (const socket of [...this._external]) {
        try { socket.destroy() } catch {}
      }
      if (this.swarm) {
        try { await this.swarm.destroy() } catch {}
      }
      // The quarantine is closed and removed, and every in-flight admission
      // step and drop (purge) has settled, BEFORE the main store closes:
      // store.close releases the data-dir lock, so the next opener of this
      // data dir (which wipes/recreates the quarantine) never has it removed
      // under it.
      if (this.qstore) {
        try { await this.qstore.close() } catch {}
        await Promise.allSettled([...this._inflight.values()])
        removeQuarantine(this.dataDir)
      }
      await Promise.allSettled([...this._drops.values()])
      // The pool is closed before the store releases the data-dir lock.
      if (this._dmTimer !== null) {
        clearInterval(this._dmTimer)
        this._dmTimer = null
      }
      if (this._dm !== null) {
        try { this._dm.close() } catch {}
      }
      if (this._visit !== null) {
        try { this._visit.close() } catch {}
      }
      if (this._blob !== null) {
        try { this._blob.close() } catch {}
      }
      if (this.store) {
        try { await this.store.close() } catch {}
      }
      this._peers.clear()
      this._proofCounts.clear()
      this._proofWaiting.clear()
      this._slotSeeders.clear()
      this._localStreams.clear()
      this._blocklistHandles.clear()
      this._hiddenListHandles.clear()
      this._revokedSeedersHandles.clear()
      for (const handle of this._noticeHandles) {
        try { handle.close() } catch {}
      }
      this._noticeHandles.clear()
      for (const handle of this._groupHandles) {
        try { handle.close() } catch {}
      }
      this._groupHandles.clear()
      for (const handle of this._discoveryHandles) {
        try { handle.close() } catch {}
      }
      this._discoveryHandles.clear()
      this._discoveryViews = []
      for (const handle of this._dmHandles) {
        try { handle.close() } catch {}
      }
      this._dmHandles.clear()
      this._resolveClosed()
    })()
    return this._closing
  }
}

Seeder.GATE_TIMEOUT_MS = GATE_TIMEOUT_MS
Seeder.ANNOUNCE_RATE = ANNOUNCE_RATE
Seeder.ANNOUNCE_BURST = ANNOUNCE_BURST
Seeder.MAX_BAD_ANNOUNCES = MAX_BAD_ANNOUNCES

module.exports = {
  Seeder,
  GroupBindings,
  MAX_GROUP_NOTICE_BYTES,
  startupPhases,
  GATE_TIMEOUT_MS,
  MAX_HANDSHAKE_FRAME,
  MAX_HANDSHAKE_BYTES,
  MAX_EXTERNAL_FRAME,
  MAX_FRAME_MEMORY,
  SMALL_FRAME_BYTES,
  FRAME_DEADLINE_BASE_MS,
  FRAME_DEADLINE_CAP_MS,
  FRAME_MIN_BYTES_PER_S,
  frameDeadlineFor,
  EXTERNAL_IDLE_MS,
  DISCOVERY_REBUILD_MS,
  DISCOVERY_VIEWS_KEPT,
  DISCOVERY_VIEW_TTL_MS,
  DISCOVERY_VIEW_MAX_KEYS,
  // For tests.
  liveGroupJoins,
  groupWalkStep,
  groupWalkCut,
  recentMomentIds
}

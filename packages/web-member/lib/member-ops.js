// Member operations of the browser node (identity, certificate, profile,
// posts, follows, log and feed), the counterpart of @varanda/core
// lib/member.js over a ./node-storage.js storage and Hypercore 10. Same
// results, same pt-BR error messages, same rules; what differs is only where
// things live (the storage's key-value area instead of config.json and
// follows.json, storage cores instead of a corestore).
//
// ctx = { storage, association = null, keyPair = null, limits } (keyPair: the
// session's in-memory key pair, null while the identity is locked; reads
// work locked, writes need it, ./node-store.js openDiary; limits: test-only
// overrides of the diary limits, ./node-store.js appendRecord;
// mediaKeyPair: this device's media key pair, null while locked). Nothing
// here talks to the network.
//
// Media: mediaPrepare readies this device's media core (header, kv mediaCores,
// whether the diary declares it), mediaCommit stores an item there and returns
// its descriptor; a post may carry descriptors only into an own media core
// the own diary declared (`media-core` records), with every block local and
// the bytes matching (verifyMedia). Follows are local-first: followChange
// (unlocked only) updates kv follows at once and queues the change, signed
// by the identity key, in kv followsPending (one op per key); drainFollows
// appends the verified pending changes as `follow` records (one per key,
// the newest, and only when the diary holds no follow record for that key
// after the op's time or an identical one at the same instant, so a copied
// or re-inserted signed op is a no-op) and drops the rest; foldFollows
// derives kv follows back from the
// own diary; the follows
// kept from before `follow` records existed are published only through
// legacyFollows / confirmLegacyFollows (the person confirms the list).
//
// Moderation: reads consult the blocklist snapshot ./sync.js stored (kept
// only if it still verifies for the trust root), so a blocked followed
// diary is hidden at once, even before a sync run purges its replica.
//
// Engagement (likes, reposts, quotes): likeSet / repostSet are idempotent
// toggles of one `like` / `repost` record about a target ref, decided from
// the own diary's current state (@varanda/core lib/engagement.js: the last
// operation per target wins) so a repeated request writes nothing; a
// self-target is allowed. postQuote is a `post` with a `quote` target (media
// verified as for a reply); engagementRead answers which of the given refs
// the own diary currently likes / reposts.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { certForKey } = require('@varanda/core/lib/cert')
const {
  decodeBlock,
  memberCertRecord,
  profileRecords,
  postRecord,
  mediaCoreRecord,
  MAX_MEDIA_CORES,
  followRecord,
  groupJoinRecord,
  groupCutRecord,
  groupConfirmRecord,
  likeRecord,
  repostRecord,
  deleteRecord,
  deleteRecords,
  testimonialRecord,
  testimonialShowRecord,
  scrapRecord,
  scrapHideRecord,
  scrapWallRecord,
  profileAboutRecord,
  moodRecord,
  fanRecord,
  topFriendsRecord,
  visitsRecord,
  gardenRecord,
  groupsShowRecord,
  searchShowRecord,
  gardenStateRecord,
  gardenHelpRecord,
  gardenDecorRecord,
  gardenGiftRecord,
  gardenTakeRecord,
  choiceRecord,
  momentRecord,
  postShareRecord,
  postCoverRecord,
  postThumbsRecord,
  postAltRecord,
  validAltList,
  validThumbList,
  validShareCover,
  hasPostStill,
  MAX_TESTIMONIAL,
  charLength,
  validTestimonialText,
  listingRecord,
  listingStatusRecord,
  listingRateRecord,
  validAvatar,
  validateRecord,
  genesisReason,
  validRecordCopy,
  formatRef,
  latestProfile,
  nowIso,
  isHex64,
  MEDIA_BLOCK_BYTES,
  MAX_MEDIA_PER_POST,
  MAX_MEDIA_ITEM_BLOCKS,
  AUDIO_MIME,
  validAudioDescriptor,
  VIDEO_MIME,
  validVideoDescriptor,
  validPostMedia
} = require('@varanda/core/lib/records')
const { editPlan, liveEditSeqs } = require('@varanda/core/lib/post-edit')
const { validateDescriptor, validateMediaHeader, latestMediaCores, followSet, hasFollowRecords } = require('@varanda/core/lib/media')
const { latestUsername, heldUsernames } = require('@varanda/core/lib/username')
const { MAX_INVENTORY } = require('@varanda/core/lib/admission')
const { pickAlt } = require('@varanda/core/lib/post-alt')
const { revokedSeedersFrom } = require('@varanda/core/lib/seeder-revocations')
const { buildFeed } = require('@varanda/core/lib/feed')
const { mergeHeld } = require('@varanda/core/lib/export')
const { warmLogs } = require('./warm-sigs')
const { foldMoments, ownPast, showingMoment } = require('@varanda/core/lib/moments')
const { applyDeletes, deletedSeqs, shownMedia, liveMediaRefs, tombstonedRanges, overlaps, clearDeleted, presentLength } = require('@varanda/core/lib/deletion')
const { engagementState, isLiked, isReposted } = require('@varanda/core/lib/engagement')
const { verifySnapshot, verifyHiddenList, blockedSet, revokedIssuerSet, hiddenPostMap, withoutHidden, exceptAuthor, snapshotStatus } = require('@varanda/core/lib/blocklist')
const { blockedKeys } = require('@varanda/core/lib/member-block')
const { mutedKeys } = require('@varanda/core/lib/member-mute')
const { UsageError } = require('@varanda/core/lib/errors')
const { heldRuns } = require('@varanda/core/lib/sparse-held')
const { copyLinkCard } = require('@varanda/core/lib/link-card')
const { sealOffer, commitment } = require('@varanda/core/lib/testimonials')
const grp = require('@varanda/core/lib/group')
const gc = require('@varanda/core/lib/group-crypto')
const { openMedia, validPrivateItem, copyGroupMedia, PRIVATE_ITEM_KEYS, MAX_GROUP_MEDIA } = require('@varanda/core/lib/group-media')
const { shareCoverSource, needsShareCover, GROUP_LIMIT_DEFAULT, GROUP_MEMBERS_LIMIT_MAX, GROUP_REACTIONS_MAX, GROUP_REACTORS_MAX, GROUP_TOPICS_LIMIT, GROUP_VOTERS_MAX, GROUP_EVENTS_LIMIT, POLL_MAX, COMMUNITY_LIST_MAX, feira, garden, mediaBounds, videoBounds } = require('@varanda/rpc')
const { livePick } = require('@varanda/core/lib/polls')
const listing = require('@varanda/core/lib/listing')
const { POST_SHARES_PER_DIARY, POST_COVERS_PER_DIARY, foldShare, foldCover } = require('@varanda/core/lib/post-share')
const { stillImageSize } = require('@varanda/core/lib/still-image')
const devices = require('@varanda/core/lib/devices')
const store = require('./node-store')
const { COPY_WINDOW_MS } = require('./dm-copy')

const {
  buildGroup, groupJoinHistory, diaryGroupKeys, groupCutHistory, groupConfirmHistory, validateGroupHeader, validateWriterHeader, replacedWriterCut, retiredWriterCut, walkHasRoom, slotWalk,
  orderKey, compareOrder, MAX_GROUPS_PER_DIARY, MAX_GROUP_CUTS, MAX_GROUP_WRITERS_PER_DIARY, MAX_GROUPS_PER_COMMUNITY,
  MAX_FROZEN_WRITERS_PER_DIARY
} = grp

const HEX64 = /^[0-9a-fA-F]{64}$/
const GENESIS_REQUIRED = 'grave o certificado de membro antes de publicar'

function hex (key) {
  return b4a.toString(key, 'hex')
}

// Exact structural equality of JSON values (@varanda/core member.js).
function deepEqual (a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const arrA = Array.isArray(a)
  if (arrA !== Array.isArray(b)) return false
  if (arrA) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!deepEqual(a[k], b[k])) return false
  }
  return true
}

// The trust root is fixed by identity creation and read from 'config' only.
async function trustRoot (ctx) {
  const config = await store.readConfig(ctx.storage)
  if (config === null) throw new Error('identidade não encontrada')
  if (config.role !== 'member') throw new Error('diretório não é de um membro')
  if (ctx.association && ctx.association !== config.association) {
    throw new Error('associação diferente da configurada')
  }
  return config.association
}

function keyPairOf (ctx) {
  return ctx.keyPair === undefined ? null : ctx.keyPair
}

// Borrowed path (reads only): ctx.cores = { diary, replica(key), group(key) }
// are the cores the live sync run holds (./sync.js reader). A second
// Hypercore on the same files would corrupt them, and closing or purging one
// would pull it from under the run, so they are read in place and never
// closed or purged (the run sweeps empty replicas). Whenever this path
// cannot give exactly the exclusive path's answer (a stored replica or group
// core the run does not lend, a core closed, forked or failing under the
// read) it throws NEEDS_EXCLUSIVE and the session reruns the request
// exclusively.
function needsExclusive () {
  const e = new Error('leitura exclusiva necessária')
  e.code = 'NEEDS_EXCLUSIVE'
  return e
}

function isNeedsExclusive (err) {
  return !!err && err.code === 'NEEDS_EXCLUSIVE'
}

function borrowedCores (ctx) {
  return ctx.cores === undefined || ctx.cores === null ? null : ctx.cores
}

// read(core) on a borrowed core: any failure, or the core closing under
// the read (a read may then come back short), is NEEDS_EXCLUSIVE.
async function readBorrowed (core, read) {
  let value
  try {
    value = await read(core)
  } catch {
    throw needsExclusive()
  }
  if (core.closing) throw needsExclusive()
  return value
}

// The core look() finds among the run's lends, or null. The run lends before
// its startup is over (./sync.js reader): a null lend may only mean "not open
// yet", so it counts only once the follows are open (cores.opened) and, still
// null, once the startup sweeps are done (cores.settled). Each is a promise
// or a function returning one; cores without them are taken as they are.
async function lentCore (cores, look) {
  let core = look()
  if (core !== null) return core
  for (const step of [cores.opened, cores.settled]) {
    if (step === undefined || step === null) continue
    await (typeof step === 'function' ? step() : step)
    core = look()
    if (core !== null) return core
  }
  return null
}

// read(core) on the stored replica of `key` (hex64, lowercase) -> its result,
// or null when there is no local data (nothing is created). The result
// carries `entries` (and `borrowed`, the core, on the borrowed path); an
// empty replica is purged on the exclusive path only.
async function withReplica (ctx, key, read) {
  const cores = borrowedCores(ctx)
  if (cores !== null) {
    // A core the run holds always has bytes stored: the storage is only
    // asked about the others.
    const core = await lentCore(cores, () => cores.replica(key))
    if (core !== null) return { ...(await readBorrowed(core, read)), borrowed: core }
    if (!(await store.replicaExists(ctx.storage, key))) return null
    throw needsExclusive()
  }
  if (!(await store.replicaExists(ctx.storage, key))) return null
  await ensureHidden(ctx)
  const replica = await store.openReplica(ctx.storage, key)
  let value
  try {
    value = await read(replica)
  } finally {
    await replica.close()
  }
  // An empty core must not linger in the storage.
  if (value.entries.length === 0) await store.purgeReplica(ctx.storage, key)
  return value
}

// Opens the own diary (unlocked when ctx holds the key pair), runs fn and
// always closes it; with ctx.cores, runs fn on the borrowed diary instead.
// Right before answering, as diary.peek in ./sync.js: the run may have
// closed or forked a borrowed core since it was read. A closed one ->
// NEEDS_EXCLUSIVE; a fork seen since is judged as a fork (-> the fork to
// judge). The exclusive path closes its cores after the read by design.
function forkNow (read) {
  if (read.borrowed === undefined) return read.fork
  if (read.borrowed.closing) throw needsExclusive()
  return read.fork !== 0 ? read.fork : read.borrowed.fork
}

function checkOwnDiary (ctx) {
  const cores = borrowedCores(ctx)
  if (cores !== null && cores.diary.closing) throw needsExclusive()
}

async function withIdentity (ctx, fn) {
  const association = await trustRoot(ctx)
  if (!(await store.diaryExists(ctx.storage))) throw new Error('identidade não encontrada')
  const cores = borrowedCores(ctx)
  if (cores !== null) {
    // The run opened the diary without a key pair, so it never ran
    // openDiary's passkey check: a pair of another key (or any pair on a
    // legacy store) takes the exclusive path, which refuses it as before.
    const keyPair = keyPairOf(ctx)
    if (keyPair !== null && (store.isLegacy(ctx.storage) || !b4a.equals(cores.diary.key, keyPair.publicKey))) {
      throw needsExclusive()
    }
    return readBorrowed(cores.diary, (diary) => fn({ diary, ownHex: hex(diary.key), association }))
  }
  await ensureHidden(ctx, association)
  const diary = await store.openDiary(ctx.storage, keyPairOf(ctx))
  try {
    return await fn({ diary, ownHex: hex(diary.key), association })
  } finally {
    await diary.close()
  }
}

// A read with no run on this storage registers the stored list's hidden
// posts before it opens a diary (./node-store.js setHiddenPosts); a run
// registers its live list over it. A list that cannot be read passes no
// hole (the walk stops there, as without the list).
async function ensureHidden (ctx, association = null) {
  if (store.hasHiddenPosts(ctx.storage)) return
  let map
  try {
    map = (await moderation(ctx.storage, association === null ? await trustRoot(ctx) : association)).hiddenPosts
  } catch {
    return
  }
  if (!store.hasHiddenPosts(ctx.storage)) store.setHiddenPosts(ctx.storage, () => map)
}

// The stored lists -> { blocked, revokedIssuers } from the snapshot,
// `hiddenPosts` (blocklist.js hiddenPostMap, the posts the association hid)
// from the hidden-posts list and `revokedSeeders` (a fresh Set per call, for
// a seeder link's hello) from the revoked-seeders list; a list that is not
// stored or does not verify reads as empty, and a storage failure throws.
async function moderation (storage, association) {
  const data = await store.readBlocklist(storage)
  const snapshot = data === null || !verifySnapshot(data.snapshot, association).ok ? null : data.snapshot
  const hidden = await store.readHiddenList(storage)
  const hiddenList = hidden === null || !verifyHiddenList(hidden.snapshot, association).ok ? null : hidden.snapshot
  const revokedSeeders = revokedSeedersFrom(await store.readRevokedSeeders(storage), association)
  return { blocked: blockedSet(snapshot), revokedIssuers: revokedIssuerSet(snapshot), hiddenPosts: hiddenPostMap(hiddenList), revokedSeeders }
}

// The stored snapshot's number and dates (docs/rpc.md 5.177), all null when
// none is stored or it does not verify, as moderation() decides.
async function moderationStatus (storage, association) {
  const data = await store.readBlocklist(storage)
  const snapshot = data === null ? null : data.snapshot
  return snapshotStatus(snapshot !== null && verifySnapshot(snapshot, association).ok ? snapshot : null)
}

// The keys this member blocked (kv memberBlocks).
async function memberBlocks (storage) {
  return blockedKeys(await store.readMemberBlocks(storage))
}

// The keys this member muted (kv memberMutes): left out of A Rua (feedRead,
// momentsRead) and Avisos (notices.list) only.
async function memberMutes (storage) {
  return mutedKeys(await store.readMemberMutes(storage))
}

// moderation() for what this member reads: `blocked` also holds the member's
// own blocks, and `hidden` holds them alone. Only for reads of posts and
// notices. A group fold keeps plain moderation(): one member's block must not
// change who is in a group, or its roles, on that member's devices.
async function readerModeration (storage, association) {
  const mod = await moderation(storage, association)
  const hidden = await memberBlocks(storage)
  return { blocked: new Set([...mod.blocked, ...hidden]), revokedIssuers: mod.revokedIssuers, hidden, hiddenPosts: mod.hiddenPosts, revokedSeeders: mod.revokedSeeders }
}

// ---- id ----

// Creates the diary for the session key pair (the trust root first), or
// opens the existing one; creating needs the pair, opening does not.
async function idCreate (ctx) {
  let config = await store.readConfig(ctx.storage)
  if (config === null) {
    if (!ctx.association) throw new UsageError('informe a associação')
    config = { v: 1, role: 'member', association: ctx.association }
    await store.writeConfig(ctx.storage, config)
  }
  if (config.role !== 'member') throw new Error('diretório não é de um membro')
  if (ctx.association && ctx.association !== config.association) {
    throw new Error('associação diferente da configurada')
  }
  const keyPair = keyPairOf(ctx)
  const existed = await store.diaryExists(ctx.storage)
  if (keyPair === null && !existed) throw new UsageError(store.LOCKED)
  const diary = await store.openDiary(ctx.storage, keyPair)
  try {
    // created: the diary was made now, for this pair (so it is not legacy).
    return { publicKey: hex(diary.key), association: config.association, created: !existed }
  } finally {
    await diary.close()
  }
}

async function idShow (ctx) {
  if ((await store.readConfig(ctx.storage)) === null || !(await store.diaryExists(ctx.storage))) {
    throw new Error('identidade não encontrada')
  }
  return withIdentity(ctx, ({ ownHex, association }) => ({ publicKey: ownHex, association }))
}

// -> { publicKey, memberCert, memberCertDate } without creating anything.
// The date comes only from the certificate certForKey just verified (it is
// covered by the issuer's signature), so the app can trust it for the age
// policy.
async function identityState (ctx) {
  if ((await store.readConfig(ctx.storage)) === null || !(await store.diaryExists(ctx.storage))) {
    return { publicKey: null, memberCert: false, memberCertDate: null, memberCertIssuer: null }
  }
  return withIdentity(ctx, async ({ diary, ownHex, association }) => {
    const block0 = await store.readBlock0(diary)
    const ok = block0 !== null && validateRecord(block0, 0) === null && certForKey(block0.cert, ownHex, association).ok
    // memberCertIssuer: the v2 certificate's issuer (null for v1), so the
    // session can withhold the date once that issuer is revoked.
    const issuer = ok && typeof block0.cert.issuer === 'string' ? block0.cert.issuer : null
    return { publicKey: ownHex, memberCert: ok, memberCertDate: ok ? block0.cert.date : null, memberCertIssuer: issuer }
  })
}

// ---- cert ----

async function certAdd (ctx, cert) {
  return withIdentity(ctx, async ({ diary, ownHex, association }) => {
    // Block 0 is never replaced: a certificate whose issuer the stored
    // snapshot revoked (B2, R4) would leave the diary unusable for good.
    const { revokedIssuers } = await moderation(ctx.storage, association)
    const r = certForKey(cert, ownHex, association, { revokedIssuers })
    if (!r.ok) throw new Error('certificado inválido (' + r.reason + ')')
    if (diary.length > 0) {
      const block0 = decodeBlock(await diary.get(0, { wait: false, raw: true }))
      if (!deepEqual(block0, { type: 'member-cert', cert })) {
        throw new Error('certificado já gravado')
      }
      return { seq: 0, appended: false }
    }
    await store.appendRecord(diary, memberCertRecord(cert), ctx.limits)
    return { seq: 0, appended: true }
  })
}

// ---- profile / post / reply ----

function buildRecord (make) {
  try {
    return make()
  } catch (err) {
    throw new Error('registro inválido: ' + err.message)
  }
}

// Appends to the open own diary -> seq (the genesis rule as a usage error).
// ctx.appending, optional: called right before the append, returns
// done(seq | null), called once the block is in the diary (seq) or the
// append failed (null), before the caller's own awaits (lib/session.js
// withOwnWrite: a live run's echo of the new length may come before
// append() resolves).
async function noteAppend (ctx, append) {
  const done = typeof ctx.appending === 'function' ? ctx.appending() : null
  let seq = null
  try {
    seq = await append()
    return seq
  } finally {
    if (done !== null) done(seq)
  }
}

async function appendOwn (ctx, diary, record) {
  try {
    return await noteAppend(ctx, () => store.appendRecord(diary, record, ctx.limits))
  } catch (err) {
    if (err.code === 'INVALID_RECORD' && /genesis-required/.test(err.message)) throw new Error(GENESIS_REQUIRED)
    throw err
  }
}

// check(ownHex), optional: a rule on the own key, run before the append.
async function publish (ctx, record, check = null) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (check !== null) check(ownHex)
    const seq = await appendOwn(ctx, diary, record)
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

function currentAvatar (entries) {
  return (latestProfile(entries) || {}).avatar || null
}

// A still image of exactly the declared size: the reader checks only the
// descriptor, so the bytes are checked here, at write time.
function stillAvatar (descriptor, bytes) {
  const s = stillImageSize(bytes, descriptor.mime)
  return s !== null && s.width === descriptor.width && s.height === descriptor.height
}

// avatar: undefined keeps the current one, null removes it. A descriptor
// equal to the current one is kept unverified: it may live in another
// device's media core (docs/protocol.md). With an avatar the compat pair
// (plain block, then the same profile with avatar) is one append.
async function profileSet (ctx, { name, bio, avatar }) {
  if (avatar !== undefined && avatar !== null) {
    const current = await withIdentity(ctx, async ({ diary }) => currentAvatar(await store.readAll(diary)))
    if (!deepEqual(avatar, current)) {
      if (!validAvatar(avatar)) throw badMedia()
      await verifyMedia(ctx, [avatar], stillAvatar)
    }
  }
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const current = currentAvatar(await store.readAll(diary))
    const next = avatar === undefined ? current : avatar
    const records = buildRecord(() => profileRecords({ name, bio: bio || '', avatar: next }))
    if (records.length === 1) return { seq: await appendOwn(ctx, diary, records[0]) }
    try {
      return { seq: await noteAppend(ctx, () => store.appendRecords(diary, records, ctx.limits)) }
    } catch (err) {
      if (err.code === 'INVALID_RECORD' && /genesis-required/.test(err.message)) throw new Error(GENESIS_REQUIRED)
      throw err
    }
  })
}

function hasMedia (media) {
  return media !== undefined && media !== null
}

// A post's media: photos, or the [JPEG poster, video] pair, whose bytes
// decide too: the poster must be a JPEG of its descriptor's sides, and the
// video pass the strict check a reader makes with exactly its descriptor's
// sides and duration. Listings and group posts keep their own checks.
function verifyPostMedia (ctx, media) {
  if (!validPostMedia(media)) return verifyMedia(ctx, media)
  const [poster, video] = media
  const valid = (d) => d === poster ? validateDescriptor(d) === null && d.mime === 'image/jpeg' : d === video && validVideoDescriptor(d)
  const inspect = (d, bytes) => {
    if (d === video) {
      const v = videoBounds(bytes)
      return v !== null && v.width === d.width && v.height === d.height && v.ms === d.ms
    }
    const b = mediaBounds(bytes, 'image/jpeg')
    return b !== null && b.width === d.width && b.height === d.height
  }
  return verifyMedia(ctx, media, inspect, valid, 2)
}

const ALT_INVALID = 'parâmetro inválido: alt'

function checkAlt (media, alt) {
  if (alt === undefined || alt === null) return null
  if (!Array.isArray(media) || !validAltList(alt) || alt.length !== media.length) throw new UsageError(ALT_INVALID)
  return alt
}

const THUMBS_INVALID = 'parâmetro inválido: thumbs'

// The previews of a post's photos (protocol section 2, "Thumbnails"): `thumbs`
// aligned with `media`, at least one descriptor, JPEG, in an own declared
// media core, the bytes of exactly the declared sides, and no range shared
// with the post's media or another preview. Checked before anything is
// appended -> the thumbs list to write, or null when none was given.
async function checkThumbs (ctx, media, thumbs) {
  if (thumbs === undefined || thumbs === null) return null
  if (!hasMedia(media) || !Array.isArray(media) || !validThumbList(thumbs) || thumbs.length !== media.length) throw new UsageError(THUMBS_INVALID)
  const shown = thumbs.filter((d) => d !== null)
  const all = media.concat(shown)
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (overlaps(all[i], all[j])) throw new UsageError(THUMBS_INVALID)
    }
  }
  const inspect = (d, bytes) => {
    const b = mediaBounds(bytes, 'image/jpeg')
    return b !== null && b.width === d.width && b.height === d.height
  }
  await verifyMedia(ctx, shown, inspect)
  return thumbs
}

// One append of the post and its companions -> { seq, ref, last }: `seq`
// is the post, `last` the highest block written. All land or none does;
// a failed append is never retried.
function publishPost (ctx, record, thumbs, alt) {
  if (thumbs === null && alt === null) return publish(ctx, record)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const seq = diary.length
    const records = [record]
    if (thumbs !== null) records.push(buildRecord(() => postThumbsRecord({ seq, thumbs })))
    if (alt !== null) records.push(buildRecord(() => postAltRecord({ seq, alt, gap: thumbs ? 1 : 0 })))
    let last
    try {
      last = await noteAppend(ctx, () => store.appendRecords(diary, records, ctx.limits))
    } catch (err) {
      if (err.code === 'INVALID_RECORD' && /genesis-required/.test(err.message)) throw new Error(GENESIS_REQUIRED)
      throw err
    }
    return { seq, ref: formatRef({ author: ownHex, seq }), last }
  })
}

// `poll` (2..4 options, never beside media or a preview: the method table's
// cross check) writes the poll post key set; `event` (Eventos, the same
// cross check, never beside a poll either) the event post key set. `thumbs`
// (optional, with `media` only) adds the previews record in the same append.
async function postCreate (ctx, { text, media, preview, poll, event, thumbs, alt }) {
  if (event !== undefined && event !== null) {
    if (alt !== undefined && alt !== null) throw new UsageError(ALT_INVALID)
    if (thumbs !== undefined && thumbs !== null) throw new UsageError(THUMBS_INVALID)
    if ((poll !== undefined && poll !== null) || hasMedia(media) || (preview !== undefined && preview !== null)) throw new UsageError(EVENT_PARAM_INVALID)
    return publish(ctx, buildRecord(() => postRecord({ text, event })))
  }
  if (poll !== undefined && poll !== null) {
    if (alt !== undefined && alt !== null) throw new UsageError(ALT_INVALID)
    if (thumbs !== undefined && thumbs !== null) throw new UsageError(THUMBS_INVALID)
    return publish(ctx, buildRecord(() => postRecord({ text, poll })))
  }
  const descriptions = checkAlt(media, alt)
  const own = await checkThumbs(ctx, media, thumbs)
  if (hasMedia(media)) await verifyPostMedia(ctx, media)
  if (preview && preview.image !== null) await verifyMedia(ctx, [preview.image])
  return publishPost(ctx, buildRecord(() => postRecord(hasMedia(media) ? { text, media, preview } : { text, preview })), own, descriptions)
}

// to is the parsed { author, seq } reference.
async function postReply (ctx, { to, text, media, preview, thumbs, alt }) {
  if (!(to.seq >= 1)) throw new UsageError('referência inválida')
  const descriptions = checkAlt(media, alt)
  const own = await checkThumbs(ctx, media, thumbs)
  if (hasMedia(media)) await verifyPostMedia(ctx, media)
  if (preview && preview.image !== null) await verifyMedia(ctx, [preview.image])
  return publishPost(ctx, buildRecord(() => postRecord(hasMedia(media) ? { text, replyTo: to, media, preview } : { text, replyTo: to, preview })), own, descriptions)
}

// to is the parsed { author, seq } reference of the quoted post; media as
// for a reply.
async function postQuote (ctx, { to, text, media, preview, thumbs, alt }) {
  if (!(to.seq >= 1)) throw new UsageError('referência inválida')
  const descriptions = checkAlt(media, alt)
  const own = await checkThumbs(ctx, media, thumbs)
  if (hasMedia(media)) await verifyPostMedia(ctx, media)
  if (preview && preview.image !== null) await verifyMedia(ctx, [preview.image])
  return publishPost(ctx, buildRecord(() => postRecord(hasMedia(media) ? { text, quote: to, media, preview } : { text, quote: to, preview })), own, descriptions)
}

// ---- momentos (docs/rpc.md 5.113) ----

const MOMENT_MEDIA_STALE = 'prepare a mídia de novo'

// owned(item): whether the dm engine's putPublicMedia answered exactly this
// item in this unlock; anything else (an item from another unlock, another
// node or a DM) is refused before a record is built.
async function momentCreate (ctx, { text, media, music, owned }) {
  if (typeof owned !== 'function' || owned(media) !== true) throw new UsageError(MOMENT_MEDIA_STALE)
  return publish(ctx, buildRecord(() => momentRecord({ text, media, music })))
}

// Tombstones the caller's own moment `to` (parsed ref) -> recordDelete's
// result. Any other type, another author's ref or a block that is not there
// answers 'referência inválida'; one already deleted answers its tombstone.
async function momentDelete (ctx, { to }) {
  await withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (to.author !== ownHex || !(to.seq >= 1) || to.seq >= diary.length) throw new UsageError('referência inválida')
    const raw = await store.readRaw(diary)
    if (to.seq < raw.length && raw[to.seq].record === null && deletedSeqs(raw).has(to.seq)) return
    const target = recordAt(raw, to.seq)
    if (target === null || target.type !== 'moment') throw new UsageError('referência inválida')
  })
  return recordDelete(ctx, 'moment', { to })
}

// The showing moments of the followed diaries (feedRead's admission, local
// replicas only) and of the own diary, plus the own expired ones ->
// { authors, own, past } (docs/rpc.md 5.113).
async function momentsRead (ctx, { now = Date.now() } = {}) {
  const { association, final, own, kept } = await gatherLogs(ctx)
  // The feed's page cut applies: a closed or migrated page shows no moment.
  const others = kept.filter((l) => l.key !== own.key).map((l) => ({ key: l.key, entries: l.entries, raw: l.raw }))
  const mine = foldMoments({ logs: [{ key: own.key, entries: own.entries }], now }).authors
  return {
    authors: foldMoments({ logs: others, now, association, revokedIssuers: final.revokedIssuers }).authors,
    own: mine.length > 0 ? mine[0].items : [],
    past: ownPast({ key: own.key, entries: own.entries }, now)
  }
}

// The showing moment author:seq from local data (the own diary or a stored
// replica, logRead's admission) as { media, entries }, or null.
async function showingEntry (ctx, { author, seq, now = Date.now() }) {
  const key = String(author).toLowerCase()
  if (!HEX64.test(key) || !Number.isSafeInteger(seq) || seq < 1) return null
  let log
  try {
    log = await logRead(ctx, { author: key })
  } catch (err) {
    if (err && err.message === 'sem dados locais para este diário') return null
    throw err
  }
  // The record itself, not the capped list: an older moment still in its
  // 24 h keeps its photo after newer ones fill the strip.
  const association = await trustRoot(ctx)
  const { revokedIssuers } = await moderation(ctx.storage, association)
  const media = showingMoment({ key, entries: log.entries }, seq, now, { association, revokedIssuers })
  return media === null ? null : { media, entries: log.entries }
}

// The media item of the showing moment author:seq, or null.
async function momentMedia (ctx, args) {
  const shown = await showingEntry(ctx, args)
  return shown === null ? null : shown.media
}

// moment.lookup (docs/rpc.md 5.120): the media item and the record's at, or
// null. Each reaction preview polls it, so it reads the diary once.
async function momentLookup (ctx, args) {
  const shown = await showingEntry(ctx, args)
  if (shown === null) return null
  const e = shown.entries.find((x) => x !== null && typeof x === 'object' && x.seq === args.seq)
  if (e === undefined || e.record === null || typeof e.record !== 'object' || typeof e.record.at !== 'string') return null
  return { media: shown.media, at: e.record.at }
}

// ---- feira (docs/protocol.md, "Feira") ----

const NOT_LISTING = 'o registro não é um anúncio'
const LISTING_LIMIT = 'limite'
const LISTING_CONFLICT = 'conflito'
const PROCURA_RESERVED = 'uma procura não fica reservada'
const BAD_CONSENT = 'consentimento inválido'
const BAD_REF = 'referência inválida'
const RATE_SENT = 'avaliação já enviada para esta oferta'

function appendAll (ctx, diary, records) {
  return records.length === 1 ? appendOwn(ctx, diary, records[0]) : store.appendRecords(diary, records, ctx.limits)
}

// The folded own listing `seq` of the own diary of `length` blocks, as the
// core node answers: BAD_REF for another author's ref or a seq out of
// range, NOT_LISTING for an own seq that is no live listing root.
function ownListing (raw, ownHex, to, length) {
  if (to.author !== ownHex || !Number.isSafeInteger(to.seq) || to.seq < 1 || to.seq >= length) throw new UsageError(BAD_REF)
  const item = listing.foldListings(raw).bySeq.get(to.seq)
  if (item === undefined) throw new UsageError(NOT_LISTING)
  return item
}

// Tombstone ranges only in media cores the diary declared, as recordDelete
// keeps them for a post.
function declaredOnly (raw, ownHex, records) {
  const declared = new Set(latestMediaCores(applyDeletes(raw), ownHex, Number.MAX_SAFE_INTEGER).map((c) => c.key))
  return records.map((r) => {
    if (r.type !== 'delete' || !Array.isArray(r.media)) return r
    const media = r.media.filter((m) => declared.has(m.core))
    if (media.length === r.media.length) return r
    return buildRecord(() => deleteRecord(media.length > 0 ? { seq: r.seq, at: r.at, media } : { seq: r.seq, at: r.at }))
  })
}

// -> { seq, ref }. The cap counts live roots after the catch-up, inside the
// write.
async function listingCreate (ctx, { kind, title, text, price, unit, cat, place, media }) {
  if (hasMedia(media)) await verifyMedia(ctx, media, null, undefined, feira.MAX_LISTING_MEDIA)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (listing.countLive(await store.readRaw(diary)) >= feira.MAX_LISTINGS) throw new UsageError(LISTING_LIMIT)
    const record = buildRecord(() => listingRecord({ kind, title, text, price, unit, cat, place, media: hasMedia(media) ? media : undefined }))
    const seq = await appendOwn(ctx, diary, record)
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

// A full snapshot for listing `to` -> { seq (the edit's), ref (the root's,
// which never changes) }. A descriptor the listing already shows is kept
// unverified (it may live in another device's media core); every other one
// is verified as for a post. expectedRevision is the live edit's seq (0 for
// none), checked after the catch-up inside the write: a stale one appends
// nothing. The edit and the tombstone of the edit it replaces are one
// append.
async function listingEdit (ctx, { to, expectedRevision, title, text, price, unit, cat, place, media }) {
  const current = await withIdentity(ctx, async ({ diary, ownHex }) => ownListing(await store.readRaw(diary), ownHex, to, diary.length))
  const shown = Array.isArray(current.record.media) ? current.record.media : []
  const fresh = hasMedia(media) ? media.filter((d) => !shown.some((s) => deepEqual(s, d))) : []
  if (fresh.length > 0) await verifyMedia(ctx, fresh, null, undefined, feira.MAX_LISTING_MEDIA)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const raw = await store.readRaw(diary)
    const item = ownListing(raw, ownHex, to, diary.length)
    if ((item.editSeq === null ? 0 : item.editSeq) !== expectedRevision) throw new UsageError(LISTING_CONFLICT)
    const live = Array.isArray(item.record.media) ? item.record.media : []
    // Kept before the write but no longer shown: only the revision check
    // above lets this happen, so refuse rather than publish it unverified.
    if (hasMedia(media) && media.some((d) => !fresh.includes(d) && !live.some((s) => deepEqual(s, d)))) throw new UsageError(LISTING_CONFLICT)
    let plan
    try {
      plan = listing.editPlan(raw, to.seq, { title, text, price, unit, cat, place, media: hasMedia(media) ? media : null })
    } catch (err) {
      if (err instanceof TypeError && err.message === 'not-found') throw new UsageError(NOT_LISTING)
      if (err instanceof TypeError && err.message === 'unit-invalid') throw new UsageError('parâmetro inválido: unit')
      throw new Error('registro inválido: ' + err.message)
    }
    const records = declaredOnly(raw, ownHex, plan.records)
    const last = await appendAll(ctx, diary, records)
    const seq = last - records.length + 1
    if (records.length > 1) {
      const tomb = records[1]
      await clearAfterDelete(ctx, diary, ownHex, [tomb.seq], [tomb])
    }
    return { seq, last, ref: formatRef(to) }
  })
}

// Throws unless `to` is a live listing of the own diary (ownListing's
// errors). Local data only.
async function listingLive (ctx, to) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    ownListing(await store.readRaw(diary), ownHex, to, diary.length)
    return true
  })
}

// -> { seq, ref (the root's) }.
async function listingStatus (ctx, { to, status }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const item = ownListing(await store.readRaw(diary), ownHex, to, diary.length)
    if (item.record.kind === 'procura' && status === 'reservado') throw new UsageError(PROCURA_RESERVED)
    return { seq: await appendOwn(ctx, diary, buildRecord(() => listingStatusRecord({ seq: to.seq, status }))), ref: formatRef(to) }
  })
}

function listingDelete (ctx, params) {
  return recordDelete(ctx, 'listing', params)
}

// The rating of listing `to` (another member's) under its author's consent
// -> { seq, ref }. The consent must verify with the own key as the rater.
// One rating per offer, never rewritten: a listing-rate for that offer
// already in the own diary (tombstoned or not) refuses.
async function listingRate (ctx, { to, offer, consent, stars, text }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (!listing.verifyConsent({ listingAuthor: to.author, listingSeq: to.seq, rater: ownHex, offerId: offer, consent })) throw new UsageError(BAD_CONSENT)
    if (rateSent(await store.readRaw(diary), offer)) throw new UsageError(RATE_SENT)
    const seq = await appendOwn(ctx, diary, buildRecord(() => listingRateRecord({ to, offer, consent, stars, text })))
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

// Whether a listing-rate for `offer` is in the raw blocks, deletes not
// applied (a tombstoned rating still holds its offer).
function rateSent (raw, offer) {
  return raw.some(({ seq, record }) => {
    if (record === null || typeof record !== 'object' || record.type !== 'listing-rate') return false
    const copy = validRecordCopy(record, seq)
    return copy !== null && copy.offer === offer
  })
}

function mineItem (item) {
  const r = item.record
  return {
    seq: item.seq,
    editSeq: item.editSeq,
    statusSeq: item.statusSeq,
    kind: r.kind,
    status: item.status,
    title: r.title,
    text: r.text,
    price: r.price,
    unit: r.unit,
    cat: r.cat,
    place: r.place,
    media: Array.isArray(r.media) ? r.media : [],
    at: r.at,
    editedAt: item.editedAt
  }
}

// The own listings, newest first -> { items, next } (next: the `before` of
// the following page, or null). Local data only, works locked.
async function listingMine (ctx, { before = null, limit = 20 } = {}) {
  return withIdentity(ctx, async ({ diary }) => {
    const all = listing.foldListings(await store.readRaw(diary)).items
      .filter((item) => before === null || item.seq < before)
    const page = all.slice(0, limit)
    return { items: page.map(mineItem), next: all.length > page.length ? page[page.length - 1].seq : null }
  })
}

// Whether `messages` (a DM thread as dm.thread lists it) holds the inbound
// proposta `offer` from `rater` for the own listing `seq`: its card URL or
// its text must parse as an offer on exactly that listing.
function offerReceived (messages, { own, seq, rater, offer }) {
  if (!Array.isArray(messages)) return false
  return messages.some((m) => {
    if (m === null || typeof m !== 'object' || m.mine === true || m.from !== rater || m.id !== offer) return false
    for (const url of [m.card && m.card.url, m.text]) {
      const ref = feira.parseOfferRef(url)
      if (ref !== null && ref.author === own && ref.seq === seq && ref.aceite === null && !ref.recusada) return true
    }
    return false
  })
}

// The deal consent of the own listing `seq` for `rater` and `offer`,
// signed with the identity key -> hex128.
function signConsent (keyPair, { own, seq, rater, offer }) {
  const payload = feira.dealPayload({ listingAuthor: own, listingSeq: seq, rater, offerId: offer })
  return b4a.toString(crypto.sign(b4a.from(payload), keyPair.secretKey), 'hex')
}

// Verified ratings of listing `author`:`seq` from peeked rater diaries.
// peeks, one per rater: { rater, entries: [{ seq, record }], invalid,
// missing, certDate } as the diary.peek path answers (certDate: the rater's
// block-0 certificate date, null when unread), or { rater, hidden: true }
// for a diary the gate refuses, or { rater, failed: true } for a read that
// did not finish. A rating counts when it is a valid listing-rate at the
// hinted seq, about exactly this listing, signed by `author` for this rater,
// from a membership seven days old or more, and not a self-rating. Per
// rater the first block of an offer is the only one (a later block naming
// an offer an earlier read block of that rater holds is dropped: one
// rating per offer, protocol section 15), and per rater and listing the
// newest such block wins. Everything from a peer is untrusted. `seq` null
// (the request named no listing) keeps every listing of `author`.
// -> { items: [{ rater, seq, listingSeq, stars, text, at }], dropped,
// incomplete }: dropped counts the hinted refs read and found invalid;
// a ref not read (a transient failure, a missing block) is not dropped but
// makes the answer incomplete.
function ratingsOf ({ author, seq = null, refs, peeks, nowMs = Date.now() }) {
  const byRater = new Map()
  for (const p of Array.isArray(peeks) ? peeks : []) {
    if (p !== null && typeof p === 'object' && typeof p.rater === 'string') byRater.set(p.rater, p)
  }
  // Per rater, offer -> the lowest seq of a listing-rate read for it.
  const firstOffer = new Map()
  for (const p of byRater.values()) {
    const offers = new Map()
    for (const e of Array.isArray(p.entries) ? p.entries : []) {
      if (e === null || typeof e !== 'object' || !Number.isSafeInteger(e.seq)) continue
      const r = validRecordCopy(e.record, e.seq)
      if (r === null || r.type !== 'listing-rate') continue
      const prev = offers.get(r.offer)
      if (prev === undefined || e.seq < prev) offers.set(r.offer, e.seq)
    }
    firstOffer.set(p.rater, offers)
  }
  const best = new Map()
  let dropped = 0
  let incomplete = false
  for (const ref of refs) {
    if (ref.rater === author) {
      dropped++
      continue
    }
    const p = byRater.get(ref.rater)
    if (p === undefined || p.failed === true) {
      incomplete = true
      continue
    }
    if (p.hidden === true || (Array.isArray(p.invalid) && p.invalid.includes(ref.seq))) {
      dropped++
      continue
    }
    const entry = (Array.isArray(p.entries) ? p.entries : []).find((e) => e !== null && typeof e === 'object' && e.seq === ref.seq)
    if (entry === undefined || p.certDate === null || p.certDate === undefined) {
      incomplete = true
      continue
    }
    const r = validRecordCopy(entry.record, entry.seq)
    if (!listing.certOldEnough(p.certDate, nowMs) || r === null || r.type !== 'listing-rate' || r.to.author !== author ||
        (seq !== null && r.to.seq !== seq) ||
        !listing.verifyConsent({ listingAuthor: author, listingSeq: r.to.seq, rater: ref.rater, offerId: r.offer, consent: r.consent }) ||
        firstOffer.get(ref.rater).get(r.offer) !== entry.seq) {
      dropped++
      continue
    }
    const k = ref.rater + ':' + r.to.seq
    const prev = best.get(k)
    if (prev === undefined || entry.seq > prev.seq) best.set(k, { rater: ref.rater, seq: entry.seq, listingSeq: r.to.seq, stars: r.stars, text: r.text, at: r.at })
  }
  const items = [...best.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  return { items, dropped, incomplete }
}

// ---- delete ----

const NOT_DELETABLE = 'não é possível apagar este registro'
// Records store.appendRecords takes in one atomic append.
const APPEND_MAX = 8
// other: the record type refused with `wrong`; null refuses every other
// type with it.
const DELETE_KINDS = {
  post: { other: 'profile', wrong: 'o registro não é uma publicação' },
  profile: { other: 'post', wrong: 'o registro não é um perfil' },
  listing: { other: null, wrong: NOT_LISTING },
  // testimonialDelete picks the kind from the target, so `other` never applies.
  testimonial: { other: null, wrong: null },
  'testimonial-show': { other: null, wrong: null },
  // momentDelete checks the target first; the blob expires by itself, so no
  // media core is cleared (shownMedia names none for a moment).
  moment: { other: null, wrong: null },
  // scrapDelete picks the kind from the target, as testimonialDelete does.
  scrap: { other: null, wrong: null },
  'scrap-hide': { other: null, wrong: null },
  'scrap-wall': { other: null, wrong: null },
  // The rich profile records: latest wins, so profileExtraDelete names the
  // newest live one and recordDelete tombstones every live version.
  'profile-about': { other: null, wrong: null },
  mood: { other: null, wrong: null }
}

// The compat pair profileRecords writes: a plain profile immediately
// followed by the same profile with an avatar (never the other order).
function compatPair (plain, withAvatar) {
  return plain !== null && withAvatar !== null &&
    plain.type === 'profile' && withAvatar.type === 'profile' &&
    plain.avatar === undefined && withAvatar.avatar !== undefined &&
    plain.name === withAvatar.name && plain.bio === withAvatar.bio && plain.at === withAvatar.at
}

function recordAt (raw, seq) {
  return seq >= 1 && seq < raw.length ? validRecordCopy(raw[seq].record, seq) : null
}

function descriptorsOf (record) {
  return shownMedia(record)
}

// The seq of the highest effective tombstone whose target is in targets.
function existingTombstone (raw, deleted, targets) {
  let last = null
  for (const { seq, record } of raw) {
    if (deleted.has(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === 'delete' && targets.includes(copy.seq) && (last === null || seq > last)) last = seq
  }
  return last
}

// The tombstone that deleted `seq` and, for a profile, the other half of a
// compat pair, when the target block itself is already cleared and cannot be
// read. The pair writer appends both tombstones in one append, in seq order
// and with one `at`, so only consecutive tombstones of seq n then n + 1
// carrying the same `at` are taken as one pair; two separate deletions of
// adjacent versions stay apart (same rule as @varanda/core member.js).
function clearedTargets (raw, deleted, seq, kind) {
  const own = existingTombstone(raw, deleted, [seq])
  if (kind !== 'profile' || own === null) return [seq]
  const tomb = (i) => {
    const copy = deleted.has(i) ? null : recordAt(raw, i)
    return copy !== null && copy.type === 'delete' ? copy : null
  }
  const ownCopy = tomb(own)
  const next = tomb(own + 1)
  if (next !== null && next.seq === seq + 1 && next.at === ownCopy.at) return [seq, seq + 1]
  const prev = tomb(own - 1)
  if (prev !== null && prev.seq === seq - 1 && prev.at === ownCopy.at) return [seq - 1, seq]
  return [seq]
}

// Clears what a deletion hides on this device: the targeted diary blocks
// and the tombstones' media ranges on every stored own media core (this
// device's and other devices' replicated read-only) whose header names the
// diary. No media key is needed to clear. Best effort: the tombstone is
// already appended, and the next sync clears again.
async function clearAfterDelete (ctx, diary, ownHex, targets, records) {
  if (ctx.noClear === true) return
  try {
    await clearDeleted(diary, targets)
  } catch {}
  const byCore = new Map()
  for (const r of records) {
    for (const m of Array.isArray(r.media) ? r.media : []) {
      if (!byCore.has(m.core)) byCore.set(m.core, [])
      byCore.get(m.core).push({ start: m.start, blocks: m.blocks })
    }
  }
  if (byCore.size === 0) return
  let stored = []
  try {
    stored = await store.readMediaCores(ctx.storage)
  } catch {}
  for (const key of stored) {
    if (!byCore.has(key)) continue
    let core = null
    try {
      core = await store.openMediaCoreReadOnly(ctx.storage, key)
      if (core === null || core.length < 1 || !(await core.has(0))) continue
      const header = decodeBlock(await core.get(0, { wait: false }))
      if (header === null || validateMediaHeader(header) !== null || header.diary !== ownHex) continue
      await store.clearMediaRanges(core, byCore.get(key))
    } catch {} finally {
      if (core !== null) await core.close().catch(() => {})
    }
  }
}

// Appends `records` in order, at most APPEND_MAX per append -> the last
// seq. A failed chunk throws with `written`, the highest block already
// stored by an earlier chunk, so the caller still counts and pushes it.
async function appendChunked (ctx, diary, records) {
  let seq = null
  try {
    for (let i = 0; i < records.length; i += APPEND_MAX) seq = await appendAll(ctx, diary, records.slice(i, i + APPEND_MAX))
  } catch (err) {
    if (seq !== null && err !== null && typeof err === 'object') err.written = seq
    throw err
  }
  return seq
}

// Tombstones for the caller's own post or profile block `to` -> { seq, ref,
// changed, deleted } (docs/rpc.md 5.33, 5.34). A compat pair is one version:
// both tombstones go in one append. A target already deleted writes nothing,
// even once its block was cleared. Media ranges are only the target's
// descriptors in a core the diary declared that no surviving own post or
// profile overlaps; after the append the targets and those ranges are
// cleared on this device (clearAfterDelete).
async function recordDelete (ctx, kind, { to }) {
  const rules = DELETE_KINDS[kind]
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (to.author !== ownHex || !(to.seq >= 1) || to.seq >= diary.length) throw new UsageError('referência inválida')
    const raw = await store.readRaw(diary)
    if (to.seq < raw.length && raw[to.seq].record === null) {
      const gone = deletedSeqs(raw)
      if (gone.has(to.seq)) {
        const targets = clearedTargets(raw, gone, to.seq, kind)
        // Covers an older writer left live when it deleted the post: a
        // repeat tombstones them with their ranges.
        const covers = kind === 'post' ? livePostExtras(raw, gone, to.seq) : []
        if (covers.length > 0) {
          const at = nowIso()
          const tombs = coverTombstones({ entries: raw, ownHex }, covers, at)
          const orphans = orphanTombstones({ entries: raw, ownHex }, gone, covers, at, APPEND_MAX - tombs.length)
          tombs.push(...orphans.records)
          covers.push(...orphans.seqs)
          const seq = await appendChunked(ctx, diary, tombs)
          await clearAfterDelete(ctx, diary, ownHex, covers, tombs)
          return { seq, ref: formatRef({ author: ownHex, seq }), changed: true, deleted: targets }
        }
        const seq = existingTombstone(raw, gone, targets)
        return { seq, ref: seq === null ? null : formatRef({ author: ownHex, seq }), changed: false, deleted: targets }
      }
    }
    const target = recordAt(raw, to.seq)
    if (target === null) throw new UsageError('referência inválida')
    if (target.type === rules.other || (rules.other === null && target.type !== kind)) throw new UsageError(rules.wrong)
    if (target.type !== kind) throw new UsageError(NOT_DELETABLE)
    if (kind === 'listing') {
      // Already tombstoned while its block is still readable (a local clear
      // that failed, or another device's tombstone replicated first).
      const gone = deletedSeqs(raw)
      if (gone.has(to.seq)) {
        const seq = existingTombstone(raw, gone, [to.seq])
        return { seq, ref: seq === null ? null : formatRef({ author: ownHex, seq }), changed: false, deleted: [to.seq] }
      }
      return listingTombstones(ctx, diary, ownHex, raw, to.seq)
    }
    let targets = [to.seq]
    // Every live show of that writer goes: shownRows takes the newest live
    // one, so removing only this one would bring an older one back.
    if (kind === 'testimonial-show') targets = [...new Set([to.seq, ...liveShowSeqs(raw, target.from)])].sort((a, b) => a - b)
    // Same for the rich profile: latest wins, so every live version goes.
    if (kind === 'profile-about' || kind === 'mood') targets = [...new Set([to.seq, ...liveSeqsOfType(raw, kind)])].sort((a, b) => a - b)
    if (kind === 'profile') {
      if (target.avatar === undefined && compatPair(target, recordAt(raw, to.seq + 1))) targets = [to.seq, to.seq + 1]
      else if (target.avatar !== undefined && compatPair(recordAt(raw, to.seq - 1), target)) targets = [to.seq - 1, to.seq]
    }
    const deleted = deletedSeqs(raw)
    // A post's live covers go with it, so their ranges are freed too;
    // `deleted` still answers the named target only (docs/rpc.md 5.33).
    const covers = kind === 'post' ? livePostExtras(raw, deleted, to.seq) : []
    const pending = targets.filter((seq) => !deleted.has(seq)).concat(covers)
    if (pending.length === 0) {
      const seq = existingTombstone(raw, deleted, targets)
      return { seq, ref: seq === null ? null : formatRef({ author: ownHex, seq }), changed: false, deleted: targets }
    }
    const declared = new Set(latestMediaCores(applyDeletes(raw), ownHex, Number.MAX_SAFE_INTEGER).map((c) => c.key))
    const live = liveMediaRefs(raw, targets.concat(covers))
    // One `at` for the whole append marks the tombstones of a pair as one.
    const at = nowIso()
    // A reader from before the 10-photo cap rejects a delete with more than
    // MAX_DELETE_RANGES ranges, so a post's ranges go in several tombstones
    // of one target, all in one append.
    const order = kind === 'post' ? pending.slice().reverse() : pending
    const tombs = order.map((seq) => {
      const media = descriptorsOf(recordAt(raw, seq))
        .filter((d) => declared.has(d.core) && !live.some((l) => overlaps(l, d)))
        .map((d) => ({ core: d.core, start: d.start, blocks: d.blocks }))
      // Later targets stay live until their own append succeeds.
      if (kind === 'post') live.push(...descriptorsOf(recordAt(raw, seq)))
      return buildRecord(() => deleteRecords(media.length > 0 ? { seq, at, media } : { seq, at }))
    })
    const records = (kind === 'post' ? tombs.reverse() : tombs).flat()
    // Orphaned previews of earlier deletes follow, up to four, while the
    // append still has room (the post's own tombstones always go first).
    if (kind === 'post') {
      const orphans = orphanTombstones({ entries: raw, ownHex }, deleted, pending, at, APPEND_MAX - records.length)
      records.push(...orphans.records)
      pending.push(...orphans.seqs)
    }
    let seq
    if (records.length <= APPEND_MAX) {
      seq = records.length === 1
        ? await appendOwn(ctx, diary, records[0])
        : await store.appendRecords(diary, records, ctx.limits)
    } else if (kind === 'post') {
      // A post is at most 3 tombstones, so they all go in the first append
      // (docs/rpc.md 5.33): a repeat after a failed later chunk finds the
      // post deleted and would never rebuild a missing range tombstone.
      // Its covers follow oldest first (`pending` order), so a chunk that
      // fails leaves only newer covers live, never the newest tombstoned
      // while an older one is live; a repeat finishes them.
      seq = await appendChunked(ctx, diary, records)
    } else {
      // Only a writer's many shows or many rich profile versions get here
      // (a profile pair is 2 tombstones). One append takes
      // at most APPEND_MAX records, so the tombstones go in chunks: every
      // other version first, newest first, and the targeted one's in the
      // last chunk. A chunk that fails throws like any failed write and the
      // client never resends by itself; while any show of that writer
      // remains, the target is still live (never cleared by sync), so a
      // repeat of the same ref reads its `from` again and finishes the rest.
      // A rich profile target is the newest version, so until the last
      // chunk readers still see it, and a repeat names it again.
      // Ordered by each record's own target, as a target may have several.
      const order = records.map((r, i) => i).sort((a, b) => {
        const sa = records[a].seq
        const sb = records[b].seq
        if (sa === sb) return a - b
        if (sa === to.seq) return 1
        if (sb === to.seq) return -1
        return sb - sa
      })
      seq = await appendChunked(ctx, diary, order.map((j) => records[j]))
    }
    await clearAfterDelete(ctx, diary, ownHex, pending, records)
    return { seq, ref: formatRef({ author: ownHex, seq }), changed: true, deleted: targets }
  })
}

// At most this many orphaned preview or description records are tombstoned per delete.
const MAX_ORPHAN_THUMBS = 4

// Live preview or description blocks whose post is deleted, ascending, up to
// MAX_ORPHAN_THUMBS, other than `skip`. Readers already hide their ranges
// (core lib/deletion.js); this only tombstones the records themselves, as
// the native member does.
function orphanThumbSeqs (raw, deleted, skip) {
  const out = []
  for (let i = 2; i < raw.length && out.length < MAX_ORPHAN_THUMBS; i++) {
    if (deleted.has(i) || skip.includes(i)) continue
    const copy = recordAt(raw, i)
    if (copy !== null && (copy.type === 'post-thumbs' || copy.type === 'post-alt') && deleted.has(copy.seq)) out.push(i)
  }
  return out
}

// The tombstones of the orphaned previews records, leading ones only while
// they fit in `room` records (never skipping one): { seqs, records }.
function orphanTombstones (ctxEntries, deleted, skip, at, room) {
  const seqs = []
  const records = []
  let left = room
  for (const seq of orphanThumbSeqs(ctxEntries.entries, deleted, skip)) {
    const tombs = coverTombstones(ctxEntries, [seq], at)
    if (tombs.length > left) break
    left -= tombs.length
    seqs.push(seq)
    records.push(...tombs)
  }
  return { seqs, records }
}

// The live `post-thumbs` block of post `postSeq`: the record right after it
// that names it (the writer appends both in one append), or null.
function liveThumbsSeq (raw, deleted, postSeq) {
  const i = postSeq + 1
  if (i >= raw.length || deleted.has(i)) return null
  const copy = recordAt(raw, i)
  return copy !== null && copy.type === 'post-thumbs' && copy.seq === postSeq ? i : null
}

// What goes with a deleted post: previews, descriptions, then live covers.
// Descriptions carry no media ranges.
function livePostExtras (raw, deleted, postSeq) {
  const thumbs = liveThumbsSeq(raw, deleted, postSeq)
  const alt = pickAlt(postSeq, (seq) => deleted.has(seq) ? null : recordAt(raw, seq))
  return (thumbs === null ? [] : [thumbs]).concat(alt === null ? [] : [alt.seq], liveCoverSeqs(raw, deleted, postSeq), liveEditBlocks(raw, deleted, postSeq))
}

// The validated, live copies of `entries` ({ seq, record } for the whole
// diary, null record for a tombstoned or invalid block), as editPlan reads
// them.
function liveCopies (entries, deleted) {
  const out = []
  for (const e of entries) {
    if (e === null || typeof e !== 'object') continue
    out.push({ seq: e.seq, record: deleted.has(e.seq) || e.record === null ? null : validRecordCopy(e.record, e.seq) })
  }
  return out
}

// The seqs of the live `post-edit` blocks naming post `postSeq`, ascending.
function liveEditBlocks (entries, deleted, postSeq) {
  return liveEditSeqs(liveCopies(entries, deleted), postSeq)
}

// The seqs of the live `post-cover` blocks naming post `postSeq`, ascending.
function liveCoverSeqs (entries, deleted, postSeq) {
  return coverBlocks(entries).filter(([p, seq]) => p === postSeq && !deleted.has(seq)).map(([, seq]) => seq)
}

// A listing goes with its live edits in one append (core listing.js
// deletePlan): each tombstone frees only the photos no surviving record
// shows.
async function listingTombstones (ctx, diary, ownHex, raw, seq) {
  let records
  try {
    records = listing.deletePlan(raw, seq, nowIso())
  } catch (err) {
    if (err instanceof TypeError && err.message === 'not-found') throw new UsageError(NOT_LISTING)
    throw new Error('registro inválido: ' + err.message)
  }
  records = declaredOnly(raw, ownHex, records)
  const targets = records.filter((r) => r.type === 'delete').map((r) => r.seq)
  const last = await appendAll(ctx, diary, records)
  await clearAfterDelete(ctx, diary, ownHex, targets, records)
  return { seq: last, ref: formatRef({ author: ownHex, seq: last }), changed: true, deleted: targets }
}

function postDelete (ctx, params) {
  return recordDelete(ctx, 'post', params)
}

function profileDelete (ctx, params) {
  return recordDelete(ctx, 'profile', params)
}

// ---- public share (docs/rpc.md 5.121 to 5.123) ----

const NOT_A_POST = 'o registro não é uma publicação'
const SHARE_LIMIT = 'limite de publicações na web atingido'
const NOT_SHARED = 'a publicação não está na web'

// Every stored block of the own diary (holes skipped), not only the present
// prefix: a tombstone or a share stored past a block not downloaded yet
// still counts.
async function heldDiary (diary, ownHex) {
  const { entries } = await store.readHeld(diary)
  return { entries, deleted: deletedSeqs(entries), ownHex, length: diary.length }
}

// Only a live post of the caller's own diary may be shared: a share is the
// author's consent to show it to people without an account. A target not
// held here (in a gap) is refused like any unreadable block.
function shareTarget ({ entries, deleted, ownHex, length }, to) {
  if (to.author !== ownHex || !(to.seq >= 1) || to.seq >= length) throw new UsageError('referência inválida')
  const entry = entries.find((e) => e.seq === to.seq)
  const target = entry === undefined ? null : validRecordCopy(entry.record, to.seq)
  if (target === null || deleted.has(to.seq)) throw new UsageError('referência inválida')
  if (target.type !== 'post') throw new UsageError(NOT_A_POST)
}

// Each valid post-share block as [post seq, share seq], tombstoned or not.
function shareBlocks (entries) {
  const out = []
  for (const { seq, record } of entries) {
    if (record === null || typeof record !== 'object' || record.type !== 'post-share') continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === 'post-share') out.push([copy.seq, seq])
  }
  return out
}

// The seqs of the post's live `post-share` blocks, ascending. Any live
// share counts and a tombstoned one never does: seeders never download a
// tombstoned block and every node clears it, so a replica may lack one, and
// it must not change the answer.
function liveShares ({ entries, deleted }, postSeq) {
  return shareBlocks(entries).filter(([p, seq]) => p === postSeq && !deleted.has(seq)).map(([, seq]) => seq)
}

// Each valid post-cover block as [post seq, cover seq, image], tombstoned or
// not.
function coverBlocks (entries) {
  const out = []
  for (const { seq, record } of entries) {
    if (record === null || typeof record !== 'object' || record.type !== 'post-cover') continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === 'post-cover') out.push([copy.seq, seq, copy.image])
  }
  return out
}

// The post's highest cover as the reader takes it (protocol section 2,
// "Public share"): { seq, image } while that block is live, else null, even
// when an older cover is still live.
function newestLiveCover ({ entries, deleted }, postSeq) {
  let newest = null
  for (const [p, seq, image] of coverBlocks(entries)) {
    if (p === postSeq && (newest === null || seq > newest.seq)) newest = { seq, image }
  }
  return newest === null || deleted.has(newest.seq) ? null : newest
}

// One tombstone per block in `seqs` (covers, or a post's previews record),
// each carrying the ranges it shows when the core is declared and no other
// live record shows them.
function coverTombstones ({ entries, ownHex }, seqs, at) {
  const declared = new Set(latestMediaCores(applyDeletes(entries), ownHex, Number.MAX_SAFE_INTEGER).map((c) => c.key))
  const live = liveMediaRefs(entries, seqs)
  const shown = new Map()
  for (const { seq, record } of entries) {
    if (!seqs.includes(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null) shown.set(seq, descriptorsOf(copy))
  }
  return seqs.slice().reverse().map((seq) => {
    const ds = shown.get(seq) || []
    const media = ds
      .filter((d) => declared.has(d.core) && !live.some((l) => overlaps(l, d)))
      .map((d) => ({ core: d.core, start: d.start, blocks: d.blocks }))
    // Only the last tombstone sharing a range may release it.
    live.push(...ds)
    return buildRecord(() => deleteRecords(media.length > 0 ? { seq, at, media } : { seq, at }))
  }).reverse().flat()
}

// Whether a new share of `postSeq`, appended after `entries`, is one the
// reader's bounded fold (foldShare, block order) keeps: a post it already
// holds always is, a new post only while the fold has room.
function shareRoom (entries, postSeq, maxPosts = POST_SHARES_PER_DIARY) {
  const map = new Map()
  for (const [p, seq] of shareBlocks(entries)) foldShare(map, p, seq, { maxPosts })
  return map.has(postSeq) || map.size < maxPosts
}

function postUncovered (ctx) {
  return withIdentity(ctx, ({ diary, ownHex }) => heldDiary(diary, ownHex)).then((held) => {
    // One fold of the share and cover blocks, the same answers as
    // liveShares and newestLiveCover, so a diary of many photo posts is not
    // rescanned once per post.
    const shared = new Set()
    for (const [p, seq] of shareBlocks(held.entries)) if (!held.deleted.has(seq)) shared.add(p)
    const newestCover = new Map()
    for (const [p, seq] of coverBlocks(held.entries)) if (!newestCover.has(p) || seq > newestCover.get(p)) newestCover.set(p, seq)
    const posts = []
    for (const { seq, record } of held.entries) {
      if (!shared.has(seq) || held.deleted.has(seq) || !record || record.type !== 'post' || !needsShareCover(record)) continue
      if (newestCover.has(seq) && !held.deleted.has(newestCover.get(seq))) continue
      posts.push({ seq, image: { ...shareCoverSource(record) } })
    }
    posts.sort((a, b) => a.seq - b.seq)
    return { posts: posts.slice(0, 8), more: posts.length > 8 }
  })
}

function postShared (ctx, { to }) {
  // Judged after the read, so a refusal never makes a borrowed read fall
  // back to the exclusive path.
  return withIdentity(ctx, ({ diary, ownHex }) => heldDiary(diary, ownHex)).then((held) => {
    shareTarget(held, to)
    const live = liveShares(held, to.seq)
    if (live.length === 0) return { shareSeq: null, cover: false }
    return { shareSeq: live[live.length - 1], cover: newestLiveCover(held, to.seq) !== null }
  })
}

// written: the highest appended block's seq, or null when nothing was written.
function postShare (ctx, { to }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const held = await heldDiary(diary, ownHex)
    shareTarget(held, to)
    const live = liveShares(held, to.seq)
    if (live.length > 0) return { shareSeq: live[live.length - 1], created: false, written: null }
    // A share the public page would never honour is not written.
    if (!shareRoom(held.entries, to.seq)) throw new UsageError(SHARE_LIMIT)
    const seq = await appendOwn(ctx, diary, buildRecord(() => postShareRecord({ seq: to.seq, at: nowIso() })))
    return { shareSeq: seq, created: true, written: seq }
  })
}

const NOT_EDITABLE = 'enquetes e eventos não podem ser editados'
const BAD_EDIT_TEXT = 'texto inválido'

// Replaces the text of the caller's own post `to` with a signed post-edit
// (docs/protocol.md "Post edit"). One append: the new edit and the
// tombstones of the post's older live edits; those blocks carry no media and
// are cleared like a deleted block. seq: the new edit's block; written: the
// last appended block's seq, or null when the text is already the current one.
function postEdit (ctx, { to, text }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const held = await heldDiary(diary, ownHex)
    if (to.author !== ownHex || !(to.seq >= 1) || to.seq >= held.length) throw new UsageError(BAD_REF)
    const copies = liveCopies(held.entries, held.deleted)
    const plan = editPlan({ copies, to: to.seq, length: held.length, text, at: nowIso() })
    const ref = formatRef({ author: ownHex, seq: to.seq })
    if (plan.refuse === 'bad-ref') throw new UsageError(BAD_REF)
    if (plan.refuse === 'not-a-post') throw new UsageError(NOT_A_POST)
    if (plan.refuse === 'not-editable') throw new UsageError(NOT_EDITABLE)
    if (plan.refuse === 'text') throw new UsageError(BAD_EDIT_TEXT)
    if (plan.unchanged === true) return { seq: plan.seq, ref, changed: false, written: null }
    const written = await appendAll(ctx, diary, plan.records)
    if (plan.supersede.length > 0) await clearAfterDelete(ctx, diary, ownHex, plan.supersede, plan.records)
    // The edit is the first record of the append, its tombstones follow.
    return { seq: written - (plan.records.length - 1), ref, changed: true, written }
  })
}

// One tombstone per live share (normally one), then one per live cover with
// its image range, in appends of at most APPEND_MAX. A chunk that fails is
// never retried: the error carries `written`, the highest block already
// stored, so the caller still pushes it. What is not yet tombstoned stays
// live: a repeat finishes it while the diary has room, and a diary that
// filled up can append nothing more. The share blocks are not cleared here:
// they carry no media, and their tombstones alone withdraw them; the cover
// blocks and ranges are, as a post deletion clears them.
function postUnshare (ctx, { to }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const held = await heldDiary(diary, ownHex)
    shareTarget(held, to)
    const live = liveShares(held, to.seq)
    const covers = liveCoverSeqs(held.entries, held.deleted, to.seq)
    if (live.length === 0 && covers.length === 0) return { ok: true, changed: false, written: null }
    const at = nowIso()
    const tombs = coverTombstones(held, covers, at)
    const records = live.map((seq) => buildRecord(() => deleteRecord({ seq, at }))).concat(tombs)
    let seq = null
    try {
      for (let i = 0; i < records.length; i += APPEND_MAX) seq = await appendAll(ctx, diary, records.slice(i, i + APPEND_MAX))
    } catch (err) {
      if (seq !== null && err !== null && typeof err === 'object') err.written = seq
      throw err
    }
    if (covers.length > 0) await clearAfterDelete(ctx, diary, ownHex, covers, tombs)
    return { ok: true, changed: true, written: seq }
  })
}

// A cover must show exactly its descriptor's sides: the reader checks only
// the descriptor, so the bytes are checked here, as for an avatar.
function stillCover (descriptor, bytes) {
  const s = stillImageSize(bytes, 'image/jpeg')
  return s !== null && s.width === descriptor.width && s.height === descriptor.height
}

// The cover rules on the held diary -> { same, old }: `same` the newest
// live cover when it already is `image`, else null; `old` the older live
// covers this call tombstones. The image must be its own upload: a range
// another live record shows would be freed by the cover's own tombstone
// otherwise, and a post's photos would go with its cover. Nor may it be a
// range a tombstone already freed (an old cover sent again while this
// device's clear failed or has not run): seeders cleared it for good.
function coverPlan (held, to, image) {
  shareTarget(held, to)
  if (liveShares(held, to.seq).length === 0) throw new UsageError(NOT_SHARED)
  // held.entries skips blocks not held here, so the post is found by seq,
  // never by index.
  const post = held.entries.find((e) => e.seq === to.seq)
  if (!hasPostStill(post === undefined ? null : validRecordCopy(post.record, to.seq))) throw new UsageError('referência inválida')
  const folded = new Map()
  for (const [p, seq] of coverBlocks(held.entries)) foldCover(folded, p, seq)
  if (!folded.has(to.seq) && folded.size >= POST_COVERS_PER_DIARY) throw new UsageError(SHARE_LIMIT)
  const newest = newestLiveCover(held, to.seq)
  const live = liveCoverSeqs(held.entries, held.deleted, to.seq)
  // Only a diary another writer left has more than one live cover. One
  // append takes APPEND_MAX records, so each call tombstones the oldest
  // ones that fit beside its own record, and a repeat continues. Oldest
  // first, as every cover tombstone here: a cover is never tombstoned while
  // an older one stays live, so once cleared blocks read as nothing the
  // highest cover left still is the one the reader takes.
  if (newest !== null && deepEqual(newest.image, image)) return { same: newest, old: live.filter((seq) => seq !== newest.seq).slice(0, APPEND_MAX) }
  if (liveMediaRefs(held.entries, []).concat(tombstonedRanges(held.entries)).some((l) => overlaps(l, image))) throw badMedia()
  return { same: null, old: live.slice(0, APPEND_MAX - 1) }
}

// docs/rpc.md 5.169. A cover equal to the newest live one reads no bytes
// (it may live in another device's media core) and only tombstones older
// live covers, if any. Otherwise the bytes are checked, then the older live
// covers are tombstoned with their ranges and the new cover appended, all in
// one append, so only the newest cover is live. Nothing is retried.
// written: the highest appended block's seq, or null when nothing was.
function postCover (ctx, params) {
  return coverWrite(ctx, params, false)
}

async function coverWrite (ctx, { to, image }, forceVerify) {
  const first = forceVerify ? null : await withIdentity(ctx, async ({ diary, ownHex }) => coverPlan(await heldDiary(diary, ownHex), to, image))
  if (first !== null && first.same !== null && first.old.length === 0) return { coverSeq: first.same.seq, created: false, written: null }
  const verified = first === null || first.same === null
  if (verified) await verifyMedia(ctx, [image], stillCover, validShareCover, 1)
  const r = await withIdentity(ctx, async ({ diary, ownHex }) => {
    const held = await heldDiary(diary, ownHex)
    const { same, old } = coverPlan(held, to, image)
    // The newest cover changed under a sync since the first read: the
    // bytes were never checked, so plan again with the check.
    if (same === null && !verified) return null
    if (same !== null && old.length === 0) return { coverSeq: same.seq, created: false, written: null }
    const tombs = coverTombstones(held, old, nowIso())
    const records = same !== null ? tombs : [...tombs, buildRecord(() => postCoverRecord({ seq: to.seq, image, at: nowIso() }))]
    const seq = await appendAll(ctx, diary, records)
    if (old.length > 0) await clearAfterDelete(ctx, diary, ownHex, old, tombs)
    return same !== null ? { coverSeq: same.seq, created: false, written: seq } : { coverSeq: seq, created: true, written: seq }
  })
  return r === null ? coverWrite(ctx, { to, image }, true) : r
}

// ---- likes / reposts ----

// The seq of the effective `type` record about `ref` (the last valid one,
// as engagementState replays them), or null when there never was one.
function lastEngagementSeq (entries, type, ref) {
  let last = null
  for (const { seq, record } of entries) {
    if (!(seq >= 1)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === type && formatRef(copy.to) === ref && (last === null || seq > last)) last = seq
  }
  return last
}

// Idempotent toggle of one engagement -> { seq, on, changed }: when the own
// diary is already in the requested state nothing is written and seq is that
// of the existing effective record (null if none ever). A self-target is
// allowed. `to` is the parsed { author, seq } reference.
async function engagementSet (ctx, type, make, { to, on }) {
  if (!(to.seq >= 1)) throw new UsageError('referência inválida')
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const entries = await store.readAll(diary)
    const ref = formatRef(to)
    const state = engagementState(entries)
    const current = type === 'like' ? isLiked(state, ref) : isReposted(state, ref)
    if (current === on) return { seq: lastEngagementSeq(entries, type, ref), on, changed: false }
    const record = buildRecord(() => make({ to, on }))
    return { seq: await appendOwn(ctx, diary, record), on, changed: true }
  })
}

function likeSet (ctx, params) {
  return engagementSet(ctx, 'like', likeRecord, params)
}

function repostSet (ctx, params) {
  return engagementSet(ctx, 'repost', repostRecord, params)
}

// Which of `refs` the own diary currently likes / reposts -> { liked,
// reposted }, each a subset of refs in request order. Works locked.
async function engagementRead (ctx, { refs }) {
  return withIdentity(ctx, async ({ diary }) => {
    const state = engagementState(await store.readAll(diary))
    return {
      liked: refs.filter((ref) => state.liked.has(ref.toLowerCase())),
      reposted: refs.filter((ref) => state.reposted.has(ref.toLowerCase()))
    }
  })
}

// ---- depoimentos (docs/protocol.md section 2, docs/rpc.md 5.100) ----

const TESTIMONIAL_SELF = 'não pode escrever um depoimento para si'
const TESTIMONIAL_NO_BOX = 'a pessoa ainda não recebe mensagens'
const TESTIMONIAL_TOO_LONG = 'texto muito longo'
const TESTIMONIAL_NOT_FOUND = 'depoimento não encontrado'

// The seqs of the live (not tombstoned) testimonial-show blocks of `from`
// in the own diary's raw entries, ascending.
function liveShowSeqs (raw, from) {
  const deleted = deletedSeqs(raw)
  const out = []
  for (const { seq, record } of raw) {
    if (deleted.has(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === 'testimonial-show' && copy.from === from) out.push(seq)
  }
  return out
}

// The live shows of the own diary -> Map 'from:seq' (the writer block) ->
// the show's seq (the newest one when several name the same block).
function liveShows (raw) {
  const deleted = deletedSeqs(raw)
  const out = new Map()
  for (const { seq, record } of raw) {
    if (deleted.has(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === 'testimonial-show') out.set(copy.from + ':' + copy.seq, seq)
  }
  return out
}

// recipient: { box, gen } of the recipient's newest dm-key (the session's DM
// lookup), box null when there is none. -> { seq, ref }.
async function testimonialWrite (ctx, { to, text, recipient }) {
  const key = String(to).toLowerCase()
  if (typeof text !== 'string' || charLength(text) > MAX_TESTIMONIAL) throw new UsageError(TESTIMONIAL_TOO_LONG)
  const self = (ownHex) => { if (key === ownHex) throw new UsageError(TESTIMONIAL_SELF) }
  // Self first: the own key needs no lookup and must not read as "no box".
  await withIdentity(ctx, async ({ ownHex }) => self(ownHex))
  if (recipient === null || typeof recipient !== 'object' || recipient.box === null || recipient.box === undefined) {
    throw new UsageError(TESTIMONIAL_NO_BOX)
  }
  if (!validTestimonialText(text)) throw new UsageError('registro inválido: malformed')
  const ownHex = await withIdentity(ctx, async ({ ownHex }) => ownHex)
  let sealed
  try {
    sealed = sealOffer({ from: ownHex, text, boxPk: recipient.box })
  } catch {
    // Only the recipient's key can fail here (the text and own key passed).
    throw new UsageError(TESTIMONIAL_NO_BOX)
  }
  const record = buildRecord(() => testimonialRecord({ to: key, gen: recipient.gen, hash: sealed.hash, box: sealed.box }))
  // publish re-reads the identity: a sign-out and a sign-in as someone else
  // in between would seal a commitment to the wrong author.
  return publish(ctx, record, (now) => { self(now); if (now !== ownHex) throw new UsageError(TESTIMONIAL_NO_BOX) })
}

// A writer block read from `from`'s diary, opened with `open(box, gen)`
// (the DM engine's in-memory pair) -> { text, nonce, at } when it is a valid
// testimonial from someone else to ownHex whose opened text and nonce match
// its commitment with `from` as the writer, else null: a block copied
// verbatim into another diary opens but does not match. Never throws.
function openTestimonialBlock (ownHex, from, seq, record, open) {
  try {
    if (from === ownHex) return null
    const copy = validRecordCopy(record, seq)
    if (copy === null || copy.type !== 'testimonial' || copy.to !== ownHex) return null
    const opened = open(copy.box, copy.gen)
    if (opened === null || typeof opened !== 'object') return null
    if (!isHex64(from) || commitment(from, opened.nonce, opened.text) !== copy.hash) return null
    return { text: opened.text, nonce: opened.nonce, at: copy.at }
  } catch {
    return null
  }
}

// The writer blocks already shown by a live show of the own diary, as
// 'from:seq' keys. Works locked.
async function testimonialShownKeys (ctx) {
  return withIdentity(ctx, async ({ diary }) => new Set(liveShows(await store.readRaw(diary)).keys()))
}

// blocks: [{ from, seq, record }] the writer blocks read for the seeder's
// pending pointers (in their order). -> rows { from, seq, text, at }: only
// those that open, match and are not shown yet, at most `max`, one per block.
function testimonialPendingRows (ownHex, blocks, shown, open, max) {
  const rows = []
  const seen = new Set()
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (rows.length >= max) break
    if (b === null || typeof b !== 'object' || !isHex64(b.from) || !Number.isSafeInteger(b.seq) || b.seq < 1) continue
    const id = b.from + ':' + b.seq
    if (seen.has(id) || shown.has(id)) continue
    seen.add(id)
    const opened = openTestimonialBlock(ownHex, b.from, b.seq, b.record, open)
    if (opened !== null) rows.push({ from: b.from, seq: b.seq, text: opened.text, at: opened.at })
  }
  return rows
}

// record: block `seq` of `from` as read now (null when unavailable). A
// writer block already shown by a live show answers that show; anything
// that does not open and match is TESTIMONIAL_NOT_FOUND, never why.
async function testimonialShow (ctx, { from, seq, record, open }) {
  const key = String(from).toLowerCase()
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const existing = liveShows(await store.readRaw(diary)).get(key + ':' + seq)
    if (existing !== undefined) return { seq: existing, ref: formatRef({ author: ownHex, seq: existing }), changed: false }
    const opened = openTestimonialBlock(ownHex, key, seq, record, open)
    if (opened === null) throw new UsageError(TESTIMONIAL_NOT_FOUND)
    const show = buildRecord(() => testimonialShowRecord({ from: key, seq, text: opened.text, nonce: opened.nonce }))
    const at = await appendOwn(ctx, diary, show)
    return { seq: at, ref: formatRef({ author: ownHex, seq: at }), changed: true }
  })
}

// The kind comes from the target: the own testimonial (revoke) or the own
// testimonial-show (remove, with every other live show of that writer).
// `about` (a key): the caller means to revoke its depoimento to that person,
// a ref it may have taken from an untrusted seeder index, so the live target
// must be a testimonial addressed to `about`, never a show or one to someone
// else.
async function testimonialDelete (ctx, { to, about }) {
  const kind = await withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (to.author !== ownHex || !(to.seq >= 1) || to.seq >= diary.length) throw new UsageError('referência inválida')
    const raw = await store.readRaw(diary)
    // A target already deleted and cleared: recordDelete answers its tombstone.
    if (to.seq < raw.length && raw[to.seq].record === null && deletedSeqs(raw).has(to.seq)) return 'testimonial'
    const target = recordAt(raw, to.seq)
    if (target === null || (target.type !== 'testimonial' && target.type !== 'testimonial-show')) throw new UsageError('referência inválida')
    if (about !== undefined && (target.type !== 'testimonial' || target.to !== String(about).toLowerCase())) throw new UsageError('referência inválida')
    return target.type
  })
  return recordDelete(ctx, kind, { to })
}

// ---- recados (docs/protocol.md, docs/rpc.md) ----

const SCRAP_SELF = 'não pode deixar recado para si'
const SCRAP_HIDE_SELF = 'não pode tirar o próprio recado da sua página'
const SCRAP_KINDS = ['scrap', 'scrap-hide', 'scrap-wall']

// The live (not tombstoned) records of the own diary's raw entries as
// { seq, record } copies, ascending.
function liveOwn (raw) {
  const deleted = deletedSeqs(raw)
  const out = []
  for (const { seq, record } of raw) {
    if (deleted.has(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null) out.push({ seq, record: copy })
  }
  return out
}

// The scrap record a write would append -> the record, or
// 'registro inválido: <reason>': the session builds it before any network
// read so a bad text is refused first, and scrapWrite builds it again with
// a fresh `at`.
function scrapDraft ({ to, text, replyTo = null }) {
  return buildRecord(() => scrapRecord({ to: String(to).toLowerCase(), text, replyTo }))
}

// writer: the identity the session checked the wall for; a sign-out and a
// sign-in as someone else in between is refused, never written under the
// other key. -> { seq, ref }.
async function scrapWrite (ctx, { to, text, replyTo = null, writer }) {
  const key = String(to).toLowerCase()
  const record = scrapDraft({ to: key, text, replyTo })
  return publish(ctx, record, (ownHex) => {
    if (key === ownHex) throw new UsageError(SCRAP_SELF)
    if (ownHex !== writer) throw new UsageError(store.LOCKED)
  })
}

// The page owner takes `from`'s scrap `seq` off its page. Not checked
// against the writer's block: a hide only ever removes something from the
// owner's own page, so a hide of a block that is no scrap to the owner hides
// nothing. A live hide of the same block answers it (changed: false).
async function scrapHide (ctx, { from, seq }) {
  const key = String(from).toLowerCase()
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (key === ownHex) throw new UsageError(SCRAP_HIDE_SELF)
    const existing = liveOwn(await store.readRaw(diary)).find((e) => e.record.type === 'scrap-hide' && e.record.from === key && e.record.seq === seq)
    if (existing !== undefined) return { seq: existing.seq, ref: formatRef({ author: ownHex, seq: existing.seq }), changed: false }
    const at = await appendOwn(ctx, diary, buildRecord(() => scrapHideRecord({ from: key, seq })))
    return { seq: at, ref: formatRef({ author: ownHex, seq: at }), changed: true }
  })
}

// Who may write on the own page. The effective wall (the live scrap-wall
// with the highest block) already saying `who` answers it (changed: false);
// with none, 'following' is the default but still written, so the choice is
// explicit on the page.
async function scrapWall (ctx, { who }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const walls = liveOwn(await store.readRaw(diary)).filter((e) => e.record.type === 'scrap-wall')
    const current = walls.length === 0 ? null : walls[walls.length - 1]
    if (current !== null && current.record.who === who) return { seq: current.seq, ref: formatRef({ author: ownHex, seq: current.seq }), changed: false }
    const at = await appendOwn(ctx, diary, buildRecord(() => scrapWallRecord({ who })))
    return { seq: at, ref: formatRef({ author: ownHex, seq: at }), changed: true }
  })
}

// Tombstones the own block `seq`: a scrap (the writer's 'Apagar recado'), a
// scrap-hide (undo a hide) or a scrap-wall (back to the previous wall). Any
// other type or a block that is not there answers 'referência inválida'; one
// already deleted answers its tombstone (recordDelete's result).
async function scrapDelete (ctx, { seq }) {
  let to = null
  const kind = await withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (!Number.isSafeInteger(seq) || seq < 1 || seq >= diary.length) throw new UsageError('referência inválida')
    to = { author: ownHex, seq }
    const raw = await store.readRaw(diary)
    if (seq < raw.length && raw[seq].record === null && deletedSeqs(raw).has(seq)) return 'scrap'
    const target = recordAt(raw, seq)
    if (target === null || !SCRAP_KINDS.includes(target.type)) throw new UsageError('referência inválida')
    return target.type
  })
  return recordDelete(ctx, kind, { to })
}

// ---- perfil rico (docs/protocol.md, docs/rpc.md) ----

// Appends `record` and tombstones every earlier live version of its type,
// so a version the author replaced cannot show
// again on a reader that missed the newer one. With up to APPEND_MAX - 1
// earlier versions everything is one append, the new record last. With more,
// the oldest tombstones go first in chunks and the newest earlier version's
// tombstone goes with the new record in the final append: a failed chunk
// leaves that version showing, never an older one or none, and a repeat
// finds fewer live versions and converges. A failed chunk throws with
// `written` (appendChunked). -> { seq, ref }.
async function publishLatest (ctx, record) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const prior = liveSeqsOfType(await store.readRaw(diary), record.type)
    return replaceLive(ctx, diary, ownHex, prior, record)
  })
}

async function replaceLive (ctx, diary, ownHex, prior, record) {
  const at = nowIso()
  const tombs = prior.map((seq) => buildRecord(() => deleteRecord({ seq, at })))
  const cut = Math.max(0, tombs.length - (APPEND_MAX - 1))
  let written = null
  let seq
  try {
    if (cut > 0) written = await appendChunked(ctx, diary, tombs.slice(0, cut))
    seq = await appendChunked(ctx, diary, [...tombs.slice(cut), record])
  } catch (err) {
    if (written !== null && err !== null && typeof err === 'object' && !Number.isSafeInteger(err.written)) err.written = written
    throw err
  }
  if (prior.length > 0) await clearAfterDelete(ctx, diary, ownHex, prior, tombs)
  return { seq, ref: formatRef({ author: ownHex, seq }) }
}

// Appends the own `profile-about` record: all seven fields, null for empty,
// the newest one replaces the older (publishLatest). A bad field is
// 'registro inválido: <reason>' (the session has already checked the
// shapes). -> { seq, ref }.
async function profileAbout (ctx, { about, city, work, studies, interests, birthday, theme }) {
  return publishLatest(ctx, buildRecord(() => profileAboutRecord({ about, city, work, studies, interests, birthday, theme })))
}

// Appends the own `mood` record (publishLatest); both fields '' clear it.
// -> { seq, ref }.
async function moodSet (ctx, { emoji, text = '' }) {
  return publishLatest(ctx, buildRecord(() => moodRecord({ emoji, text })))
}

// ---- fas e melhores amigos (docs/protocol.md, docs/rpc.md) ----

const FAN_SELF = 'não pode ser fã de si'
const TOP_SELF = 'não pode listar a si entre os melhores amigos'
const FAN_BLOCKED = 'você bloqueou esta pessoa'

// Appends the own `fan` record for `key` (follow-shaped, the last one per
// key wins). The record validator cannot see the writer, so self is refused
// here; a block only stops turning a fan mark ON (off always goes through,
// so a fan mark of someone blocked later can still be withdrawn). One
// record per call, no tombstones. -> { seq, ref }.
async function fanSet (ctx, { key, on }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (key === ownHex) throw new UsageError(FAN_SELF)
    if (on && (await memberBlocks(ctx.storage)).has(key)) throw new UsageError(FAN_BLOCKED)
    const seq = await appendOwn(ctx, diary, buildRecord(() => fanRecord({ key, on })))
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

// Enquetes (docs/rpc.md): the own public vote on the diary poll `to`
// ({ author, seq }). Whether `to` is a live poll post, pick one of its
// options and its author not blocked is the session's check (a diary.peek);
// the block is re-checked here on the chain. One record, never retried.
// -> { seq }.
async function choiceSet (ctx, { to, pick }) {
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    if (pick !== null && (await memberBlocks(ctx.storage)).has(to.author)) throw new UsageError(FAN_BLOCKED)
    return { seq: await appendOwn(ctx, diary, buildRecord(() => choiceRecord({ to, pick }))) }
  })
}

// The own live pick on the diary poll `to`, from the own diary alone ->
// { pick, seq } (both null without one). The poll's option count is not
// read here: a pick is checked against POLL_MAX, as this node writes only
// picks it checked against the poll itself.
async function choiceMine (ctx, { to }) {
  return withIdentity(ctx, async ({ diary }) => {
    const live = livePick({ entries: await store.readAll(diary), poll: to, count: POLL_MAX })
    return live === null ? { pick: null, seq: null } : { pick: live.pick, seq: live.seq }
  })
}

// The keys of the newest live `top-friends` record in the raw entries of the
// own diary, [] when there is none.
function latestTopKeys (raw) {
  const live = liveSeqsOfType(raw, 'top-friends')
  if (live.length === 0) return []
  const seq = live[live.length - 1]
  const copy = validRecordCopy(raw[seq].record, seq)
  return copy !== null && Array.isArray(copy.keys) ? [...copy.keys] : []
}

// The keys of the own list in effect (the newest live `top-friends`), [] for
// none or a diary with no block yet. Read only: the session uses it to let a
// person already listed stay when the owner blocks them later.
async function ownTopKeys (ctx) {
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) return []
    return latestTopKeys(await store.readRaw(diary))
  })
}

// Appends the own `top-friends` record (publishLatest: every earlier live
// version is tombstoned), [] clears the list. Self is refused, and so is a
// person this member blocked in `keys` unless that key is already in the
// list in effect (blocking someone already listed must not lock the list:
// they may stay, or be dropped). Nothing written on a refusal. -> { seq, ref }.
async function topSet (ctx, { keys }) {
  const { ownHex, blocked, listed } = await withIdentity(ctx, async ({ diary, ownHex }) => ({
    ownHex,
    blocked: await memberBlocks(ctx.storage),
    listed: new Set(diary.length === 0 ? [] : latestTopKeys(await store.readRaw(diary)))
  }))
  if (keys.includes(ownHex)) throw new UsageError(TOP_SELF)
  if (keys.some((k) => blocked.has(k) && !listed.has(k))) throw new UsageError(FAN_BLOCKED)
  return publishLatest(ctx, buildRecord(() => topFriendsRecord({ keys })))
}

// ---- visitas (docs/rpc.md visits.*) ----

// The own switch in effect: the newest live `visits` record of the own
// diary -> { on, at, seq } ({ on: false, at: null, seq: null } for none).
async function visitsState (ctx) {
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) return { on: false, at: null, seq: null }
    const raw = await store.readRaw(diary)
    const live = liveSeqsOfType(raw, 'visits')
    if (live.length === 0) return { on: false, at: null, seq: null }
    const seq = live[live.length - 1]
    const copy = validRecordCopy(raw[seq].record, seq)
    if (copy === null || typeof copy.on !== 'boolean') return { on: false, at: null, seq: null }
    return { on: copy.on, at: copy.at, seq }
  })
}

// Appends the own `visits` record (publishLatest: every earlier live
// version is tombstoned). -> { seq, ref }.
async function visitsSet (ctx, { on }) {
  return publishLatest(ctx, buildRecord(() => visitsRecord({ on: on === true })))
}

// A show flag (groups-show, search-show): shown when no live record, the
// newest live one decides, and repeating the current value writes nothing.
async function showChoice (ctx, type, recordOf, on) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const raw = await store.readRaw(diary)
    const prior = liveSeqsOfType(raw, type)
    const current = prior.length ? prior[prior.length - 1] : null
    const shown = current === null || raw[current].record.on
    if (shown === on) return { seq: current, on, changed: false }
    const { seq } = await replaceLive(ctx, diary, ownHex, prior, buildRecord(() => recordOf({ on })))
    return { seq, on, changed: true }
  })
}

async function groupsShow (ctx, { on }) {
  return showChoice(ctx, 'groups-show', groupsShowRecord, on)
}

async function searchShow (ctx, { on }) {
  return showChoice(ctx, 'search-show', searchShowRecord, on)
}

// The own search-show choice from the local diary: { on, seq }, on true and
// seq null with no live record.
async function searchState (ctx) {
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) return { on: true, seq: null }
    const raw = await store.readRaw(diary)
    const live = liveSeqsOfType(raw, 'search-show')
    if (live.length === 0) return { on: true, seq: null }
    const seq = live[live.length - 1]
    return { on: raw[seq].record.on !== false, seq }
  })
}

// ---- varandinha (docs/rpc.md garden.*) ----

const GARDEN_OFF_PLAY = 'ligue a Varandinha para jogar'
const GARDEN_SAVES_FULL = 'você já cuidou da varanda o máximo de vezes por hoje'
const GARDEN_BAD_PLAY = 'jogada inválida'
const GARDEN_HELP_SELF = 'não dá para regar a própria varanda'
const GARDEN_OFF_HELP = 'ligue a Varandinha para regar'
const GARDEN_NOT_FOLLOWING = 'você só rega a varanda de quem você segue'
const GARDEN_SAME_DAY = 'você já regou esta varanda hoje'
const GARDEN_HELPS_FULL = 'você já regou o máximo de varandas por hoje'
const GARDEN_STALL_CLOSED = 'a barraquinha só abre aos sábados'
const GARDEN_GIFT_SELF = 'não dá para dar um mimo para si'
const GARDEN_GIFT_NOT_FOLLOWING = 'você só dá mimos para quem você segue'
const GARDEN_GIFT_SAME_DAY = 'você já deu um mimo para esta pessoa hoje'
const GARDEN_GIFTS_FULL = 'você já deu o máximo de mimos por hoje'
const GARDEN_NOT_RIPE = 'este vaso ainda não está pronto'
const GARDEN_GIFT_GONE = 'este mimo não está mais disponível'
const GARDEN_TAKES_FULL = 'você já aceitou o máximo de mimos por hoje'
const GARDEN_NOT_GIFT = 'este registro não é um mimo seu'
// docs/protocol.md section 2: an honest take prunes own takes dated more
// than eight days ago.
const GARDEN_TAKE_KEEP_MS = 691200000

// The own game blocks of the raw entries, read once: whether the newest live
// `garden` flag is on and its seq (onSeq, null when off or none), and every
// live `garden-state`, `garden-help`, `garden-decor`, `garden-gift` and
// `garden-take` copy as { seq, record }, ascending. A copy that fails
// validRecordCopy is skipped.
function gardenBlocks (raw) {
  const deleted = deletedSeqs(raw)
  let flag = null
  let flagSeq = null
  const states = []
  const helps = []
  const decors = []
  const gifts = []
  const takes = []
  for (const { seq, record } of raw) {
    if (deleted.has(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy === null) continue
    if (copy.type === 'garden') {
      flag = copy
      flagSeq = seq
    } else if (copy.type === 'garden-state') states.push({ seq, record: copy })
    else if (copy.type === 'garden-help') helps.push({ seq, record: copy })
    else if (copy.type === 'garden-decor') decors.push({ seq, record: copy })
    else if (copy.type === 'garden-gift') gifts.push({ seq, record: copy })
    else if (copy.type === 'garden-take') takes.push({ seq, record: copy })
  }
  const on = flag !== null && flag.on === true
  return { on, onSeq: on ? flagSeq : null, states, helps, decors, gifts, takes }
}

async function readGarden (diary) {
  return gardenBlocks(diary.length === 0 ? [] : await store.readRaw(diary))
}

// The own balcony -> { on, state, savesToday, helpsToday, given } (docs/rpc.md
// 5.158). A state dated after today counts as today's (its n); one
// saveOrdinal cannot read, or an unreadable clock, reads as every save
// spent, never as a fresh budget, and an unreadable clock reads every help
// spent.
async function gardenOwn (ctx, now) {
  const g = await withIdentity(ctx, ({ diary }) => readGarden(diary))
  const last = g.states.length === 0 ? null : g.states[g.states.length - 1]
  const state = last === null ? null : { seq: last.seq, pots: last.record.pots, n: last.record.n, at: last.record.at }
  const n = garden.saveOrdinal(last === null ? null : last.record, now)
  const today = garden.dayStart(now)
  const helps = g.helps.map((h) => ({ seq: h.seq, to: h.record.to, pot: h.record.pot, at: h.record.at, ms: Date.parse(h.record.at) }))
  const helpsToday = Number.isNaN(today) ? garden.GARDEN_HELPS_DAILY_MAX : helps.filter((h) => h.ms >= today).length
  const given = helps
    .filter((h) => h.ms >= now - garden.GARDEN_HELP_WINDOW_MS && h.ms <= now + garden.GARDEN_MAX_FUTURE_MS)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, garden.GARDEN_HELP_ROWS)
    .map(({ seq, to, pot, at }) => ({ seq, to, pot, at }))
  return {
    on: g.on,
    state,
    savesToday: n === null ? garden.GARDEN_SAVES_DAILY_MAX : n - 1,
    helpsToday,
    given
  }
}

// Opts in (publishLatest). The session compares with gardenOwn first and
// calls it only when the flag is not already on. -> { seq, ref }.
async function gardenSet (ctx) {
  return publishLatest(ctx, buildRecord(() => gardenRecord({ on: true })))
}

// Leaves the game: tombstones every live garden-state, garden-help,
// garden-decor, garden-gift and garden-take, oldest first, then writes the
// off flag LAST, so a leave cut short still reads on and a repeat re-reads
// the live blocks and converges. -> { seq, ref } of the flag, or null when
// there was nothing to do (flag not on, nothing live).
async function gardenLeave (ctx) {
  const done = await withIdentity(ctx, async ({ diary, ownHex }) => {
    const g = await readGarden(diary)
    const live = [...g.states, ...g.helps, ...g.decors, ...g.gifts, ...g.takes]
    if (!g.on && live.length === 0) return null
    const seqs = live.map((e) => e.seq).sort((a, b) => a - b)
    if (seqs.length === 0) return { last: null }
    const at = nowIso()
    const tombs = seqs.map((seq) => buildRecord(() => deleteRecord({ seq, at })))
    const last = await appendChunked(ctx, diary, tombs)
    await clearAfterDelete(ctx, diary, ownHex, seqs, tombs)
    return { last }
  })
  if (done === null) return null
  try {
    return await publishLatest(ctx, buildRecord(() => gardenRecord({ on: false })))
  } catch (err) {
    if (done.last !== null && err !== null && typeof err === 'object' && !Number.isSafeInteger(err.written)) err.written = done.last
    throw err
  }
}

// One play session saved as one garden-state (publishLatest: the previous
// state's tombstone and the new state in one append). received is the
// caller's bound on the neighbours' helps; this op never peeks.
// -> { seq, ref, state: { seq, pots, n, at } }.
async function gardenPlay (ctx, { acts, now, received }) {
  const { n, pots } = await withIdentity(ctx, async ({ diary, ownHex }) => {
    const g = await readGarden(diary)
    if (!g.on) throw new UsageError(GARDEN_OFF_PLAY)
    const prev = g.states.length === 0 ? null : g.states[g.states.length - 1].record
    const n = garden.saveOrdinal(prev, now)
    if (n === null) throw new UsageError(GARDEN_SAVES_FULL)
    const given = garden.foldGiven({ self: ownHex, pots: prev === null ? null : prev.pots, given: g.helps, now }).perPot
    const r = garden.applyActs(prev, acts, now, { received, given })
    if (r === null || typeof r !== 'object' || r.ok !== true) throw new UsageError(GARDEN_BAD_PLAY)
    return { n, pots: r.state.pots }
  })
  const at = new Date(now).toISOString()
  const { seq, ref } = await publishLatest(ctx, buildRecord(() => gardenStateRecord({ pots, n, at })))
  return { seq, ref, state: { seq, pots, n, at } }
}

function helpRefusal (reason) {
  if (reason === 'self') return GARDEN_HELP_SELF
  if (reason === 'not-following') return GARDEN_NOT_FOLLOWING
  if (reason === 'same-day') return GARDEN_SAME_DAY
  if (reason === 'daily') return GARDEN_HELPS_FULL
  return GARDEN_BAD_PLAY
}

// The help checks over one open own diary -> the own game blocks, or a
// UsageError. Follows come from the diary's live `follow` records, not kv
// follows: a reader counts a help only with the helper's follow block, and a
// queued follow op is not in the diary yet.
async function checkHelp (diary, ownHex, { to, writer, now }) {
  if (ownHex !== writer) throw new UsageError(store.LOCKED)
  if (to === ownHex) throw new UsageError(GARDEN_HELP_SELF)
  const g = await readGarden(diary)
  if (!g.on) throw new UsageError(GARDEN_OFF_HELP)
  const follows = new Set(diary.length === 0 ? [] : followSet(await store.readAll(diary), ownHex))
  const own = g.helps.map((h) => ({ to: h.record.to, at: h.record.at }))
  const verdict = garden.helpAllowed({ self: ownHex, to, follows, own, now })
  if (verdict.ok !== true) throw new UsageError(helpRefusal(verdict.reason))
  return g
}

// gardenHelp's checks alone, writing nothing (the session runs them before
// its peek of the owner). -> undefined, or gardenHelp's UsageError.
async function gardenHelpCheck (ctx, { to, writer, now }) {
  await withIdentity(ctx, ({ diary, ownHex }) => checkHelp(diary, ownHex, { to, writer, now }))
}

const isGardenSeq = (v) => Number.isSafeInteger(v) && v >= 1

// The owner blocks a help target check peeks, from the seeder's
// /index/garden/<owner> answer: blocks 1 and 2 (a page roster) and the two
// pointers, ascending. -> seqs, or null when the answer is indexing or
// malformed (the session fails closed).
function gardenTargetSeqs (index) {
  if (index === null || typeof index !== 'object' || index.indexing === true) return null
  const { on, state } = index
  if ((on !== null && !isGardenSeq(on)) || (state !== null && !isGardenSeq(state))) return null
  const wanted = new Set([1, 2])
  if (on !== null) wanted.add(on)
  if (state !== null) wanted.add(state)
  return [...wanted].sort((a, b) => a - b)
}

// Judges whether a target's balcony is open, from the same index answer and
// peek as gardenTargetVerdict, with no pot check (a mimo goes to the person,
// not to a pot). -> null (an opted-in member), 'page', 'off' or
// 'unavailable' (anything the peek did not prove).
function gardenOpenVerdict (index, peek, now) {
  const { on } = index
  if (peek.entries.some((e) => e.seq <= 2 && e.record.type === 'page-roster')) return 'page'
  if ([1, 2].some((q) => q < peek.length && peek.missing.includes(q))) return 'unavailable'
  if (on === null) return 'off'
  const flag = peek.entries.find((e) => e.seq === on)
  if (flag === undefined || flag.record.type !== 'garden') return 'unavailable'
  // Readers drop a flag dated past MAX_FUTURE (foldBalcony).
  if (flag.record.on !== true || !(Date.parse(flag.record.at) <= now + garden.GARDEN_MAX_FUTURE_MS)) return 'off'
  return null
}

// Judges a help target from the index answer and the verified peek of the
// gardenTargetSeqs blocks (`{ entries: [{ seq, record }], missing, length }`).
// -> null (a planted, growing pot of an opted-in member), 'page', 'off',
// 'no-plant' or 'unavailable' (anything the peek did not prove).
function gardenTargetVerdict (index, peek, pot, now) {
  const open = gardenOpenVerdict(index, peek, now)
  if (open !== null) return open
  const { on, state } = index
  const at = (seq) => peek.entries.find((e) => e.seq === seq)
  const ahead = now + garden.GARDEN_MAX_FUTURE_MS
  if (state === null) return 'no-plant'
  // Readers drop a state dated past MAX_FUTURE (foldBalcony).
  // An honest diary's live state follows its live on flag: a leave
  // tombstones every state before the off flag, a rejoin writes a new flag.
  if (state < on) return 'unavailable'
  const s = at(state)
  if (s === undefined || s.record.type !== 'garden-state' || !Array.isArray(s.record.pots)) return 'unavailable'
  if (!(Date.parse(s.record.at) <= ahead)) return 'no-plant'
  const p = s.record.pots[pot]
  if (p === null || p === undefined || !(Date.parse(p.at) <= now)) return 'no-plant'
  const view = garden.potView(p, now)
  if (view === null || view.ripe) return 'no-plant'
  return null
}

// Waters pot `pot` of `to`'s balcony: one append of the tombstones of the own
// helps older than the window (oldest first, at most APPEND_MAX - 1) and the
// new garden-help last. The pot check against the owner's balcony is the
// session's. -> { seq, ref }.
async function gardenHelp (ctx, { to, pot, writer, now }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const g = await checkHelp(diary, ownHex, { to, writer, now })
    const cutoff = now - garden.GARDEN_HELP_WINDOW_MS
    const old = g.helps.filter((h) => {
      const ms = Date.parse(h.record.at)
      return !Number.isFinite(ms) || ms < cutoff
    }).slice(0, APPEND_MAX - 1)
    const at = new Date(now).toISOString()
    const tombs = old.map((h) => buildRecord(() => deleteRecord({ seq: h.seq, at })))
    const seq = await appendChunked(ctx, diary, [...tombs, buildRecord(() => gardenHelpRecord({ to, pot, at }))])
    if (old.length > 0) await clearAfterDelete(ctx, diary, ownHex, old.map((h) => h.seq), tombs)
    return { seq, ref: formatRef({ author: ownHex, seq }) }
  })
}

// The own live takes above the live on flag: one at or below it was left by
// an older join, so it neither shows, nor answers taken, nor counts toward
// the day.
function takesAbove (g) {
  return g.onSeq === null ? [] : g.takes.filter((e) => e.seq > g.onSeq)
}

// The own Barraquinha -> { open, decor, giftsToday, takesToday, gave, takes }.
// An unreadable clock reads both budgets spent and the stall closed, never a
// fresh budget. takesToday counts what gardenTake's daily check counts.
async function gardenStallOwn (ctx, now) {
  const g = await withIdentity(ctx, ({ diary }) => readGarden(diary))
  const today = garden.dayStart(now)
  const blind = Number.isNaN(today)
  const gifts = g.gifts.map((e) => ({ seq: e.seq, to: e.record.to, item: e.record.item, at: e.record.at, ms: Date.parse(e.record.at) }))
  const takes = takesAbove(g).map((e) => ({ seq: e.seq, from: e.record.from, gseq: e.record.seq, at: e.record.at, ms: Date.parse(e.record.at) }))
  const out = {
    open: !blind && garden.stallDay(now),
    decor: null,
    giftsToday: blind ? garden.GARDEN_GIFTS_DAILY_MAX : gifts.filter((e) => e.ms >= today).length,
    takesToday: blind ? garden.GARDEN_TAKES_DAILY_MAX : takes.filter((e) => e.ms >= today).length,
    gave: [],
    takes: []
  }
  if (!g.on) return out
  const decor = g.decors.length === 0 ? null : g.decors[g.decors.length - 1]
  if (decor !== null && decor.seq > g.onSeq) out.decor = { seq: decor.seq, items: decor.record.items }
  // A gift that counts toward giftsToday is always listed, so garden.drop
  // can take it back even when offerListable drops it (dated too far ahead).
  out.gave = gifts
    .filter((e) => garden.offerListable(e.ms, now) || (!blind && e.ms >= today))
    .sort((a, b) => b.seq - a.seq)
    .slice(0, garden.GARDEN_GIFT_ROWS)
    .map(({ seq, to, item, at }) => ({ seq, to, item, at }))
  out.takes = takes
    .filter((e) => e.ms >= now - GARDEN_TAKE_KEEP_MS)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, garden.GARDEN_TAKE_ROWS)
    .map(({ seq, from, gseq, at }) => ({ seq, from, gseq, at }))
  return out
}

// Sets the enfeites (publishLatest: every earlier live garden-decor goes).
// -> { seq, ref, items }.
async function gardenDecor (ctx, { items }) {
  await withIdentity(ctx, async ({ diary }) => {
    if (!(await readGarden(diary)).on) throw new UsageError(GARDEN_OFF_PLAY)
  })
  const record = buildRecord(() => gardenDecorRecord({ items }))
  const { seq, ref } = await publishLatest(ctx, record)
  return { seq, ref, items: record.items.slice() }
}

function giveRefusal (reason) {
  if (reason === 'self') return GARDEN_GIFT_SELF
  if (reason === 'not-following') return GARDEN_GIFT_NOT_FOLLOWING
  if (reason === 'closed') return GARDEN_STALL_CLOSED
  if (reason === 'same-day') return GARDEN_GIFT_SAME_DAY
  if (reason === 'daily') return GARDEN_GIFTS_FULL
  return GARDEN_BAD_PLAY
}

// The give checks over one open own diary -> { g, n, pots, item }, or a
// UsageError. Follows come from the diary's live `follow` records, as in
// checkHelp. A give needs a save ordinal: a gift whose pot stays planted
// could be harvested or given again.
async function checkGive (diary, ownHex, { to, pot, writer, now, received }) {
  if (ownHex !== writer) throw new UsageError(store.LOCKED)
  if (to === ownHex) throw new UsageError(GARDEN_GIFT_SELF)
  const g = await readGarden(diary)
  if (!g.on) throw new UsageError(GARDEN_OFF_PLAY)
  const follows = new Set(diary.length === 0 ? [] : followSet(await store.readAll(diary), ownHex))
  const own = g.gifts.map((e) => ({ to: e.record.to, at: e.record.at }))
  const verdict = garden.giveAllowed({ self: ownHex, to, follows, own, now })
  if (verdict.ok !== true) throw new UsageError(giveRefusal(verdict.reason))
  const prev = g.states.length === 0 ? null : g.states[g.states.length - 1].record
  const n = garden.saveOrdinal(prev, now)
  if (n === null) throw new UsageError(GARDEN_SAVES_FULL)
  const given = garden.foldGiven({ self: ownHex, pots: prev === null ? null : prev.pots, given: g.helps, now }).perPot
  const r = garden.applyGive(prev, pot, now, { received, given })
  if (r === null || typeof r !== 'object' || r.ok !== true) {
    throw new UsageError(r !== null && typeof r === 'object' && (r.reason === 'empty' || r.reason === 'not-ripe') ? GARDEN_NOT_RIPE : GARDEN_BAD_PLAY)
  }
  return { g, n, pots: r.state.pots, item: r.item }
}

// gardenGive's checks alone, writing nothing. -> undefined, or gardenGive's
// UsageError.
async function gardenGiveCheck (ctx, args) {
  await withIdentity(ctx, ({ diary, ownHex }) => checkGive(diary, ownHex, args))
}

// Gives ripe pot `pot` to `to` as a mimo. The final append is ONE atomic
// write: tombstones of own gifts whose week ended (oldest first, at most
// APPEND_MAX - 3), the newest prior state's tombstone, the emptied state and
// the gift last, so a failed append leaves the previous balcony and no gift.
// Older live states, if any, are tombstoned first in earlier chunks, as
// publishLatest does: no old state stays live.
// -> { seq, ref, state: { seq, pots, n, at } }, seq and ref the gift's.
async function gardenGive (ctx, args) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const { g, n, pots, item } = await checkGive(diary, ownHex, args)
    const { to, now } = args
    const at = new Date(now).toISOString()
    const ended = g.gifts
      .filter((e) => garden.dayStart(Date.parse(e.record.at)) + garden.GARDEN_STALL_WINDOW_MS <= now)
      .slice(0, APPEND_MAX - 3)
    const older = g.states.slice(0, -1)
    const newest = g.states.slice(-1)
    const tomb = (e) => buildRecord(() => deleteRecord({ seq: e.seq, at }))
    const olderTombs = older.map(tomb)
    const finalTombs = [...ended, ...newest].map(tomb)
    const state = buildRecord(() => gardenStateRecord({ pots, n, at }))
    const gift = buildRecord(() => gardenGiftRecord({ to, item, at }))
    let written = null
    let seq
    try {
      if (olderTombs.length > 0) written = await appendChunked(ctx, diary, olderTombs)
      seq = await appendAll(ctx, diary, [...finalTombs, state, gift])
    } catch (err) {
      if (written !== null && err !== null && typeof err === 'object' && !Number.isSafeInteger(err.written)) err.written = written
      throw err
    }
    const gone = [...older, ...ended, ...newest].map((e) => e.seq)
    if (gone.length > 0) await clearAfterDelete(ctx, diary, ownHex, gone, [...olderTombs, ...finalTombs])
    return { seq, ref: formatRef({ author: ownHex, seq }), state: { seq: seq - 1, pots, n, at } }
  })
}

function takeRefusal (reason) {
  if (reason === 'self' || reason === 'not-found' || reason === 'expired') return GARDEN_GIFT_GONE
  if (reason === 'daily') return GARDEN_TAKES_FULL
  return GARDEN_BAD_PLAY
}

// Accepts the mimo at block `seq` of `from` (`record` that block as peeked
// now, null when unavailable). A live take above the on flag already naming
// it answers that take and writes nothing. Else one append: tombstones of
// own takes at or below the on flag or dated more than eight days ago
// (oldest first, at most APPEND_MAX - 1), then the take last.
// -> { seq, ref, changed }.
async function gardenTake (ctx, { from, seq, record, now }) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const g = await readGarden(diary)
    if (!g.on) throw new UsageError(GARDEN_OFF_PLAY)
    const above = takesAbove(g)
    const existing = above.find((e) => e.record.from === from && e.record.seq === seq)
    if (existing !== undefined) return { seq: existing.seq, ref: formatRef({ author: ownHex, seq: existing.seq }), changed: false }
    const own = above.map((e) => ({ from: e.record.from, seq: e.record.seq, at: e.record.at }))
    const verdict = garden.takeAllowed({ self: ownHex, from, seq, gift: record, own, now })
    if (verdict.ok !== true) throw new UsageError(takeRefusal(verdict.reason))
    const cutoff = now - GARDEN_TAKE_KEEP_MS
    const old = g.takes
      .filter((e) => e.seq <= g.onSeq || !(Date.parse(e.record.at) >= cutoff))
      .slice(0, APPEND_MAX - 1)
    const at = new Date(now).toISOString()
    const tombs = old.map((e) => buildRecord(() => deleteRecord({ seq: e.seq, at })))
    const taken = await appendAll(ctx, diary, [...tombs, buildRecord(() => gardenTakeRecord({ from, seq, at }))])
    if (old.length > 0) await clearAfterDelete(ctx, diary, ownHex, old.map((e) => e.seq), tombs)
    return { seq: taken, ref: formatRef({ author: ownHex, seq: taken }), changed: true }
  })
}

// Tombstones the own live garden-gift (kind 'gift') or garden-take (kind
// 'take') at `seq`. Needs neither the flag nor a seeder, so a member can
// always take a mimo back. -> { seq, deleted: [seq] }.
async function gardenDrop (ctx, { kind, seq }) {
  const type = kind === 'gift' ? 'garden-gift' : kind === 'take' ? 'garden-take' : null
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (type === null || !Number.isSafeInteger(seq) || seq < 1 || seq >= diary.length) throw new UsageError(GARDEN_NOT_GIFT)
    const raw = await store.readRaw(diary)
    const target = deletedSeqs(raw).has(seq) ? null : recordAt(raw, seq)
    if (target === null || target.type !== type) throw new UsageError(GARDEN_NOT_GIFT)
    const tomb = buildRecord(() => deleteRecord({ seq, at: nowIso() }))
    const at = await appendOwn(ctx, diary, tomb)
    await clearAfterDelete(ctx, diary, ownHex, [seq], [tomb])
    return { seq: at, deleted: [seq] }
  })
}

const NOTHING_TO_DELETE = 'nada para apagar'

// The seqs of the live (not tombstoned) blocks of `type` in the own diary's
// raw entries, ascending.
function liveSeqsOfType (raw, type) {
  const deleted = deletedSeqs(raw)
  const out = []
  for (const { seq, record } of raw) {
    if (deleted.has(seq)) continue
    const copy = validRecordCopy(record, seq)
    if (copy !== null && copy.type === type) out.push(seq)
  }
  return out
}

// Tombstones every live `profile-about` (kind 'about') or `mood` (kind
// 'mood') of the own diary, so no older version shows again ->
// recordDelete's { seq, ref, changed, deleted }. With none live it answers
// NOTHING_TO_DELETE and writes nothing.
async function profileExtraDelete (ctx, { kind }) {
  const type = kind === 'about' ? 'profile-about' : kind === 'mood' ? 'mood' : null
  if (type === null) throw new UsageError('parâmetro inválido: kind')
  let to = null
  await withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const live = liveSeqsOfType(await store.readRaw(diary), type)
    if (live.length === 0) throw new UsageError(NOTHING_TO_DELETE)
    to = { author: ownHex, seq: live[live.length - 1] }
  })
  return recordDelete(ctx, type, { to })
}

// ---- media ----

function badMedia () {
  return new UsageError(store.MEDIA_INVALID)
}

// SHA-256 (WebCrypto) of the concatenated chunks, lowercase hex.
async function sha256Hex (chunks) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle
  if (!subtle) throw new Error('WebCrypto indisponível')
  const digest = await subtle.digest('SHA-256', b4a.concat(chunks))
  return hex(new Uint8Array(digest))
}

function mediaKeyPairOf (ctx) {
  return ctx.mediaKeyPair === undefined ? null : ctx.mediaKeyPair
}

// This device's media core, open and unlocked for `fn`: created with the
// header naming the own diary when new, checked to name it when not, and
// recorded in kv mediaCores. Never the diary key.
async function withOwnMediaCore (ctx, fn) {
  const mediaKeyPair = mediaKeyPairOf(ctx)
  if (keyPairOf(ctx) === null || mediaKeyPair === null) throw new UsageError(store.LOCKED)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const core = await store.openMediaCore(ctx.storage, mediaKeyPair)
    try {
      const coreHex = hex(core.key)
      if (coreHex === ownHex) throw badMedia()
      if (core.length === 0) {
        await store.writeMediaHeader(core, ownHex)
      } else {
        const header = decodeBlock(await core.get(0, { wait: false }))
        if (header === null || validateMediaHeader(header) !== null || header.diary !== ownHex) {
          throw new Error('núcleo de mídia de outro diário')
        }
      }
      await store.addMediaCore(ctx.storage, coreHex)
      return await fn({ core, coreHex, diary, ownHex })
    } finally {
      await core.close()
    }
  })
}

// Readies this device's media core for an upload (header, kv mediaCores)
// without storing any item -> { core: hex, declared }: declared is false
// when the own diary does not list the core among its latest `media-core`
// records yet, so the caller declares it (declareMediaCore, through the
// write gate) BEFORE mediaCommit appends the bytes: a declaration that
// fails (seeder unreachable) leaves the core without the item, and a retry
// appends it once. room is true while the own diary has declared fewer
// than MAX_MEDIA_CORES distinct cores, so one more declaration (a rotation
// to a new core, #129) pushes no declared core out of the latest set.
async function mediaPrepare (ctx) {
  return withOwnMediaCore(ctx, async ({ coreHex, diary, ownHex }) => {
    const all = latestMediaCores(await store.readAll(diary), ownHex, Number.MAX_SAFE_INTEGER)
    const declared = all.slice(0, MAX_MEDIA_CORES).some((c) => c.key === coreHex)
    return { core: coreHex, declared, room: all.length < MAX_MEDIA_CORES }
  })
}

// Stores one item (its blocks: MEDIA_BLOCK_BYTES each, the last 1..) in
// this device's media core (readied by mediaPrepare; the header is written
// here too when missing) -> the descriptor.
async function mediaCommit (ctx, { blocks, mime, width, height, sha256 } = {}) {
  if (keyPairOf(ctx) === null || mediaKeyPairOf(ctx) === null) throw new UsageError(store.LOCKED)
  if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > MAX_MEDIA_ITEM_BLOCKS) throw badMedia()
  let bytes = 0
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (!(block instanceof Uint8Array)) throw badMedia()
    const n = block.byteLength
    if (i < blocks.length - 1 ? n !== MEDIA_BLOCK_BYTES : (n < 1 || n > MEDIA_BLOCK_BYTES)) throw badMedia()
    bytes += n
  }
  if (typeof sha256 !== 'string' || !isHex64(sha256) || (await sha256Hex(blocks)) !== sha256) throw badMedia()
  // The shape is checked before anything is stored (start is provisional).
  const shape = { core: '0'.repeat(64), mime, start: 1, blocks: blocks.length, bytes, sha256, width, height }
  if (validateDescriptor(shape) !== null) throw badMedia()
  return withOwnMediaCore(ctx, async ({ core, coreHex }) => {
    const start = await store.appendMediaBlocks(core, blocks)
    const descriptor = { core: coreHex, mime, start, blocks: blocks.length, bytes, sha256, width, height }
    if (validateDescriptor(descriptor) !== null) throw badMedia()
    return descriptor
  })
}

// The voice note counterpart of mediaCommit (public groups only): the same
// blocks, stored as an audio descriptor (no picture size, its duration). The
// caller (session mediaUpload) has checked the bytes with audioBounds.
async function mediaCommitAudio (ctx, { blocks, sha256, ms } = {}) {
  if (keyPairOf(ctx) === null || mediaKeyPairOf(ctx) === null) throw new UsageError(store.LOCKED)
  if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > MAX_MEDIA_ITEM_BLOCKS) throw badMedia()
  let bytes = 0
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (!(block instanceof Uint8Array)) throw badMedia()
    const n = block.byteLength
    if (i < blocks.length - 1 ? n !== MEDIA_BLOCK_BYTES : (n < 1 || n > MEDIA_BLOCK_BYTES)) throw badMedia()
    bytes += n
  }
  if (typeof sha256 !== 'string' || !isHex64(sha256) || (await sha256Hex(blocks)) !== sha256) throw badMedia()
  const shape = { core: '0'.repeat(64), mime: AUDIO_MIME, start: 1, blocks: blocks.length, bytes, sha256, width: 0, height: 0, ms }
  if (!validAudioDescriptor(shape)) throw badMedia()
  return withOwnMediaCore(ctx, async ({ core, coreHex }) => {
    const start = await store.appendMediaBlocks(core, blocks)
    const descriptor = { core: coreHex, mime: AUDIO_MIME, start, blocks: blocks.length, bytes, sha256, width: 0, height: 0, ms }
    if (!validAudioDescriptor(descriptor)) throw badMedia()
    return descriptor
  })
}

// The short video counterpart of mediaCommit (a post's [poster, video]
// pair): the same blocks, stored as a video descriptor with its duration.
// mediaCommit cannot carry ms. The caller (session mediaUpload) has checked
// the bytes with videoBounds, and width, height and ms are the container's.
async function mediaCommitVideo (ctx, { blocks, sha256, width, height, ms } = {}) {
  if (keyPairOf(ctx) === null || mediaKeyPairOf(ctx) === null) throw new UsageError(store.LOCKED)
  if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > MAX_MEDIA_ITEM_BLOCKS) throw badMedia()
  let bytes = 0
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (!(block instanceof Uint8Array)) throw badMedia()
    const n = block.byteLength
    if (i < blocks.length - 1 ? n !== MEDIA_BLOCK_BYTES : (n < 1 || n > MEDIA_BLOCK_BYTES)) throw badMedia()
    bytes += n
  }
  if (typeof sha256 !== 'string' || !isHex64(sha256) || (await sha256Hex(blocks)) !== sha256) throw badMedia()
  const shape = { core: '0'.repeat(64), mime: VIDEO_MIME, start: 1, blocks: blocks.length, bytes, sha256, width, height, ms }
  if (!validVideoDescriptor(shape)) throw badMedia()
  return withOwnMediaCore(ctx, async ({ core, coreHex }) => {
    const start = await store.appendMediaBlocks(core, blocks)
    const descriptor = { core: coreHex, mime: VIDEO_MIME, start, blocks: blocks.length, bytes, sha256, width, height, ms }
    if (!validVideoDescriptor(descriptor)) throw badMedia()
    return descriptor
  })
}

// The sealed counterpart of mediaCommit (private groups): appends the
// ciphertext of sealMedia (whole blocks only) -> the private item, the only
// place its key appears.
async function mediaCommitSealed (ctx, { cipher, item } = {}) {
  if (keyPairOf(ctx) === null || mediaKeyPairOf(ctx) === null) throw new UsageError(store.LOCKED)
  if (!(cipher instanceof Uint8Array) || cipher.byteLength < MEDIA_BLOCK_BYTES || cipher.byteLength % MEDIA_BLOCK_BYTES !== 0) throw badMedia()
  const blocks = []
  for (let i = 0; i < cipher.byteLength; i += MEDIA_BLOCK_BYTES) blocks.push(cipher.subarray(i, i + MEDIA_BLOCK_BYTES))
  const shape = { ...item, core: '0'.repeat(64), start: 1 }
  if (!validPrivateItem(shape) || shape.blocks !== blocks.length || (await sha256Hex(blocks)) !== item.sha256) throw badMedia()
  return withOwnMediaCore(ctx, async ({ core, coreHex }) => {
    const start = await store.appendMediaBlocks(core, blocks)
    const out = {}
    for (const k of PRIVATE_ITEM_KEYS) out[k] = k === 'core' ? coreHex : k === 'start' ? start : item[k]
    if (!validPrivateItem(out)) throw badMedia()
    return out
  })
}

// Appends the `media-core` record declaring coreHex (publish rules: block 0
// first) -> { seq }. The own diary key is never a media core.
async function declareMediaCore (ctx, coreHex) {
  if (!isHex64(coreHex)) throw new UsageError('chave inválida')
  const record = buildRecord(() => mediaCoreRecord({ key: coreHex }))
  const { seq } = await publish(ctx, record, (ownHex) => {
    if (coreHex === ownHex) throw new UsageError('chave inválida')
  })
  return { seq }
}

// Every descriptor must point into an own media core (kv mediaCores) that
// the own diary declares among its latest `media-core` records, with every
// block local and the bytes matching; else 'mídia inválida'. inspect, when
// given, is called with (descriptor, bytes) and a falsy result refuses it.
// max is the item cap of the record kind: a listing and a group post keep
// their own, lower than a post's.
async function verifyMedia (ctx, media, inspect = null, valid = (d) => validateDescriptor(d) === null, max = MAX_MEDIA_PER_POST) {
  if (!Array.isArray(media) || media.length < 1 || media.length > max) throw badMedia()
  const own = new Set(await store.readMediaCores(ctx.storage))
  const { ownHex, declared } = await withIdentity(ctx, async ({ diary, ownHex }) => ({
    ownHex,
    declared: new Set(latestMediaCores(await store.readAll(diary), ownHex).map((c) => c.key))
  }))
  for (const descriptor of media) {
    if (!valid(descriptor)) throw badMedia()
    const { core: coreHex, start, blocks, bytes, sha256 } = descriptor
    if (coreHex === ownHex || !own.has(coreHex) || !declared.has(coreHex)) throw badMedia()
    const core = await store.openMediaCoreReadOnly(ctx.storage, coreHex)
    if (core === null) throw badMedia()
    try {
      if (start + blocks > core.length) throw badMedia()
      const chunks = []
      let total = 0
      for (let i = start; i < start + blocks; i++) {
        const block = await core.get(i, { wait: false })
        if (block === null) throw badMedia()
        chunks.push(block)
        total += block.byteLength
      }
      if (total !== bytes || (await sha256Hex(chunks)) !== sha256) throw badMedia()
      if (typeof inspect === 'function' && !inspect(descriptor, b4a.concat(chunks))) throw badMedia()
    } finally {
      await core.close()
    }
  }
}

// ---- username ----

const USERNAME_RECORD_KEYS = ['type', 'username', 'member', 'date', 'association', 'issuer', 'issuerDate', 'issuerSignature', 'signature']

// Appends a plain copy of an issuer-signed username record (the caller,
// lib/session.js username.add, has verified it for the own key) -> { seq }.
async function usernameAdd (ctx, record) {
  // A record from a revoked issuer (B2, R4) is invalid for every reader.
  const { revokedIssuers } = await moderation(ctx.storage, await trustRoot(ctx))
  if (typeof record.issuer === 'string' && revokedIssuers.has(record.issuer.toLowerCase())) {
    throw new UsageError('registro de nome inválido')
  }
  const copy = {}
  for (const k of USERNAME_RECORD_KEYS) copy[k] = record[k]
  const { seq } = await publish(ctx, copy)
  return { seq }
}

// The own diary's entries ({ seq, record }), for the "already the latest
// username record" check of username.add.
async function ownEntries (ctx) {
  return withIdentity(ctx, async ({ diary, ownHex }) => ({ key: ownHex, entries: await store.readAll(diary) }))
}

// What the notices read checks a post against (./notices.js): the usernames
// the own diary verifiably held (username -> issuer, NOT filtered by the
// revoked issuers, which the reader applies on every read so a cached
// context never outlives a revocation) and the seqs of its post blocks.
// -> { key, present, length, deleted, names, posts }. `cache` (a previous
// result or null) is returned as is while the own key, the length and the
// present length (walked with the cached deleted set) are unchanged:
// readAll reads up to the present length only.
async function ownNoticeContext (ctx, cache = null) {
  return withIdentity(ctx, async ({ diary, ownHex, association }) => {
    if (cache !== null && cache.key === ownHex && cache.length === diary.length &&
        cache.present === await presentLength(diary, cache.deleted)) return cache
    const length = diary.length
    const entries = await store.readAll(diary)
    const posts = new Set()
    const deleted = new Set()
    for (const { seq, record, deleted: gone } of entries) {
      if (gone === true) deleted.add(seq)
      const copy = validRecordCopy(record, seq)
      if (copy !== null && copy.type === 'post') posts.add(seq)
    }
    return { key: ownHex, present: entries.length, length, deleted, names: heldUsernames(entries, ownHex, association), posts }
  })
}

// ---- follows ----

// Every pending follow op is signed by the identity key over a
// domain-separated statement of its fields and the own key, so an op
// written straight into the storage (IndexedDB) or left by an older build
// is never signed into the public diary: drainFollows verifies each op and
// drops what does not verify.
const FOLLOW_OP_PREFIX = 'varanda-follow-op-v1\n'
const HEX128 = /^[0-9a-f]{128}$/

function followOpPayload ({ key, on, at }, ownHex) {
  return b4a.from(FOLLOW_OP_PREFIX + key + '\n' + (on ? '1' : '0') + '\n' + at + '\n' + ownHex)
}

// -> the op with its `sig` (hex128) for the own key.
function signFollowOp (op, ownHex, keyPair) {
  return { ...op, sig: hex(crypto.sign(followOpPayload(op, ownHex), keyPair.secretKey)) }
}

// Shape and signature of a pending op for the own key; never throws.
function verifyFollowOp (op, ownHex) {
  if (op === null || typeof op !== 'object' || !isHex64(op.key) || typeof op.on !== 'boolean' ||
      typeof op.at !== 'string' || typeof op.sig !== 'string' || !HEX128.test(op.sig)) return false
  try {
    return crypto.verify(followOpPayload(op, ownHex), b4a.from(op.sig, 'hex'), b4a.from(ownHex, 'hex'))
  } catch {
    return false
  }
}

// Local-first: kv follows changes at once and the change is queued, signed,
// in kv followsPending (drainFollows appends it); needs the identity key (a
// change planted while signed out would otherwise be signed into the diary
// at the next sign-in). The queue keeps one op per key (the newest replaces
// an older one, at the end) and at most MAX_INVENTORY - 1 ops.
async function followChange (ctx, author, follow) {
  const keyPair = keyPairOf(ctx)
  if (keyPair === null) throw new UsageError(store.LOCKED)
  return withIdentity(ctx, async ({ ownHex, association }) => {
    if (author === ownHex) throw new Error('não é possível seguir a própria chave')
    if (follow && (await moderation(ctx.storage, association)).blocked.has(String(author).toLowerCase())) {
      throw new UsageError('autor bloqueado')
    }
    return queueFollowChange(ctx.storage, ownHex, keyPair, author, follow)
  })
}

// The kv part of followChange for an identity already checked: kv follows
// and the signed op in kv followsPending, without opening the diary, so a
// running sync can call it (./sync.js followPage, a page key move).
function queueFollowChange (storage, ownHex, keyPair, author, follow) {
  return store.withFollowsLock(storage, async () => {
    const current = await store.readFollows(storage)
    const has = current.includes(author)
    if (follow === has) return { follows: current, changed: false }
    // The inventory (own diary + follows) must fit a hello (MAX_INVENTORY).
    if (follow && current.length >= MAX_INVENTORY - 1) throw new Error('limite de diários seguidos atingido')
    const next = follow ? [...current, author] : current.filter((k) => k !== author)
    // The op is queued BEFORE kv follows changes: kv follows only ever
    // reaches the target state once the op is queued, so a retry that
    // finds it there (changed: false) never hides an op that was never
    // queued. A failed pending write changes nothing and propagates; a
    // failed follows write after it leaves the op queued (the retry
    // queues it again, harmless: the last op per key wins).
    const key = String(author).toLowerCase()
    if (isHex64(key) && key !== ownHex) {
      const pending = (await store.readFollowsPending(storage)).filter((op) => op.key !== key)
      pending.push(signFollowOp({ key, on: follow, at: nowIso() }, ownHex, keyPair))
      await store.writeFollowsPending(storage, pending.slice(-(MAX_INVENTORY - 1)))
    }
    await store.writeFollows(storage, next)
    return { follows: await store.readFollows(storage), changed: true }
  })
}

// Appends the VERIFIED pending follow changes (verifyFollowOp for the own
// key; the rest is dropped from the queue, never appended) as `follow`
// records, in order -> { appended, seq } (seq: that of the last record
// appended, null when none), at most one per key (the newest `at`) and
// none the diary already decided after the op's `at` or at the same
// instant with the same `on` (replayed or copied ops are no-ops). Needs
// the key pair and block 0, else does
// nothing. Nothing else is ever appended here: the follows this device
// kept from before `follow` records existed reach the diary only through
// confirmLegacyFollows (the person confirms the exact list once). The
// pending ops appended are removed only once every append succeeded; ops
// queued meanwhile stay.
async function drainFollows (ctx) {
  if (keyPairOf(ctx) === null) return { appended: 0, seq: null }
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) return { appended: 0, seq: null }
    let seq = null
    let appended = 0
    // Every op read now leaves the queue at the end, appended or not (the
    // read is capped at MAX_INVENTORY - 1 ops, ./node-store.js).
    const read = await store.readFollowsPending(ctx.storage)
    const verified = read.filter((op) => op.key !== ownHex && verifyFollowOp(op, ownHex))
    // Replay protection. Signed ops can be copied or re-inserted by anyone
    // with the profile, so: one op per key, the newest `at` (canonical ISO,
    // so strings compare as instants; equal copies collapse to one), and
    // nothing the caught-up diary already decided: a key whose latest valid
    // follow record is AFTER the op's `at`, or at the same instant with the
    // same `on` (the drain writes records with the op's own `at`, so a
    // consumed op matches its record exactly), is skipped; an older op can
    // never override a newer record, while a same-millisecond op with the
    // other `on` is a real change and goes through.
    const newest = new Map()
    for (const op of verified) {
      const current = newest.get(op.key)
      if (current === undefined || op.at > current.at) newest.set(op.key, op)
    }
    const decided = new Map()
    for (const { seq: s, record } of await store.readAll(diary)) {
      if (record === null || record.type !== 'follow' || validateRecord(record, s) !== null) continue
      const latest = decided.get(record.key)
      if (latest === undefined || record.at >= latest.at) decided.set(record.key, { at: record.at, on: record.on })
    }
    const consumed = (op) => {
      const latest = decided.get(op.key)
      return latest !== undefined && (latest.at > op.at || (latest.at === op.at && latest.on === op.on))
    }
    const kept = new Set(newest.values())
    const pending = verified.filter((op) => kept.has(op) && !consumed(op))
    for (const op of pending) {
      seq = await store.appendRecord(diary, followRecord({ key: op.key, on: op.on, at: op.at }), ctx.limits)
      appended++
    }
    if (read.length > 0) {
      const id = (op) => op.key + ':' + op.at + ':' + op.sig
      const done = new Set(read.map(id))
      await store.withFollowsLock(ctx.storage, async () => {
        const now = await store.readFollowsPending(ctx.storage)
        await store.writeFollowsPending(ctx.storage, now.filter((op) => !done.has(id(op))))
      })
    }
    return { appended, seq }
  })
}

// ---- legacy follows (from before `follow` records existed) ----
//
// kv follows is unauthenticated (anyone with the browser profile can write
// it) and the per-device marker kv followsMigrated can be deleted, so the
// follows a device kept before `follow` records existed are NEVER published
// automatically: legacyFollows lists them and confirmLegacyFollows publishes
// exactly the keys the person confirmed (as signed pending ops, appended by
// the drain), drops the rest from kv follows and sets the marker. While the
// marker is unset and kv follows is non-empty the sync's fold leaves kv
// follows alone (./node-store.js writeFoldedFollows): the device keeps its
// old list locally until the person decides.

// The kv follows that no valid diary `follow` record mentions and no
// verified pending op covers: valid hex64, not the own key, sorted, at most
// MAX_INVENTORY - 1.
async function legacySet (ctx, diary, ownHex) {
  const mentioned = new Set()
  for (const { seq, record } of await store.readAll(diary)) {
    if (record !== null && record.type === 'follow' && validateRecord(record, seq) === null) mentioned.add(record.key)
  }
  for (const op of await store.readFollowsPending(ctx.storage)) {
    if (verifyFollowOp(op, ownHex)) mentioned.add(op.key)
  }
  const keys = new Set()
  for (const raw of await store.readFollows(ctx.storage)) {
    const key = String(raw).toLowerCase()
    if (isHex64(key) && key !== ownHex && !mentioned.has(key)) keys.add(key)
  }
  return [...keys].sort().slice(0, MAX_INVENTORY - 1)
}

// Needs the key pair (USAGE LOCKED) and block 0 (GENESIS_REQUIRED).
async function withLegacy (ctx, fn) {
  if (keyPairOf(ctx) === null) throw new UsageError(store.LOCKED)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    return fn({ diary, ownHex })
  })
}

// -> { keys }: the legacy follows awaiting the person's decision; [] once
// this device's marker is set. An EMPTY set with the marker unset (every
// local follow is already the diary's or pending) leaves nothing to decide:
// the marker is set right here, so the fold is not blocked for good on a
// device the person never sees a card for (nothing is published).
async function legacyFollows (ctx) {
  return withLegacy(ctx, async ({ diary, ownHex }) => {
    return store.withFollowsLock(ctx.storage, async () => {
      if (await store.readFollowsMigrated(ctx.storage)) return { keys: [] }
      const keys = await legacySet(ctx, diary, ownHex)
      if (keys.length === 0) await store.writeFollowsMigrated(ctx.storage)
      return { keys }
    })
  })
}

// Publishes the legacy follows the person confirmed -> { published }: for
// each key in BOTH `keys` and the (recomputed) legacy set a signed `on:
// true` pending op is queued (the drain appends it); every legacy key not
// confirmed leaves kv follows; then the marker is set. Keys outside the set
// are ignored.
async function confirmLegacyFollows (ctx, keys) {
  const keyPair = keyPairOf(ctx)
  return withLegacy(ctx, async ({ diary, ownHex }) => {
    const wanted = new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === 'string').map((k) => k.toLowerCase()))
    return store.withFollowsLock(ctx.storage, async () => {
      const set = (await store.readFollowsMigrated(ctx.storage)) ? [] : await legacySet(ctx, diary, ownHex)
      const confirmed = set.filter((key) => wanted.has(key))
      const dropped = new Set(set.filter((key) => !wanted.has(key)))
      if (confirmed.length > 0) {
        const pending = (await store.readFollowsPending(ctx.storage)).filter((op) => !confirmed.includes(op.key))
        const at = nowIso()
        for (const key of confirmed) pending.push(signFollowOp({ key, on: true, at }, ownHex, keyPair))
        await store.writeFollowsPending(ctx.storage, pending.slice(-(MAX_INVENTORY - 1)))
      }
      if (dropped.size > 0) {
        const follows = (await store.readFollows(ctx.storage)).filter((k) => !dropped.has(String(k).toLowerCase()))
        await store.writeFollows(ctx.storage, follows)
      }
      await store.writeFollowsMigrated(ctx.storage)
      return { published: confirmed.length }
    })
  })
}

// kv follows derived from the own diary's `follow` records with the pending
// ops on top (./node-store.js writeFoldedFollows) -> { follows, changed };
// a diary with no `follow` record leaves kv follows as it is.
async function foldFollows (ctx) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const entries = await store.readAll(diary)
    if (!hasFollowRecords(entries)) return { follows: await store.readFollows(ctx.storage), changed: false }
    return store.writeFoldedFollows(ctx.storage, followSet(entries, ownHex), ownHex)
  })
}

function followAdd (ctx, author) {
  return followChange(ctx, author, true)
}

function followRemove (ctx, author) {
  return followChange(ctx, author, false)
}

async function followList (ctx) {
  await trustRoot(ctx)
  return { follows: await store.readFollows(ctx.storage) }
}

// ---- log ----

// Reads a replica that has local data, or throws 'sem dados locais para este
// diário' without creating anything; an empty replica is purged (D). The
// entries are feedRead's (store.readVisible): the prefix and the newest
// run, in seq order, a hole the run passed absent. raw: every stored block
// with the core's length (store.readHeld).
async function readReplica (ctx, key, raw = false) {
  const readCore = raw
    ? async (core) => ({ ...(await store.readHeld(core)), fork: core.fork })
    : async (core) => ({ entries: (await store.readVisible(core)).entries, fork: core.fork })
  const read = HEX64.test(key) ? await withReplica(ctx, key, readCore) : null
  if (read === null) throw new Error('sem dados locais para este diário')
  return read
}

// raw: the blocks as decoded, tombstones not applied, for the page folds of
// @varanda/core lib/page.js, where a delete of a page-* record has no
// effect; a replica answers every block it stores (holes skipped) and
// `length`, the core's, so the caller can tell a whole chain from a part.
// The own diary for export.read, as @varanda/core exportBlocks: every held
// block, tombstones not applied, and the signed length.
async function exportBlocks (ctx) {
  return withIdentity(ctx, async ({ diary, ownHex }) => ({
    key: ownHex,
    entries: mergeHeld(await store.readRaw(diary), (await store.readHeld(diary)).entries),
    length: diary.length
  }))
}

async function logRead (ctx, { author = null, raw = false } = {}) {
  const readOwn = raw ? store.readRaw : store.readAll
  const own = await withIdentity(ctx, async ({ diary, ownHex, association }) => ({ key: ownHex, association, length: diary.length, entries: author && author !== ownHex ? null : await readOwn(diary) }))
  if (own.entries !== null) return raw ? { key: own.key, entries: own.entries, length: own.length } : { key: own.key, entries: own.entries }
  // The rule of skipReason: a blocked diary, or one whose block-0
  // certificate comes from a revoked issuer, reads as absent (the same
  // error, never why), even before a sync run purges it and whatever its
  // follow state.
  const key = String(author).toLowerCase()
  const mod = await moderation(ctx.storage, own.association)
  if (mod.blocked.has(key)) throw new Error('sem dados locais para este diário')
  const read = await readReplica(ctx, key, raw)
  const entries = read.entries
  // A snapshot adopted during the read (the run is live) decides the answer.
  const final = await moderation(ctx.storage, own.association)
  // A fork is not refused here (nor on the exclusive path); a closed core is.
  forkNow(read)
  if (final.blocked.has(key)) throw new Error('sem dados locais para este diário')
  if (final.revokedIssuers.size > 0 && revokedIssuerOf(entries, key, own.association, final.revokedIssuers)) {
    throw new Error('sem dados locais para este diário')
  }
  // A post the association hid (#225) reads as a block not held.
  const shown = withoutHidden(entries, key, final.hiddenPosts)
  return raw ? { key: author, entries: shown, length: read.length } : { key: author, entries: shown }
}

function logReadRaw (ctx, { author = null } = {}) {
  return logRead(ctx, { author, raw: true })
}

// Whether the log's block-0 certificate fails only because its issuer is
// revoked.
function revokedIssuerOf (entries, key, association, revokedIssuers) {
  const first = entries.length > 0 && entries[0].seq === 0 ? entries[0].record : null
  if (first === null || validateRecord(first, 0) !== null) return false
  return certForKey(first.cert, key, association, { revokedIssuers }).reason === 'revoked-issuer'
}

// ---- feed ----

// Reason a followed log is not shown, or null when it is kept. mod: the
// stored snapshot's { blocked, revokedIssuers } (optional).
function skipReason (core, entries, key, association, mod = {}) {
  if (mod.blocked && mod.blocked.has(key)) return 'blocked'
  if (core.fork !== 0) return 'fork'
  if (entries.length === 0) return 'no-cert'
  const first = entries[0].record
  const g = genesisReason(first)
  if (g !== null) return g
  const r = certForKey(first.cert, key, association, { revokedIssuers: mod.revokedIssuers })
  return r.ok ? null : r.reason
}

// The own log and the followed logs feedRead admits, from local data only
// -> { association, final, own, kept, skipped, incomplete }; kept starts
// with own. `hidden` holds the member's blocks and mutes: both callers are
// A Rua (the feed and its momentos), so a muted key is left out here too.
async function gatherLogs (ctx) {
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  const hidden = new Set([...await memberBlocks(ctx.storage), ...await memberMutes(ctx.storage)])
  const own = await withIdentity(ctx, async ({ diary, ownHex }) => ({ key: ownHex, entries: await store.readAll(diary) }))
  // One slot per followed key, in follow order: a fixed reason, or what was
  // read, judged only once every read is done.
  const slots = []
  const seen = new Set([own.key])
  for (const raw of await store.readFollows(ctx.storage)) {
    if (typeof raw !== 'string' || !HEX64.test(raw)) continue
    const key = raw.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    // Followed on another device after this member blocked them, or muted:
    // no slot, as
    // this is the member's choice and not a problem to report in `skipped`.
    if (hidden.has(key)) continue
    // Hidden before any read, whether or not its purge already ran.
    if (mod.blocked.has(key)) {
      slots.push({ key, reason: 'blocked' })
      continue
    }
    // Never create a core for a key with no local data (R5.4 a).
    // The prefix plus the newest run (store.readVisible): a diary that
    // downloads newest-first shows its latest posts before its history.
    const read = await withReplica(ctx, key, async (core) => {
      const { entries, raw, present } = await store.readVisible(core)
      return { entries, raw, fork: core.fork, behind: core.length > present }
    })
    slots.push(read === null ? { key, reason: 'no-cert' } : { key, read })
  }
  await warmLogs([own, ...slots.filter((s) => s.read).map((s) => ({ key: s.key, entries: s.read.entries }))], association)
  // A snapshot adopted during the reads (the run is live) decides the answer.
  const final = await moderation(ctx.storage, association)
  checkOwnDiary(ctx)
  const kept = [own]
  const skipped = []
  const incomplete = []
  for (const { key, reason: fixed, read } of slots) {
    // A key blocked in the first snapshot stays skipped 'blocked' even when
    // the final one unblocks it (fail-safe, no second read pass).
    const reason = read === undefined
      ? (final.blocked.has(key) ? 'blocked' : fixed)
      : skipReason({ fork: forkNow(read) }, read.entries, key, association, final)
    if (reason === null && read.behind) incomplete.push(key)
    if (reason === null) kept.push({ key, entries: read.entries, raw: read.raw })
    else skipped.push({ key, reason })
  }
  return { association, final, own, kept, skipped, incomplete, hidden }
}

async function feedRead (ctx, { limit = Infinity, before = null, thumbs = false, alt = false } = {}) {
  const { association, final, own, kept, skipped, incomplete, hidden } = await gatherLogs(ctx)
  // Posts the association hid (#225) and their reposts leave A Rua; the
  // own posts stay for their author.
  const hiddenPosts = exceptAuthor(final.hiddenPosts, own.key)
  const built = buildFeed({ logs: kept, limit: limit || Infinity, association, revokedIssuers: final.revokedIssuers, before, hidden, hiddenPosts, thumbs: thumbs === true, alt: alt === true })
  return { items: built.items, skipped, future: built.future, incomplete }
}

// ---- profile.read ----

// What a non-own diary's admission needs ({ entries, fork }), or null when
// feedRead would skip it before any read (blocked, no local data). Never
// creates a replica; an empty one is purged (exclusive path only). The
// entries are feedRead's (store.readVisible), so a name never reads older
// here than in the feed.
async function replicaRead (ctx, key, mod) {
  if (mod.blocked.has(key)) return null
  return withReplica(ctx, key, async (core) => ({ entries: (await store.readVisible(core)).entries, fork: core.fork }))
}

// The entries when feedRead would show the diary, else null: the admission
// rules of feedRead (blocked, no local data, skipReason), not those of
// logRead.
function admittedEntries (read, key, association, mod) {
  if (read === null) return null
  return skipReason({ fork: forkNow(read) }, read.entries, key, association, mod) === null ? read.entries : null
}

// Names of the given authors from local data only (docs/rpc.md 5.21) ->
// { profiles: [{ author, name, bio, username }], missing: [hex64] }, one entry
// per distinct (lowercased) author in first-occurrence order. Works locked.
async function profileRead (ctx, { authors }) {
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  const keys = []
  const seen = new Set()
  for (const raw of authors) {
    const key = String(raw).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  const own = await withIdentity(ctx, async ({ diary, ownHex }) => ({
    key: ownHex,
    entries: seen.has(ownHex) ? await store.readAll(diary) : null
  }))
  const reads = new Map()
  for (const key of keys) {
    if (key !== own.key && HEX64.test(key)) reads.set(key, await replicaRead(ctx, key, mod))
  }
  const logs = [...reads].filter(([, read]) => read !== null).map(([key, read]) => ({ key, entries: read.entries }))
  await warmLogs(own.entries === null ? logs : [own, ...logs], association)
  // A snapshot adopted during the reads (the run is live) decides the answer.
  const final = await moderation(ctx.storage, association)
  if (own.entries !== null) checkOwnDiary(ctx)
  const profiles = []
  const missing = []
  for (const key of keys) {
    const entries = key === own.key ? own.entries : (reads.has(key) ? admittedEntries(reads.get(key), key, association, final) : null)
    if (entries === null) {
      missing.push(key)
      continue
    }
    const profile = latestProfile(entries)
    profiles.push({
      author: key,
      name: profile === null ? null : profile.name,
      bio: profile === null ? null : profile.bio,
      avatar: profile === null ? null : profile.avatar,
      username: latestUsername(entries, key, association, { revokedIssuers: final.revokedIssuers })
    })
  }
  return { profiles, missing }
}

// ---- groups ----
//
// The rules of @varanda/core lib/member.js group operations over the browser
// store: the fold is always @varanda/core lib/group.js buildGroup over the
// root, every local writer core of the group and the join evidence held
// locally (the own diary and the admitted replicas of the writers' authors;
// a blocked or skipped author binds nothing, so its writers leave the fold).
// This device's group cores (kv groupWriters) are keyed by a nonce: their
// key pairs come from ctx.groupKeyPair(nonce) (the session derives them from
// the passkey PRF, ./passkey.js groupKeyPairFromPrf; absent while locked).

const GROUP_NOT_FOUND = 'grupo não encontrado'
const GROUP_FORBIDDEN = 'sem permissão no grupo'
const GROUP_UNCHANGED = 'nada a alterar'
const GROUP_SEALED_MEDIA_PUBLIC = 'mídia cifrada só em grupo privado'
const GROUP_PRIVATE_MEDIA_SEALED = 'grupo privado exige mídia cifrada'
const GROUP_LEAVE_WAIT = 'aguarde a sincronização do grupo para sair'
const GROUP_LEAVE_CREATOR = 'saia pelo aparelho que criou o grupo'
const GROUP_ADMIT_WAIT = 'aguarde a sincronização do grupo para admitir'
const GROUP_NONCE_BYTES = 32

function groupKeyPairOf (ctx) {
  return typeof ctx.groupKeyPair === 'function' ? ctx.groupKeyPair : null
}

function needGroupKeys (ctx) {
  if (keyPairOf(ctx) === null || groupKeyPairOf(ctx) === null) throw new UsageError(store.LOCKED)
}

function groupKeyOf (group) {
  const key = String(group).toLowerCase()
  if (!HEX64.test(key)) throw new UsageError('chave inválida')
  return key
}

// A new own group core: a fresh random nonce and the key pair derived from it.
async function newOwnGroupCore (ctx) {
  const nonce = new Uint8Array(GROUP_NONCE_BYTES)
  globalThis.crypto.getRandomValues(nonce)
  const nonceHex = hex(nonce)
  const kp = await ctx.groupKeyPair(nonce)
  const core = await store.openGroupWriter(ctx.storage, kp)
  return { core, key: hex(kp.publicKey), nonce: nonceHex }
}

// The own core of a kv groupWriters entry, unlocked; the derived key must be
// the listed one.
async function openOwnGroupCore (ctx, entry, beforeOpen = null) {
  const kp = await ctx.groupKeyPair(new Uint8Array(b4a.from(entry.nonce, 'hex')))
  if (!kp || !(kp.publicKey instanceof Uint8Array) || hex(kp.publicKey) !== entry.key) {
    throw new Error('núcleo de grupo de outra chave')
  }
  if (beforeOpen !== null) await beforeOpen()
  return store.openGroupWriter(ctx.storage, kp)
}

// Whether this device derives the key pair of a kv groupWriters entry from
// its nonce, as openOwnGroupCore requires. The kv store is local state that
// nothing signs, so a listed writer is reused for a signed join only when
// this check holds.
async function ownWriterDerived (ctx, entry) {
  if (entry === null || entry === undefined || typeof entry.nonce !== 'string' || typeof entry.key !== 'string') return false
  if (groupKeyPairOf(ctx) === null) return false
  try {
    const kp = await ctx.groupKeyPair(new Uint8Array(b4a.from(entry.nonce, 'hex')))
    return !!kp && kp.publicKey instanceof Uint8Array && hex(kp.publicKey) === entry.key
  } catch {
    return false
  }
}

// Several records in one atomic append (all or none), or a function of the
// first seq returning them; -> the last seq.
async function appendManyToOwnGroupCore (ctx, entry, records, priv = false) {
  const core = await openOwnGroupCore(ctx, entry)
  try {
    return await store.appendGroupRecords(core, records, { root: entry.key === entry.group, community: entry.kind === 'community', private: priv, limits: ctx.limits })
  } finally {
    await core.close()
  }
}

// `check` (optional) runs inside the core's append queue, after core.ready,
// so a lock while the core opens refuses before anything is appended.
async function appendToOwnGroupCore (ctx, entry, record, priv = false, check = null) {
  const core = await openOwnGroupCore(ctx, entry)
  try {
    const opts = { root: entry.key === entry.group, community: entry.kind === 'community', private: priv, limits: ctx.limits }
    if (check !== null) {
      return await store.appendGroupRecords(core, () => {
        check()
        return [record]
      }, opts)
    }
    return await store.appendGroupRecord(core, record, opts)
  } finally {
    await core.close()
  }
}

// read(core) on the stored group core `key` -> its result, or null when none
// is stored (nothing is created). Borrowed path (ctx.cores.group, as
// withReplica): the run's own instance is read in place and never closed. A
// stored core the run does not lend (not opened by it, at rest, still
// gating) is NEEDS_EXCLUSIVE, and so is a fork during the read.
async function withGroupCore (ctx, key, read) {
  const cores = borrowedCores(ctx)
  if (cores !== null) {
    const core = typeof cores.group === 'function' ? await lentCore(cores, () => cores.group(key)) : null
    if (core !== null) {
      const fork = core.fork
      const value = await readBorrowed(core, read)
      if (core.fork !== fork) throw needsExclusive()
      return value
    }
    if (typeof key !== 'string' || !HEX64.test(key) || !(await store.groupCoreExists(ctx.storage, key))) return null
    throw needsExclusive()
  }
  const core = await store.openGroupCoreReadOnly(ctx.storage, key)
  if (core === null) return null
  try {
    return await read(core)
  } finally {
    await core.close()
  }
}

// The lengths are taken before the blocks: a borrowed core may grow during
// the read, and the entries never go past the contiguous length reported.
async function groupCoreState (core) {
  const length = core.contiguousLength
  const signed = core.length
  const fork = core.fork
  return { entries: (await store.readBlocks(core)).slice(0, length), length, signed, fork }
}

// A writer as groupCoreState, and past its first hole the leaves and key
// blocks held below the signed length reported (store.readHeldBlocks): a
// seeder keeps a cut writer sparse (#350).
async function writerCoreState (core) {
  const length = core.contiguousLength
  const signed = core.length
  const fork = core.fork
  return { entries: (await store.readHeldBlocks(core)).filter((e) => e.seq < signed), length, signed, fork }
}

// A stored group core's entries (store.readBlocks: no diary deletion fold),
// read-only -> { entries, length, fork } or null.
async function readGroupCore (ctx, key, rec = null) {
  return withNotedGroupCore(ctx, key, rec, groupCoreState)
}

// ---- group and community fold memo ----
//
// ctx.memo (a Map the session owns, cleared with every identity or key
// change) keeps folds keyed by what they read. A fold records a stamp of
// every input as it reads it: the stamp is taken before the read, so a
// stored fold is never older than its signature (an input that grew during
// the read only causes a recompute). Nothing is persisted.

const MEMO_MAX = 64
const MEMO_TTL_MS = 30000
// A replica holding more runs of blocks than this past its contiguous
// length is not signed: its stamp would cost as much as the read.
const MEMO_MAX_HOLES = 4096
// Tests only: VARANDA_MEMO_CHECK=1 turns the check mode on for every ctx
// and gives a ctx without a memo one per storage.
const MEMO_ENV_CHECK = (() => {
  try {
    const p = globalThis.process
    return typeof p === 'object' && p !== null && typeof p.env === 'object' && p.env !== null && p.env.VARANDA_MEMO_CHECK === '1'
  } catch {
    return false
  }
})()
const noop = () => {}
const envMemos = new WeakMap()
const modStamps = new WeakMap()
const entryStamps = new WeakMap()

function memoOf (ctx) {
  if (ctx.memo instanceof Map) return ctx.memo
  if (!MEMO_ENV_CHECK || ctx.storage === null || typeof ctx.storage !== 'object') return null
  let m = envMemos.get(ctx.storage)
  if (m === undefined) envMemos.set(ctx.storage, (m = new Map()))
  return m
}

function memoChecks (ctx) {
  return ctx.memoCheck === true || MEMO_ENV_CHECK
}

// A writer is read past its first hole too (groupCoreState), so a group
// core's stamp is a replica's.
function groupStamp (core) {
  return replicaStamp(core)
}

// readVisible also shows the stored blocks past a hole, so a replica's
// stamp names the runs of them (null: too many to sign). A long stub or a
// writer cut early holds a few runs far past its prefix.
async function replicaStamp (core) {
  const contiguous = core.contiguousLength
  const length = core.length
  const runs = await heldRuns(core, contiguous, length, MEMO_MAX_HOLES)
  if (runs === null) return null
  let out = contiguous + ',' + length + ',' + core.fork
  for (const [start, end] of runs) out += '.' + start + '-' + end
  return out
}

function noteDep (rec, kind, key, stamp) {
  if (rec === null) return
  if (stamp === null) rec.ok = false
  else rec.deps.push({ kind, key, stamp })
}

// read(core, never): never() says the core can never fold here, whatever
// it receives later, so the signature leaves it out (the writers of other
// groups would otherwise be opened on every lookup).
async function withNotedGroupCore (ctx, key, rec, read) {
  if (rec === null) return withGroupCore(ctx, key, (core) => read(core, noop))
  let stamp = 'none'
  let skip = false
  const value = await withGroupCore(ctx, key, async (core) => {
    stamp = await groupStamp(core)
    return read(core, () => { skip = true })
  })
  if (!skip) noteDep(rec, 'k', key, stamp)
  return value
}

function modStamp (mod) {
  let s = modStamps.get(mod)
  if (s === undefined) {
    s = [...mod.blocked].sort().join(',') + '/' + [...mod.revokedIssuers].sort().join(',')
    modStamps.set(mod, s)
  }
  return s
}

// A diary read whole (store.readAll) is append-only: its length and the
// blocks that read as null name its content.
function entriesStamp (entries) {
  if (!Array.isArray(entries)) return null
  let s = entryStamps.get(entries)
  if (s === undefined) {
    // The seq of an entry that is not at its own index is stamped too: a
    // sparse read (readVisible past a hole) keeps its length while the
    // blocks it shows change.
    s = String(entries.length)
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      if (e === null || typeof e !== 'object' || e.record === null || e.deleted === true) s += '.' + i
      else if (e.seq !== undefined && e.seq !== i) s += ':' + i + '=' + e.seq
    }
    entryStamps.set(entries, s)
  }
  return s
}

// The key state a private fold opens epochs with: the holder's lock
// generation, whether it is unlocked and its box key.
function keyStamp (ctx) {
  const h = holderOf(ctx)
  if (h === null) return 'none'
  return h.token() + ':' + (h.unlocked ? 1 : 0) + ':' + (boxHexOf(ctx) || '-')
}

// The inputs every fold reads besides its cores and diaries, read once
// for both the signature and the fold.
async function memoHead (ctx, base, asPage) {
  const writers = await store.readGroupWriters(ctx.storage)
  const replicas = await store.readGroupReplicas(ctx.storage)
  const own = entriesStamp(base.ownEntries)
  const local = base.local ? entriesStamp(base.local.entries) : '-'
  const ok = own !== null && local !== null && typeof base.association === 'string'
  const sig = [modStamp(base.mod), base.association, JSON.stringify(writers), JSON.stringify(replicas), asPage ? 'p' : 'm', base.ownHex, own,
    base.local ? base.local.hex + '=' + local : '-', keyStamp(ctx)].join('|')
  return { kv: { writers, replicas }, sig: ok ? sig : null }
}

async function depStamp (ctx, base, dep) {
  if (dep.kind === 'k') {
    const s = await withGroupCore(ctx, dep.key, groupStamp)
    return s === null ? 'none' : s
  }
  if (dep.kind === 'r') {
    const r = await withReplica(ctx, dep.key, async (core) => ({ entries: { length: core.length }, stamp: await replicaStamp(core) }))
    return r === null ? 'none' : r.stamp
  }
  return communitySig(ctx, base, dep.key)
}

// A post more than MAX_FUTURE_MS ahead stays out of the fold until then:
// the earliest such instant among the records read ends the entry.
function foldExpiry (value, now) {
  let at = now + MEMO_TTL_MS
  if (value === null) return at
  const lists = [value.input.root.entries, ...value.input.writers.map((w) => w.entries)]
  for (const entries of lists) {
    for (const { record } of entries) {
      if (record === null || typeof record !== 'object' || typeof record.at !== 'string') continue
      const t = Date.parse(record.at) - grp.MAX_FUTURE_MS
      if (t > now && t < at) at = t
    }
  }
  return at
}

function memoKey (kind, key, asPage, base) {
  return kind + ':' + key + ':' + (asPage ? 'p' : 'm') + ':' + base.ownHex + ':' + (base.local ? base.local.hex : '-')
}

// The entry's signature when every input it read is unchanged, else null.
async function liveSig (ctx, base, entry, head) {
  if (entry === undefined || Date.now() >= entry.expires || head.sig === null || head.sig !== entry.head) return null
  for (const dep of entry.deps) {
    if ((await depStamp(ctx, base, dep)) !== dep.stamp) return null
  }
  return entry.sig
}

async function communitySig (ctx, base, key) {
  const memo = memoOf(ctx)
  if (memo === null) return null
  const head = await memoHead(ctx, base, false)
  return liveSig(ctx, base, memo.get(memoKey('c', key, false, base)), head)
}

// A stored private fold put its epoch keys in the holder: it is reused only
// while the holder still has them.
function epochsHeld (ctx, value) {
  if (value === null || !Array.isArray(value.epochs) || value.epochs.length === 0) return true
  const h = holderOf(ctx)
  return h !== null && value.epochs.every((e) => h.has(e.kid))
}

// -> { value, sig, expires }: sig null when the fold could not be signed.
async function memoFold (ctx, base, kind, key, asPage, compute) {
  const memo = memoOf(ctx)
  const now = Date.now()
  if (memo === null) {
    const kv = { writers: await store.readGroupWriters(ctx.storage), replicas: await store.readGroupReplicas(ctx.storage) }
    return { value: await compute(kv, null), sig: null, expires: now }
  }
  const mk = memoKey(kind, key, asPage, base)
  const head = await memoHead(ctx, base, asPage)
  const entry = memo.get(mk)
  const sig = await liveSig(ctx, base, entry, head)
  if (sig !== null && epochsHeld(ctx, entry.value)) {
    memo.delete(mk)
    memo.set(mk, entry)
    if (memoChecks(ctx)) {
      const fresh = await compute(head.kv, null)
      if (!sameFold(entry.value, fresh)) throw new Error('memo check: stored fold differs from a fresh one (' + mk + ')')
    }
    return { value: entry.value, sig, expires: entry.expires }
  }
  const rec = { deps: [], ok: head.sig !== null, expires: now + MEMO_TTL_MS }
  const value = await compute(head.kv, rec)
  if (!rec.ok) {
    memo.delete(mk)
    return { value, sig: null, expires: now }
  }
  const expires = Math.min(rec.expires, foldExpiry(value, now))
  const stored = {
    head: head.sig,
    deps: rec.deps,
    sig: head.sig + '#' + rec.deps.map((d) => d.kind + d.key + '=' + d.stamp).join(';'),
    expires,
    value
  }
  memo.delete(mk)
  memo.set(mk, stored)
  while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value)
  return { value, sig: stored.sig, expires }
}

// Deep equality of two folds (check mode).
function sameFold (a, b) {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return Number.isNaN(a) && Number.isNaN(b)
  if (a instanceof Uint8Array || b instanceof Uint8Array) return a instanceof Uint8Array && b instanceof Uint8Array && b4a.equals(a, b)
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false
    for (const [k, v] of a) if (!b.has(k) || !sameFold(v, b.get(k))) return false
    return true
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false
    return sameFold([...a], [...b])
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !sameFold(a[k], b[k])) return false
  return true
}

// A stored writer core of `group` -> { entries, length, fork, header } or
// null. Block 0 is decoded first so the cores of other groups are never read
// in full: every operation on one group would otherwise decode every group
// core this device holds.
// `firsts` (a Map, optional): every core read gets key -> { entry, diary },
// its block 0 as held and the diary a writer header for `group` names, else
// null (group.js headerStubs).
async function readWriterCoreOf (ctx, key, group, rec = null, firsts = null) {
  return withNotedGroupCore(ctx, key, rec, async (core, never) => {
    if (core.contiguousLength === 0 || core.fork !== 0) return null
    let h = null
    let block = null
    try {
      block = await core.get(0, { wait: false, raw: true })
      h = decodeBlock(block)
    } catch {}
    const own = validateWriterHeader(h) === null && h.group === group
    if (firsts !== null && block !== null) firsts.set(key, { entry: { seq: 0, record: h }, diary: own ? h.diary : null })
    if (!own) {
      // Block 0 of fork 0 never changes, and a later fork never folds.
      if (block !== null) never()
      return null
    }
    return writerCoreState(core)
  })
}

// Public and private groups fold; a community root never does as a group.
function foldableHeader (h) {
  return validateGroupHeader(h) === null && h.kind === 'group' && (h.visibility === 'public' || h.visibility === 'private')
}

// A stored root that will never fold (its block 0 is no public group
// header): its kv groupWriters entry may give up its slot.
async function rootUnfoldable (ctx, group) {
  const root = await readGroupCore(ctx, group)
  if (root === null || root.length === 0) return false
  return root.fork !== 0 || !foldableHeader(root.entries[0].record)
}

// The slot walk of diary d in fold g (@varanda/core lib/group.js
// slotWalk), from its join history and its marks as the fold read them.
function diaryWalk (g, d, history = g.joins.get(d)) {
  const marks = g.input && g.input.marks instanceof Map ? g.input.marks.get(d) : undefined
  return slotWalk(history || [], marks, g.group)
}

// The writers of diary d the fold awaits, as the core node's
// unheldCountedWriters: the live, frozen and released writers of its slot
// walk (a released one may hold a leave), and the root when d is its
// creator's diary and bound it.
function walkCounted (g, d, history) {
  const walk = diaryWalk(g, d, history)
  const counted = [...walk.live, ...walk.frozen, ...walk.released]
  return d === g.cores.get(g.group).diary && walk.rootSlot ? [g.group, ...counted] : counted
}

// Whether diary d binds a writer the fold would count that is not HELD
// here (any stored core of d, counted by the fold or not, as the core node):
// only a sync can bring it. A held writer the fold drops (over the group
// cap, an unresolved rejoin) never makes an admit wait for ever.
function missingWriters (g, d, history) {
  const held = new Set()
  for (const [key, c] of g.cores) if (c.diary === d) held.add(key)
  // In a private group a writer whose latest join is off was unbound by its
  // device (a boxless writer replaced on rejoin): seeders refuse it, so it
  // can never be held, and the fold never counts it without a box.
  const off = new Set()
  if (g.private) {
    const latest = new Map()
    for (const j of history || []) latest.set(j.writer, j.on === true)
    for (const [w, on] of latest) if (!on) off.add(w)
  }
  return walkCounted(g, d, history).some((w) => !held.has(w) && !off.has(w))
}

function hasLeave (entries) {
  return entries.some(({ seq, record }) => seq >= 1 && record !== null && typeof record === 'object' && record.type === 'group-leave')
}

// An own writer still writes for the device until it holds a group-leave.
async function ownCoreLeft (ctx, key) {
  const core = await readGroupCore(ctx, key)
  return core === null || core.length === 0 || hasLeave(core.entries)
}

// The fold reports the own diary as left, a leave from another device of
// the diary included. A group that does not load is not known to be left.
async function foldSaysLeft (ctx, base, group) {
  const g = await loadGroup(ctx, base, group)
  return g !== null && statusOf(g, base.ownHex) === 'left'
}

// Room in kv groupWriters for `group` and every key of `more` not listed
// yet (null: a new core): at most MAX_GROUPS_PER_DIARY entries that still
// write ('limite de grupos atingido'); a full list gives up its oldest left
// entries, whose cores stay readable as replicas. An entry is left when its
// own core holds a leave or the fold says the diary left; folds are only
// read for a full list.
async function makeGroupRoom (ctx, base, group, more = []) {
  const entries = await store.readGroupWriters(ctx.storage)
  const need = [group, ...more].filter((key) => key === null || !entries.some((e) => e.group === key)).length
  if (entries.length + need <= MAX_GROUPS_PER_DIARY) return
  const left = []
  for (const e of entries) {
    if (e.kind === 'community') {
      if (await ownCoreLeft(ctx, e.key) || await communityUnfoldable(ctx, e.group) || await communitySaysLeft(ctx, base, e.group)) left.push(e)
      continue
    }
    if (await ownCoreLeft(ctx, e.key) || await rootUnfoldable(ctx, e.group) || await foldSaysLeft(ctx, base, e.group)) left.push(e)
  }
  // A group or community this device created is never evicted: its entry
  // holds the only copy of the root nonce, and the root cannot be written
  // without it.
  const victims = left.filter((e) => e.rootNonce === null)
  const over = entries.length + need - MAX_GROUPS_PER_DIARY
  if (victims.length < over) throw new UsageError(store.GROUPS_FULL)
  for (const victim of victims.slice(0, over)) {
    await store.addGroupReplica(ctx.storage, victim.key)
    await store.removeGroupWriter(ctx.storage, victim.group)
  }
}

// A diary's entries for a fold of `base`: the own diary (and, in a page
// fold, this device's identity, read as the own fold reads it) whole unless
// blocked, any other through feedRead's admission.
async function foldEntriesOf (ctx, base, d, rec = null) {
  const { ownHex, ownEntries, association, mod } = base
  if (d === ownHex) return mod.blocked.has(ownHex) ? null : ownEntries
  if (base.local && d === base.local.hex) return mod.blocked.has(d) ? null : base.local.entries
  if (rec === null || mod.blocked.has(d)) return admittedEntries(await replicaRead(ctx, d, mod), d, association, mod)
  let stamp = 'none'
  const read = await withReplica(ctx, d, async (core) => {
    stamp = await replicaStamp(core)
    return { entries: (await store.readVisible(core)).entries, fork: core.fork }
  })
  noteDep(rec, 'r', d, stamp)
  return admittedEntries(read, d, association, mod)
}

// The fold of `group` from local data, or null when its root is not held.
// asPage: base.ownHex is a page this device holds the secrets of
// (pageGroupRead), which has no own writer here.
async function loadGroup (ctx, base, group, asPage = false) {
  return (await memoFold(ctx, base, 'g', group, asPage, (kv, rec) => foldGroup(ctx, base, group, asPage, kv, rec))).value
}

async function foldGroup (ctx, base, group, asPage, kv, rec) {
  const { ownHex, mod } = base
  // A group block in the stored snapshot names the root key: the group reads
  // as unknown to every operation, its local cores stay where they are.
  if (mod.blocked.has(group)) return null
  const root = await readGroupCore(ctx, group, rec)
  if (root === null || root.length === 0 || root.fork !== 0) return null
  const rootHeader = root.entries[0].record
  if (!foldableHeader(rootHeader)) return null
  const listed = kv.writers.find((e) => e.group === group) || null
  const own = asPage ? null : listed
  const keys = new Set(kv.replicas)
  // A page fold keeps this device's identity's writer as a foreign one.
  if (listed !== null) keys.add(listed.key)
  keys.delete(group)
  const writers = []
  const cores = new Map([[group, { diary: rootHeader.diary, at: rootHeader.at, length: root.length, signed: root.signed, entries: root.entries }]])
  const firsts = new Map()
  for (const key of [...keys].sort()) {
    const core = await readWriterCoreOf(ctx, key, group, rec, firsts)
    if (core === null) continue
    const h = core.entries[0].record
    if (validateWriterHeader(h) !== null || h.group !== group) continue
    writers.push({ key, entries: core.entries, diary: h.diary, signed: core.signed })
    cores.set(key, { diary: h.diary, at: h.at, length: core.length, signed: core.signed, entries: core.entries })
  }
  const diaries = new Map()
  const joins = new Map()
  // The diaries' group-cut marks for this group (the creator's end its
  // root's authority).
  const marks = new Map()
  // The diaries' group-confirm records: only a leave its diary confirmed
  // ends a device's powers by diary-backed evidence.
  const confirms = new Map()
  // Only the diaries that can bind a core of this group: the own diary, the
  // creator's and the authors of the writers held (followed or stored for
  // the group, kv groupDiaries). Reading every follow would decode diaries
  // that bind nothing here on each group operation.
  for (const d of new Set([ownHex, rootHeader.diary, ...writers.map((w) => w.diary)])) {
    // A blocked own diary binds none of its writers, as in the core node (the
    // feed keeps its own rule for the own diary).
    const entries = await foldEntriesOf(ctx, base, d, rec)
    diaries.set(d, entries)
    if (entries !== null) {
      joins.set(d, groupJoinHistory(entries, group))
      // Through the module object: the group-ops test replaces groupCutHistory.
      marks.set(d, grp.groupCutHistory(entries, group))
      confirms.set(d, groupConfirmHistory(entries, group))
    }
  }
  // The parent community named by the immutable header, as buildCommunity
  // takes it (a blocked or unheld parent is null: the fold reads incomplete).
  const community = rootHeader.community
  const c = isHex64(community) ? await loadNotedCommunity(ctx, base, community, rec) : null
  // Header stubs (#350): a held block 0 settles a pair whose writer can never
  // count for the diary read here that bound it.
  const heads = grp.headerStubs(joins, firsts)
  const input = { root: { key: group, entries: root.entries }, writers, joins, marks, confirms, heads, community: c === null ? null : c.input }
  const priv = rootHeader.visibility === 'private'
  const mine = priv ? mineOf(group, rootHeader, writers, ownHex, boxHexOf(ctx)) : new Set()
  const epochs = []
  const built = foldWithKeys(ctx, input, mine, null, epochs)
  // `standalone`: a root naming no community (protocol section 10,
  // "Standalone groups"), whose authority is G's alone; never a group whose
  // parent is missing.
  return { group, own, built, cores, diaries, joins, input, mine, private: priv, epochs, community, c, standalone: grp.isStandaloneHeader(rootHeader) }
}

// The writer cores the fold counts for diary `d`: its own header names d and
// d ever joined it on (a later join off is an index hint, buildGroup keeps
// the writer's records). Cuts must cover all of them: an unlisted writer is
// cut from seq 0, which would undo its earlier moderation.
function boundWriters (g, d) {
  const history = g.joins.get(d) || []
  const out = []
  for (const [key, c] of g.cores) {
    if (c.diary === d && history.some((j) => j.writer === key && j.on === true)) out.push(key)
  }
  return out.sort()
}

// The acting admin's view of the target's writers: at most MAX_GROUP_CUTS,
// lowest keys first, each at its local contiguous length.
// Only writers the fold counted: a rejected one listed first would push a
// counted writer out of the 16 cuts, which then reads as cut from seq 0.
// grant = true (an on:true admit or admin, or an unban, whose restrictive
// side is the higher cut): records the writer already
// signed but this device has not downloaded exist before the event, so they
// must stay below the cut; protecting the group from a member whose earlier,
// unseen records would otherwise gain admission or authority. Every other
// event keeps the contiguous length.
function cutSeq (c, grant) {
  return grant ? Math.max(c.length, c.signed || 0) : c.length
}

// A writer its diary's slot walk released (#350) still counts for its
// block 0, leaves and key blocks only: no record names it.
function releasedWriter (g, writer) {
  return g.built.released instanceof Set && g.built.released.has(writer)
}

// The cut a record names on a counted writer, never past its diary's own
// cut on it (#350), as the core node's countedCuts and groupCuts.
function cappedCut (g, writer, grant) {
  const seq = cutSeq(g.cores.get(writer), grant)
  const cut = g.built.cuts instanceof Map ? g.built.cuts.get(writer) : undefined
  return { writer, seq: Number.isSafeInteger(cut) && cut < seq ? cut : seq }
}

function cutsFor (g, d, grant = false) {
  return boundWriters(g, d).filter((writer) => g.built.writers.has(writer) && !releasedWriter(g, writer)).slice(0, MAX_GROUP_CUTS)
    .map((writer) => cappedCut(g, writer, grant))
}

// The writers of diary d the fold counts (the creator's bound root
// included), each at its local length: a leave or a grant listing them
// covers exactly what this device saw of them. `frozen: false` leaves out
// the writers a diary cut froze (#350), as the core node: a new leave or
// grant never names them (their cut already fixes them), so a diary with
// eight live writers stays within the record's cuts.
function countedCuts (g, d, grant = false, { frozen = true } = {}) {
  const still = g.built.frozen instanceof Set ? g.built.frozen : new Set()
  const out = []
  for (const writer of g.built.writers) {
    const c = g.cores.get(writer)
    if (c !== undefined && c.diary === d && !releasedWriter(g, writer) && (frozen || !still.has(writer))) out.push(writer)
  }
  return out.sort().map((writer) => cappedCut(g, writer, grant))
}

function statusOf (g, d) {
  const st = g.built.members.get(d)
  return st === undefined ? null : st
}

// A diary the fold does not list (never joined, or every writer dropped)
// answers 'left', as in the core node: never a null role or state.
function stateOf (g, d) {
  const st = statusOf(g, d)
  return st === null ? 'left' : st
}

function roleOf (g, d) {
  const st = stateOf(g, d)
  if (st !== 'member') return st
  if (d === g.built.creator) return 'creator'
  return g.built.admins.has(d) ? 'admin' : 'member'
}

// A diary-bound root this device holds no writer for, while the fold still
// says the diary is absent or left: the account's writer cores are not
// stored yet. 'banned' and 'requested' are real answers and stay. Answering
// 'left' would offer a newcomer join.
// A leave the fold has seen (lastLeave) is a real leave, written on some
// device of the diary: it stays 'left'. A diary blocked by moderation is not
// arriving either.
function writersStillArriving (fold, ownHex, mod) {
  if (fold.own !== null) return false
  if (mod.blocked.has(ownHex)) return false
  const st = statusOf(fold, ownHex)
  if (st === 'left' && fold.built.lastLeave instanceof Map && fold.built.lastLeave.has(ownHex)) return false
  return st === null || st === 'left'
}

// `keys`: diaryGroupKeys(base.ownEntries) when the caller already has it
// (it reads the whole own diary, once per call rather than once per row).
function roleHere (fold, ownHex, base, keys = null) {
  if (!writersStillArriving(fold, ownHex, base.mod)) return roleOf(fold, ownHex)
  if (!(keys === null ? diaryGroupKeys(base.ownEntries) : keys).includes(fold.group)) return roleOf(fold, ownHex)
  return 'pending'
}

// The live slots the own diary takes in this root (#350): the live writers
// of its slot walk, and the root's slot once it bound the root. A frozen or
// released writer gave its slot back.
function diaryBound (fold, ownHex) {
  return liveSlots(diaryWalk(fold, ownHex))
}

function liveSlots (walk) {
  return walk.live.size + (walk.rootSlot ? 1 : 0)
}

// The frozen writers of the own diary in this root, and the frozen reserve
// left (rpc.md 5.42 writersFrozen, frozenRoom): while it lasts, a cut that
// freezes a writer gives a live slot back.
function diaryFrozen (walk) {
  return { writersFrozen: walk.frozen.size, frozenRoom: Math.max(0, MAX_FROZEN_WRITERS_PER_DIARY - walk.frozen.size) }
}

function isActingAdmin (g, d) {
  return statusOf(g, d) === 'member' && g.built.admins.has(d)
}

// The leave a new writer of diary d names in its `rejoin`: the causally
// latest counted leave of d in fold g (`lastLeave`, kept after a rejoin by
// another device), or null when d never left. A writer bound after a leave
// without naming it is cut by that leave.
function latestLeaveOf (g, d) {
  const map = g.built.lastLeave
  const ref = map instanceof Map ? map.get(d) : undefined
  return ref ? { writer: ref.writer, seq: ref.seq } : null
}

// The leave a new CW of a rejoin names: this device's own counted leave
// (`leaveOf`); else, when its CW is bound, counted and holds no leave, one
// it writes (and the diary confirms) there first; else the first leave the
// diary confirmed; else the diary's latest leave. A device that comes
// back so never takes a leave a stolen sibling appended as the boundary of
// its history. A failure after the extra leave surfaces like any other
// write of the join.
async function ownRejoinLeave (ctx, base, diary, c, ownHex) {
  const leaveOfIn = (g) => g.built.leaveOf instanceof Map ? g.built.leaveOf : new Map()
  // Only a leave of the diary's latest set: an older one would make the new
  // CW a past generation.
  const current = (g, w) => {
    const sets = g.built.leaveSetOf instanceof Map ? g.built.leaveSetOf : new Map()
    const last = latestLeaveOf(g, ownHex)
    return last !== null && sets.has(w) && sets.get(w) === sets.get(last.writer)
  }
  const own = c.own
  const ref = (r) => ({ writer: r.writer, seq: r.seq })
  if (own !== null && leaveOfIn(c).has(own.key) && current(c, own.key)) return { c, rejoin: ref(leaveOfIn(c).get(own.key)) }
  if (rejoinLeaveDue(c, ownHex)) {
    // Every counted own CW held here, as any leave of the diary: the fold
    // withdraws an unlisted one from seq 0. Never C's root: a creator back
    // after a forged leave keeps its powers (cycle 14).
    const cuts = countedCuts(c, ownHex, false, { frozen: false }).filter((x) => x.writer !== c.key)
    const record = buildRecord(() => grp.groupLeave({ seen: latestLeaveOf(c, ownHex), cuts }))
    const seq = await appendToOwnGroupCore(ctx, own, record)
    // The diary confirms it, as for any honest leave.
    await confirmLeave(ctx, diary, c.key, own.key, seq, record)
    await appendOwn(ctx, diary, groupJoinRecord({ group: c.key, writer: own.key, on: false }))
    base = { ...base, ownEntries: await store.readAll(diary) }
    c = await loadCommunity(ctx, base, c.key)
    const mine = leaveOfIn(c).get(own.key)
    if (mine && current(c, own.key)) return { c, rejoin: ref(mine) }
  }
  return { c, rejoin: diaryRejoin(c, ownHex) }
}

// Whether ownRejoinLeave appends a leave to this device's CW: bound by the
// own diary, still counted, and holding no leave of its own.
function rejoinLeaveDue (c, ownHex) {
  const own = c.own
  const core = own === null || own.key === c.key ? undefined : c.cores.get(own.key)
  return core !== undefined && !hasLeave(core.entries) && boundWriters(c, ownHex).includes(own.key) && c.built.writers.has(own.key)
}

// A new device: the first leave of the latest set this diary confirmed
// (turned its writer off), never a later one a stolen device forged; else
// the diary's latest leave.
function diaryRejoin (c, ownHex) {
  const confirmed = c.built.confirmedLeaveOf instanceof Map ? c.built.confirmedLeaveOf.get(ownHex) : undefined
  if (confirmed) return { writer: confirmed.writer, seq: confirmed.seq }
  return latestLeaveOf(c, ownHex)
}

// Whether this device's writer in g, bound and holding no leave of its own,
// may be kept for a diary the fold does not count as a member yet (a join
// cut short, or a request): a writer the fold retired while the diary is a
// member never is.
function ownPending (g, ownHex) {
  if (g.own === null) return false
  const c = g.cores.get(g.own.key)
  if (c === undefined || hasLeave(c.entries)) return false
  return !boundWriters(g, ownHex).includes(g.own.key) || statusOf(g, ownHex) === 'requested'
}

// The own writer of this device when the fold says a new record on it
// would count (`liveWriters`: counted, not retired by any leave of the
// diary, the diary a member and, in a group, not banned and its community
// writer live in the parent), else null.
function liveOwnWriter (g, ownHex) {
  if (g.own === null || !(g.built.liveWriters instanceof Set)) return null
  // A group root its creator's diary marked is never this device's writer
  // again: a returning creator joins through a new writer.
  if (g.own.key === g.group && g.built.rootCut !== null && g.built.rootCut !== undefined) return null
  if (g.built.liveWriters.has(g.own.key)) return g.own
  // A bound member writer the fold does not count (beyond the writer cap)
  // is returned, so requireCounted names the cap instead of a permission.
  const c = g.cores.get(g.own.key)
  if (c !== undefined && !g.built.writers.has(g.own.key) && !hasLeave(c.entries) && statusOf(g, ownHex) === 'member' &&
      boundWriters(g, ownHex).includes(g.own.key)) return g.own
  return null
}

// Whether the own diary marked `writer` in `group` (a group-cut, as
// device.disconnect writes): this device never reuses such a writer, a join
// takes a new one. Never a root.
function ownWriterCut (ownEntries, group, writer) {
  if (typeof writer !== 'string' || writer === group) return false
  return groupCutHistory(ownEntries, group).some((m) => m.writer === writer)
}

// liveOwnWriter, null for a writer the own diary cut.
function liveUncutWriter (g, ownHex, ownEntries) {
  return g.own !== null && ownWriterCut(ownEntries, g.group, g.own.key) ? null : liveOwnWriter(g, ownHex)
}

// A writer the fold did not count (beyond the writer cap) still looks live
// when another writer keeps the diary a member, but anything it writes is
// discarded by the fold.
function requireCounted (g, key) {
  if (!g.built.writers.has(key)) throw new UsageError(store.GROUP_FULL)
}

// A record from this device counts only for a member whose live writer the
// fold counted. liveOwnWriter also returns a bound writer past the cap, so
// the write can name the cap; requireCounted then refuses it, and so does this.
function countedLive (fold, ownHex) {
  if (statusOf(fold, ownHex) !== 'member') return false
  const own = liveOwnWriter(fold, ownHex)
  return own !== null && fold.built.writers.has(own.key)
}

function charterSet (fold) {
  return fold.built.charterWriters instanceof Set ? fold.built.charterWriters : new Set()
}

// The writer this creator device writes a group's charter on (protocol.md,
// "Charter from the creator's other devices"): the root while this device
// holds it and the fold counts its next record as charter, so older readers
// keep seeing the edit there; else its own live writer when the fold counts
// that one. Null otherwise.
function charterWriter (g, ownHex) {
  if (g.built.creator !== ownHex || statusOf(g, ownHex) !== 'member' || g.own === null) return null
  const charter = charterSet(g)
  if (g.own.rootNonce !== null && charter.has(g.group)) return { group: g.group, key: g.group, nonce: g.own.rootNonce }
  const own = liveOwnWriter(g, ownHex)
  if (own === null || own.key === g.group || !g.built.writers.has(own.key) || !charter.has(own.key)) return null
  return own
}

// The `at` of a charter record: strictly after every group-cut mark the own
// diary holds here, so the fold's cut bound never voids a record written
// after a cut on a device whose clock runs behind (protocol.md, writer
// contract).
function charterAt (fold, ownHex) {
  const marks = fold.input.marks instanceof Map ? fold.input.marks.get(ownHex) || [] : []
  let t = Date.now()
  for (const m of marks) {
    const at = m !== null && typeof m === 'object' && typeof m.at === 'string' ? Date.parse(m.at) : NaN
    if (Number.isFinite(at) && at + 1 > t) t = at + 1
  }
  return new Date(t).toISOString()
}

// The `seen` of a charter record on the creator's writer `wk` other than the
// root (protocol.md, writer contract): the fold's current winner of the
// field (`charterTop`) when it sits on another of the creator's non-root
// writers, else the root's latest held record. The fold ranks a sibling
// record by what its `seen` names, so naming the fold's `last` (often a
// member's post) would rank it below every root record. A winner on `wk`
// itself cannot be named (a ref to the own writer ranks at the floor), and
// the root would rank below a winner that names a sibling; so the record
// names what that winner names, which ties its rank and wins on seq.
// `field` is 'meta', 'image', 'about' or the admin's diary key.
function charterSeen (ctx, fold, wk, field) {
  const R = fold.input.root.key
  const rootLast = keptRootLast(fold)
  const rootRef = rootLast < 0 ? null : { writer: R, seq: rootLast }
  const tops = fold.built.charterTop || null
  let top = null
  if (tops !== null) top = field === 'meta' || field === 'image' || field === 'about' ? tops[field] : (tops.admin instanceof Map ? tops.admin.get(field) : null)
  if (!top || top.writer === R) return rootRef
  if (top.writer !== wk) return { writer: top.writer, seq: top.seq }
  const via = ownSeen(ctx, fold, wk, top.seq)
  const sibling = via !== null && via.writer !== R && via.writer !== wk &&
    fold.input.writers.some((w) => w.key === via.writer && w.diary === fold.built.creator)
  return sibling ? { writer: via.writer, seq: via.seq } : rootRef
}

// The latest root seq the fold keeps: a block it drops (invalid, or of a
// type this version does not know) has no rank slot, and a sibling record
// naming it would rank at the floor.
function keptRootLast (fold) {
  const header = (fold.input.root.entries.find((e) => e && e.seq === 0) || {}).record
  const community = header !== null && typeof header === 'object' && header.kind === 'community'
  const priv = !community && header !== null && typeof header === 'object' && header.visibility === 'private'
  let last = -1
  for (const e of fold.input.root.entries) {
    if (!e || !Number.isSafeInteger(e.seq) || e.seq <= last) continue
    if (e.seq === 0 || grp.validateGroupRecord(e.record, e.seq, { root: true, community, private: priv }) === null) last = e.seq
  }
  return last
}

// The `seen` of the own record at `seq` on writer `wk`; null when
// unreadable. A private group's envelope opens with any epoch key handed to
// `wk`, not only the held ones: an epoch the fold keeps only for reading is
// never in the holder, yet the record sealed under it may be the winner.
function ownSeen (ctx, fold, wk, seq) {
  const w = fold.input.writers.find((x) => x.key === wk)
  const e = w === undefined ? undefined : w.entries.find((x) => x && x.seq === seq)
  let r = e === undefined ? null : e.record
  if (r !== null && typeof r === 'object' && r.type === 'group-sealed') r = openOwnSealed(ctx, fold, wk, r)
  const ref = r === null || typeof r !== 'object' ? null : r.seen
  return ref !== null && typeof ref === 'object' && typeof ref.writer === 'string' && Number.isSafeInteger(ref.seq) ? ref : null
}

// Opens an envelope this device wrote on `wk`: with the held key of its
// epoch, else with each key of that epoch sealed to `wk` in the group's
// `group-key` blocks. A wrong key fails the box's MAC, so no key check is
// needed to read a record of the device's own writer.
function openOwnSealed (ctx, fold, wk, envelope) {
  const h = holderOf(ctx)
  const kid = envelope.kid
  if (h === null || kid === null || typeof kid !== 'object') return null
  const held = h.get(kid)
  if (held !== null) {
    const r = gc.openRecord(envelope, held)
    if (r !== null) return r
  }
  const pair = h.boxKeyPair()
  if (pair === null) return null
  for (const log of [fold.input.root, ...fold.input.writers]) {
    for (const x of log.entries) {
      const k = x && x.record
      if (k === null || typeof k !== 'object' || k.type !== 'group-key' || !Array.isArray(k.keys)) continue
      const first = log.key === kid.writer && x.seq === kid.seq
      const later = k.kid !== null && typeof k.kid === 'object' && k.kid.writer === kid.writer && k.kid.seq === kid.seq
      if (!first && !later) continue
      for (const entry of k.keys) {
        if (entry === null || typeof entry !== 'object' || entry.writer !== wk || typeof entry.sealed !== 'string') continue
        const out = gc.openFrom(b4a.from(entry.sealed, 'base64'), pair)
        if (out === null) continue
        try {
          if (out.byteLength < gc.KEY_BYTES) continue
          const r = gc.openRecord(envelope, out.subarray(0, gc.KEY_BYTES))
          if (r !== null) return r
        } finally {
          gc.wipe(out)
        }
      }
    }
  }
  return null
}

// The `seen` and `at` of a charter record on writer entry `w`: a root record
// keeps the fold's `last`, as before.
function charterFields (ctx, fold, ownHex, w, field) {
  return { seen: w.key === fold.input.root.key ? fold.built.last : charterSeen(ctx, fold, w.key, field), at: charterAt(fold, ownHex) }
}

// sealForGroup's 'aguardando nova chave', without calling it. The lock
// refusal is a different error. A public group never seals.
function rekeyBlocksWrite (ctx, g) {
  if (!g.private || boxHexOf(ctx) === null) return false
  if (g.built.rekeyPending || g.built.epoch === null) return true
  const h = holderOf(ctx)
  const epoch = g.built.epoch
  const opened = h !== null && g.epochs.some((e) => e.kid.writer === epoch.writer && e.kid.seq === epoch.seq)
  return !opened || h.has(epoch) !== true
}

function groupCanWrite (ctx, g, ownHex) {
  // Mirrors requireParent: a post fails while the parent community root is not
  // held or folded here; a standalone group has no parent to wait for.
  return countedLive(g, ownHex) && g.built.orphan !== true && (g.standalone === true || (g.built.community !== null && g.c !== null)) && !rekeyBlocksWrite(ctx, g)
}

function authorOf (g, d, association, mod) {
  const entries = g.diaries.get(d)
  if (!entries) return { name: null, username: null }
  const profile = latestProfile(entries)
  return {
    name: profile === null ? null : profile.name,
    username: latestUsername(entries, d, association, { revokedIssuers: mod.revokedIssuers })
  }
}

// A join by key records the group before any sync fetched its root. Until
// the root arrives the group is pending -> { group, own } (own: the kv
// groupWriters entry, or null), or null when the root is held or the group
// is blocked.
async function pendingOf (ctx, mod, group) {
  if (mod.blocked.has(group)) return null
  const root = await readGroupCore(ctx, group)
  if (root !== null && root.length > 0) return null
  return { group, own: (await store.readGroupWriters(ctx.storage)).find((e) => e.group === group) || null }
}

function requirePendingOwn ({ own }) {
  if (own === null) throw new Error(GROUP_NOT_FOUND)
  return own
}

const PENDING_INFO = { name: null, image: null, imageAuthor: null, join: null, role: 'pending', members: 0 }

// Writes in a group need its parent folded and holding it: an orphan
// (the header names a community whose catalogue does not hold the group)
// refuses for ever, a parent not held yet until a sync brings it. A
// standalone group has no parent.
function requireParent (g) {
  if (g.standalone === true) return
  if (g.built.orphan) throw new UsageError(GROUP_ORPHAN)
  if (g.built.community === null || g.c === null) throw new UsageError(COMMUNITY_WAIT)
}

// Opens the own diary and folds `group`: write = true needs the unlocked
// identity, the group key derivation and block 0, and (`guard`) the parent
// community (requireParent). A pending group goes to `pending` when given,
// and is NOT_FOUND otherwise.
async function withGroup (ctx, group, write, fn, pending = null, guard = write) {
  if (write) needGroupKeys(ctx)
  const key = groupKeyOf(group)
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (write && diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const base = { ownHex, ownEntries: await store.readAll(diary), association, mod }
    const g = await loadGroup(ctx, base, key)
    if (g === null) {
      const p = pending === null ? null : await pendingOf(ctx, mod, key)
      if (p === null) throw new Error(GROUP_NOT_FOUND)
      return pending(p, { diary, ownHex, base })
    }
    if (guard) requireParent(g)
    return fn({ diary, ownHex, base, g })
  })
}

async function refold (ctx, diary, base, group) {
  return loadGroup(ctx, { ...base, ownEntries: await store.readAll(diary) }, group)
}

// A writer beyond the writer cap is not counted, so the fold may hold no
// state for the diary at all: that is never reported as 'member'.
function joinState (g, ownHex, writer) {
  const st = statusOf(g, ownHex)
  if (st === 'requested' || st === 'left') return st
  if (!g.built.writers.has(writer)) throw new UsageError(store.GROUP_FULL)
  return 'member'
}

// The cap keeps MAX_GROUP_WRITERS - 1 writers besides the root.
function groupWritersFull (g) {
  let n = 0
  for (const key of g.built.writers) if (key !== g.group) n++
  return n >= grp.MAX_GROUP_WRITERS - 1
}

// -> { group }: a new group inside `community` whose root is a new own
// core; the own diary binds it at once (writer === group), then the own
// community writer records the group-create that puts it in the catalogue
// (a failure in between leaves an orphan root nobody lists). A private root
// holds the header (name null, this device's box), the first epoch sealed to
// that box and the name in a sealed group-meta; the epoch key stays in the
// holder only. Without `community` the group is standalone (protocol
// section 10, "Standalone groups"): its header names no community and no
// member, any member may create one, and no catalogue lists it.
async function groupCreate (ctx, { name, join, visibility = 'public', community }) {
  needGroupKeys(ctx)
  const priv = visibility === 'private'
  const boxHex = priv ? needBox(ctx) : null
  const h = priv ? holderOf(ctx) : null
  const tok = priv ? h.token() : null
  const standalone = community === undefined
  const C = standalone ? null : communityKeyOf(community)
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const base = { ownHex, ownEntries: await store.readAll(diary), association, mod }
    await refuseOffDevice(ctx, base.ownEntries, ownHex)
    const { c, root, member } = standalone ? { c: null, root: null, member: null } : await communityForCreate(ctx, base, C)
    const header = buildRecord(() => grp.groupHeader({
      kind: 'group',
      diary: ownHex,
      community: C,
      member,
      visibility: priv ? 'private' : 'public',
      join: priv ? 'approval' : join,
      name: priv ? null : name,
      box: boxHex
    }))
    // Checked before anything is written: a bad name must not leave a root.
    if (priv) buildRecord(() => grp.groupMeta({ name, join: 'approval', seen: null }))
    await makeGroupRoom(ctx, base, null)
    const { core, key, nonce } = await newOwnGroupCore(ctx)
    const epochKey = priv ? gc.newEpochKey() : null
    try {
      await store.appendGroupRecord(core, header, { root: true, private: priv, limits: ctx.limits })
      if (priv) {
        const kid = { writer: key, seq: core.length }
        const sealed = b4a.toString(gc.sealEpochKey(epochKey, key, kid, b4a.from(boxHex, 'hex')), 'base64')
        await store.appendGroupRecord(core, buildRecord(() => grp.groupKey({ kid: null, basis: [], keys: [{ writer: key, sealed }], commit: hex(gc.keyCommit(epochKey, key, kid)) })), { root: true, private: true, limits: ctx.limits })
        const meta = buildRecord(() => grp.groupMeta({ name, join: 'approval', seen: kid }))
        const { nonce: n, box } = gc.sealRecord(grp.sealedInner(meta, { writer: key, group: key, kid }), epochKey)
        await store.appendGroupRecord(core, buildRecord(() => grp.groupSealed({ kid, nonce: n, box, at: meta.at })), { root: true, private: true, limits: ctx.limits })
        h.put(tok, kid, epochKey)
      }
    } finally {
      if (epochKey !== null) gc.wipe(epochKey)
      await core.close()
    }
    await store.putGroupWriter(ctx.storage, { group: key, key, nonce, rootNonce: nonce })
    await appendOwn(ctx, diary, groupJoinRecord({ group: key, writer: key, on: true }))
    await noteDeviceWriter(ctx, diary, key, key, { root: true })
    if (!standalone) await appendToOwnGroupCore(ctx, root, buildRecord(() => grp.groupCreateRecord({ group: key, seen: c.built.last })))
    return { group: key }
  })
}

// The checks that need the fold (ban, membership, rejoin) wait for the
// root: kv groupReplicas makes the next sync fetch it, and the fold then
// decides the state.
// `member`: the own live community writer a group writer names; a
// community writer (`community: true`) names none.
async function pendingJoin (ctx, { group, own }, { diary, ownHex, base }, { member = null, community = false } = {}) {
  await refuseOffDevice(ctx, base.ownEntries, ownHex)
  const core = own === null ? null : await readGroupCore(ctx, own.key)
  // A listed writer the diary has not bound yet is reused (and named by a
  // new join below) only when this device derives it.
  const ownBound = core !== null && groupJoinHistory(base.ownEntries, group).some((j) => j.on && j.writer === own.key)
  const written = core !== null && core.length > 0 && (ownBound || await ownWriterDerived(ctx, own))
  if (written && hasLeave(core.entries)) throw new UsageError('o grupo ainda não chegou: entre de novo depois da sincronização')
  let writer = written ? own.key : null
  // A reused CW's first on-join signs its header's rejoin, as communityJoin
  // does: without it the fold takes the CW as generation 0.
  const rejoin = written && community ? headerRejoin(core) : null
  if (writer === null) {
    if (!ownWalkHasRoom(base.ownEntries, group)) throw new UsageError(store.GROUP_FULL)
    await makeGroupRoom(ctx, base, group)
    const record = buildRecord(() => grp.writerHeader({ group, diary: ownHex, member, rejoin: null }))
    const created = await newOwnGroupCore(ctx)
    try {
      await store.appendGroupRecord(created.core, record, { root: false, community, limits: ctx.limits })
    } finally {
      await created.core.close()
    }
    await store.putGroupWriter(ctx.storage, { group, key: created.key, nonce: created.nonce, rootNonce: null, ...(community ? { kind: 'community' } : {}) })
    writer = created.key
  }
  await store.addGroupReplica(ctx.storage, group)
  const joins = groupJoinHistory(base.ownEntries, group)
  if (!joins.some((j) => j.writer === writer && j.on)) {
    await appendOwn(ctx, diary, groupJoinRecord({ group, writer, on: true, ...(rejoin ? { rejoin } : {}) }))
    await noteDeviceWriter(ctx, diary, group, writer)
  }
  return { state: 'pending' }
}

// The header of root `group` the pending join's hint is checked against:
// its block 0 read now through the seeder (ctx.peekGroupRoot, ./root-peek.js)
// and verified by Hypercore against G, the root's own key. The hint comes
// from the seeder's unauthenticated index, and a pending join written on a
// wrong one would leave a join record in the diary and spend a group slot.
// Fails closed before any write: no reader, a read that fails or times out
// and a forked core refuse with GROUP_ROOT_UNREAD (nothing written, never
// uncertain); a block that is no valid group root (malformed, legacy, a
// community root) with GROUP_NOT_FOUND, as the held branch.
async function peekedRootHeader (ctx, group) {
  if (typeof ctx.peekGroupRoot !== 'function') throw new UsageError(GROUP_ROOT_UNREAD)
  let raw
  try {
    raw = await ctx.peekGroupRoot(group)
  } catch {
    throw new UsageError(GROUP_ROOT_UNREAD)
  }
  if (raw === null || raw === undefined) throw new UsageError(GROUP_ROOT_UNREAD)
  const header = decodeBlock(raw)
  if (header === null || validateGroupHeader(header) !== null || header.kind !== 'group') throw new Error(GROUP_NOT_FOUND)
  return header
}

// -> { state: 'member' | 'requested' | 'left' | 'pending' }. The caller
// needs a live writer in the group's community (status 'member' there);
// `community` is the hint a pending root needs. Idempotent while this
// device's writer still writes; a writer that left is followed by a new one
// naming the diary's latest leave (rejoin). A standalone group (held root
// naming no community) is joined directly, its writer naming member = G;
// `standalone: true` is the other hint of a pending root, and either hint
// that contradicts a held header is refused before any write. A pending
// root's hint is checked against its block 0 read through the seeder
// (peekedRootHeader) before the first write.
async function groupJoin (ctx, { group, community = null, standalone = false }) {
  const hint = community === null || community === undefined ? null : communityKeyOf(community)
  const alone = standalone === true
  // As the core node: genesis and the off-device refusal come before the
  // hint refusals.
  return withGroup(ctx, group, true, async (ids) => {
    const { ownHex, g } = ids
    await refuseOffDevice(ctx, ids.base.ownEntries, ownHex)
    if (alone && hint !== null) throw new UsageError(JOIN_STANDALONE_INVALID)
    if (g.standalone === true) {
      if (hint !== null) throw new UsageError(JOIN_COMMUNITY_INVALID)
      return joinLoaded(ctx, ids, g.group)
    }
    if (alone) throw new UsageError(JOIN_STANDALONE_INVALID)
    if (hint !== null && hint !== g.community) throw new UsageError(GROUP_OTHER_COMMUNITY)
    requireParent(g)
    const cw = liveUncutWriter(g.c, ownHex, ids.base.ownEntries)
    if (cw === null || statusOf(g.c, ownHex) !== 'member') throw new UsageError(COMMUNITY_FIRST)
    return joinLoaded(ctx, ids, cw.key)
  }, async (p, ids) => {
    await refuseOffDevice(ctx, ids.base.ownEntries, ids.ownHex)
    if (alone && hint !== null) throw new UsageError(JOIN_STANDALONE_INVALID)
    const core = p.own === null ? null : await readGroupCore(ctx, p.own.key)
    // A writer already written answers again without a new one.
    if (core !== null && core.length > 0) return pendingJoin(ctx, p, ids)
    if (!alone && hint === null) throw new UsageError(GROUP_COMMUNITY_NEEDED)
    if (!alone && ids.base.mod.blocked.has(hint)) throw new Error(COMMUNITY_NOT_FOUND)
    // The hint is the seeder's: the root's signed header decides, as the
    // held branch's refusals do.
    const header = await peekedRootHeader(ctx, p.group)
    const standaloneRoot = grp.isStandaloneHeader(header)
    if (alone) {
      if (!standaloneRoot) throw new UsageError(JOIN_STANDALONE_INVALID)
      // The root names itself as the member.
      return pendingJoin(ctx, p, ids, { member: p.group })
    }
    if (standaloneRoot) throw new UsageError(JOIN_COMMUNITY_INVALID)
    if (header.community !== hint) throw new UsageError(GROUP_OTHER_COMMUNITY)
    const c = await loadCommunity(ctx, ids.base, hint)
    if (c === null) throw new UsageError(COMMUNITY_WAIT)
    const cw = liveOwnWriter(c, ids.ownHex)
    if (cw === null || statusOf(c, ids.ownHex) !== 'member') throw new UsageError(COMMUNITY_FIRST)
    return pendingJoin(ctx, p, ids, { member: cw.key })
  }, false)
}

// The join of a loaded group through a new or listed own writer whose
// header names `member` (the own community writer).
async function joinLoaded (ctx, { diary, ownHex, base, g }, member) {
  await refuseOffDevice(ctx, base.ownEntries, ownHex)
  // bans, not members: a diary banned before it had a writer is not listed.
  if (g.built.bans.has(ownHex)) throw new UsageError(GROUP_FORBIDDEN)
  // A blocked own diary binds none of its writers in the fold.
  if (g.diaries.get(ownHex) === null) throw new UsageError(GROUP_FORBIDDEN)
  // In a private group a writer whose header box is not this device's
  // (null from a join before the root arrived, or another key) never
  // counts: it stays retired and a boxed writer takes its place.
  const box = g.private ? needBox(ctx) : null
  const usable = (key) => !g.private || boxOfWriter(g, key) === box
  const cut = (key) => ownWriterCut(base.ownEntries, g.group, key)
  const current = g.own === null ? undefined : g.cores.get(g.own.key)
  // A listed writer naming another community writer than the live one
  // would not count: a new writer takes its place.
  const sameMember = current !== undefined && (g.own.key === g.group || (current.entries.length > 0 && current.entries[0].record.member === member))
  const boxStale = g.private && g.own !== null && g.own.key !== g.group && !usable(g.own.key)
  // An own writer the fold does not count whose header names another member
  // than this join (a hint the arriving root contradicted) never counts
  // either: it goes the same way, or the diary, a member through another
  // device, would answer GROUP_FULL for ever. A counted writer is kept.
  const memberStale = !boxStale && current !== undefined && current.entries.length > 0 && !sameMember && !g.built.writers.has(g.own.key)
  const live = liveOwnWriter(g, ownHex)
  if (!memberStale && live !== null && usable(live.key) && !cut(live.key)) return { state: joinState(g, ownHex, live.key) }
  // As the core node: the unusable own writer's binding goes first, so
  // nobody waits for a core that seeders refuse.
  // The off join keeps its slot in the slot walk: a cut before the new join
  // gives it back (#350). Both are written only once the room check passed.
  const replace = []
  const stale = boxStale || memberStale
  if (stale) {
    const last = groupJoinHistory(base.ownEntries, g.group).filter((j) => j.writer === g.own.key).pop()
    if (last !== undefined && last.on) replace.push({ kind: 'join', writer: g.own.key, on: false })
    const held = g.cores.get(g.own.key)
    // Only a box-stale writer is cut at 0 when boxless; a member-stale one
    // keeps every record it holds (retiredWriterCut).
    const cut = boxStale ? replacedWriterCut(held === undefined ? null : held.entries) : retiredWriterCut(held === undefined ? null : held.entries)
    const marked = groupCutHistory(base.ownEntries, g.group).some((m) => m.writer === g.own.key && m.cut <= cut)
    if (last !== undefined && cut !== null && !marked) replace.push({ kind: 'cut', writer: g.own.key, cut })
  }
  // Listed and still writing but not bound (a join cut short): bind it.
  const left = statusOf(g, ownHex) === 'left'
  let writer = !left && sameMember && !cut(g.own.key) && ownPending(g, ownHex) && usable(g.own.key) && await ownWriterDerived(ctx, g.own) ? g.own.key : null
  if (writer === null) {
    if (groupWritersFull(g)) throw new UsageError(store.GROUP_FULL)
    if (!stale) replace.push(...retireOwnWriter(g, base.ownEntries))
    // The diary's own slot walk, after the off join and the cut above: a
    // new writer it would not count live never counts.
    if (!walkHasRoom(groupJoinHistory(base.ownEntries, g.group), groupCutHistory(base.ownEntries, g.group), g.group, replace)) {
      throw new UsageError(live !== null ? GROUP_BOXLESS_FULL : store.GROUP_FULL)
    }
    // Before the off join and the cut, as communityJoin does.
    await makeGroupRoom(ctx, base, g.group)
  }
  for (const e of replace) {
    if (e.kind === 'join') await appendOwn(ctx, diary, groupJoinRecord({ group: g.group, writer: e.writer, on: false }))
    else await appendOwn(ctx, diary, groupCutRecord({ group: g.group, writer: e.writer, cut: e.cut }))
  }
  if (writer === null) {
    // The causal latest leave, never the newest timestamp.
    const rejoin = latestLeaveOf(g, ownHex)
    const record = buildRecord(() => grp.writerHeader({ group: g.group, diary: ownHex, member, rejoin, box }))
    const { core, key, nonce } = await newOwnGroupCore(ctx)
    try {
      await store.appendGroupRecord(core, record, { root: false, limits: ctx.limits })
    } finally {
      await core.close()
    }
    if (g.own !== null) await store.addGroupReplica(ctx.storage, g.own.key)
    await store.putGroupWriter(ctx.storage, { group: g.group, key, nonce, rootNonce: g.own === null ? null : g.own.rootNonce })
    writer = key
  }
  await appendOwn(ctx, diary, groupJoinRecord({ group: g.group, writer, on: true }))
  await noteDeviceWriter(ctx, diary, g.group, writer)
  return { state: joinState(await refold(ctx, diary, base, g.group), ownHex, writer) }
}

// Whether a new writer the own diary binds to `group` takes a live slot of
// its slot walk (#350): not the writers bound or held, since a frozen or
// released writer frees its slot and one past the cap never held any.
function ownWalkHasRoom (ownEntries, group) {
  return walkHasRoom(groupJoinHistory(ownEntries, group), groupCutHistory(ownEntries, group), group)
}

// The off join and the cut that retire this device's writer of the group
// when a join replaces it (#350), as the core node's retireLocalWriter:
// retired by a leave of any device of the diary, or naming another
// community writer than the live one, it would keep its live slot in the
// diary's walk for good. The cut sits at the length this device holds of
// its own core (retiredWriterCut), so every record it wrote keeps counting.
// `leaving`: a community join appends a leave to it first (ownRejoinLeave),
// so the cut planned before anything is written sits past that leave, as
// the one written after it does. A writer the walk still has live gets the
// cut even when a mark is already there (written while the walk had no room
// to freeze or release it), so the walk can take it now; never above the
// lowest mark on it.
function retireOwnWriter (g, ownEntries, { leaving = false } = {}) {
  if (g.own === null || g.own.key === g.group) return []
  const key = g.own.key
  const joins = groupJoinHistory(ownEntries, g.group)
  const marks = groupCutHistory(ownEntries, g.group)
  if (!slotWalk(joins, marks, g.group).live.has(key)) return []
  const held = g.cores.get(key)
  let entries = held === undefined ? null : held.entries
  if (leaving && Array.isArray(entries)) entries = [...entries, { seq: entries.reduce((n, e) => Math.max(n, e.seq + 1), 0), record: null }]
  const cut = retiredWriterCut(entries)
  if (cut === null) return []
  const out = []
  const last = joins.filter((j) => j.writer === key).pop()
  if (last !== undefined && last.on) out.push({ kind: 'join', writer: key, on: false })
  let low = cut
  for (const m of marks) if (m.writer === key && Number.isSafeInteger(m.cut) && m.cut < low) low = m.cut
  out.push({ kind: 'cut', writer: key, cut: low })
  return out
}

// -> { state: 'left' }: a group-leave in this device's writer, then the
// diary's join off (an index hint only). No local core is deleted.
async function groupLeave (ctx, { group }) {
  return withGroup(ctx, group, true, async ({ diary, ownHex, g }) => {
    // A ban outlives any leave in the fold (status 'banned' wins over
    // 'left'), so a banned leave would report a state that never takes
    // effect. The fold applies a leave whatever the ban layer says of the
    // writers, so a ban that lingers for a writer an unban missed must not
    // lock the member in.
    if (statusOf(g, ownHex) === 'banned') throw new UsageError(GROUP_FORBIDDEN)
    // Already left in the fold, through any device: nothing to write.
    if (statusOf(g, ownHex) === 'left') return { state: 'left' }
    // The fold applies a leave whatever the writer ban layer says, so a
    // counted, bound own writer without a leave that a lingering ban keeps
    // out of liveWriters leaves too.
    let own = liveOwnWriter(g, ownHex)
    if (own === null && g.own !== null && g.built.writers.has(g.own.key) && !hasLeave(g.cores.get(g.own.key).entries) &&
        boundWriters(g, ownHex).includes(g.own.key)) own = g.own
    if (own === null) throw new UsageError(GROUP_UNCHANGED)
    requireCounted(g, own.key)
    // seen orders the leave after everything this device folded, a rejoin of
    // another device of the diary included.
    // Every counted writer of the own diary is listed (retired ones and the
    // creator's root included): the fold withdraws an unlisted one from seq 0.
    const cuts = countedCuts(g, ownHex, false, { frozen: false })
    // The fold withdraws the leaving diary's records on its other writers
    // anyway, so anyone leaves at once. The creator's bound root keeps the
    // cut rule: the leave must list it, or the group's charter would be
    // withdrawn from seq 0. Any device holding the root lists it (its key is
    // not needed), so a creator whose first device was lost still leaves.
    const root = g.cores.get(g.group)
    if (root.diary === ownHex && g.built.writers.has(g.group) && !cuts.some((c) => c.writer === g.group)) {
      throw new UsageError(GROUP_LEAVE_CREATOR)
    }
    await appendToOwnGroupCore(ctx, own, buildRecord(() => grp.groupLeave({ seen: g.built.last, cuts })), g.private)
    await appendOwn(ctx, diary, groupJoinRecord({ group: g.group, writer: own.key, on: false }))
    return { state: 'left' }
  }, async (p, { diary, base }) => {
    const own = requirePendingOwn(p)
    const core = await readGroupCore(ctx, own.key)
    if (core === null || core.length === 0 || hasLeave(core.entries)) throw new UsageError(GROUP_UNCHANGED)
    // No fold yet, so the leave can list only this device's writer: any
    // other writer the own diary binds (another device, the creator's root)
    // would be withdrawn from seq 0 with its posts and moderation.
    const others = groupJoinHistory(base.ownEntries, p.group).some((j) => j.on && j.writer !== own.key)
    if (others) throw new UsageError(GROUP_LEAVE_WAIT)
    const cuts = [{ writer: own.key, seq: core.length }]
    await appendToOwnGroupCore(ctx, own, buildRecord(() => grp.groupLeave({ seen: null, cuts })))
    await appendOwn(ctx, diary, groupJoinRecord({ group: p.group, writer: own.key, on: false }))
    return { state: 'left' }
  }, false)
}

// -> { seq }. `seen` is the newest record of the local causal order.
// `media` (optional) points into this device's declared media cores, as
// post.create's descriptors: private items (sealed, mediaUpload with
// sealed: true) in a private group, public descriptors in a public one. The
// upload is a separate earlier call, so a post that fails here leaves its
// blocks orphaned in the media core; nothing is retried.
// `topic: true` also marks the new post a forum topic (group-topic) and
// `poll` (with topic only, the method table's cross check) gives it a
// group-poll, both side records on the same own writer right after the post.
// `event` (Eventos) gives a root post a group-event right after it (after
// its group-topic when `topic: true`): never with a poll, a reply, a
// forward, media, a card or sealed (the method table's cross check, checked
// again here).
// Public groups only: a private group refuses before anything is written.
// The post and its side records go in one atomic append (all or none).
async function groupPost (ctx, { group, text, replyTo = null, media = null, card = null, fwd = 0, sealed = false, topic = false, poll = null, event = null }) {
  const withPoll = poll !== null && poll !== undefined
  const withEvent = event !== null && event !== undefined
  const forum = topic === true || withPoll || withEvent
  const withMedia = media !== null && media !== undefined
  if (withEvent && (withPoll || withMedia || (card !== null && card !== undefined) || (replyTo !== null && replyTo !== undefined) || fwd === 1 || sealed === true)) {
    throw new UsageError(EVENT_PARAM_INVALID)
  }
  // Checked before withGroup, which holds the diary open.
  if (withMedia) {
    // A voice note is the only item of its post, never next to photos.
    if (Array.isArray(media) && media.length !== 1 && media.some(isVoiceItem)) throw badMedia()
    await verifyMedia(ctx, media, null, sealed === true ? validPrivateItem : (d) => validateDescriptor(d) === null || validAudioDescriptor(d), MAX_GROUP_MEDIA)
  }
  if (card && card.image !== null) await verifyMedia(ctx, [card.image], null, sealed === true ? validPrivateItem : (d) => validateDescriptor(d) === null)
  return withGroup(ctx, group, true, async ({ ownHex, g }) => {
    if (withEvent && g.private) throw new UsageError(GROUP_EVENT_PUBLIC)
    if (forum && (g.private || sealed === true)) throw new UsageError(GROUP_FORUM_PUBLIC)
    if (sealed === true && !g.private) throw new UsageError(GROUP_SEALED_MEDIA_PUBLIC)
    if ((withMedia || (card && card.image !== null)) && sealed !== true && g.private) throw new UsageError(GROUP_PRIVATE_MEDIA_SEALED)
    const own = liveOwnWriter(g, ownHex)
    if (own === null || statusOf(g, ownHex) !== 'member') throw new UsageError(GROUP_FORBIDDEN)
    requireCounted(g, own.key)
    let record = buildRecord(() => grp.groupPost({ text, replyTo, fwd, card, media: withMedia ? media : null, seen: g.built.last, sealed: g.private }))
    if (g.private) record = sealForGroup(ctx, g, own.key, record)
    if (!forum) return { seq: await appendToOwnGroupCore(ctx, own, record, g.private) }
    // The post and its side records are one atomic append: seqs root, root+1
    // (and root+2), as foldTopics expects, and a failure writes none. The side
    // records name the root at the seq the store gives it.
    let seq = -1
    await appendManyToOwnGroupCore(ctx, own, (first) => {
      seq = first
      const target = { writer: own.key, seq }
      return [
        record,
        ...(topic === true || withPoll ? [buildRecord(() => grp.groupTopic({ target, seen: g.built.last }))] : []),
        ...(withPoll ? [buildRecord(() => grp.groupPoll({ target, options: poll, seen: g.built.last }))] : []),
        ...(withEvent ? [buildRecord(() => grp.groupEvent({ target, title: event.title, start: event.start, end: event.end, place: event.place, seen: g.built.last }))] : [])
      ]
    })
    return { seq }
  })
}

// The own live community writer when a record at its next position would
// act with authority in community fold c (`authorityWriters`: C's creator on
// the bound root, or the admin layer on there with the ban off), else null.
function communityAuthority (c, ownHex) {
  if (c === null) return null
  const cw = liveOwnWriter(c, ownHex)
  return cw !== null && c.built.authorityWriters instanceof Set && c.built.authorityWriters.has(cw.key) ? cw : null
}

// The same in the community holding group g, while the gate is on.
function communityPower (g, ownHex) {
  return g.built.community === null || g.c === null ? null : communityAuthority(g.c, ownHex)
}

// Where this device writes a moderation of g: { own } when the fold gives
// its live G writer authority at the next position (`authorityWriters`: the
// group's creator or its root admin layer), else { cw } (its community
// writer, records naming G) when the parent gives that CW authority; null
// otherwise.
function moderatorOf (g, ownHex) {
  const own = liveOwnWriter(g, ownHex)
  // An uncounted own writer goes on to requireCounted (the cap's message).
  if (own !== null && !g.built.writers.has(own.key)) return { own }
  if (own !== null && g.built.authorityWriters instanceof Set && g.built.authorityWriters.has(own.key)) return { own }
  const cw = communityPower(g, ownHex)
  return cw !== null ? { cw } : null
}

// A moderation record, checked against the local fold first, in this
// device's writer or community writer (moderatorOf); make(g, ownHex,
// viaCommunity) builds it.
async function groupModerate (ctx, group, make, keyChange = null) {
  return withGroup(ctx, group, true, async ({ ownHex, base, g }) => {
    const by = moderatorOf(g, ownHex)
    if (by === null) throw new UsageError(GROUP_FORBIDDEN)
    if (g.private) needBox(ctx)
    const record = make(g, ownHex, by.cw !== undefined)
    if (by.cw !== undefined) {
      await appendToOwnGroupCore(ctx, by.cw, record)
    } else {
      requireCounted(g, by.own.key)
      await appendToOwnGroupCore(ctx, by.own, record, g.private)
    }
    if (g.private && keyChange !== null) await afterKeyChange(ctx, base, g.group, ownHex, keyChange(record))
    return { ok: true }
  })
}

// History on admit after an on: true grant, a rotation after a withdrawal.
function grantKeyChange (record) {
  return record.on === true ? { history: true } : { rotate: true }
}

// The author keeps the right to hide their own posts after leaving: the
// fold takes an author hide from any bound writer of the author's diary, so
// it goes to this device's bound writer even when that writer has left.
// Hiding anyone else's post needs an acting admin and a live writer.
async function groupHide (ctx, { group, target, on }) {
  return withGroup(ctx, group, true, async ({ ownHex, g }) => {
    const c = g.cores.get(target && typeof target === 'object' ? String(target.writer).toLowerCase() : '')
    let writer = null
    if (c !== undefined && c.diary === ownHex) {
      writer = liveOwnWriter(g, ownHex)
      if (writer === null && g.own !== null && boundWriters(g, ownHex).includes(g.own.key)) writer = g.own
    } else {
      const by = moderatorOf(g, ownHex)
      if (by !== null && by.cw !== undefined) {
        await appendToOwnGroupCore(ctx, by.cw, buildRecord(() => grp.communityHide({ group: g.group, target, on, seen: g.built.last })))
        return { ok: true }
      }
      if (by !== null) writer = by.own
    }
    if (writer === null) throw new UsageError(GROUP_FORBIDDEN)
    requireCounted(g, writer.key)
    let record = buildRecord(() => grp.groupHide({ target, on, seen: g.built.last }))
    if (g.private) record = sealForGroup(ctx, g, writer.key, record)
    await appendToOwnGroupCore(ctx, writer, record, g.private)
    return { ok: true }
  })
}

const GROUP_POST_MISSING = 'mensagem não encontrada'
// Foruns e enquetes (docs/rpc.md).
const GROUP_FORUM_PUBLIC = 'fóruns e enquetes só em grupo público'
const GROUP_TOPIC_MISSING = 'tópico não encontrado'
const GROUP_POLL_MISSING = 'enquete não encontrada'
const GROUP_PICK_INVALID = 'opção inválida'
// Eventos (docs/rpc.md).
const GROUP_EVENT_PUBLIC = 'eventos só em grupo público'
const EVENT_PARAM_INVALID = 'parâmetro inválido: event'

// A visible post of fold g at `target`: hidden posts and posts of diaries
// left out of the fold's readers take no reactions and list no reactors.
function visiblePost (g, target) {
  const post = g.built.posts.find((p) => p.writer === target.writer && p.seq === target.seq)
  if (post === undefined || post.hidden || !g.diaries.get(post.diary)) throw new UsageError(GROUP_POST_MISSING)
  return post
}

// group.read's compact summary: never the `by` lists, whose size the page
// maximum does not cover (docs/rpc.md section 2). Absent when empty.
function reactionSummary (post, ownHex) {
  if (!Array.isArray(post.reactions) || post.reactions.length === 0) return {}
  return { reactions: post.reactions.map((r) => ({ emoji: r.emoji, count: r.count, mine: r.by.includes(ownHex) })) }
}

// Who may post may react (docs/rpc.md 5.117): a current member with a live
// writer, on any visible post. Re-sending the reaction the fold already
// counts writes nothing.
async function groupReact (ctx, { group, target, emoji }) {
  return withGroup(ctx, group, true, async ({ ownHex, g }) => {
    const own = liveOwnWriter(g, ownHex)
    if (own === null || statusOf(g, ownHex) !== 'member') throw new UsageError(GROUP_FORBIDDEN)
    const post = visiblePost(g, target)
    // The fold cuts the list at GROUP_REACTIONS_MAX emojis, so a full list
    // may hide the caller's reaction: only a list with room proves none.
    const list = Array.isArray(post.reactions) ? post.reactions : []
    const current = list.find((r) => r.by.includes(ownHex))
    if (current !== undefined ? current.emoji === emoji : emoji === '' && list.length < GROUP_REACTIONS_MAX) return { ok: true }
    requireCounted(g, own.key)
    let record = buildRecord(() => grp.groupReact({ target, emoji, seen: g.built.last }))
    if (g.private) record = sealForGroup(ctx, g, own.key, record)
    await appendToOwnGroupCore(ctx, own, record, g.private)
    return { ok: true }
  })
}

// A vote on the poll of a visible topic root (docs/rpc.md): who may post
// may vote, public groups only. Re-sending the pick the fold already counts
// writes nothing (the fold's `by` lists are uncapped, so they prove it).
async function groupChoose (ctx, { group, target, pick }) {
  return withGroup(ctx, group, true, async ({ ownHex, g }) => {
    if (g.private) throw new UsageError(GROUP_FORUM_PUBLIC)
    const own = liveOwnWriter(g, ownHex)
    if (own === null || statusOf(g, ownHex) !== 'member') throw new UsageError(GROUP_FORBIDDEN)
    const post = visiblePost(g, target)
    const poll = votable(post)
    if (poll === null) throw new UsageError(GROUP_POLL_MISSING)
    if (pick !== null && !(pick < poll.by.length)) throw new UsageError(GROUP_PICK_INVALID)
    const current = poll.by.findIndex((list) => list.includes(ownHex))
    if ((current < 0 ? null : current) === pick) return { ok: true }
    requireCounted(g, own.key)
    const record = buildRecord(() => grp.groupChoice({ target: { writer: post.writer, seq: post.seq }, pick, seen: g.built.last }))
    await appendToOwnGroupCore(ctx, own, record, false)
    return { ok: true }
  })
}

// Who voted on a visible topic's poll: one entry per option (zero counts
// too), by up to GROUP_VOTERS_MAX diary keys in vote order.
async function groupVoters (ctx, { group, target }) {
  return withGroup(ctx, group, false, async ({ g }) => {
    const post = visiblePost(g, target)
    const poll = votable(post)
    if (poll === null) throw new UsageError(GROUP_POLL_MISSING)
    return { voters: poll.by.map((list, i) => ({ pick: i, count: poll.totals[i], by: list.slice(0, GROUP_VOTERS_MAX) })) }
  })
}

// What a vote on a visible post picks from: its topic's poll, or its event
// (Eventos: an RSVP, 0 going, 1 maybe), each { totals, by } with one entry
// per option; null when it takes no vote. The fold gives a root one or the
// other, never both.
function votable (post) {
  if (post.topic && post.topic.poll) return post.topic.poll
  return post.event ? post.event : null
}

// The events of a public group (docs/rpc.md), newest root first in the
// causal order, GROUP_EVENTS_LIMIT per page. `cursor` is group.read's
// exclusive `before` over the event roots. A hidden root keeps its place
// blanked: no text, no event, no RSVPs (the fold counts none on it).
async function groupEvents (ctx, { group, cursor = null } = {}) {
  return withGroup(ctx, group, false, async ({ base, g }) => {
    if (g.private) throw new UsageError(GROUP_EVENT_PUBLIC)
    let roots = g.built.posts.filter((p) => g.diaries.get(p.diary) && p.event)
    if (cursor !== null && cursor !== undefined) {
      const i = roots.findIndex((p) => p.writer === cursor.writer && p.seq === cursor.seq)
      if (i >= 0) {
        roots = roots.slice(0, i)
      } else {
        const k = orderKey(cursor.at, cursor.writer, cursor.seq)
        roots = roots.filter((p) => compareOrder(orderKey(p.at, p.writer, p.seq), k) < 0)
      }
    }
    const start = Math.max(0, roots.length - GROUP_EVENTS_LIMIT)
    const items = roots.slice(start).reverse().map((p) => {
      const { name, username } = authorOf(g, p.diary, base.association, base.mod)
      const e = p.event
      const shown = !p.hidden
      const mine = shown ? e.by.findIndex((list) => list.includes(base.ownHex)) : -1
      return {
        writer: p.writer,
        diary: p.diary,
        seq: p.seq,
        at: p.at,
        text: shown ? p.text : '',
        name,
        username,
        hidden: p.hidden,
        event: shown ? { title: e.title, start: e.start, end: e.end, place: e.place } : null,
        totals: shown ? e.totals.slice() : [0, 0],
        mine: mine < 0 ? null : mine
      }
    })
    const oldest = items.length > 0 ? items[items.length - 1] : null
    return { items, next: start > 0 && oldest !== null ? { at: oldest.at, writer: oldest.writer, seq: oldest.seq } : null, incomplete: g.built.incomplete }
  }, (p) => {
    requirePendingOwn(p)
    return { items: [], next: null, incomplete: true }
  })
}

// The group's topics, newest root first in the causal order (a reply does
// not bump a topic). replies and last count the visible replies of the
// thread; a hidden root keeps its place blanked, without a poll. `before`
// is group.read's exclusive cursor over the roots. A private group has no
// topics: refused as the other forum methods are.
async function groupTopics (ctx, { group, limit = GROUP_TOPICS_LIMIT, before = null } = {}) {
  return withGroup(ctx, group, false, async ({ base, g }) => {
    if (g.private) throw new UsageError(GROUP_FORUM_PUBLIC)
    const all = g.built.posts.filter((p) => g.diaries.get(p.diary))
    const threads = new Map()
    for (const p of all) {
      if (!p.thread || p.hidden || (p.thread.writer === p.writer && p.thread.seq === p.seq)) continue
      const id = p.thread.writer + ':' + p.thread.seq
      const t = threads.get(id) || { replies: 0, last: null }
      t.replies++
      t.last = p.at
      threads.set(id, t)
    }
    let roots = all.filter((p) => p.topic)
    if (before !== null && before !== undefined) {
      const i = roots.findIndex((p) => p.writer === before.writer && p.seq === before.seq)
      if (i >= 0) {
        roots = roots.slice(0, i)
      } else {
        const k = orderKey(before.at, before.writer, before.seq)
        roots = roots.filter((p) => compareOrder(orderKey(p.at, p.writer, p.seq), k) < 0)
      }
    }
    const start = Math.max(0, roots.length - (limit || GROUP_TOPICS_LIMIT))
    const items = roots.slice(start).reverse().map((p) => {
      const t = threads.get(p.writer + ':' + p.seq) || { replies: 0, last: null }
      const { name, username } = authorOf(g, p.diary, base.association, base.mod)
      return { writer: p.writer, diary: p.diary, seq: p.seq, at: p.at, text: p.hidden ? '' : p.text, name, username, hidden: p.hidden, replies: t.replies, last: t.last, poll: pollSummary(p, base.ownHex) }
    })
    const oldest = items.length > 0 ? items[items.length - 1] : null
    return { items, next: start > 0 && oldest !== null ? { at: oldest.at, writer: oldest.writer, seq: oldest.seq } : null, incomplete: g.built.incomplete }
  }, (p) => {
    requirePendingOwn(p)
    return { items: [], next: null, incomplete: true }
  })
}

async function groupReactors (ctx, { group, target }) {
  return withGroup(ctx, group, false, async ({ g }) => {
    const post = visiblePost(g, target)
    const reactions = Array.isArray(post.reactions) ? post.reactions : []
    return { reactions: reactions.map((r) => ({ emoji: r.emoji, count: r.count, by: r.by.slice(0, GROUP_REACTORS_MAX) })) }
  })
}

// The creator and current admins (community admins included) are never
// targets of an admit or a ban; the caller's authority is moderatorOf's.
function checkTarget (g, ownHex, member) {
  const d = String(member).toLowerCase()
  if (d === g.built.creator || g.built.admins.has(d)) throw new UsageError(GROUP_FORBIDDEN)
  return d
}

function groupAdmit (ctx, { group, member, on }) {
  return groupModerate(ctx, group, (g, ownHex, viaCommunity) => {
    const d = checkTarget(g, ownHex, member)
    const cuts = cutsFor(g, d, on === true)
    if (on === true) {
      // The fold admits only the writers an admit lists: a counted writer
      // not held here would stay hidden behind an admission that looks
      // complete. The member's diary must be stored and every writer it
      // binds that the fold counts must be held. An admit again lists the
      // writers the last one missed.
      const history = g.joins.get(d)
      if (history === undefined || missingWriters(g, d, history)) throw new UsageError(GROUP_ADMIT_WAIT)
    }
    const fields = { member: d, on, cuts, seen: g.built.last }
    return buildRecord(() => viaCommunity ? grp.communityAdmit({ group: g.group, ...fields }) : grp.groupAdmit(fields))
  }, grantKeyChange)
}

// An unban lifts the ban the local fold holds in force for the member, the
// same latest ban again while a counted writer an earlier unban did not list
// stays banned.
function groupBan (ctx, { group, member, on }) {
  return groupModerate(ctx, group, (g, ownHex, viaCommunity) => {
    const d = checkTarget(g, ownHex, member)
    let lifts = null
    if (!on) {
      lifts = g.built.bans.get(d) || null
      if (lifts === null) throw new UsageError(GROUP_UNCHANGED)
    }
    const fields = { member: d, on, cuts: cutsFor(g, d, !on), lifts, seen: g.built.last }
    return buildRecord(() => viaCommunity ? grp.communityBan({ group: g.group, ...fields }) : grp.groupBan(fields))
  }, (record) => record.on === true ? { rotate: true } : { history: true })
}

// A creator back in C whose demotion through its CW the fold would ignore
// (its leave is not confirmed yet): refused rather than a silent success.
const DEMOTE_PENDING = 'sem permissão: a saída anterior ainda não foi confirmada'
const GERAL_STAYS = 'o grupo Geral só sai com a comunidade'

// Whether the fold takes a `group: G` demotion through this creator's CW
// now: only from C's creator, once its diary marked G's root (a root void
// for a gap in that history alone gives none).
function gDemoteCounts (g, ownHex) {
  const C = g.built.community
  const marks = g.input.marks instanceof Map ? g.input.marks.get(ownHex) || [] : []
  return C !== null && C !== undefined && C.creator === ownHex &&
    marks.some((m) => m !== null && typeof m === 'object' && m.writer === g.group && Number.isSafeInteger(m.cut))
}

// Charter records: the creator, on the writer charterWriter picks (the root
// this device created, its nonce kept in the entry even after a leave and
// rejoin, or this device's own live writer). `make(g, w)` builds the record
// for writer entry `w`.
async function groupCharter (ctx, group, make, keyChange = null, demote = null, check = null) {
  return withGroup(ctx, group, true, async ({ ownHex, base, g }) => {
    if (g.built.creator !== ownHex || statusOf(g, ownHex) !== 'member' || g.own === null) {
      throw new UsageError(GROUP_FORBIDDEN)
    }
    // A root whose authority ended (its creator's diary marked it) writes
    // nothing the fold would count: refused, except a demotion, which a
    // creator back in C writes on its live community writer (cycle 16).
    if (g.built.rootCut !== null && g.built.rootCut !== undefined) {
      const cw = demote === null || g.c === null ? null : liveOwnWriter(g.c, ownHex)
      // A CW past the cap looks live, but C's fold would ignore its demotion.
      if (cw === null || !g.c.built.writers.has(cw.key)) throw new UsageError(GROUP_FORBIDDEN)
      // C's fold counts a CW demotion of a group only past C's gate (its
      // root's powers ended: `cwDemote`), as communitySetAdmin checks.
      if (!gDemoteCounts(g, ownHex) || g.c.built.cwDemote !== true) throw new UsageError(DEMOTE_PENDING)
      await appendToOwnGroupCore(ctx, cw, demote(g))
      if (g.private && keyChange !== null) await afterKeyChange(ctx, base, g.group, ownHex, { rotate: true })
      return { ok: true }
    }
    const w = charterWriter(g, ownHex)
    if (w === null) throw new UsageError(GROUP_FORBIDDEN)
    if (g.private) needBox(ctx)
    const record = make(g, w)
    // An unchanged value (make returns null) writes nothing, after every check.
    if (record === null) return { ok: true }
    await appendToOwnGroupCore(ctx, w, record, g.private, check)
    if (g.private && keyChange !== null) await afterKeyChange(ctx, base, g.group, ownHex, keyChange(record))
    return { ok: true }
  })
}

function groupAdmin (ctx, { group, member, on }) {
  return groupCharter(ctx, group, (g, w) => {
    const d = String(member).toLowerCase()
    if (d === g.built.creator) throw new UsageError(GROUP_FORBIDDEN)
    const fields = charterFields(ctx, g, g.built.creator, w, d)
    if (!on) return buildRecord(() => grp.groupAdmin({ member: d, on, cuts: cutsFor(g, d), ...fields }))
    // A grant covers only the listed writers from their local length on, so
    // records the member wrote before the promotion never gain authority.
    const cuts = countedCuts(g, d, true, { frozen: false })
    if (cuts.length > MAX_GROUP_CUTS) throw new UsageError(store.GROUP_FULL)
    return buildRecord(() => grp.groupAdmin({ member: d, on, cuts, ...fields }))
  }, grantKeyChange, on ? null : demoteThroughCw(member))
}

// The demotion a creator back in C writes on its CW for group g.
function demoteThroughCw (member) {
  return (g) => {
    const d = String(member).toLowerCase()
    if (d === g.built.creator) throw new UsageError(GROUP_FORBIDDEN)
    return buildRecord(() => grp.communityDemote({ group: g.group, member: d, cuts: cutsFor(g, d), seen: g.built.last }))
  }
}

function groupMeta (ctx, { group, name, join }) {
  if (name === undefined && join === undefined) throw new UsageError(GROUP_UNCHANGED)
  return groupCharter(ctx, group, (g, w) => {
    if (g.private && join !== undefined && join !== 'approval') throw new UsageError(GROUP_PRIVATE_APPROVAL)
    // A private group is always 'approval'; its name travels sealed.
    const record = buildRecord(() => grp.groupMeta({
      name: name === undefined ? g.built.name : name,
      join: g.private ? 'approval' : (join === undefined ? g.built.join : join),
      ...charterFields(ctx, g, g.built.creator, w, 'meta')
    }))
    return g.private ? sealForGroup(ctx, g, w.key, record) : record
  })
}

// rpc.md 5.174: sealed in a private group, like its name. There a null
// about may hide a sealed description this device cannot open yet, so a
// clear is always written.
function groupAbout (ctx, { group, about }) {
  const check = lockCheck(ctx)
  return groupCharter(ctx, group, (g, w) => {
    if (about === g.built.about && !(g.private && about === null)) return null
    const fields = charterFields(ctx, g, g.built.creator, w, 'about')
    const record = buildRecord(() => grp.groupAbout({ about, ...fields, sealed: g.private }))
    return g.private ? sealForGroup(ctx, g, w.key, record) : record
  }, null, null, check)
}

// A check that refuses (LOCKED) once a lock, signOut or another unlock came
// after this call began, as groupImage does: the holder token moves on each.
function lockCheck (ctx) {
  const holder = holderOf(ctx)
  const token = holder === null ? null : holder.token()
  return () => {
    if (holder !== holderOf(ctx) || (holder !== null && holder.token() !== token)) throw new UsageError(store.LOCKED)
  }
}

function groupImage (ctx, { group, image }) {
  const holder = holderOf(ctx)
  const token = holder === null ? null : holder.token()
  return withGroup(ctx, group, true, async ({ diary, base, ownHex, g }) => {
    // The writer chosen before the core opens; a refold that picks another
    // one refuses rather than append to a writer it no longer names.
    let chosen = null
    const check = () => {
      needGroupKeys(ctx)
      if (g === null) throw new Error(GROUP_NOT_FOUND)
      requireParent(g)
      const w = g.built.rootCut != null ? null : charterWriter(g, ownHex)
      if (w === null || (chosen !== null && w.key !== chosen.key)) throw new UsageError(GROUP_FORBIDDEN)
      if (g.private) {
        if (holder === null || holder !== holderOf(ctx) || holder.token() !== token) throw new UsageError(store.LOCKED)
        needBox(ctx)
        if (rekeyBlocksWrite(ctx, g)) throw new UsageError(GROUP_REKEY_PENDING)
      }
    }
    const refresh = async () => {
      check()
      g = await refold(ctx, diary, base, g.group)
      check()
    }
    check()
    if (image !== null) {
      if (g.private) {
        if (!validPrivateItem(image)) throw new UsageError(GROUP_PRIVATE_MEDIA_SEALED)
        if (image.plainMime !== 'image/jpeg' || image.w !== 512 || image.h !== 512 || image.ms !== 0 || image.blocks > 9) throw badMedia()
      } else if (validPrivateItem(image)) throw new UsageError(GROUP_SEALED_MEDIA_PUBLIC)
    }
    if (deepEqual(image, g.built.image)) return { ok: true }
    if (image !== null) {
      if (g.private) {
        await verifyMedia(ctx, [image], null, validPrivateItem)
        await refresh()
        await verifyPrivateGroupImage(ctx, image, check)
      } else {
        buildRecord(() => grp.groupImage({ image, seen: g.built.last }))
        await verifyMedia(ctx, [image], stillAvatar)
      }
      await refresh()
    }
    chosen = charterWriter(g, ownHex)
    const core = await openOwnGroupCore(ctx, chosen, refresh)
    try {
      check()
      if (deepEqual(image, g.built.image)) return { ok: true }
      // The factory checks the lock after the append queue and core.ready.
      await store.appendGroupRecords(core, () => {
        check()
        const fields = charterFields(ctx, g, ownHex, chosen, 'image')
        const record = buildRecord(() => grp.groupImage({ image, ...fields, sealed: g.private }))
        return [g.private ? sealForGroup(ctx, g, chosen.key, record) : record]
      }, { root: chosen.key === g.group, private: g.private, limits: ctx.limits })
    } finally {
      await core.close()
    }
    return { ok: true }
  })
}

async function verifyPrivateGroupImage (ctx, image, check) {
  const core = await store.openMediaCoreReadOnly(ctx.storage, image.core)
  let plain = null
  try {
    check()
    if (core === null) throw badMedia()
    const blocks = []
    for (let i = image.start; i < image.start + image.blocks; i++) {
      const block = await core.get(i, { wait: false })
      check()
      if (block === null) throw badMedia()
      blocks.push(block)
    }
    plain = openMedia(b4a.concat(blocks), image)
    if (plain === null || plain.byteLength > 262144 || !stillAvatar({ mime: 'image/jpeg', width: 512, height: 512 }, plain)) throw badMedia()
  } finally {
    gc.wipe(plain)
    if (core !== null) await core.close()
  }
}

// rpc.md 5.71: the group's creator or an admin on its own writer, or a
// community creator or admin through its CW naming G (moderatorOf, the
// same authority the fold checks). Always plaintext, private group too: the
// setting says nothing about the group's content.
function groupInvitePolicy (ctx, { group, members }) {
  return withGroup(ctx, group, true, async ({ ownHex, g }) => {
    if (g.built.memberInvite === members) throw new UsageError(GROUP_UNCHANGED)
    const by = moderatorOf(g, ownHex)
    if (by === null) throw new UsageError(GROUP_FORBIDDEN)
    if (by.cw !== undefined) {
      await appendToOwnGroupCore(ctx, by.cw, buildRecord(() => grp.communityInvites({ group: g.group, on: members, seen: g.built.last })))
    } else {
      requireCounted(g, by.own.key)
      await appendToOwnGroupCore(ctx, by.own, buildRecord(() => grp.groupInvites({ on: members, seen: g.built.last })), g.private)
    }
    return { ok: true }
  })
}

// One page backwards over the causal order, newest first (feed.read's
// shape); a hidden post keeps its place with an empty text.
// `marks: true` adds each item's topic marker (topicMark); `topic` reads one
// topic's thread (the root and its replies, marked) and adds the page's poll
// summary and event. Neither changes the unmarked page by a byte.
async function groupRead (ctx, { group, limit = GROUP_LIMIT_DEFAULT, before = null, marks = false, topic = null } = {}) {
  const thread = topic !== null && topic !== undefined
  return withGroup(ctx, group, false, async ({ base, g }) => {
    if (!thread) {
      const page = { ...readFold(base, g, { limit, before, marks: marks === true }), state: keyState(ctx, g) }
      // Newest page only: an older cursor and a topic read stay unchanged.
      if (before === null || before === undefined) page.firstUnread = await firstUnreadOf(ctx, base, g)
      return page
    }
    const root = topicRoot(g, topic)
    return { ...readFold(base, g, { limit, before, marks: true, topic: root }), poll: pollSummary(root, base.ownHex), event: eventSummary(root, base.ownHex), state: keyState(ctx, g) }
  }, (p) => {
    requirePendingOwn(p)
    if (thread) throw new UsageError(GROUP_TOPIC_MISSING)
    return { items: [], next: null, hidden: 0, incomplete: true, sealed: 0, epoch: null, state: 'ok' }
  })
}

// The topic root post of fold g at `target` (hidden ones too: their thread
// still reads, blanked), else GROUP_TOPIC_MISSING.
function topicRoot (g, target) {
  const post = g.built.posts.find((p) => p.writer === target.writer && p.seq === target.seq)
  if (post === undefined || !post.topic || !g.diaries.get(post.diary)) throw new UsageError(GROUP_TOPIC_MISSING)
  return post
}

// The poll of a topic root a reader may see: none on a hidden root.
function rootPoll (root) {
  return root !== undefined && root !== null && !root.hidden && root.topic && root.topic.poll ? root.topic.poll : null
}

// A poll's page summary: { options, totals, mine } (mine: the option the
// caller's diary is on, or null), null without a visible poll.
function pollSummary (root, ownHex) {
  const poll = rootPoll(root)
  if (poll === null) return null
  const mine = poll.by.findIndex((list) => list.includes(ownHex))
  return { options: poll.options.slice(), totals: poll.totals.slice(), mine: mine < 0 ? null : mine }
}

// The topic root's event (Eventos): { writer, seq, title, start, end, place,
// totals, mine } or null (hidden root, no event). The uncapped `by` lists stay
// out; group.voters answers who.
function eventSummary (root, ownHex) {
  if (root === undefined || root === null || root.hidden || !root.event) return null
  const e = root.event
  const mine = e.by.findIndex((list) => list.includes(ownHex))
  return { writer: root.writer, seq: root.seq, title: e.title, start: e.start, end: e.end, place: e.place, totals: e.totals.slice(), mine: mine < 0 ? null : mine }
}

// A marked item's topic: null, or { writer, seq, poll } of the topic root it
// opens or replies under (poll: whether that root shows a poll). A hidden
// post shows no marker; a reply under a hidden root keeps its thread, with
// poll false.
function topicMark (g, p) {
  if (p.hidden || !p.thread) return null
  const root = g.built.posts.find((x) => x.writer === p.thread.writer && x.seq === p.thread.seq)
  return { writer: p.thread.writer, seq: p.thread.seq, poll: rootPoll(root) !== null }
}

// group.read's page of fold g, without its state.
function readFold (base, g, { limit, before, marks = false, topic = null }) {
  let all = g.built.posts.filter((p) => g.diaries.get(p.diary))
  if (topic !== null) all = all.filter((p) => p.thread && p.thread.writer === topic.writer && p.thread.seq === topic.seq)
  // Older than the cursor: with the cursor post still in the fold, every
  // post before it in the causal order; without it (gone after a sync), each
  // post whose order key (at, writer, seq) is below the cursor's, checked one
  // by one in causal order. Causal and key order can differ, so a count of
  // such posts would not be a position in the causal array.
  let posts = all
  if (before !== null && before !== undefined) {
    const i = all.findIndex((p) => p.writer === before.writer && p.seq === before.seq)
    if (i >= 0) {
      posts = all.slice(0, i)
    } else {
      const k = orderKey(before.at, before.writer, before.seq)
      posts = all.filter((p) => compareOrder(orderKey(p.at, p.writer, p.seq), k) < 0)
    }
  }
  const start = Math.max(0, posts.length - (limit || GROUP_LIMIT_DEFAULT))
  const page = posts.slice(start).reverse()
  const items = page.map((p) => ({
    writer: p.writer,
    diary: p.diary,
    seq: p.seq,
    at: p.at,
    text: p.hidden ? '' : p.text,
    replyTo: p.replyTo,
    fwd: p.fwd,
    media: p.hidden || !Array.isArray(p.media) ? null : copyGroupMedia(p.media, typeof p.media[0].key === 'string'),
    card: p.hidden || !p.card ? null : copyLinkCard(p.card, (d) => ({ ...d })),
    hidden: p.hidden,
    ...reactionSummary(p, base.ownHex),
    ...authorOf(g, p.diary, base.association, base.mod),
    ...(marks ? { topic: topicMark(g, p) } : {})
  }))
  const oldest = items.length > 0 ? items[items.length - 1] : null
  return {
    items,
    next: start > 0 && oldest !== null ? { at: oldest.at, writer: oldest.writer, seq: oldest.seq } : null,
    hidden: items.filter((p) => p.hidden).length,
    incomplete: g.built.incomplete,
    sealed: g.built.sealed,
    epoch: g.built.epoch === null ? null : { writer: g.built.epoch.writer, seq: g.built.epoch.seq }
  }
}

// ---- a page's private groups (docs/rpc.md 5.114) ----

// Folds `group` as page `page`: the page diary stands where the own diary
// does, this device has no writer of its own there, and ctx.groupKeys is the
// page's holder (./page-groups.js), so the fold's writers are the page's
// cores whose header box is the page's group box and every epoch key opened
// stays in that holder. fn({ base, g, pageHex }); null when the root is not
// held here.
async function withPageGroup (ctx, group, page, fn) {
  const key = groupKeyOf(group)
  const pageHex = groupKeyOf(page)
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  const entries = admittedEntries(await replicaRead(ctx, pageHex, mod), pageHex, association, mod)
  let local = null
  if (await store.diaryExists(ctx.storage)) {
    local = await withIdentity(ctx, async ({ diary, ownHex }) => ({ hex: ownHex, entries: await store.readAll(diary) }))
    if (local.hex === pageHex) local = null
  }
  const base = { ownHex: pageHex, ownEntries: entries === null ? [] : entries, association, mod, local }
  const g = await loadGroup(ctx, base, key, true)
  if (g === null) return null
  return fn({ base, g, pageHex })
}

// The page's writer a sealed post goes in: counted live by the fold, of the
// page's diary and under the held group box (g.mine).
function pageLiveWriter (g, pageHex) {
  if (statusOf(g, pageHex) !== 'member' || !(g.built.liveWriters instanceof Set)) return null
  for (const key of [...g.mine].sort()) {
    if (g.built.liveWriters.has(key) && g.built.writers.has(key)) return key
  }
  return null
}

// 'rekey-pending' also when no epoch held covers the page's live writer.
function pageKeyState (ctx, g, pageHex) {
  if (!g.private) return 'ok'
  if (boxHexOf(ctx) === null) return 'locked'
  if (g.built.rekeyPending) return 'rekey-pending'
  return pageLiveWriter(g, pageHex) !== null && rekeyBlocksWrite(ctx, g) ? 'rekey-pending' : 'ok'
}

// group.read with `page` -> group.read's shape plus `role`, the page's,
// and `visibility`; null when the root is not held here (the caller lists
// it for the next sync).
async function pageGroupRead (ctx, { group, page, limit = GROUP_LIMIT_DEFAULT, before = null }) {
  return withPageGroup(ctx, group, page, ({ base, g, pageHex }) => ({
    ...readFold(base, g, { limit, before }),
    state: pageKeyState(ctx, g, pageHex),
    role: roleOf(g, pageHex),
    // From the root header this fold verified, never from the service.
    visibility: g.private ? 'private' : 'public'
  }))
}

// The roots `pages` (held here) are in, from each page diary's live
// group-join records as stored here: what a sync run keeps paged for them
// (sync.js pageRoots). A page not stored here adds nothing.
async function pageGroupRoots (ctx, pages) {
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  const out = new Set()
  for (const page of pages) {
    const pageHex = groupKeyOf(page)
    const entries = admittedEntries(await replicaRead(ctx, pageHex, mod), pageHex, association, mod)
    if (entries === null) continue
    for (const key of grp.diaryGroupKeys(entries)) if (!mod.blocked.has(key)) out.add(key)
  }
  return [...out]
}

// group.read with `page` while this device holds no secrets for the page:
// the visibility of the root header, checked as loadGroup checks it (the
// plaintext header needs no key), and nothing else. null when the root is
// not held here.
async function pageGroupNoKey (ctx, { group }) {
  const key = groupKeyOf(group)
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  if (mod.blocked.has(key)) return null
  const root = await readGroupCore(ctx, key)
  if (root === null || root.length === 0 || root.fork !== 0) return null
  const header = root.entries[0].record
  if (!foldableHeader(header)) return null
  return {
    items: [],
    next: null,
    hidden: 0,
    incomplete: false,
    sealed: 0,
    epoch: null,
    state: 'no-key',
    role: null,
    visibility: header.visibility === 'private' ? 'private' : 'public'
  }
}

// group.seal: one record of the page's live writer sealed under the epoch
// the fold holds eligible for it -> { kid, nonce, box, at, writer, seq }
// (seq: that writer core's length here), for the owner or an admin to send
// as 'group-seal'. The record is a person's, byte for byte: a group-post
// (text, replyTo, fwd, sealed media or a card), a group-react ({ target,
// emoji }, '' withdraws) or a group-hide of the page's own post ({ target,
// on }). Writes nothing. { ok: true } for a reaction the fold already
// counts (nothing to send); null when the root is not held here.
async function pageGroupSeal (ctx, { group, page, text, replyTo = null, fwd = 0, media = null, card = null, react = null, hide = null }) {
  // The items' shape only: their bytes sit in the page's media core on the
  // service, which this device does not hold. A reader fetches them through
  // the page diary, so an item outside that diary's media reads unavailable.
  if (media !== null) {
    if (!Array.isArray(media) || media.length < 1 || media.length > MAX_GROUP_MEDIA || !media.every(validPrivateItem)) throw badMedia()
    if (media.length !== 1 && media.some(isVoiceItem)) throw badMedia()
  }
  if (card !== null && card.image !== null && !validPrivateItem(card.image)) throw badMedia()
  return withPageGroup(ctx, group, page, ({ g, pageHex }) => {
    if (!g.private) throw new UsageError(GROUP_PUBLIC_NO_KEY)
    const writer = pageLiveWriter(g, pageHex)
    if (writer === null) {
      if (g.built.rekeyPending) throw new UsageError(GROUP_REKEY_PENDING)
      throw new UsageError(GROUP_FORBIDDEN)
    }
    let record
    if (react !== null) {
      const post = visiblePost(g, react.target)
      // The fold cuts the list at GROUP_REACTIONS_MAX emojis, so a full list
      // may hide the page's reaction: only a list with room proves none.
      const list = Array.isArray(post.reactions) ? post.reactions : []
      const current = list.find((r) => r.by.includes(pageHex))
      if (current !== undefined ? current.emoji === react.emoji : react.emoji === '' && list.length < GROUP_REACTIONS_MAX) return { ok: true }
      record = buildRecord(() => grp.groupReact({ target: react.target, emoji: react.emoji, seen: g.built.last }))
    } else if (hide !== null) {
      // A page hides only its own posts: moderating others' is an admin's
      // act, never the page's.
      const c = g.cores.get(String(hide.target.writer).toLowerCase())
      if (c === undefined || c.diary !== pageHex) throw new UsageError(GROUP_FORBIDDEN)
      record = buildRecord(() => grp.groupHide({ target: hide.target, on: hide.on, seen: g.built.last }))
    } else {
      record = buildRecord(() => grp.groupPost({ text, replyTo, fwd, media, card, seen: g.built.last, sealed: true }))
    }
    const sealed = sealForGroup(ctx, g, writer, record)
    return {
      kid: { writer: sealed.kid.writer, seq: sealed.kid.seq },
      nonce: sealed.nonce,
      box: sealed.box,
      at: sealed.at,
      writer,
      seq: g.cores.get(writer).length
    }
  })
}

// rpc.md 5.82: marks the newest listed post seen here, moving only forward
// and writing only on change. A cut-off bounds the mark to that listed post;
// its at is never stored.
async function groupSeen (ctx, { group, upTo = null } = {}) {
  return withGroup(ctx, group, false, async ({ g }) => {
    const posts = readablePosts(g)
    if (posts.length === 0) return { ok: true }
    const target = upTo === null ? posts.length - 1 : posts.findIndex((q) => q.writer === upTo.writer && q.seq === upTo.seq)
    if (target < 0) return { ok: true }
    const p = posts[target]
    const marks = await store.readGroupSeen(ctx.storage)
    const mark = marks.find((m) => m.group === g.group) || null
    if (mark !== null) {
      const i = posts.findIndex((q) => q.writer === mark.writer && q.seq === mark.seq)
      const ahead = i >= 0
        ? i < target
        : compareOrder(orderKey(p.at, p.writer, p.seq), orderKey(mark.at, mark.writer, mark.seq)) > 0
      if (!ahead) return { ok: true }
    }
    await store.writeGroupSeen(ctx.storage, [...marks.filter((m) => m.group !== g.group), { group: g.group, at: p.at, writer: p.writer, seq: p.seq }])
    return { ok: true }
  }, (p) => {
    requirePendingOwn(p)
    return { ok: true }
  })
}

function memberCount (g) {
  let n = 0
  for (const st of g.built.members.values()) if (st === 'member') n++
  return n
}

// This device's groups (kv groupWriters), oldest first.
async function groupList (ctx, { offset = 0, limit = GROUP_LIMIT_DEFAULT } = {}) {
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const base = { ownHex, ownEntries: await store.readAll(diary), association, mod }
    const groups = []
    for (const e of await store.readGroupWriters(ctx.storage)) {
      if (e.kind === 'community') continue
      const g = await loadGroup(ctx, base, e.group)
      if (g === null) {
        if (await pendingOf(ctx, mod, e.group) !== null) groups.push({ group: e.group, ...PENDING_INFO, community: null })
        continue
      }
      // An orphan is left out of the list and of the total.
      if (g.built.orphan) continue
      groups.push({ group: e.group, name: g.built.name, ...groupImageInfo(ctx, g), join: g.built.join, role: roleOf(g, ownHex), members: memberCount(g), community: g.community })
    }
    // Roots the own diary binds (another device of the account wrote there)
    // and this device holds: listed without a groupWriters entry.
    const listed = new Set(groups.map((r) => r.group))
    for (const e of await store.readGroupWriters(ctx.storage)) listed.add(e.group)
    for (const key of diaryGroupKeys(base.ownEntries)) {
      if (listed.has(key)) continue
      const g = await loadGroup(ctx, base, key)
      if (g === null || g.built.orphan) continue
      groups.push({ group: key, name: g.built.name, ...groupImageInfo(ctx, g), join: g.built.join, role: writersStillArriving(g, ownHex, base.mod) ? 'pending' : roleOf(g, ownHex), members: memberCount(g), community: g.community })
    }
    return { groups: groups.slice(offset, offset + limit), total: groups.length }
  })
}

// rpc.md 5.176: the standalone groups of the local list (kv groupWriters and
// the held roots the own diary binds, as groupList) whose root is held here,
// in key order, as community.info group rows. Left groups, pending roots and
// groups of a community are left out.
async function groupStandalone (ctx, { offset = 0, limit = GROUP_LIMIT_DEFAULT } = {}) {
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const base = { ownHex, ownEntries: await store.readAll(diary), association, mod }
    const keys = diaryGroupKeys(base.ownEntries)
    const candidates = new Set(keys)
    for (const e of await store.readGroupWriters(ctx.storage)) if (e.kind !== 'community') candidates.add(e.group)
    const seen = await store.readGroupSeen(ctx.storage)
    const groups = []
    for (const key of [...candidates].sort()) {
      const g = await loadGroup(ctx, base, key)
      if (g === null || g.standalone !== true) continue
      const role = roleHere(g, ownHex, base, keys)
      if (role === 'left') continue
      if (role === 'pending' && !ownWriterMayCount(g, base)) continue
      groups.push({
        group: key,
        name: g.built.name,
        ...groupImageInfo(ctx, g),
        visibility: g.private ? 'private' : 'public',
        join: g.built.join,
        role,
        general: false,
        ...(READER_ROLES.has(role) ? lastAndUnread(g, base, seen.find((m) => m.group === key) || null) : { last: null, unread: 0 })
      })
    }
    return { groups: groups.slice(offset, offset + limit), total: groups.length }
  })
}

// Whether a live writer the own diary bound in standalone root g may still
// count there: one names G, or one has not arrived yet. When every held one
// names another member (a pending Geral writer naming a CW, written before
// the root arrived), the diary is not pending in g: a contradicted hint
// grants nothing.
function ownWriterMayCount (g, base) {
  const live = new Set()
  for (const j of groupJoinHistory(base.ownEntries, g.group)) {
    if (j.on) live.add(j.writer)
    else live.delete(j.writer)
  }
  if (live.size === 0) return true
  return [...live].some((w) => {
    const c = g.cores.get(w)
    return c === undefined || c.entries.length === 0 || c.entries[0].seq !== 0 || writerNamesGroup(g, w)
  })
}

function groupImageInfo (ctx, g) {
  const hidden = g.private && (boxHexOf(ctx) === null || g.built.rekeyPending || g.built.epoch === null)
  return { image: hidden ? null : g.built.image, imageAuthor: hidden ? null : g.built.imageAuthor }
}

// A private group's description reads as its image does.
function groupAboutInfo (ctx, g) {
  const hidden = g.private && (boxHexOf(ctx) === null || g.built.rekeyPending || g.built.epoch === null)
  return hidden ? null : (g.built.about ?? null)
}

async function groupInfo (ctx, { group }) {
  return withGroup(ctx, group, false, ({ ownHex, base, g }) => ({
    group: g.group,
    name: g.built.name,
    ...groupImageInfo(ctx, g),
    about: groupAboutInfo(ctx, g),
    join: g.built.join,
    creator: g.built.creator,
    role: roleHere(g, ownHex, base),
    members: memberCount(g),
    state: stateOf(g, ownHex),
    community: g.community,
    orphan: g.built.orphan === true,
    visibility: g.private ? 'private' : 'public',
    memberInvite: g.built.memberInvite === true,
    writerHere: g.own !== null,
    canWrite: groupCanWrite(ctx, g, ownHex),
    rootHere: g.own !== null && g.own.rootNonce !== null && g.built.rootCut == null,
    charterHere: roleHere(g, ownHex, base) === 'creator' && charterWriter(g, ownHex) !== null,
    rootAuthority: g.built.rootCut == null,
    ...walkInfo(diaryWalk(g, ownHex))
  }), (p) => {
    requirePendingOwn(p)
    return { group: p.group, ...PENDING_INFO, about: null, creator: null, state: 'pending', community: null, orphan: false, visibility: 'public', memberInvite: false, writerHere: true, canWrite: false, rootHere: false, charterHere: false, rootAuthority: false, ...PENDING_WALK }
  })
}

// rpc.md 5.42 and 5.59: the own diary's live slots and frozen reserve in a
// root, from its slot walk.
function walkInfo (walk) {
  const { writersFrozen, frozenRoom } = diaryFrozen(walk)
  return { writersBound: liveSlots(walk), writersFrozen, frozenRoom }
}

const PENDING_WALK = { writersBound: 0, writersFrozen: 0, frozenRoom: MAX_FROZEN_WRITERS_PER_DIARY }

// The header times of the diary's writers in the fold, oldest first.
function writerTimes (g, d) {
  return boundWriters(g, d).map((k) => g.cores.get(k).at).sort()
}

async function groupMembers (ctx, { group, offset = 0, limit = GROUP_MEMBERS_LIMIT_MAX } = {}) {
  return withGroup(ctx, group, false, ({ base, g }) => {
    const list = [...g.built.members].filter(([, st]) => st === 'member' || st === 'banned')
    const members = list.slice(offset, offset + limit).map(([d, st]) => {
      const times = writerTimes(g, d)
      return {
        member: d,
        ...authorOf(g, d, base.association, base.mod),
        admin: g.built.admins.has(d),
        banned: st === 'banned',
        joinedAt: times.length > 0 ? times[0] : null
      }
    })
    return { members, total: list.length }
  })
}

async function groupRequests (ctx, { group, offset = 0, limit = GROUP_MEMBERS_LIMIT_MAX } = {}) {
  return withGroup(ctx, group, false, ({ ownHex, base, g }) => {
    if (!isActingAdmin(g, ownHex)) throw new UsageError(GROUP_FORBIDDEN)
    const list = g.built.requests
    const requests = list.slice(offset, offset + limit).map((d) => {
      const times = writerTimes(g, d)
      return { member: d, ...authorOf(g, d, base.association, base.mod), at: times.length > 0 ? times[times.length - 1] : null }
    })
    return { requests, total: list.length }
  })
}

// ---- private groups (docs/protocol.md "Private groups") ----
//
// This device's box key pair and the epoch keys it opened live in
// ctx.groupKeys (./group-keys.js), in memory only: storage keeps the sealed
// blocks and nothing else. Every fold of a private group hands buildGroup an
// unseal that opens with the held pair and installs each key it opens in
// the holder (under the holder's token), so sealing and the history handed
// on admit read the key from there; no result ever carries a key.

const GROUP_REKEY_PENDING = 'aguardando nova chave'
const GROUP_PRIVATE_APPROVAL = 'grupo privado exige aprovação'
const ROTATION_TOO_BIG = 'rotação grande demais para o espaço do diário'
const { MAX_LOG_BLOCKS, MAX_LOG_BYTES } = require('@varanda/core/lib/records')
const GROUP_BOXLESS_FULL = 'limite de aparelhos no grupo atingido: os aparelhos que entraram antes de receber o grupo privado não leem nele'
const GROUP_PUBLIC_NO_KEY = 'grupo público não usa chave'
const ROTATION_UNCONFIRMED = 'a nova chave do grupo não se confirmou'
const DUMMY_SEALED = b4a.toString(b4a.alloc(gc.SEALED_EPOCH_KEY_BYTES), 'base64')

function holderOf (ctx) {
  const h = ctx.groupKeys
  return h !== null && typeof h === 'object' && typeof h.get === 'function' ? h : null
}

// The held box public key as hex, or null while locked.
function boxHexOf (ctx) {
  const h = holderOf(ctx)
  const pk = h === null ? null : h.boxPublicKey()
  if (pk === null) return null
  const out = hex(pk)
  pk.fill(0)
  return out
}

function needBox (ctx) {
  const box = boxHexOf(ctx)
  if (box === null) throw new UsageError(store.LOCKED)
  return box
}

// buildGroup over `input` with this device's keys. unseal hands the fold the
// raw crypto_box_seal_open plaintext (key || tag); the fold checks the tag
// against G and the kid and wipes it. `probe` ({ pair }) replaces the
// device pair with a throwaway one a planned rotation sealed to, so the
// real fold says whether that epoch would be eligible before anything is
// written. `epochs` receives { kid, recipients } of every epoch the fold
// accepted and opened (onKey, the only source of the keys sealed with or
// handed on); each key goes to the holder under its token, nowhere else.
function foldWithKeys (ctx, input, mine, probe = null, epochs = null) {
  const h = holderOf(ctx)
  const opened = []
  let keys = null
  if (mine.size > 0 && (probe !== null || (h !== null && h.unlocked))) {
    const tok = h === null ? null : h.token()
    keys = {
      onKey (kid, key, recipients) {
        try {
          if (probe === null && epochs !== null && h.put(tok, kid, key)) {
            epochs.push({ kid: { writer: kid.writer, seq: kid.seq }, recipients: new Set(recipients) })
          }
        } finally {
          gc.wipe(key)
        }
      },
      writers: mine,
      unseal (sealed) {
        const pair = probe !== null ? probe.pair : h.boxKeyPair()
        if (pair === null) return null
        const out = gc.openFrom(b4a.from(sealed, 'base64'), pair)
        if (out !== null) opened.push(out)
        return out
      }
    }
  }
  try {
    return buildGroup({ ...input, keys, now: Date.now() })
  } finally {
    for (const k of opened) gc.wipe(k)
  }
}

// The writers of this device in the group: the cores of the own diary whose
// header carries the held box key (G for the creator's device).
function mineOf (group, rootHeader, writers, ownHex, boxHex) {
  const mine = new Set()
  if (boxHex === null) return mine
  if (rootHeader.diary === ownHex && rootHeader.box === boxHex) mine.add(group)
  for (const w of writers) if (w.diary === ownHex && w.entries[0].record.box === boxHex) mine.add(w.key)
  return mine
}

// Whether an epoch key may be sealed to `boxHex`: not a weak point, and the
// seal itself works (tried on zeros, nothing secret involved).
function canSealTo (boxHex) {
  if (boxHex === null || grp.isWeakBoxKey(boxHex)) return false
  try {
    const pk = b4a.from(boxHex, 'hex')
    gc.sealTo(b4a.alloc(gc.KEY_BYTES + gc.KEY_TAG_BYTES), pk)
    return true
  } catch {
    return false
  }
}

function boxOfWriter (g, w) {
  const c = g.cores.get(w)
  if (c === undefined || c.entries.length === 0) return null
  const box = c.entries[0].record.box
  return typeof box === 'string' && HEX64.test(box) ? box.toLowerCase() : null
}

// The read state of rpc.md group.read.
function keyState (ctx, g) {
  if (!g.private) return 'ok'
  if (boxHexOf(ctx) === null) return 'locked'
  return g.built.rekeyPending ? 'rekey-pending' : 'ok'
}

// The writer this device distributes keys from, or null: its live writer
// while its diary is the creator or an acting admin (community authority
// included, as the fold's `admins` reads them; its key blocks then carry
// authOf).
function distributorOf (g, ownHex) {
  if (!g.private || statusOf(g, ownHex) !== 'member') return null
  if (g.built.creator !== ownHex && !g.built.admins.has(ownHex)) return null
  const own = liveOwnWriter(g, ownHex)
  if (own === null || !g.built.writers.has(own.key) || !g.mine.has(own.key)) return null
  // A root whose authority ended distributes nothing the fold would count.
  if (own.key === g.group && g.built.rootCut !== null && g.built.rootCut !== undefined) return null
  return own
}

// The `auth` of this device's key blocks: the own community writer at its
// length when it distributes through community authority (the fold ignores
// it for the group's creator or a group admin), else null.
function authOf (g, ownHex) {
  if (ownHex === g.built.creator) return null
  const cw = communityPower(g, ownHex)
  const core = cw === null ? undefined : g.c.cores.get(cw.key)
  return core === undefined ? null : { writer: cw.key, seq: core.length }
}

// The epochs whose first block sits in a counted core, with every writer a
// group-key block hands them to -> Map 'writer:seq' -> { kid, recipients }.
// A peer's record as the fold would count it: valid for its place in this
// private group, else null (never read raw).
function validRecord (g, w, seq, r) {
  return grp.validateGroupRecord(r, seq, { root: w === g.group, private: g.private }) === null ? r : null
}

// The removals a rotation from writer `wk` lists in its basis: only the
// fold's own requirement set (`removals`), never a scan of raw records, so
// records the fold ignores (bans from unadmitted writers) cost nothing.
// Those `wk` already follows (its own records and the basis of its earlier
// first blocks) are left out, except community refs (writer not a core of
// this group): the fold covers one only through first blocks it counted, and
// an earlier block written while `wk`'s authority was being cut is not.
function removalRefs (g, wk) {
  const covered = new Set()
  for (const { seq, record } of g.cores.get(wk).entries) {
    const r = validRecord(g, wk, seq, record)
    if (r === null || r.type !== 'group-key' || r.kid !== null) continue
    for (const b of r.basis) if (g.cores.has(b.writer)) covered.add(b.writer + ':' + b.seq)
  }
  const out = []
  for (const r of Array.isArray(g.built.removals) ? g.built.removals : []) {
    const id = r.writer + ':' + r.seq
    if (r.writer === wk || covered.has(id)) continue
    covered.add(id)
    out.push({ writer: r.writer, seq: r.seq })
  }
  return out
}

// The group-key records of a rotation on writer `wk` from seq `from`: one
// first block per basis chunk (the last one sealed to `recipients`, the
// earlier ones only to `wk`, since nobody sends under them), then
// continuations for recipients beyond MAX_KEY_RECIPIENTS.
// sealFor(i, writer, kid) -> base64 of epoch i's key sealed to that writer;
// commitFor(i, kid) -> hex commitment of epoch i's key, on its first block.
function rotationRecords (wk, from, chunks, recipients, sealFor, commitFor, at, auth = null) {
  const out = []
  let seq = from
  for (let i = 0; i < chunks.length; i++) {
    const kid = { writer: wk, seq }
    const list = i === chunks.length - 1 ? recipients : [wk]
    for (let j = 0; j < list.length; j += gc.MAX_KEY_RECIPIENTS) {
      const keys = list.slice(j, j + gc.MAX_KEY_RECIPIENTS).map((w) => ({ writer: w, sealed: sealFor(i, w, kid) }))
      const fields = j === 0 ? { kid: null, basis: chunks[i], keys, auth, commit: commitFor(i, kid), at } : { kid, basis: [], keys, auth, at }
      out.push({ seq, record: buildRecord(() => grp.groupKey(fields)) })
      seq++
    }
  }
  return out
}

function withAppended (input, wk, records) {
  const extra = records.map(({ seq, record }) => ({ seq, record }))
  if (wk === input.root.key) return { ...input, root: { ...input.root, entries: [...input.root.entries, ...extra] } }
  return { ...input, writers: input.writers.map((w) => w.key === wk ? { ...w, entries: [...w.entries, ...extra] } : w) }
}

// Whether the planned rotation's last epoch would be the one this device
// sends under, recipients and basis as given: the fold's own eligibility
// ("Entitled writers", "Eligibility") is the judge, so a recipient the fold
// would not entitle (a pending device, a banned or departed writer) is
// never sealed to.
function rotationEligible (ctx, g, wk, from, chunks, recipients, auth) {
  const pair = gc.newBoxKeyPair()
  const key = gc.newEpochKey()
  try {
    const sealFor = (i, w, kid) => w === wk ? b4a.toString(gc.sealEpochKey(key, g.group, kid, pair.publicKey), 'base64') : DUMMY_SEALED
    const commitFor = (i, kid) => hex(gc.keyCommit(key, g.group, kid))
    const records = rotationRecords(wk, from, chunks, recipients, sealFor, commitFor, nowIso(), auth)
    const last = records.filter((r) => r.record.kid === null).pop()
    const built = foldWithKeys(ctx, withAppended(g.input, wk, records), new Set([wk]), { pair })
    return built.epoch !== null && built.epoch.writer === wk && built.epoch.seq === last.seq
  } finally {
    gc.wipe(key)
    gc.wipe(pair.secretKey)
  }
}

// The writers the fold entitles now (rpc "Entitled writers").
function entitledOf (g) {
  return new Set(Array.isArray(g.built.entitled) ? g.built.entitled : [])
}

// A new epoch from this device's writer -> its kid. The key is sealed to
// exactly the writers the fold entitles, then kept in the holder only.
async function rotateGroup (ctx, g, ownHex) {
  const own = distributorOf(g, ownHex)
  if (own === null) throw new UsageError(GROUP_FORBIDDEN)
  const h = holderOf(ctx)
  if (h === null || !h.unlocked) throw new UsageError(store.LOCKED)
  const tok = h.token()
  const wk = own.key
  const from = g.cores.get(wk).length
  const removals = removalRefs(g, wk)
  const chunks = []
  for (let i = 0; i < removals.length; i += grp.MAX_KEY_BASIS) chunks.push(removals.slice(i, i + grp.MAX_KEY_BASIS))
  if (chunks.length === 0) chunks.push([])
  const recipients = [wk, ...[...entitledOf(g)].filter((w) => w !== wk && canSealTo(boxOfWriter(g, w))).sort()]
  // The real fold over the planned blocks must pick this epoch, or the
  // rotation would leave every sender rekey-pending: nothing is written then.
  const auth = authOf(g, ownHex)
  if (!rotationEligible(ctx, g, wk, from, chunks, recipients, auth)) throw new Error(ROTATION_UNCONFIRMED)
  const keys = chunks.map(() => gc.newEpochKey())
  try {
    const sealFor = (i, w, kid) => b4a.toString(gc.sealEpochKey(keys[i], g.group, kid, b4a.from(boxOfWriter(g, w), 'hex')), 'base64')
    const commitFor = (i, kid) => hex(gc.keyCommit(keys[i], g.group, kid))
    const records = rotationRecords(wk, from, chunks, recipients, sealFor, commitFor, nowIso(), auth)
    await checkRotationRoom(ctx, wk, records)
    let last = null
    for (const r of records) {
      const seq = await appendToOwnGroupCore(ctx, own, r.record, true)
      if (seq !== r.seq) throw new Error(ROTATION_UNCONFIRMED)
      if (r.record.kid === null) last = { writer: wk, seq }
    }
    h.put(tok, last, keys[keys.length - 1])
    return last
  } finally {
    for (const k of keys) gc.wipe(k)
  }
}

// A rotation is written whole or not at all: refused before the first block
// when its blocks would not fit the writer's remaining log budget.
async function checkRotationRoom (ctx, wk, records) {
  const fits = await rotationFits(ctx, wk, records)
  if (fits === null) throw new Error(GROUP_NOT_FOUND)
  if (!fits) throw new UsageError(ROTATION_TOO_BIG)
}

// Whether `records` fit writer `wk`'s remaining log budget; null when the
// core is not held.
async function rotationFits (ctx, wk, records) {
  const limits = { maxLogBlocks: MAX_LOG_BLOCKS, maxLogBytes: MAX_LOG_BYTES, ...ctx.limits }
  const held = await withGroupCore(ctx, wk, async (core) => ({ length: core.length, bytes: core.byteLength }))
  if (held === null) return null
  const length = held.length
  let bytes = held.bytes
  for (const r of records) bytes += b4a.byteLength(JSON.stringify(r.record))
  return length + records.length <= limits.maxLogBlocks && bytes <= limits.maxLogBytes
}

// History ("History on admit"): continuation blocks handing every epoch
// key the fold gave this device to every entitled writer its recipients do
// not list yet, so a delivery that failed earlier is made up for too.
// -> the planned blocks, or null when there is nothing to hand (no
// distributor here, the holder locked, no target or no key missing).
function historyPlan (ctx, g, ownHex) {
  const own = distributorOf(g, ownHex)
  const h = holderOf(ctx)
  if (own === null || h === null || !h.unlocked) return null
  const targets = [...entitledOf(g)].filter((w) => w !== own.key && canSealTo(boxOfWriter(g, w))).sort()
  if (targets.length === 0) return null
  const records = []
  const auth = authOf(g, ownHex)
  for (const e of g.epochs) {
    const need = targets.filter((w) => !e.recipients.has(w))
    const key = need.length === 0 ? null : h.get(e.kid)
    if (key === null) continue
    for (let j = 0; j < need.length; j += gc.MAX_KEY_RECIPIENTS) {
      const keys = need.slice(j, j + gc.MAX_KEY_RECIPIENTS).map((w) => ({
        writer: w,
        sealed: b4a.toString(gc.sealEpochKey(key, g.group, e.kid, b4a.from(boxOfWriter(g, w), 'hex')), 'base64')
      }))
      records.push({ kid: e.kid, record: buildRecord(() => grp.groupKey({ kid: e.kid, basis: [], keys, auth })) })
    }
  }
  return records.length === 0 ? null : records
}

// Planned whole first: a hand-off that would not fit the log (a rogue
// distributor opening thousands of epochs) writes nothing.
async function shareHistory (ctx, g, ownHex) {
  const records = historyPlan(ctx, g, ownHex)
  if (records === null) return
  const own = distributorOf(g, ownHex)
  const h = holderOf(ctx)
  await checkRotationRoom(ctx, own.key, records)
  for (const r of records) {
    // Asked again before every append: a lock in between wipes the keys
    // and stops the hand-off.
    if (h.get(r.kid) === null) return
    await appendToOwnGroupCore(ctx, own, r.record, true)
  }
}

// A plaintext group-post, group-hide or group-meta sealed under the fold's
// epoch for writer `writer` (USAGE 'aguardando nova chave' without one).
function sealForGroup (ctx, g, writer, record) {
  if (boxHexOf(ctx) === null) throw new UsageError(store.LOCKED)
  if (g.built.rekeyPending || g.built.epoch === null) throw new UsageError(GROUP_REKEY_PENDING)
  const h = holderOf(ctx)
  const key = g.epochs.some((e) => e.kid.writer === g.built.epoch.writer && e.kid.seq === g.built.epoch.seq) ? h.get(g.built.epoch) : null
  if (key === null) throw new UsageError(GROUP_REKEY_PENDING)
  const kid = { writer: g.built.epoch.writer, seq: g.built.epoch.seq }
  const { nonce, box } = gc.sealRecord(grp.sealedInner(record, { writer, group: g.group, kid }), key)
  return buildRecord(() => grp.groupSealed({ kid, nonce, box, at: record.at }))
}

// After a write that may change who reads, on a device that may
// distribute: `history` hands every held epoch to the entitled writers
// that lack it, `rotate` opens a new epoch, `repair` opens one only when
// the fold is rekey-pending after the history. The triggering record is
// already written: history that cannot be handed now is not its error, the
// next admit, grant, unban or group.rekey makes it up.
async function afterKeyChange (ctx, base, group, ownHex, { rotate = false, history = false, repair = false }) {
  let g = await loadGroup(ctx, base, group)
  if (g === null || distributorOf(g, ownHex) === null) return
  if (history) {
    try {
      await shareHistory(ctx, g, ownHex)
    } catch {}
    if (rotate || repair) g = await loadGroup(ctx, base, group)
  }
  if (repair && g !== null && g.built.rekeyPending) rotate = true
  // Likewise a rotation that fails here leaves the group rekey-pending,
  // which group.rekey repairs.
  if (rotate) {
    try {
      await rotateGroup(ctx, g, ownHex)
    } catch {}
  }
}

// -> { group, epoch }: rpc.md 5.61. Old epochs missing from an entitled
// writer are handed on first, then the new epoch is opened.
async function groupRekey (ctx, { group }) {
  return withGroup(ctx, group, true, async ({ ownHex, base, g }) => {
    if (!g.private) throw new UsageError(GROUP_PUBLIC_NO_KEY)
    needBox(ctx)
    if (distributorOf(g, ownHex) === null) throw new UsageError(GROUP_FORBIDDEN)
    await shareHistory(ctx, g, ownHex)
    const epoch = await rotateGroup(ctx, await loadGroup(ctx, base, g.group), ownHex)
    return { group: g.group, epoch }
  })
}

// ---- periodic rotation (docs/protocol.md "Rotation", @varanda/core
// lib/group-rekey.js): the session's upkeep plans it and writes it. ----

const rekeyPolicy = require('@varanda/core/lib/group-rekey')

// The policy's decision for `g` on this device's distributor writer `own`.
// jitter(group, epoch) -> [0, 1), fixed per epoch by the caller.
async function periodicDecision (ctx, g, own, now, jitter) {
  const epoch = g.built.epoch
  const logs = [...g.cores].map(([key, c]) => ({ key, entries: c.entries }))
  const facts = rekeyPolicy.epochFacts({ logs, counted: g.built.writers, root: g.group, epoch, cuts: g.built.cuts })
  const held = await withGroupCore(ctx, own.key, async (core) => ({ length: core.length, bytes: core.byteLength }))
  if (held === null) return { due: false, at: null, reason: 'unheld' }
  const limits = { maxLogBlocks: MAX_LOG_BLOCKS, maxLogBytes: MAX_LOG_BYTES, ...ctx.limits }
  const entitled = entitledOf(g)
  return rekeyPolicy.rekeyDue({
    rekeyPending: g.built.rekeyPending,
    epoch,
    ...facts,
    entitled: entitled.size,
    cutUnknown: rekeyPolicy.cutUnknownEntitled({ cutUnknown: g.built.cutUnknown, writers: g.input.writers, entitled }),
    ownEpoch: epoch !== null && g.mine.has(epoch.writer),
    now,
    jitter: epoch === null ? 0 : jitter(g.group, epoch),
    log: { length: held.length, bytes: held.bytes, maxBlocks: limits.maxLogBlocks, maxBytes: limits.maxLogBytes }
  })
}

// -> { rekey: [{ group, writer }], checked: [group], next }, read-only: the
// private groups this unlocked device distributes in whose epoch is due.
// ready(group) is the caller's check limit; `checked` lists the groups
// decided, for the caller to mark; `next` is the earliest moment (ms) a
// group not due yet becomes due, or null.
async function periodicRekeyPlan (ctx, { now = Date.now(), ready = () => true, jitter = () => 0 } = {}) {
  const out = { rekey: [], checked: [], next: null }
  const h = holderOf(ctx)
  if (h === null || !h.unlocked) return out
  return withCommunityBase(ctx, false, async ({ ownHex, base }) => {
    // A disconnected device hands no key on (rpc.md 5.152), and plans
    // nothing when its state cannot be read.
    try {
      if ((await deviceStateRead(ctx, base.ownEntries, ownHex)).off) return out
    } catch {
      return out
    }
    const seen = new Set()
    for (const e of await store.readGroupWriters(ctx.storage)) {
      if (e.kind === 'community' || seen.has(e.group) || base.mod.blocked.has(e.group) || !ready(e.group)) continue
      seen.add(e.group)
      const g = await loadGroup(ctx, base, e.group)
      // requireParent's refusals: a standalone group has no parent.
      if (g === null || !g.private || (g.standalone !== true && (g.built.orphan || g.built.community === null || g.c === null))) continue
      const own = distributorOf(g, ownHex)
      if (own === null) continue
      out.checked.push(e.group)
      const d = await periodicDecision(ctx, g, own, now, jitter)
      if (d.due) out.rekey.push({ group: e.group, writer: own.key })
      else if (d.at !== null && (out.next === null || d.at < out.next)) out.next = d.at
    }
    return out
  })
}

// -> { rotated: [group], failed: [{ group, message }] }. Each group is
// decided again on the current storage (another distributor's epoch may
// have arrived since the plan), then rotated by group.rekey's path: the
// history first, then rotateGroup with its eligibility probe and log check,
// so nothing is written that would leave a sender rekey-pending. Best
// effort: a failure is reported, never retried here.
async function periodicRekey (ctx, { groups = [], now = Date.now(), jitter = () => 0 } = {}) {
  needGroupKeys(ctx)
  const rotated = []
  const failed = []
  for (const group of upkeepKeys(groups, 'group')) {
    try {
      const epoch = await withGroup(ctx, group, true, async ({ ownHex, base, g }) => {
        // As the plan: an older plan never rotates on a device disconnected
        // since. A failed read throws (failed, nothing written).
        if ((await deviceStateRead(ctx, base.ownEntries, ownHex)).off) return null
        const own = g.private ? distributorOf(g, ownHex) : null
        if (own === null || !(await periodicDecision(ctx, g, own, now, jitter)).due) return null
        // As group.rekey: a failed history hand-off stops the rotation, and
        // the next check tries both again.
        await shareHistory(ctx, g, ownHex)
        return rotateGroup(ctx, await loadGroup(ctx, base, group), ownHex)
      })
      if (epoch !== null) rotated.push(group)
    } catch (err) {
      if (isNeedsExclusive(err) || isLocked(err)) throw err
      failed.push({ group, message: err && typeof err.message === 'string' ? err.message : String(err) })
    }
  }
  return { rotated, failed }
}

// ---- communities (docs/rpc.md 5.57, 5.59, 5.60, 5.62 to 5.69) ----
// A community C is a root whose header kind is `community`, stored as a
// group core; each member device writes one community writer (CW: a
// group-writer naming C and no member). kv groupWriters lists, with `kind:
// 'community'`, the root this device created (writer === community, its root
// nonce) or this device's CW (rootNonce null). The fold is @varanda/core
// lib/group.js buildCommunity over the root, the CWs held and their binding
// diaries; a group names its community in its header and buildGroup gates
// it by that fold.

const COMMUNITY_NOT_FOUND = 'comunidade não encontrada'
const COMMUNITY_FORBIDDEN = 'sem permissão na comunidade'
const COMMUNITY_FULL = 'limite da comunidade atingido'
const COMMUNITY_CREATOR = 'o criador da comunidade já administra'
const COMMUNITY_WAIT = 'aguarde a sincronização da comunidade'
const COMMUNITY_FIRST = 'entre na comunidade primeiro'
const COMMUNITY_GROUPS_FULL = 'a comunidade chegou ao limite de grupos'
const COMMUNITY_CREATOR_ONLY = 'só quem criou a comunidade cria grupos'
const COMMUNITY_CREATOR_DEVICE = 'este aparelho ainda não pode criar grupos nesta comunidade; aguarde a sincronização'
const COMMUNITY_MEMBER_NEEDED = 'a pessoa precisa ser membro da comunidade'
const COMMUNITY_LEAVE_CREATOR = 'saia pelo aparelho que criou a comunidade'
const COMMUNITY_LEAVE_WAIT = 'aguarde a sincronização da comunidade para sair'
const COMMUNITY_ROOT_WAIT = 'este aparelho ainda não baixou tudo da comunidade: aguarde para sair'
const COMMUNITY_LEAVE_GROUPS_WAIT = 'aguarde a sincronização dos grupos da comunidade para sair'
const COMMUNITY_ADMIT_WAIT = 'aguarde a sincronização da comunidade para admitir'
const COMMUNITY_LEAVE_DEVICES_WAIT = 'aguarde a sincronização dos seus aparelhos nesta comunidade para sair'
const GROUP_ORPHAN = 'grupo sem comunidade'
const GROUP_OTHER_COMMUNITY = 'o grupo não é dessa comunidade'
const GROUP_COMMUNITY_NEEDED = 'informe a comunidade do grupo'
const JOIN_COMMUNITY_INVALID = 'parâmetro inválido: community'
const JOIN_STANDALONE_INVALID = 'parâmetro inválido: standalone'
const GROUP_ROOT_UNREAD = 'aguarde a sincronização do grupo para entrar'
const GENERAL_NAME = 'Geral'

function communityHeader (h) {
  return validateGroupHeader(h) === null && h.kind === 'community'
}

function communityKeyOf (community) {
  const key = String(community).toLowerCase()
  if (!HEX64.test(key)) throw new Error(COMMUNITY_NOT_FOUND)
  return key
}

// The fold of community `key` from local data, shaped like loadGroup's
// (group, own, built, cores, diaries, joins, input) so the group helpers
// (boundWriters, countedCuts, liveOwnWriter, statusOf...) read it too, or
// null when the root is not held, forked, blocked or no community root.
// `input` is buildCommunity's (and buildGroup's `community`).
async function loadCommunity (ctx, base, key) {
  return (await memoFold(ctx, base, 'c', key, false, (kv, rec) => foldCommunity(ctx, base, key, kv, rec))).value
}

// loadCommunity inside a group fold: the group's signature carries the
// community's own, and its entry expires no later than the community's.
async function loadNotedCommunity (ctx, base, key, rec) {
  if (rec === null) return loadCommunity(ctx, base, key)
  const r = await memoFold(ctx, base, 'c', key, false, (kv, inner) => foldCommunity(ctx, base, key, kv, inner))
  if (r.sig === null) rec.ok = false
  else noteDep(rec, 'c', key, r.sig)
  rec.expires = Math.min(rec.expires, r.expires)
  return r.value
}

async function foldCommunity (ctx, base, key, kv, rec) {
  const { ownHex, mod } = base
  if (mod.blocked.has(key)) return null
  const root = await readGroupCore(ctx, key, rec)
  if (root === null || root.length === 0 || root.fork !== 0) return null
  const header = root.entries[0].record
  if (!communityHeader(header)) return null
  const own = kv.writers.find((e) => e.group === key) || null
  const keys = new Set(kv.replicas)
  if (own !== null) keys.add(own.key)
  keys.delete(key)
  const writers = []
  const cores = new Map([[key, { diary: header.diary, at: header.at, length: root.length, signed: root.signed, entries: root.entries }]])
  const firsts = new Map()
  for (const k of [...keys].sort()) {
    const core = await readWriterCoreOf(ctx, k, key, rec, firsts)
    if (core === null) continue
    const h = core.entries[0].record
    writers.push({ key: k, entries: core.entries, diary: h.diary, signed: core.signed })
    cores.set(k, { diary: h.diary, at: h.at, length: core.length, signed: core.signed, entries: core.entries })
  }
  const diaries = new Map()
  const joins = new Map()
  // The diaries' group-cut marks for C, as the core node reads them: the
  // slot walk frees a CW's slot and stops its records at its cut, so a cut
  // CW held sparse folds like the whole one (#350).
  const marks = new Map()
  const confirms = new Map()
  for (const d of new Set([ownHex, header.diary, ...writers.map((w) => w.diary)])) {
    const entries = await foldEntriesOf(ctx, base, d, rec)
    diaries.set(d, entries)
    if (entries !== null) {
      joins.set(d, groupJoinHistory(entries, key))
      marks.set(d, groupCutHistory(entries, key))
      confirms.set(d, groupConfirmHistory(entries, key))
    }
  }
  const input = { root: { key, entries: root.entries }, writers, joins, marks, confirms, heads: grp.headerStubs(joins, firsts) }
  const built = grp.buildCommunity({ ...input, now: Date.now() })
  return { key, group: key, header, own, built, cores, diaries, joins, input }
}

// A stored community root that will never fold (forked, or its block 0 is
// no v2 community header): its entry may give up its slot.
async function communityUnfoldable (ctx, key) {
  const root = await readGroupCore(ctx, key)
  if (root === null || root.length === 0) return false
  return root.fork !== 0 || !communityHeader(root.entries[0].record)
}

async function communitySaysLeft (ctx, base, key) {
  const c = await loadCommunity(ctx, base, key)
  return c !== null && statusOf(c, base.ownHex) === 'left'
}

async function withCommunityBase (ctx, write, fn) {
  if (write) needGroupKeys(ctx)
  const association = await trustRoot(ctx)
  const mod = await moderation(ctx.storage, association)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    if (write && diary.length === 0) throw new Error(GENESIS_REQUIRED)
    return fn({ diary, ownHex, base: { ownHex, ownEntries: await store.readAll(diary), association, mod } })
  })
}

// Folds `community` for fn({ diary, ownHex, base, c }). A root not held yet
// goes to `pending` ({ group, own }) when given; a held root that is no
// community root, a blocked or malformed key is NOT_FOUND (with
// `unfoldable`, a stored root that never folds goes to `pending` too).
async function withCommunity (ctx, community, write, fn, pending = null, unfoldable = false) {
  const C = communityKeyOf(community)
  return withCommunityBase(ctx, write, async (ids) => {
    if (ids.base.mod.blocked.has(C)) throw new Error(COMMUNITY_NOT_FOUND)
    const c = await loadCommunity(ctx, ids.base, C)
    if (c === null) {
      const root = await readGroupCore(ctx, C)
      const held = root !== null && root.length > 0
      if (pending === null || (held && !(unfoldable && await communityUnfoldable(ctx, C)))) throw new Error(COMMUNITY_NOT_FOUND)
      return pending({ group: C, own: (await store.readGroupWriters(ctx.storage)).find((e) => e.group === C) || null }, ids)
    }
    return fn({ ...ids, c })
  })
}

// The community a group.create names, with the catalogue writer the
// group-create goes to (`root`: only the community's creator creates groups,
// from any of its devices whose writer the fold counts as catalogue, the
// root where this device holds it, else its live CW) and the header's
// `member` (the device's live community writer); the catalogue must have
// room. After a confirmed leave of the creator the root's powers end for
// good (rpc.md 5.64): the fold voids its group-create, so nothing is written.
async function communityForCreate (ctx, base, C) {
  if (base.mod.blocked.has(C)) throw new Error(COMMUNITY_NOT_FOUND)
  const c = await loadCommunity(ctx, base, C)
  if (c === null) {
    const root = await readGroupCore(ctx, C)
    if (root !== null && root.length > 0) throw new Error(COMMUNITY_NOT_FOUND)
    throw new UsageError(COMMUNITY_WAIT)
  }
  if (c.built.creator !== base.ownHex) throw new UsageError(COMMUNITY_CREATOR_ONLY)
  requireRootAuthority(c)
  const writer = communityCharterEntry(c, base.ownHex)
  if (writer === null && statusOf(c, base.ownHex) === 'member') throw new UsageError(COMMUNITY_CREATOR_DEVICE)
  const live = liveOwnWriter(c, base.ownHex)
  if (writer === null || statusOf(c, base.ownHex) !== 'member' || live === null) throw new UsageError(COMMUNITY_FORBIDDEN)
  if (c.built.created.size >= MAX_GROUPS_PER_COMMUNITY) throw new UsageError(COMMUNITY_GROUPS_FULL)
  return { c, root: writer.entry, member: live.key }
}

async function heldLength (ctx, key) {
  const core = await readGroupCore(ctx, key)
  return core === null ? 0 : core.length
}

// The own diary's join of `writer` in `group`, unless one is there already.
async function joinOnce (ctx, diary, group, writer) {
  const history = groupJoinHistory(await store.readAll(diary), group)
  if (!history.some((j) => j.writer === writer && j.on)) {
    await appendOwn(ctx, diary, groupJoinRecord({ group, writer, on: true }))
    await noteDeviceWriter(ctx, diary, group, writer)
  }
}

// Steps 4 to 9 of a planned community.create (kv communityCreate), each
// skipped when already done: the community root header, its entry and
// join, the Geral root header naming the community, its entry and join, the
// group-create of Geral in the community root, then the plan is dropped.
async function finishCommunityCreate (ctx, diary, ownHex, base, plan) {
  const C = plan.community
  const G = plan.group
  const cEntry = { group: C, key: C, nonce: plan.communityNonce, rootNonce: plan.communityNonce, kind: 'community' }
  const gEntry = { group: G, key: G, nonce: plan.groupNonce, rootNonce: plan.groupNonce }
  await makeGroupRoom(ctx, base, C, [G])
  if (await heldLength(ctx, C) === 0) {
    await appendToOwnGroupCore(ctx, cEntry, buildRecord(() => grp.groupHeader({ kind: 'community', diary: ownHex, join: plan.join, name: plan.name, at: plan.at })))
  }
  if (!(await store.readGroupWriters(ctx.storage)).some((e) => e.group === C)) await store.putGroupWriter(ctx.storage, cEntry)
  await joinOnce(ctx, diary, C, C)
  if (await heldLength(ctx, G) === 0) {
    await appendToOwnGroupCore(ctx, gEntry, buildRecord(() => grp.groupHeader({ kind: 'group', diary: ownHex, community: C, member: C, visibility: 'public', join: 'open', name: GENERAL_NAME, at: plan.at })))
  }
  if (!(await store.readGroupWriters(ctx.storage)).some((e) => e.group === G)) await store.putGroupWriter(ctx.storage, gEntry)
  await joinOnce(ctx, diary, G, G)
  const root = await readGroupCore(ctx, C)
  const created = root.entries.some(({ seq, record }) => seq >= 1 && record !== null && typeof record === 'object' && record.type === 'group-create' && record.group === G)
  if (!created) await appendToOwnGroupCore(ctx, cEntry, buildRecord(() => grp.groupCreateRecord({ group: G, seen: null })))
  await store.writeCommunityCreate(ctx.storage, null)
  return { community: C, group: G }
}

// -> { community, group }: a new community root and its first group,
// Geral, both in new own cores (two kv groupWriters slots, made before
// anything is written). The plan (both keys and nonces) is stored first, so
// a call after a failure resumes it and answers the same keys; a plan whose
// root was never written gives way to a call with other params.
async function communityCreate (ctx, { name, join }) {
  return withCommunityBase(ctx, true, async ({ diary, ownHex, base }) => {
    // Checked before anything is planned or written.
    buildRecord(() => grp.groupHeader({ kind: 'community', diary: ownHex, join, name }))
    await refuseOffDevice(ctx, base.ownEntries, ownHex)
    const planned = await store.readCommunityCreate(ctx.storage)
    if (planned !== null) {
      if ((planned.name === name && planned.join === join) || await heldLength(ctx, planned.community) > 0) {
        return finishCommunityCreate(ctx, diary, ownHex, base, planned)
      }
      await store.writeCommunityCreate(ctx.storage, null)
    }
    await makeGroupRoom(ctx, base, null, [null])
    const c = await newOwnGroupCore(ctx)
    await c.core.close()
    const g = await newOwnGroupCore(ctx)
    await g.core.close()
    const plan = { v: 1, community: c.key, communityNonce: c.nonce, group: g.key, groupNonce: g.nonce, name, join: join === undefined ? 'open' : join, at: nowIso() }
    await store.writeCommunityCreate(ctx.storage, plan)
    return finishCommunityCreate(ctx, diary, ownHex, base, plan)
  })
}

// A writer beyond the community's writer cap is not counted: never 'member'.
function communityJoinState (c, ownHex, writer) {
  const st = statusOf(c, ownHex)
  if (st === 'requested' || st === 'left') return st
  if (!c.built.writers.has(writer)) throw new UsageError(COMMUNITY_FULL)
  return 'member'
}

// The Geral step of community.join: a writer in Geral naming the own
// community writer `cw`, unless one that still writes names it already
// (pendingJoin while Geral's root is not held). -> Geral, or null when no
// writer can be written there (the community join already landed, so a
// refusal of Geral's own is no error of it). A catalogue can name any root
// as Geral, a standalone one or another community's group included: a held
// root whose header does not name community C is no Geral of C, and nothing
// is written there. A root not held yet is checked again on the next join,
// once it arrives; a pending writer there that its header contradicts never
// counts in the fold.
async function joinGeneral (ctx, diary, ownHex, base, G, cw, C) {
  try {
    if (base.mod.blocked.has(G)) return null
    const g = await loadGroup(ctx, base, G)
    if (g === null) {
      const p = await pendingOf(ctx, base.mod, G)
      if (p === null) return null
      await pendingJoin(ctx, p, { diary, ownHex, base }, { member: cw })
      return G
    }
    if (g.community !== C) return null
    // The fold's liveness decides (liveOwnWriter), on a writer naming `cw`;
    // a diary still requested in the community keeps its pending writer,
    // which counts once the community admits it.
    const core = g.own === null ? undefined : g.cores.get(g.own.key)
    const namesCw = core !== undefined && g.own.key !== G && core.entries[0].record.member === cw
    if (namesCw && (liveOwnWriter(g, ownHex) !== null || (g.c !== null && statusOf(g.c, ownHex) !== 'member' && ownPending(g, ownHex)))) return G
    await joinLoaded(ctx, { diary, ownHex, base, g }, cw)
    return G
  } catch (err) {
    if (err instanceof UsageError) return null
    throw err
  }
}

// The rejoin a CW core's header names, or null.
function headerRejoin (core) {
  const first = core && core.entries[0]
  const r = first && first.record !== null && typeof first.record === 'object' ? first.record.rejoin : null
  return r !== null && typeof r === 'object' ? { writer: r.writer, seq: r.seq } : null
}

// -> { state, group }: rpc.md 5.63. A live own community writer answers its
// state without a new one; else a new CW (naming the leave ownRejoinLeave
// picks when it left), the diary join, then the Geral step. `general:
// false` (the device upkeep only, never an RPC param) skips the Geral step:
// the upkeep plans Geral as a group, with its own checks.
async function communityJoin (ctx, { community }, { general: withGeneral = true } = {}) {
  return withCommunity(ctx, community, true, async ({ diary, ownHex, base, c }) => {
    await refuseOffDevice(ctx, base.ownEntries, ownHex)
    // A root its creator's diary has not bound here yet folds empty: the
    // join waits for the sync like a root not held (the own CW is reused).
    if (c.built.creator === null) {
      await pendingJoin(ctx, { group: c.key, own: c.own }, { diary, ownHex, base }, { community: true })
      return { state: 'pending', group: null }
    }
    if (c.built.bans.has(ownHex) || statusOf(c, ownHex) === 'banned') throw new UsageError(COMMUNITY_FORBIDDEN)
    // A blocked own diary binds none of its writers in the fold.
    if (c.diaries.get(ownHex) === null) throw new UsageError(COMMUNITY_FORBIDDEN)
    // The creator's own leave this device noted but did not finish is
    // finished first: once the entry moves to a new CW it never can be,
    // and the root would keep its authority. A failure joins nothing.
    // Whatever the diary's status: a return from another device keeps the
    // diary a member, and the leave would otherwise stay unconfirmed.
    if (await finishNotedLeave(ctx, diary, c, ownHex, base.ownEntries)) {
      base = { ...base, ownEntries: await store.readAll(diary) }
      c = await loadCommunity(ctx, base, c.key)
      if (c === null) throw new UsageError(COMMUNITY_WAIT)
    }
    // A held Geral whose header does not name C takes no slot: joinGeneral
    // writes nothing there.
    const general = await generalOf(ctx, c, base)
    // A CW the own diary cut is never reused, and no leave is written on
    // it: the new CW names the diary's leave as a new device would.
    const cut = c.own !== null && ownWriterCut(base.ownEntries, c.key, c.own.key)
    let cw = cut ? null : liveOwnWriter(c, ownHex)
    if (cw === null) {
      const current = c.own === null ? undefined : c.cores.get(c.own.key)
      const left = statusOf(c, ownHex) === 'left'
      let writer = !left && !cut && current !== undefined && ownPending(c, ownHex) && await ownWriterDerived(ctx, c.own) ? c.own.key : null
      let rejoin = writer === null ? null : headerRejoin(current)
      if (writer === null) {
        // The CW this join replaces is retired as in a group join (#350):
        // its off join and its cut count in the walk check, before anything
        // is written.
        const planned = retireOwnWriter(c, base.ownEntries, { leaving: !cut && rejoinLeaveDue(c, ownHex) })
        if (groupWritersFull(c) || !walkHasRoom(groupJoinHistory(base.ownEntries, c.key), groupCutHistory(base.ownEntries, c.key), c.key, planned)) throw new UsageError(COMMUNITY_FULL)
        // Geral's slot only when this call joins it: the upkeep's room
        // check must not refuse, or evict a left entry, for a slot unused.
        await makeGroupRoom(ctx, base, c.key, general === null || !withGeneral ? [] : [general])
        // A leave of this device's own (owner decision, cycle 10), else the
        // diary's latest leave even while another device keeps it a member:
        // a CW bound after a leave without naming it is cut by it.
        const named = cut ? { c, rejoin: diaryRejoin(c, ownHex) } : await ownRejoinLeave(ctx, base, diary, c, ownHex)
        c = named.c
        rejoin = named.rejoin
        // The cut goes after the leave ownRejoinLeave may have appended, so
        // that leave counts below it too, and before the new CW's join.
        const now = await store.readAll(diary)
        const retire = retireOwnWriter(c, now)
        if (!walkHasRoom(groupJoinHistory(now, c.key), groupCutHistory(now, c.key), c.key, retire)) throw new UsageError(COMMUNITY_FULL)
        for (const e of retire) {
          if (e.kind === 'join') await appendOwn(ctx, diary, groupJoinRecord({ group: c.key, writer: e.writer, on: false }))
          else await appendOwn(ctx, diary, groupCutRecord({ group: c.key, writer: e.writer, cut: e.cut }))
        }
        const record = buildRecord(() => grp.writerHeader({ group: c.key, diary: ownHex, member: null, rejoin }))
        const created = await newOwnGroupCore(ctx)
        try {
          await store.appendGroupRecord(created.core, record, { root: false, community: true, limits: ctx.limits })
        } finally {
          await created.core.close()
        }
        if (c.own !== null) await store.addGroupReplica(ctx.storage, c.own.key)
        await store.putGroupWriter(ctx.storage, { group: c.key, key: created.key, nonce: created.nonce, rootNonce: c.own === null ? null : c.own.rootNonce, kind: 'community' })
        writer = created.key
      } else if (general !== null && withGeneral) {
        // The listed writer is reused: only Geral may need a new slot.
        await makeGroupRoom(ctx, base, c.key, [general])
      }
      // The first on-join signs the header's rejoin: without it the fold
      // takes the CW as generation 0, retired by any earlier leave.
      await appendOwn(ctx, diary, groupJoinRecord({ group: c.key, writer, on: true, ...(rejoin ? { rejoin } : {}) }))
      await noteDeviceWriter(ctx, diary, c.key, writer)
      base = { ...base, ownEntries: await store.readAll(diary) }
      c = await loadCommunity(ctx, base, c.key)
      cw = c.own
    }
    const state = communityJoinState(c, ownHex, cw.key)
    const group = general === null || !withGeneral ? null : await joinGeneral(ctx, diary, ownHex, base, general, cw.key, c.key)
    return { state, group }
  }, async (p, ids) => {
    await pendingJoin(ctx, p, ids, { community: true })
    return { state: 'pending', group: null }
  })
}

// The group roots of C's catalogue the own diary bound (an on join with the
// root as writer: a copy of the C root key can name any group in the
// catalogue, never forge that), each held here at its length now: the cuts
// the creator's leave note records. A bound root held forked, or whose
// header is not a group of C created by this diary (a C root key copy can
// list a group of another community), is skipped; a bound root not held
// (or holding nothing) is `missing`: the creator waits for the sync, or
// leaves it unmarked with `force`. Once the fold bounds C's root by a
// confirmed creator leave (a finite `creatorConfirmSeq`), a root left
// unmarked stays unmarked: the fold ignores any later mark. A confirm that
// bounds nothing (a leave on another CW) never stops the marks.
async function catalogueRoots (ctx, c, ownEntries, ownHex) {
  const keys = c.built.created instanceof Map ? [...c.built.created.keys()] : c.built.groups
  const confirmedBefore = Number.isFinite(c.built.creatorConfirmSeq)
  const roots = []
  let missing = 0
  for (const g of keys) {
    const key = groupKeyOf(g)
    if (!groupJoinHistory(ownEntries, key).some((j) => j.on && j.writer === key)) continue
    if (confirmedBefore && !groupCutHistory(ownEntries, key).some((m) => m.writer === key)) continue
    const root = await readGroupCore(ctx, key)
    if (root !== null && root.fork !== 0) continue
    if (root === null || root.length === 0) {
      missing++
      continue
    }
    const h = root.entries.length > 0 && root.entries[0].seq === 0 ? root.entries[0].record : null
    if (validateGroupHeader(h) !== null || h.kind !== 'group' || h.community !== c.key || h.diary !== ownHex) continue
    roots.push({ group: key, cut: root.length })
  }
  return { roots, missing }
}

// The creator's diary marks how far each group root of C went, at the cuts
// its leave note recorded (never at a length the root reached later):
// `marked` (the own diary entries) skips a root already marked. Every
// root is tried and the first failure is thrown after the rest.
// `ctx.onMark(group)`, when given, runs before each append (a test seam to
// simulate a failure).
async function markRoots (ctx, diary, roots, marked) {
  let failed = null
  for (const { group: g, cut } of roots) {
    try {
      if (marked !== null && groupCutHistory(marked, g).some((m) => m.writer === g)) continue
      if (typeof ctx.onMark === 'function') await ctx.onMark(g)
      await appendOwn(ctx, diary, groupCutRecord({ group: g, writer: g, cut }))
    } catch (err) {
      if (failed === null) failed = err
    }
  }
  if (failed !== null) throw failed
}

// The diary's group-confirm naming the community leave this call appended:
// the fold trusts a leave only through it, never through an off join.
function confirmLeave (ctx, diary, C, writer, seq, record) {
  const digest = grp.leaveDigest(record)
  if (digest === null) throw new Error('registro inválido: group-leave')
  return appendOwn(ctx, diary, buildRecord(() => groupConfirmRecord({ group: C, writer, seq, digest })))
}

// The note of the C leave this device appended as C's creator (kv
// communityLeave): a later community.leave confirms only that exact block,
// never a leave that reached the own CW by replication (anyone holding a
// copy of the CW key).
async function leaveNote (ctx, C) {
  return (await store.readLeaveNotes(ctx.storage)).find((n) => n.community === C) || null
}

async function setLeaveNote (ctx, note) {
  await store.writeLeaveNotes(ctx.storage, [...(await store.readLeaveNotes(ctx.storage)).filter((n) => n.community !== note.community), note])
}

async function clearLeaveNote (ctx, C) {
  const notes = await store.readLeaveNotes(ctx.storage)
  if (notes.some((n) => n.community === C)) await store.writeLeaveNotes(ctx.storage, notes.filter((n) => n.community !== C))
}

// Whether the stored group core `key` holds, at `seq`, the group-leave of
// `digest`. A forked core never matches (the fold drops it too).
// The block itself, not the contiguous prefix: a forced leave of the
// creator lands past a held-back tail of its own root.
async function leaveAtMatches (ctx, key, seq, digest) {
  const entry = await withGroupCore(ctx, key, async (core) => {
    try {
      if (core.fork === 0 && seq < core.length && await core.has(seq)) return { seq, record: decodeBlock(await core.get(seq, { wait: false, raw: true })) }
    } catch {}
    return null
  })
  return entry !== null && hasLeave([entry]) && grp.leaveDigest(entry.record) === digest
}

// The note of C's creator, out of C with its own CW still on in the diary,
// whose CW holds at the note's seq the exact group-leave it noted: what
// community.leave finishes (and community.info reports as leavePending).
// null otherwise.
async function notedLeave (ctx, c, ownHex, ownEntries) {
  const own = c.own
  if (c.header.diary !== ownHex || own === null) return null
  const last = groupJoinHistory(ownEntries, c.key).filter((j) => j.writer === own.key).pop()
  if (last === undefined || !last.on) return null
  const note = await leaveNote(ctx, c.key)
  if (note === null || note.writer !== own.key) return null
  const core = c.cores.get(own.key)
  const entry = core === undefined ? undefined : core.entries.find((e) => e.seq === note.seq)
  if (entry === undefined || !hasLeave([entry]) || grp.leaveDigest(entry.record) !== note.digest) return null
  return (await leaveAtMatches(ctx, own.key, note.seq, note.digest)) ? note : null
}

async function notedLeavePending (ctx, c, ownHex, ownEntries) {
  return (await notedLeave(ctx, c, ownHex, ownEntries)) !== null
}

// Finishes the leave notedLeave names, if any: the missing marks at the
// noted cuts, the group-confirm of exactly that leave unless present, then
// the off join. -> whether it wrote anything.
async function finishNotedLeave (ctx, diary, c, ownHex, ownEntries) {
  const note = await notedLeave(ctx, c, ownHex, ownEntries)
  if (note === null) return false
  await markRoots(ctx, diary, note.roots, ownEntries)
  const confirmed = groupConfirmHistory(ownEntries, c.key).some((e) => e.writer === note.writer && e.seq === note.seq && e.digest === note.digest)
  if (!confirmed) await appendOwn(ctx, diary, buildRecord(() => groupConfirmRecord({ group: c.key, writer: note.writer, seq: note.seq, digest: note.digest })))
  await appendOwn(ctx, diary, groupJoinRecord({ group: c.key, writer: c.own.key, on: false }))
  await clearLeaveNote(ctx, c.key)
  return true
}

// Whether a counted CW of diary d in C other than the root is not held here
// or is held below its signed length.
function ownCwsBehind (c, d) {
  const held = new Set()
  for (const [key, core] of c.cores) if (core.diary === d) held.add(key)
  const counted = walkCounted(c, d)
  if (counted.some((w) => w !== c.key && !held.has(w))) return true
  for (const w of c.built.writers) {
    const core = c.cores.get(w)
    if (w !== c.key && core !== undefined && core.diary === d && core.length < (core.signed || 0)) return true
  }
  return false
}

// -> { state: 'left' }: a group-leave in the own community writer listing
// every counted writer of the own diary in the community, then the diary's
// join off. Nothing is written in the community's groups: the gate reads
// the diary as left there.
async function communityLeave (ctx, { community, force = false }) {
  return withCommunity(ctx, community, true, async ({ diary, ownHex, base, c }) => {
    if (statusOf(c, ownHex) === 'banned') throw new UsageError(COMMUNITY_FORBIDDEN)
    // C's creator whose noted leave is written but not finished (a mark
    // failed, or a crash after the note): the missing marks at the noted
    // cuts, the group-confirm of exactly that leave unless present, then the
    // off join, whatever the diary's status now (a return from another
    // device keeps the diary a member).
    if (await finishNotedLeave(ctx, diary, c, ownHex, base.ownEntries)) return { state: 'left' }
    if (statusOf(c, ownHex) === 'left') return { state: 'left' }
    // A request withdraws through its pending CW (no leave of its own); a
    // member through a bound, counted CW holding no leave that C's ban layer
    // still covers (an unban missed it), so it is never locked in C.
    const lingering = c.own !== null && statusOf(c, ownHex) === 'member' && c.built.writers.has(c.own.key) &&
      c.cores.get(c.own.key) !== undefined && !hasLeave(c.cores.get(c.own.key).entries) && boundWriters(c, ownHex).includes(c.own.key)
    const own = liveOwnWriter(c, ownHex) || (statusOf(c, ownHex) === 'requested' && ownPending(c, ownHex) ? c.own : null) || (lingering ? c.own : null)
    if (own === null) throw new UsageError(GROUP_UNCHANGED)
    if (!c.built.writers.has(own.key)) throw new UsageError(COMMUNITY_FULL)
    const cuts = countedCuts(c, ownHex, false, { frozen: false })
    if (c.header.diary === ownHex && c.built.writers.has(c.key) && !cuts.some((x) => x.writer === c.key)) {
      throw new UsageError(COMMUNITY_LEAVE_CREATOR)
    }
    const creator = c.header.diary === ownHex
    // `force`: true skips every wait, a list only the waits it names.
    const skip = (name) => force === true || (Array.isArray(force) && force.includes(name))
    // The creator's leave lists C's root at the contiguous length held here:
    // a copy behind the root's signed length cuts it short, so the creator
    // waits for the sync unless it chose to leave anyway (a held-back tail
    // then never counts, the side that grants the root less).
    if (creator && !skip('root') && (c.joins.get(ownHex) || []).some((j) => j.on && j.writer === c.key)) {
      const root = c.cores.get(c.key)
      if (root.length < (root.signed || 0)) throw new UsageError(COMMUNITY_ROOT_WAIT)
    }
    // A bound root not here yet would stay unmarked: the creator waits for
    // the sync unless it chose to leave anyway (the fold then voids what the
    // root did before, as for any unmarked root).
    // The same for its other counted CWs of C: one not held or held short
    // would be listed short, or not at all (the fold then withdraws it from
    // seq 0).
    if (creator && !skip('devices') && ownCwsBehind(c, ownHex)) {
      throw new UsageError(COMMUNITY_LEAVE_DEVICES_WAIT)
    }
    if (creator && !skip('groups') && (await catalogueRoots(ctx, c, base.ownEntries, ownHex)).missing > 0) {
      throw new UsageError(COMMUNITY_LEAVE_GROUPS_WAIT)
    }
    // The group leaves are planned from the folds before the community
    // leave, while the own group writers are still live.
    const groupLeaves = await plannedGroupLeaves(ctx, base, c.key, ownHex)
    // The group leaves go first: they cut this device's later records in
    // each group by seq (a departed device holds no authority there at all).
    // Best effort: a group whose leave fails never stops the community leave.
    const ended = []
    for (const x of groupLeaves) {
      try {
        await appendToOwnGroupCore(ctx, x.own, buildRecord(() => grp.groupLeave({ seen: x.seen, cuts: x.cuts })), x.priv)
        ended.push(x)
      } catch {}
    }
    const record = buildRecord(() => grp.groupLeave({ seen: c.built.last, cuts }))
    // The creator's note goes before the append, so a failure right after it
    // still lets a later community.leave finish exactly this leave, with the
    // roots' lengths of now (read again after the group leaves, so a root's
    // own group leave lies below its cut).
    let note = null
    if (creator) {
      const core = await readGroupCore(ctx, own.key)
      if (core === null) throw new UsageError(GROUP_UNCHANGED)
      // The append lands at the signed length, past a held-back tail.
      note = { community: c.key, writer: own.key, seq: core.signed, digest: grp.leaveDigest(record), roots: (await catalogueRoots(ctx, c, base.ownEntries, ownHex)).roots }
      await setLeaveNote(ctx, note)
      if (typeof ctx.onLeaveNote === 'function') await ctx.onLeaveNote(c.key)
    }
    const leaveSeq = await appendToOwnGroupCore(ctx, own, record)
    if (note !== null && (leaveSeq !== note.seq || !(await leaveAtMatches(ctx, own.key, leaveSeq, note.digest)))) {
      throw new Error('a saída gravada não confere; tente sair de novo')
    }
    // The creator's diary marks how far each group root it holds went: from
    // there on the root has no authority, even after a return (a stolen
    // creating device could otherwise act through it once the creator is
    // back). The marks go before the group-confirm, so a crash in between
    // never leaves a confirmed leave with roots unmarked; each root is
    // tried, and the first failure is reported after the rest. A failed
    // mark leaves the leave unconfirmed: a later community.leave writes the
    // missing marks, the group-confirm, then the off join.
    if (note !== null) await markRoots(ctx, diary, note.roots, null)
    await confirmLeave(ctx, diary, c.key, own.key, leaveSeq, record)
    await appendOwn(ctx, diary, groupJoinRecord({ group: c.key, writer: own.key, on: false }))
    if (creator) await clearLeaveNote(ctx, c.key)
    for (const x of ended) {
      try {
        await appendOwn(ctx, diary, groupJoinRecord({ group: x.group, writer: x.own.key, on: false }))
      } catch {}
    }
    return { state: 'left' }
  }, async (p, { diary, base }) => {
    const own = p.own
    const core = own === null ? null : await readGroupCore(ctx, own.key)
    if (core === null || core.length === 0 || hasLeave(core.entries)) throw new UsageError(GROUP_UNCHANGED)
    // No fold yet: the leave can list only this device's writer.
    if (groupJoinHistory(base.ownEntries, p.group).some((j) => j.on && j.writer !== own.key)) throw new UsageError(COMMUNITY_LEAVE_WAIT)
    const record = buildRecord(() => grp.groupLeave({ seen: null, cuts: [{ writer: own.key, seq: core.length }] }))
    const seq = await appendToOwnGroupCore(ctx, own, record)
    await confirmLeave(ctx, diary, p.group, own.key, seq, record)
    await appendOwn(ctx, diary, groupJoinRecord({ group: p.group, writer: own.key, on: false }))
    return { state: 'left' }
  }, true)
}

// The group-leave community.leave writes in each held group of community C
// in the local list with a live own writer: the cuts of group.leave (every
// counted own writer at its local length; skipped when the creator's root
// would be left out).
async function plannedGroupLeaves (ctx, base, C, ownHex) {
  const out = []
  for (const e of await store.readGroupWriters(ctx.storage)) {
    if (e.kind === 'community') continue
    try {
      const g = await loadGroup(ctx, base, e.group)
      if (g === null || g.community !== C || statusOf(g, ownHex) !== 'member') continue
      const own = liveOwnWriter(g, ownHex)
      if (own === null || !g.built.writers.has(own.key)) continue
      const cuts = countedCuts(g, ownHex, false, { frozen: false })
      if (g.cores.get(g.group).diary === ownHex && g.built.writers.has(g.group) && !cuts.some((x) => x.writer === g.group)) continue
      out.push({ group: g.group, own, cuts, seen: g.built.last, priv: g.private })
    } catch {}
  }
  return out
}

// The community named by the held root header of `group`, or null (root not
// held, forked, or no valid group header).
async function groupCommunityOf (ctx, group) {
  const root = await readGroupCore(ctx, groupKeyOf(group))
  if (root === null || root.length === 0 || root.fork !== 0) return null
  const h = root.entries[0].record
  return validateGroupHeader(h) === null && h.kind === 'group' ? h.community : null
}

// After a community write that may change who reads its private groups:
// every held private group of the community in the local list gets the
// key upkeep (afterKeyChange: history, or a rotation), best effort.
async function afterCommunityKeyChange (ctx, base, C, ownHex, change) {
  for (const e of await store.readGroupWriters(ctx.storage)) {
    if (e.kind === 'community') continue
    try {
      const g = await loadGroup(ctx, base, e.group)
      if (g !== null && g.private && g.community === C) await afterKeyChange(ctx, base, e.group, ownHex, change)
    } catch {}
  }
}

// An admit or ban with `group: null` in the own live community writer (the
// community root for its creator's device), by its creator or an admin.
async function communityModerate (ctx, community, make, keyChange) {
  return withCommunity(ctx, community, true, async ({ ownHex, base, c }) => {
    const cw = communityAuthority(c, ownHex)
    if (cw === null) throw new UsageError(COMMUNITY_FORBIDDEN)
    const record = make(c)
    await appendToOwnGroupCore(ctx, cw, record)
    await afterCommunityKeyChange(ctx, base, c.key, ownHex, keyChange(record))
    return { ok: true }
  })
}

function communityTarget (c, member) {
  const d = String(member).toLowerCase()
  if (d === c.built.creator || c.built.admins.has(d)) throw new UsageError(COMMUNITY_FORBIDDEN)
  return d
}

function communityAdmit (ctx, { community, member, on }) {
  return communityModerate(ctx, community, (c) => {
    const d = communityTarget(c, member)
    if (on === true) {
      // Only a request, or a member whose earlier admit missed a writer.
      const st = statusOf(c, d)
      if (st !== 'requested' && st !== 'member') throw new UsageError(GROUP_UNCHANGED)
      const history = c.joins.get(d)
      if (history === undefined || missingWriters(c, d, history)) throw new UsageError(COMMUNITY_ADMIT_WAIT)
    }
    return buildRecord(() => grp.communityAdmit({ group: null, member: d, on, cuts: cutsFor(c, d, on === true), seen: c.built.last }))
  }, grantKeyChange)
}

function communityBan (ctx, { community, member, on }) {
  return communityModerate(ctx, community, (c) => {
    const d = communityTarget(c, member)
    let lifts = null
    if (!on) {
      lifts = c.built.bans.get(d) || null
      if (lifts === null) throw new UsageError(GROUP_UNCHANGED)
    }
    return buildRecord(() => grp.communityBan({ group: null, member: d, on, cuts: cutsFor(c, d, !on), lifts, seen: c.built.last }))
  }, (record) => record.on === true ? { rotate: true } : { history: true })
}

// rpc.md 5.64: a confirmed leave of the creator ends the root's powers for
// good, so whatever the root appends after it the fold voids; refusing here
// keeps a returning creator from writing records that silently never count.
function requireRootAuthority (c) {
  if (c.built.rootAuthority !== true) throw new UsageError(COMMUNITY_FORBIDDEN)
}

// Whether C's root, or a counted CW of C's creator, holds an `on: true`
// group-admin of C for `d`.
function everGranted (c, d) {
  const grant = (e) => e && e.record && e.record.type === 'group-admin' && e.record.member === d && e.record.on === true
  if (c.input.root.entries.some(grant)) return true
  return c.input.writers.some((w) => w.diary === c.built.creator && w.key !== c.key && c.built.writers.has(w.key) &&
    w.entries.some((e) => grant(e) && e.record.group === null))
}

// The community root as this device writes it: its creator, a member, with
// the root nonce kept in its entry, while the root still has authority.
function communityRootWriter (c, ownHex) {
  if (c.built.creator !== ownHex || statusOf(c, ownHex) !== 'member' || c.own === null || c.own.rootNonce === null) {
    throw new UsageError(COMMUNITY_FORBIDDEN)
  }
  requireRootAuthority(c)
  return { group: c.key, key: c.key, nonce: c.own.rootNonce, kind: 'community' }
}

// The writer C's creator writes C's charter on: the root while its nonce is
// here and it has authority (older readers keep seeing the edit there), else
// its own live CW when the fold counts that CW's next record as charter
// (`cw`: the CW shapes). Null otherwise.
function communityCharterEntry (c, ownHex) {
  if (c.built.creator !== ownHex || statusOf(c, ownHex) !== 'member' || c.own === null) return null
  if (c.own.rootNonce !== null && c.built.rootAuthority === true) {
    return { entry: { group: c.key, key: c.key, nonce: c.own.rootNonce, kind: 'community' }, cw: false }
  }
  const w = liveOwnWriter(c, ownHex)
  if (w === null || w.key === c.key || !c.built.writers.has(w.key) || !charterSet(c).has(w.key)) return null
  return { entry: w, cw: true }
}

function communityCharterWriter (c, ownHex) {
  const out = communityCharterEntry(c, ownHex)
  if (out === null) throw new UsageError(COMMUNITY_FORBIDDEN)
  return out
}

// Whether C's creator, back after its root's powers ended, repairs C
// through its live community writer (owner decision, cycle 24): the fold
// counts such a meta or drop only while `cwDemote` holds.
function cwRepair (c, ownHex) {
  return c.built.creator === ownHex && c.built.rootAuthority !== true && c.built.cwDemote === true
}

// The live community writer a repair writes on, else the permission error.
function repairWriter (c, ownHex) {
  if (!cwRepair(c, ownHex) || statusOf(c, ownHex) !== 'member') throw new UsageError(COMMUNITY_FORBIDDEN)
  const w = liveOwnWriter(c, ownHex)
  if (w === null) throw new UsageError(COMMUNITY_FORBIDDEN)
  return w
}

// rpc.md 5.69: the creator's root, or its live community writer once the
// root's powers ended (cwRepair).
function communityMeta (ctx, { community, name, join }) {
  if (name === undefined && join === undefined) throw new UsageError(GROUP_UNCHANGED)
  return withCommunity(ctx, community, true, async ({ ownHex, c }) => {
    const fields = {
      name: name === undefined ? c.built.name : name,
      join: join === undefined ? c.built.join : join,
      seen: c.built.last
    }
    if (cwRepair(c, ownHex)) {
      await appendToOwnGroupCore(ctx, repairWriter(c, ownHex), buildRecord(() => grp.communityMetaCw(fields)))
    } else {
      const { entry, cw } = communityCharterWriter(c, ownHex)
      const charter = { ...fields, ...charterFields(ctx, c, ownHex, entry, 'meta') }
      await appendToOwnGroupCore(ctx, entry, buildRecord(() => cw ? grp.communityMetaCw(charter) : grp.groupMeta(charter)))
    }
    return { ok: true }
  })
}

// rpc.md 5.175: written as communityMeta is.
function communityAbout (ctx, { community, about }) {
  const check = lockCheck(ctx)
  return withCommunity(ctx, community, true, async ({ ownHex, c }) => {
    const repair = cwRepair(c, ownHex)
    const { entry: writer, cw } = repair ? { entry: repairWriter(c, ownHex), cw: true } : communityCharterWriter(c, ownHex)
    if (about === (c.built.about ?? null)) return { ok: true }
    const fields = repair
      ? { about, seen: c.built.last }
      : { about, ...charterFields(ctx, c, ownHex, writer, 'about') }
    await appendToOwnGroupCore(ctx, writer, buildRecord(() => cw ? grp.communityAboutCw(fields) : grp.groupAbout(fields)), false, check)
    return { ok: true }
  })
}

function communityImage (ctx, { community, image }) {
  return withCommunity(ctx, community, true, async ({ ownHex, c }) => {
    const repair = cwRepair(c, ownHex)
    const { entry: writer, cw } = repair ? { entry: repairWriter(c, ownHex), cw: true } : communityCharterWriter(c, ownHex)
    if (deepEqual(image, c.built.image)) return { ok: true }
    const fields = repair
      ? { image, seen: c.built.last }
      : { image, ...charterFields(ctx, c, ownHex, writer, 'image') }
    const record = buildRecord(() => cw ? grp.communityImageCw(fields) : grp.groupImage(fields))
    if (image !== null) await verifyMedia(ctx, [image], stillAvatar)
    await appendToOwnGroupCore(ctx, writer, record)
    return { ok: true }
  })
}

// rpc.md 5.72: C's creator as for communityMeta (the root, or its live CW
// once the root's powers ended), or an admin on its own live CW. A creator
// device without the root nonce writes on its own live CW: the fold counts
// the creator's group-invites on any live CW while the root has authority.
function communityInvitePolicy (ctx, { community, members }) {
  return withCommunity(ctx, community, true, async ({ ownHex, c }) => {
    if (c.built.memberInvite === members) throw new UsageError(GROUP_UNCHANGED)
    const record = buildRecord(() => grp.communityInvites({ group: null, on: members, seen: c.built.last }))
    let w
    if (c.built.creator === ownHex && cwRepair(c, ownHex)) w = repairWriter(c, ownHex)
    else if (c.built.creator === ownHex && c.own !== null && c.own.rootNonce !== null) w = communityRootWriter(c, ownHex)
    else {
      if (c.built.creator === ownHex) requireRootAuthority(c)
      w = communityAuthority(c, ownHex)
    }
    if (w === null) throw new UsageError(COMMUNITY_FORBIDDEN)
    await appendToOwnGroupCore(ctx, w, record)
    return { ok: true }
  })
}

// rpc.md 5.70: C's creator, back after its root's powers ended, takes group
// `group` off C's catalogue through its live community writer, or with
// `undo` puts a group it dropped back; the root itself keeps the catalogue
// while it has authority, so this is refused then.
function communityRemoveGroup (ctx, { community, group, undo = false }) {
  return withCommunity(ctx, community, true, async ({ ownHex, c }) => {
    const w = repairWriter(c, ownHex)
    const G = typeof group === 'string' && HEX64.test(group) ? group.toLowerCase() : null
    if (G === null) throw new UsageError(GROUP_UNCHANGED)
    if (G === c.built.general) throw new UsageError(GERAL_STAYS)
    const on = undo !== true
    if (on ? !c.built.groups.includes(G) : !c.built.dropped.includes(G)) throw new UsageError(GROUP_UNCHANGED)
    await appendToOwnGroupCore(ctx, w, buildRecord(() => grp.communityDrop({ group: G, on, seen: c.built.last })))
    return { ok: true }
  })
}

// The cuts of a community admin record over `cuts` (countedCuts, lowest
// keys first): a grant past MAX_GROUP_CUTS is refused; a demotion never is,
// as in the core node: the first writers by key keep their length and the
// rest are cut at 0.
function adminCuts (cuts, grant) {
  if (cuts.length <= MAX_GROUP_CUTS) return cuts
  if (grant) throw new UsageError(COMMUNITY_FULL)
  return cuts.slice(0, MAX_GROUP_CUTS)
}

// -> { community, member, on }: a group-admin in the community root, by its
// creator only, with cuts over the member's counted community writers (on
// at max(contiguous, signed) length, off at the contiguous one).
async function communitySetAdmin (ctx, { community, member, on }) {
  return withCommunity(ctx, community, true, async ({ ownHex, base, c }) => {
    // A creator whose root lost authority (back after leaving C) can only
    // demote, through its live community writer (cycle 16).
    const rootGone = c.built.creator === ownHex && c.built.rootAuthority !== true
    if (rootGone && (on === true || statusOf(c, ownHex) !== 'member')) throw new UsageError(COMMUNITY_FORBIDDEN)
    if (rootGone && c.built.cwDemote !== true) throw new UsageError(DEMOTE_PENDING)
    const { entry: root, cw } = rootGone ? { entry: liveOwnWriter(c, ownHex), cw: false } : communityCharterWriter(c, ownHex)
    // A CW past the cap looks live, but C's fold would ignore its demotion.
    if (root === null || (rootGone && !c.built.writers.has(root.key))) throw new UsageError(COMMUNITY_FORBIDDEN)
    const d = String(member).toLowerCase()
    if (d === c.built.creator) throw new UsageError(COMMUNITY_CREATOR)
    // A grant needs a member; a demotion works for any diary ever granted
    // (left or requested included), so a departed admin's grant never
    // outlives it as a shield against a ban.
    if (on === true && statusOf(c, d) !== 'member') throw new UsageError(COMMUNITY_MEMBER_NEEDED)
    if (on !== true && !everGranted(c, d)) throw new UsageError(GROUP_UNCHANGED)
    const cuts = adminCuts(countedCuts(c, d, on === true, { frozen: on !== true }), on === true)
    // Off the root, C's creator appoints and demotes with the CW shapes
    // (group: null), which the fold counts as charter from its CWs.
    const fields = rootGone ? null : charterFields(ctx, c, ownHex, root, d)
    let record
    if (rootGone) record = buildRecord(() => grp.communityDemote({ member: d, cuts, seen: c.built.last }))
    else if (!cw) record = buildRecord(() => grp.groupAdmin({ member: d, on: on === true, cuts, ...fields }))
    else if (on === true) record = buildRecord(() => grp.communityGrant({ member: d, cuts, ...fields }))
    else record = buildRecord(() => grp.communityDemote({ group: null, member: d, cuts, ...fields }))
    await appendToOwnGroupCore(ctx, root, record)
    await afterCommunityKeyChange(ctx, base, c.key, ownHex, on === true ? { history: true } : { rotate: true })
    return { community: c.key, member: d, on: on === true }
  })
}

async function communityMembers (ctx, { community, offset = 0, limit = GROUP_MEMBERS_LIMIT_MAX } = {}) {
  return withCommunity(ctx, community, false, ({ base, c }) => {
    const list = [...c.built.members].filter(([, st]) => st === 'member' || st === 'banned')
    const members = list.slice(offset, offset + limit).map(([d, st]) => {
      const times = writerTimes(c, d)
      return {
        member: d,
        ...authorOf(c, d, base.association, base.mod),
        admin: c.built.admins.has(d),
        banned: st === 'banned',
        joinedAt: times.length > 0 ? times[0] : null
      }
    })
    return { members, total: list.length }
  })
}

async function communityRequests (ctx, { community, offset = 0, limit = GROUP_MEMBERS_LIMIT_MAX } = {}) {
  return withCommunity(ctx, community, false, ({ ownHex, base, c }) => {
    if (!isActingAdmin(c, ownHex)) throw new UsageError(COMMUNITY_FORBIDDEN)
    const list = c.built.requests
    const requests = list.slice(offset, offset + limit).map((d) => {
      const times = writerTimes(c, d)
      return { member: d, ...authorOf(c, d, base.association, base.mod), at: times.length > 0 ? times[times.length - 1] : null }
    })
    return { requests, total: list.length }
  })
}

const PREVIEW_MAX = 140
const READER_ROLES = new Set(['creator', 'admin', 'member'])
const UNREAD_MAX = 99

// The posts group.read lists, in causal order. A locked holder never opened
// a sealed envelope (foldWithKeys), so no sealed post is among them.
function readablePosts (g) {
  return g.built.posts.filter((p) => g.diaries.get(p.diary))
}

// The listed posts after a seen mark: after the marked post while it is
// still listed, else (gone after a sync) each post above it in group order,
// as groupRead's cursor.
function postsAfter (posts, mark) {
  if (mark === null) return posts
  const i = posts.findIndex((p) => p.writer === mark.writer && p.seq === mark.seq)
  if (i >= 0) return posts.slice(i + 1)
  const k = orderKey(mark.at, mark.writer, mark.seq)
  return posts.filter((p) => compareOrder(orderKey(p.at, p.writer, p.seq), k) > 0)
}

// A public descriptor or a private item that carries a voice note.
function isVoiceItem (d) {
  return d !== null && typeof d === 'object' && (typeof d.plainMime === 'string' ? d.plainMime : d.mime) === AUDIO_MIME
}

// A photo or voice post without text still says what it is in the list row.
function previewOf (p) {
  if (p.text === '' && Array.isArray(p.media) && p.media.length > 0) {
    if (p.media.some(isVoiceItem)) return 'Áudio'
    return p.media.every((d) => (typeof d.plainMime === 'string' ? d.plainMime : d.mime) === 'image/gif') ? 'GIF' : 'Foto'
  }
  return Array.from(p.text).slice(0, PREVIEW_MAX).join('')
}

// The first post lastAndUnread would count after this device's stored mark.
// No mark has no cursor to walk past, so the newest page reports null.
async function firstUnreadOf (ctx, base, g) {
  const marks = await store.readGroupSeen(ctx.storage)
  const mark = marks.find((m) => m.group === g.group) || null
  if (mark === null) return null
  for (const p of postsAfter(readablePosts(g), mark)) {
    if (p.diary === base.ownHex || p.hidden) continue
    return { at: p.at, writer: p.writer, seq: p.seq }
  }
  return null
}

// rpc.md 5.59: a reader row's newest listed post and the others' posts after
// this device's mark (own and hidden ones not counted).
function lastAndUnread (g, base, mark) {
  const posts = readablePosts(g)
  if (posts.length === 0) return { last: null, unread: 0 }
  const p = posts[posts.length - 1]
  const { name, username } = authorOf(g, p.diary, base.association, base.mod)
  const last = {
    name,
    username,
    preview: p.hidden ? '' : previewOf(p),
    at: p.at,
    mine: p.diary === base.ownHex,
    hidden: p.hidden
  }
  let unread = 0
  for (const q of postsAfter(posts, mark)) {
    if (q.diary === base.ownHex || q.hidden) continue
    if (++unread >= UNREAD_MAX) break
  }
  return { last, unread }
}

// Whether `key`'s root is held here with a header that does not name
// community C (a held root that never folds as a group included); false
// while it is not held.
async function rootNamesOther (ctx, key, C, base = null) {
  // A root that folds as a group answers from its (memoised) fold header.
  const g = base === null ? null : await loadGroup(ctx, base, key)
  if (g !== null) return g.community !== C
  // Otherwise from block 0, memoised under the root's replica stamp as the
  // folds are: a repeat community.list or community.info decodes no block.
  const memo = memoOf(ctx)
  const mk = 'r0:' + key + ':' + C
  const stamp = memo === null ? null : await withGroupCore(ctx, key, groupStamp)
  const hit = stamp === null ? undefined : memo.get(mk)
  if (hit !== undefined && hit.stamp === stamp && !memoChecks(ctx)) return hit.value
  const root = await readGroupCore(ctx, key)
  let value = false
  if (root !== null && root.length > 0) {
    const h = root.entries.length > 0 && root.entries[0].seq === 0 ? root.entries[0].record : null
    value = h === null || typeof h !== 'object' || h.community !== C
  }
  if (stamp !== null) {
    memo.delete(mk)
    memo.set(mk, { stamp, value })
    while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value)
  }
  return value
}

// C's Geral, or null when the fold names none or its root is held with a
// header that does not name C (no Geral of C, as joinGeneral and the
// catalogue rows read it).
async function generalOf (ctx, c, base) {
  const G = c.built.general
  if (typeof G !== 'string') return null
  return await rootNamesOther(ctx, G, c.key, base) ? null : G
}

const PENDING_COMMUNITY = { name: null, image: null, imageAuthor: null, about: null, join: null, creator: null, role: 'pending', state: 'pending', members: 0, admins: 0, groups: [], general: null, incomplete: true, leavePending: false, repair: false, dropped: [], memberInvite: false, writerHere: false, canWrite: false, rootHere: false, charterHere: false, rootAuthority: false, authorityHere: false, ...PENDING_WALK, generalWritersBound: 0, generalWritersFrozen: 0, generalFrozenRoom: MAX_FROZEN_WRITERS_PER_DIARY }

// rpc.md 5.59. A root not held yet is pending; a held root that is no
// community root is NOT_FOUND. Each catalogue row names its root when held.
async function communityInfo (ctx, { community }) {
  const C = communityKeyOf(community)
  // A read never writes: a community.create planned here and not finished
  // reads as pending (only community.create resumes it, through the write
  // path and its gate).
  const planned = await store.readCommunityCreate(ctx.storage)
  if (planned !== null && planned.community === C) {
    const entry = (await store.readGroupWriters(ctx.storage)).find((e) => e.group === C)
    return {
      community: C,
      ...PENDING_COMMUNITY,
      writerHere: entry !== undefined,
      canWrite: false,
      rootHere: entry !== undefined && entry.rootNonce !== null
    }
  }
  return withCommunity(ctx, C, false, async ({ ownHex, base, c }) => {
    const seen = await store.readGroupSeen(ctx.storage)
    const keys = diaryGroupKeys(base.ownEntries)
    const role = roleHere(c, ownHex, base, keys)
    const groups = []
    for (const key of c.built.groups.slice(0, MAX_GROUPS_PER_COMMUNITY)) {
      const g = await loadGroup(ctx, base, key)
      // A catalogue can name a root that is not C's (a standalone root or
      // another community's group): once held, its header says so.
      if (g === null ? await rootNamesOther(ctx, key, C) : g.community !== C) continue
      const role = g === null ? null : roleHere(g, ownHex, base, keys)
      groups.push({
        group: key,
        name: g === null ? null : g.built.name,
        ...(g === null ? { image: null, imageAuthor: null } : groupImageInfo(ctx, g)),
        visibility: g === null ? null : (g.private ? 'private' : 'public'),
        join: g === null ? null : g.built.join,
        role,
        general: key === c.built.general,
        ...(READER_ROLES.has(role) ? lastAndUnread(g, base, seen.find((m) => m.group === key) || null) : { last: null, unread: 0 })
      })
    }
    // Geral's slots are spent by the same tap (community.join also joins it),
    // so the app's reserve warning needs its count too.
    // From the own diary's joins and marks: Geral's root need not be here
    // for the slots the account already spent in it.
    const G = await generalOf(ctx, c, base)
    const general = G ? walkInfo(slotWalk(groupJoinHistory(base.ownEntries, G), groupCutHistory(base.ownEntries, G), G)) : PENDING_WALK
    return {
      community: C,
      name: c.built.name,
      image: c.built.image,
      imageAuthor: c.built.imageAuthor,
      about: c.built.about ?? null,
      join: c.built.join,
      creator: c.built.creator,
      role,
      state: 'ready',
      members: memberCount(c),
      admins: c.built.admins.size,
      groups,
      general: G,
      incomplete: c.built.incomplete,
      leavePending: await notedLeavePending(ctx, c, ownHex, base.ownEntries),
      repair: cwRepair(c, ownHex) && statusOf(c, ownHex) === 'member' && liveOwnWriter(c, ownHex) !== null,
      dropped: [...c.built.dropped],
      memberInvite: c.built.memberInvite === true,
      writerHere: c.own !== null,
      canWrite: countedLive(c, ownHex),
      rootHere: c.own !== null && c.own.rootNonce !== null,
      charterHere: role === 'creator' && communityCharterEntry(c, ownHex) !== null,
      rootAuthority: c.built.rootAuthority === true,
      authorityHere: c.own !== null && c.built.authorityWriters instanceof Set && c.built.authorityWriters.has(c.own.key),
      ...walkInfo(diaryWalk(c, ownHex)),
      generalWritersBound: general.writersBound,
      generalWritersFrozen: general.writersFrozen,
      generalFrozenRoom: general.frozenRoom
    }
  }, (p) => ({ community: p.group, ...PENDING_COMMUNITY, writerHere: p.own !== null }))
}

const ROLE_RANK = { creator: 0, admin: 1, member: 2 }

// Creator, admin, member, then the rest; within each by name (null last),
// then by key.
function compareCommunities (a, b) {
  const ra = a.role in ROLE_RANK ? ROLE_RANK[a.role] : 3
  const rb = b.role in ROLE_RANK ? ROLE_RANK[b.role] : 3
  if (ra !== rb) return ra - rb
  if (a.name !== b.name) {
    if (a.name === null) return 1
    if (b.name === null) return -1
    return a.name < b.name ? -1 : 1
  }
  return a.community < b.community ? -1 : a.community > b.community ? 1 : 0
}

// -> { communities }: rpc.md 5.62, every community in kv groupWriters.
async function communityList (ctx) {
  return withCommunityBase(ctx, false, async ({ ownHex, base }) => {
    const list = []
    for (const e of await store.readGroupWriters(ctx.storage)) {
      if (e.kind !== 'community' || base.mod.blocked.has(e.group)) continue
      const c = await loadCommunity(ctx, base, e.group)
      if (c === null) {
        if (await heldLength(ctx, e.group) > 0) continue
        list.push({ community: e.group, name: null, image: null, imageAuthor: null, join: null, state: 'pending', role: 'pending', general: null })
        continue
      }
      list.push({
        community: e.group,
        name: typeof c.built.name === 'string' ? c.built.name : null,
        image: c.built.image,
        imageAuthor: c.built.imageAuthor,
        join: c.built.join,
        state: 'ready',
        role: roleOf(c, ownHex),
        general: await generalOf(ctx, c, base)
      })
    }
    const listed = new Set(list.map((r) => r.community))
    for (const e of await store.readGroupWriters(ctx.storage)) listed.add(e.group)
    for (const key of diaryGroupKeys(base.ownEntries)) {
      if (listed.has(key) || base.mod.blocked.has(key)) continue
      const c = await loadCommunity(ctx, base, key)
      if (c === null) continue
      // A held root folds: state stays 'ready' (the name shows); only the
      // role says the account's writers are still arriving.
      list.push({
        community: key,
        name: typeof c.built.name === 'string' ? c.built.name : null,
        image: c.built.image,
        imageAuthor: c.built.imageAuthor,
        join: c.built.join,
        state: 'ready',
        role: writersStillArriving(c, ownHex, base.mod) ? 'pending' : roleOf(c, ownHex),
        general: await generalOf(ctx, c, base)
      })
    }
    return { communities: list.sort(compareCommunities).slice(0, COMMUNITY_LIST_MAX) }
  })
}

// The groups of the local list whose root header names `community` (the
// groups.changed of a community write); [] when none or on any error.
async function communityGroups (ctx, { community }) {
  try {
    const C = communityKeyOf(community)
    const out = []
    for (const e of await store.readGroupWriters(ctx.storage)) {
      if (e.kind === 'community') continue
      const root = await readGroupCore(ctx, e.group)
      const h = root === null || root.length === 0 ? null : root.entries[0].record
      if (h !== null && typeof h === 'object' && h.community === C) out.push(e.group)
    }
    return out
  } catch {
    return []
  }
}

// ---- device upkeep (docs/rpc.md 5.61 and 5.63, browser node only) ----

// The automatic enrolment of a second device stops while the diary takes
// MAX_GROUP_WRITERS_PER_DIARY - AUTO_ENROL_RESERVE live slots in a root: a
// slot comes back only from a cut, while the frozen reserve lasts (#350),
// so the last two are spent only by an explicit tap (owner decision).
const AUTO_ENROL_RESERVE = 2

function autoEnrolRoom (fold, ownHex) {
  if (groupWritersFull(fold)) return 'full'
  if (diaryBound(fold, ownHex) >= MAX_GROUP_WRITERS_PER_DIARY - AUTO_ENROL_RESERVE) return 'reserve'
  return null
}

// A diary the fold counts as a member here and whose writers bind in it:
// writers still arriving, left, banned, requested or a blocked own diary
// all wait for an explicit join.
function autoEnrolStatus (fold, ownHex) {
  return statusOf(fold, ownHex) === 'member' && !fold.built.bans.has(ownHex) && fold.diaries.get(ownHex) !== null
}

// A group writer counts only when its community writer is admitted
// (admittedCws): a CW waiting for an admin would leave a new group writer
// that counts only if an admin ever admits it, a slot spent meanwhile. A
// community this plan enrols first is trusted to admit the new CW at once
// only when it is open or the diary created it; in an approval community
// the admission of the diary covers it too (#350), but its groups wait for
// a later run (`community-first` is transient), when the fold shows it.
// Geral follows the same rule: the upkeep joins it as a group, never
// through community.join's Geral step. A CW the own diary cut admits
// nothing (`ownEntries`).
function parentAdmits (c, ownHex, planned, ownEntries) {
  const admitted = c.built.admittedCws instanceof Set ? c.built.admittedCws : new Set()
  if (planned) return c.built.join === 'open' || c.built.creator === ownHex
  const cw = liveUncutWriter(c, ownHex, ownEntries)
  return cw !== null && statusOf(c, ownHex) === 'member' && admitted.has(cw.key)
}

// Skip reasons a later sync can resolve (the root, its parent, the
// creator's binding or the unlock arrives); the others need a change by
// a person (an explicit tap, an admin) or never resolve.
const TRANSIENT_SKIPS = new Set(['community-first', 'unheld', 'creator-unbound', 'locked'])

function skip (root, reason) {
  return { root, reason, transient: TRANSIENT_SKIPS.has(reason) }
}

// Whether the own diary ever bound `writer` in `root` (an on:true join).
function diaryBinds (ownEntries, root, writer) {
  return groupJoinHistory(ownEntries, root).some((j) => j.on === true && j.writer === writer)
}

// A bound own writer of a private group that still writes (no leave of its
// own, not unbound since) and whose header box is null (a join before the
// root arrived). A writer with another box is counted by the fold, so only
// an explicit tap replaces it.
function needsRebox (ctx, base, g) {
  const key = g.own.key
  const core = g.cores.get(key)
  if (core === undefined || hasLeave(core.entries)) return false
  const last = groupJoinHistory(base.ownEntries, g.group).filter((j) => j.writer === key).pop()
  if (last === undefined || !last.on) return false
  return boxOfWriter(g, key) === null
}

// Whether held writer `key` of fold g names the group root as its member.
function writerNamesGroup (g, key) {
  const c = g.cores.get(key)
  const first = c === undefined ? undefined : c.entries[0]
  return first !== undefined && first.seq === 0 && first.record !== null && typeof first.record === 'object' && first.record.member === g.group
}

// Local evidence of a leave or unbind written on another device: the own
// diary turned off a writer other than this device's. Its writer core may
// not have arrived, so the fold alone cannot say the diary left.
function leftElsewhere (base, g) {
  return groupJoinHistory(base.ownEntries, g.group).some((j) => j.on === false && j.writer !== g.own.key)
}

// Whether the own writer `entry` of a root this device does not hold yet is
// a boxless one still writing (the pending join): it will need a rebox when
// the root arrives. The root's visibility is unknown until then, so a public
// group's writer (always boxless) is waited for too: only the arming is kept,
// and nothing is planned once the root is held and public. Never throws.
async function boxlessUnheld (ctx, entry) {
  try {
    const core = await readGroupCore(ctx, entry.key)
    if (core === null || core.length === 0 || hasLeave(core.entries)) return false
    const header = core.entries[0].record
    return header !== null && typeof header === 'object' && header.type === 'group-writer' && (header.box === null || header.box === undefined)
  } catch {
    return false
  }
}

// What the automatic rebox accepts of the fold's answer for the own diary: a
// diary the fold does not list or lists as left (its only writer is the one
// that never counts) as long as no counted leave of the diary exists, a
// member or a request through another device; never banned or blocked.
function reboxStatus (fold, ownHex) {
  if (fold.built.bans.has(ownHex) || fold.diaries.get(ownHex) === null) return false
  const st = statusOf(fold, ownHex)
  if (st === 'banned') return false
  if (st === null || st === 'left') return !(fold.built.lastLeave instanceof Map && fold.built.lastLeave.has(ownHex))
  return true
}

// -> { enrol: [{ root, kind, community, repair?, rebox? }], share: [{ group,
// writer }], skipped: [{ root, reason, transient }] }, read-only. A
// hand-off the write step would refuse (an orphan, a parent not held or
// blocked, blocks that would not fit the log) is skipped, not planned. Candidates are only
// the roots the own diary binds now (a held key with no join of the diary,
// from an opened link or a catalogue probe, never is) that this device has
// no kv entry for: a device that wrote a writer there once is never
// enrolled again, so an approval community never gets a second CW while
// the first waits for an admin. The one exception is a repair: a listed
// writer the own diary never bound (the diary append of an earlier join
// failed after the kv entry was written). The join reuses that writer
// (ownPending) only when this device derives its key ('foreign'
// otherwise), and binding it spends a slot like a new writer would (the
// seeder never saw it), so the reserve applies the same way. The other
// exception is a rebox (`rebox: true`): a bound writer of a private group
// that never counts for lack of this device's box (needsRebox).
async function deviceUpkeepPlan (ctx) {
  return withCommunityBase(ctx, false, async ({ ownHex, base }) => {
    // A disconnected device (docs/rpc.md 5.154) enrols nowhere and hands
    // no key on. With its id on, a listed writer the own diary cut is a
    // candidate again: the join writes a new writer, which the kv then
    // lists unmarked, so it never loops.
    // `off: true` lets the session tell the app (devices.changed).
    const device = await deviceStateIn(ctx, base.ownEntries, ownHex)
    if (device.off) return { enrol: [], share: [], skipped: [], off: true }
    const recut = (key, writer) => device.self !== null && ownWriterCut(base.ownEntries, key, writer)
    const entries = await store.readGroupWriters(ctx.storage)
    const listed = new Map(entries.map((e) => [e.group, e]))
    const enrol = []
    const skipped = []
    const groups = []
    const repairs = new Set()
    const reboxes = []
    for (const key of diaryGroupKeys(base.ownEntries)) {
      if (base.mod.blocked.has(key)) continue
      const entry = listed.get(key)
      if (entry !== undefined && !recut(key, entry.key)) {
        if (diaryBinds(base.ownEntries, key, entry.key)) {
          if (entry.kind !== 'community') reboxes.push(key)
          continue
        }
        // Only a writer this device derives is reused by the join.
        if (groupKeyPairOf(ctx) === null) {
          skipped.push(skip(key, 'locked'))
          continue
        }
        if (!(await ownWriterDerived(ctx, entry))) {
          skipped.push(skip(key, 'foreign'))
          continue
        }
        repairs.add(key)
      }
      const c = await loadCommunity(ctx, base, key)
      if (c === null) {
        groups.push(key)
        continue
      }
      // communityJoin would take the pendingJoin branch for an unbound
      // creator: a generation 0 CW any earlier leave retires.
      let reason = c.built.creator === null ? 'creator-unbound' : null
      if (reason === null && (!autoEnrolStatus(c, ownHex) || liveUncutWriter(c, ownHex, base.ownEntries) !== null)) reason = 'status'
      if (reason === null) reason = autoEnrolRoom(c, ownHex)
      if (reason === null) enrol.push({ root: key, kind: 'community', community: null, ...(repairs.has(key) ? { repair: true } : {}) })
      else skipped.push(skip(key, reason))
    }
    // Groups after every community: the write pass enrols communities first.
    const planned = new Set(enrol.map((x) => x.root))
    for (const key of groups) {
      const g = await loadGroup(ctx, base, key)
      let reason = null
      // A standalone group has no community to wait for: its writer names
      // G, and only the checks on G itself apply.
      const alone = g !== null && g.standalone === true
      if (g === null) reason = 'unheld'
      else if (g.built.orphan) reason = 'orphan'
      else if (!alone && (g.community === null || g.c === null)) reason = 'community-first'
      else if (!autoEnrolStatus(g, ownHex) || liveUncutWriter(g, ownHex, base.ownEntries) !== null) reason = 'status'
      if (reason === null) reason = autoEnrolRoom(g, ownHex)
      if (reason === null && g.private && boxHexOf(ctx) === null) reason = 'locked'
      if (reason === null && !alone && !parentAdmits(g.c, ownHex, planned.has(g.community), base.ownEntries)) reason = 'community-first'
      if (reason === null) enrol.push({ root: key, kind: 'group', community: g.community, ...(repairs.has(key) ? { repair: true } : {}) })
      else skipped.push(skip(key, reason))
    }
    // A writer the diary binds in a private group whose header box is not
    // this device's (a join before the root arrived): the fold never counts
    // it, so a boxed one takes its place through the same join.
    for (const key of reboxes) {
      const g = await loadGroup(ctx, base, key)
      if (g === null) {
        // A join before the root arrived: the root's arrival is what this
        // waits for, so the session keeps the arming for its groups-changed.
        if (await boxlessUnheld(ctx, listed.get(key))) skipped.push(skip(key, 'unheld'))
        continue
      }
      if (!g.private || g.own === null || g.own.key === key || !needsRebox(ctx, base, g)) continue
      let reason = null
      const alone = g.standalone === true
      if (boxHexOf(ctx) === null) reason = 'locked'
      else if (g.built.orphan) reason = 'orphan'
      else if (!alone && (g.community === null || g.c === null)) reason = 'community-first'
      else if (!reboxStatus(g, ownHex) || leftElsewhere(base, g)) reason = 'status'
      // A pending writer that named a community writer (a catalogue named
      // this root as a group of a community) was never a join of this
      // standalone group: replacing it would file one nobody asked for.
      else if (alone && !writerNamesGroup(g, g.own.key)) reason = 'status'
      // The mirror: only a standalone hint names G in a group, so a writer
      // naming G under a community root was a hint the header contradicts,
      // which grants nothing (rpc.md 5.37).
      else if (!alone && writerNamesGroup(g, g.own.key)) reason = 'status'
      if (reason === null) reason = autoEnrolRoom(g, ownHex)
      if (reason === null && !alone && !parentAdmits(g.c, ownHex, planned.has(g.community), base.ownEntries)) reason = 'community-first'
      if (reason === null) enrol.push({ root: key, kind: 'group', community: g.community, rebox: true })
      else skipped.push(skip(key, reason))
    }
    const share = []
    for (const e of entries) {
      if (e.kind === 'community' || ownWriterCut(base.ownEntries, e.group, e.key)) continue
      const g = await loadGroup(ctx, base, e.group)
      if (g === null || !g.private) continue
      const own = distributorOf(g, ownHex)
      const records = own === null ? null : historyPlan(ctx, g, ownHex)
      if (records === null) continue
      // The refusals of the write step (withGroup's requireParent, then
      // shareHistory's checkRotationRoom).
      let reason = null
      // A standalone group has no parent to refuse it.
      const alone = g.standalone === true
      if (!alone && g.built.orphan) reason = 'orphan'
      else if (!alone && (g.built.community === null || g.c === null)) reason = 'community-first'
      else {
        const fits = await rotationFits(ctx, own.key, records)
        if (fits === null) continue
        if (!fits) reason = 'full'
      }
      if (reason === null) share.push({ group: e.group, writer: own.key })
      else skipped.push(skip(e.group, reason))
    }
    return { enrol, share, skipped }
  })
}

// True when the own diary binds a root this device has no diary-bound own
// writer for, the enrol and repair candidates of deviceUpkeepPlan, ignoring
// moderation: it may answer true for a blocked root, never false when the
// plan could enrol or repair. It cannot see the distributor share step, nor
// a rebox (that needs the boxes of a held root), so a false answer means no
// enrol and no repair, not an empty share list; the session's
// 'groups-changed' forces a full plan, which finds the rebox.
// The session decides when the full plan runs. Only the own diary and the
// kv writer list are read: a second Hypercore on a group core the live
// sync holds would corrupt it (see withIdentity).
async function deviceUpkeepNeeded (ctx) {
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const entries = await store.readAll(diary)
    // A disconnected device plans nothing; with the id on, a cut own writer
    // is a candidate (deviceUpkeepPlan).
    if ((await deviceStateIn(ctx, entries, ownHex)).off) return false
    const listed = new Map((await store.readGroupWriters(ctx.storage)).map((e) => [e.group, e]))
    for (const key of diaryGroupKeys(entries)) {
      const entry = listed.get(key)
      if (entry === undefined || !diaryBinds(entries, key, entry.key) || ownWriterCut(entries, key, entry.key)) return true
    }
    return false
  })
}

function upkeepKeys (list, field) {
  const out = new Set()
  for (const x of Array.isArray(list) ? list : []) {
    const k = typeof x === 'string' ? x : (x !== null && typeof x === 'object' ? x[field] : null)
    if (typeof k === 'string') out.add(k.toLowerCase())
  }
  return out
}

function isLocked (err) {
  return !!err && err.message === store.LOCKED
}

async function coreLength (ctx, key) {
  if (typeof key !== 'string') return null
  return withGroupCore(ctx, key, async (core) => core.length)
}

// What a step on `root` can leave behind when it throws half way: the own
// diary's length, this device's kv writer for the root and the length of
// `writer` (default: that kv writer).
async function upkeepFootprint (ctx, root, writer = null) {
  const length = await withIdentity(ctx, async ({ diary }) => diary.length)
  const entry = (await store.readGroupWriters(ctx.storage)).find((e) => e.group === root)
  const own = entry === undefined ? null : entry.key
  const key = writer === null ? own : writer
  return [length, own, key, await coreLength(ctx, key)].join(':')
}

// -> { enrolled: [{ root, kind, state, group }], shared, failed: [{ root,
// message }], changed }. The plan is computed again first: a sync may have
// run since the caller's plan, so only the keys both name are acted on.
// One root's failure goes to `failed` (and to `changed` when it wrote
// something first); a group whose community failed in this call is not
// tried. Only a missing or locked identity, or NEEDS_EXCLUSIVE, throws.
// Nothing is retried here: the caller plans again after the next change.
async function deviceUpkeep (ctx, { enrol = [], share = [] } = {}) {
  needGroupKeys(ctx)
  const wanted = upkeepKeys(enrol, 'root')
  const wantedShare = upkeepKeys(share, 'group')
  const plan = await deviceUpkeepPlan(ctx)
  const enrolled = []
  const shared = []
  const failed = []
  const changed = new Set()
  const attempt = async (root, fn, writer = null) => {
    const before = await upkeepFootprint(ctx, root, writer)
    try {
      await fn()
      return true
    } catch (err) {
      if (isNeedsExclusive(err) || isLocked(err)) throw err
      failed.push({ root, message: err && typeof err.message === 'string' ? err.message : String(err) })
      if (await upkeepFootprint(ctx, root, writer) !== before) changed.add(root)
      return false
    }
  }
  const todo = plan.enrol.filter((x) => wanted.has(x.root))
  const failedCommunities = new Set()
  for (const x of todo.filter((x) => x.kind === 'community')) {
    const ok = await attempt(x.root, async () => {
      const r = await communityJoin(ctx, { community: x.root }, { general: false })
      enrolled.push({ root: x.root, kind: 'community', state: r.state, group: null })
      changed.add(x.root)
    })
    if (!ok) failedCommunities.add(x.root)
  }
  for (const x of todo.filter((x) => x.kind === 'group' && !failedCommunities.has(x.community))) {
    await attempt(x.root, async () => {
      const r = await groupJoin(ctx, { group: x.root, community: x.community })
      enrolled.push({ root: x.root, kind: 'group', state: r.state, group: null })
      changed.add(x.root)
    })
  }
  for (const x of plan.share.filter((x) => wantedShare.has(x.group))) {
    await attempt(x.group, async () => {
      const had = await withGroup(ctx, x.group, true, async ({ ownHex, g }) => {
        const before = historyPlan(ctx, g, ownHex) !== null
        await shareHistory(ctx, g, ownHex)
        return before
      })
      if (had) {
        shared.push(x.group)
        changed.add(x.group)
      }
    }, x.writer)
  }
  return { enrolled, shared, failed, changed: [...changed] }
}

// ---- connected devices (docs/rpc.md 5.152 to 5.155, @varanda/core
// lib/devices.js) ----

const DEVICE_PARTIAL = devices.PARTIAL

// This device's current writers (kv groupWriters) as { group, writer }.
async function deviceOwnPairs (ctx) {
  return (await store.readGroupWriters(ctx.storage)).map((e) => ({ group: e.group, writer: e.key }))
}

// The group roots this device writes (kv groupWriters entries whose key is
// the group; a community root left out, as the fold ignores a mark on one).
// The device records map them, so a disconnect of this device marks them
// (rpc.md 5.154).
function deviceGroupRoots (listed) {
  return listed.filter((e) => e.key === e.group && e.kind !== 'community').map((e) => ({ group: e.group, writer: e.key }))
}

// fn({ diary, ownHex, entries, key, self, own, roots, view }) under the
// device key of the unlocked identity (wiped afterwards): `self` this
// device's id or null, `roots` deviceGroupRoots, `view` devices.deviceView.
// Locked -> the locked error.
async function withDevices (ctx, fn) {
  const keyPair = keyPairOf(ctx)
  if (keyPair === null) throw new UsageError(store.LOCKED)
  return withIdentity(ctx, async ({ diary, ownHex }) => {
    const key = devices.deviceKey(keyPair.secretKey, diary.key)
    try {
      const entries = await store.readAll(diary)
      const self = await store.readDeviceId(ctx.storage, ownHex)
      const listed = await store.readGroupWriters(ctx.storage)
      const own = listed.map((e) => ({ group: e.group, writer: e.key }))
      return await fn({ diary, ownHex, entries, key, self, own, roots: deviceGroupRoots(listed), view: devices.deviceView(entries, key, self, own) })
    } finally {
      devices.wipeKey(key)
    }
  })
}

// From the own diary entries -> { self, off }: this device's id (null
// before its first hello) and whether it is disconnected (devices.selfOff).
// { self: null, off: false } while locked: nothing is written then anyway.
// A failed read throws (refuseOffDevice); deviceStateIn reads it as on.
async function deviceStateRead (ctx, entries, ownHex) {
  const keyPair = keyPairOf(ctx)
  if (keyPair === null) return { self: null, off: false }
  let key = null
  try {
    key = devices.deviceKey(keyPair.secretKey, b4a.from(ownHex, 'hex'))
    const self = await store.readDeviceId(ctx.storage, ownHex)
    return { self, off: devices.deviceView(entries, key, self, await deviceOwnPairs(ctx)).off }
  } finally {
    devices.wipeKey(key)
  }
}

async function deviceStateIn (ctx, entries, ownHex) {
  try {
    return await deviceStateRead(ctx, entries, ownHex)
  } catch {
    return { self: null, off: false }
  }
}

// -> { off } for this device, or null while locked (devices.changed). Only
// the own diary and kv are read, so the run's cores may be borrowed.
async function deviceOff (ctx) {
  if (keyPairOf(ctx) === null) return null
  return withIdentity(ctx, async ({ diary, ownHex }) => ({ off: (await deviceStateIn(ctx, await store.readAll(diary), ownHex)).off }))
}

// -> { self, off, targets } for the automatic history copy
// (devices.copyView over COPY_WINDOW_MS), or null while locked. Only the own
// diary and kv are read, so the run's cores may be borrowed.
async function deviceCopyView (ctx) {
  if (keyPairOf(ctx) === null) return null
  return withDevices(ctx, async ({ self, own, view }) => devices.copyView({ fold: view.fold, self, own, cuts: view.cuts, now: Date.now(), windowMs: COPY_WINDOW_MS }))
}

// A disconnected device binds no new writer by hand either (group.join,
// community.join, group.create, community.create): only device.reconnect,
// after the passkey, brings it back (rpc.md 5.154). Checked before anything
// is written; `entries` the own diary entries. Fails closed: a failed read
// of the device state refuses with its own error.
async function refuseOffDevice (ctx, entries, ownHex) {
  if ((await deviceStateRead(ctx, entries, ownHex)).off) throw new UsageError(devices.OFF_REFUSED)
}

function canonicalName (name) {
  const canonical = devices.canonicalDeviceName(name)
  if (canonical === null) throw new UsageError('nome do aparelho inválido')
  return canonical
}

async function appendDevices (ctx, diary, records, key) {
  for (const inner of records) await appendOwn(ctx, diary, devices.sealedRecord(inner, key))
}

// -> { id, registered, off }: rpc.md 5.152. A disconnected device registers
// nothing and creates no id (id null when it has none). `write: false` (a
// read, on the run's cores) answers only when nothing is to be written,
// else null.
async function deviceHello (ctx, { name }, { write = true } = {}) {
  const canonical = canonicalName(name)
  return withDevices(ctx, async ({ diary, ownHex, key, self, own, roots, view }) => {
    if (view.off) return { id: self, registered: false, off: true }
    if (!write) {
      if (self === null) return null
      const plan = devices.helloPlan({ fold: view.fold, self, id: self, name: canonical, own, cuts: view.cuts, roots })
      return plan.records.length > 0 ? null : { id: self, registered: false, off: false }
    }
    let id = self
    if (id === null) {
      id = devices.newDeviceId()
      await store.writeDeviceId(ctx.storage, ownHex, id)
    }
    const plan = devices.helloPlan({ fold: view.fold, self: id, id, name: canonical, own, cuts: view.cuts, roots })
    await appendDevices(ctx, diary, plan.records, key)
    return { id, registered: plan.records.length > 0, off: false }
  })
}

// -> rpc.md 5.153.
async function deviceList (ctx) {
  return withDevices(ctx, async ({ self, own, view }) => devices.listView({ fold: view.fold, self, linked: view.linked, cuts: view.cuts, own }))
}

// -> { id, registered: true, off: false }: rpc.md 5.155, only on a
// disconnected device: a new id, registered as by a first hello. `write:
// false` only runs the refusals.
async function deviceReconnect (ctx, { name }, { write = true } = {}) {
  const canonical = canonicalName(name)
  return withDevices(ctx, async ({ diary, ownHex, key, self, own, roots, view }) => {
    const id = devices.newDeviceId()
    const plan = devices.reconnectPlan({ fold: view.fold, self, id, name: canonical, own, cuts: view.cuts, roots })
    if (plan.error) throw new UsageError(plan.error)
    if (!write) return null
    await store.writeDeviceId(ctx.storage, ownHex, id)
    await appendDevices(ctx, diary, plan.records, key)
    return { id, registered: true, off: false }
  })
}

// After an own on:true group-join of `writer` in `group`: the device record
// mapping the pair to this device's id (devices.joinRecord). A root only
// with `root` (group.create: a group root, so a disconnect of this device
// marks it, rpc.md 5.154). Never throws and never fails the join: the next
// device.hello maps what is missing.
async function noteDeviceWriter (ctx, diary, group, writer, { root = false } = {}) {
  let key = null
  try {
    const keyPair = keyPairOf(ctx)
    if (keyPair === null || (group === writer && !root)) return
    const self = await store.readDeviceId(ctx.storage, hex(diary.key))
    if (self === null) return
    key = devices.deviceKey(keyPair.secretKey, diary.key)
    const inner = devices.joinRecord({ fold: devices.foldDevices(await store.readAll(diary), key), self, group, writer, root })
    if (inner !== null) await appendOwn(ctx, diary, devices.sealedRecord(inner, key))
  } catch {
  } finally {
    devices.wipeKey(key)
  }
}

// The contiguous length held here of writer core `key` (0 when not held).
async function heldContiguous (ctx, key) {
  const length = await withGroupCore(ctx, key, async (core) => core.contiguousLength)
  return Number.isSafeInteger(length) && length > 0 ? length : 0
}

// -> { cut, empty, groups }: rpc.md 5.154. The caller updated the writer
// cores first (bounded). Each linked pair is marked at the contiguous
// length held here unless it already carries a mark (never lowered); then, for `id`,
// the off record. For `id` the pairs include the group roots its records map
// (devices.disconnectPlan): a root not held here is skipped, since a mark at
// 0 would take the authority of the root's whole history (admits, bans,
// grants) and not only what the lost device writes next. `groups` lists the
// roots marked, for the caller's events.
// Then, best effort, a rotation in each private group this device may
// distribute in. A failure after a first write throws DEVICE_PARTIAL (the
// marks written stand; the call can be made again). `write: false` only
// runs the refusals -> { pairs } (how many pairs the plan names).
async function deviceDisconnect (ctx, { id = null, previous = false }, { write = true } = {}) {
  const written = []
  const result = await withDevices(ctx, async ({ diary, entries, key, self, own, view }) => {
    const plan = devices.disconnectPlan({ fold: view.fold, self, id: typeof id === 'string' ? id.toLowerCase() : null, previous: previous === true, linked: view.linked, own, cuts: view.cuts, linkedRoots: devices.linkedRoots(entries) })
    if (plan.error) throw new UsageError(plan.error)
    if (!write) return { pairs: plan.pairs.length }
    let cut = 0
    let empty = 0
    try {
      for (const pair of plan.pairs) {
        if (devices.alreadyCut(view.cuts, pair)) continue
        const length = await heldContiguous(ctx, pair.writer)
        if (length === 0 && pair.writer === pair.group) continue
        await appendOwn(ctx, diary, groupCutRecord({ group: pair.group, writer: pair.writer, cut: length }))
        written.push(pair.group)
        cut++
        if (length === 0) empty++
      }
      if (plan.off !== null) {
        await appendOwn(ctx, diary, devices.sealedRecord({ v: 1, id: plan.off, name: null, on: false, writers: [] }, key))
        written.push(null)
      }
    } catch (err) {
      if (written.length === 0) throw err
      const e = new UsageError(DEVICE_PARTIAL)
      e.cause = err
      throw e
    }
    return { cut, empty }
  })
  if (!write) return result
  const groups = [...new Set(written.filter((g) => g !== null))]
  await rekeyAfterCut(ctx, groups)
  return { ...result, groups }
}

// Best effort after the marks: a rotation in each private group of `roots`
// this device may distribute in (afterKeyChange, as after a ban); the
// others stay rekey-pending until a distributor rotates.
async function rekeyAfterCut (ctx, roots) {
  if (roots.length === 0 || groupKeyPairOf(ctx) === null) return
  try {
    await withCommunityBase(ctx, true, async ({ ownHex, base }) => {
      for (const group of roots) {
        try {
          const g = await loadGroup(ctx, base, group)
          if (g !== null && g.private) await afterKeyChange(ctx, base, group, ownHex, { rotate: true })
        } catch {}
      }
    })
  } catch {}
}

// ---- direct messages (docs/protocol.md section 11) ----

// The newest valid dm-key of a diary's entries ({ seq, record }): highest
// gen, ties by highest seq; a weak box key is invalid (records.js). ->
// { box, gen, seq } | null.
function newestDmKey (entries) {
  let best = null
  for (const e of Array.isArray(entries) ? entries : []) {
    if (e === null || typeof e !== 'object' || e.record === null || typeof e.record !== 'object') continue
    if (e.record.type !== 'dm-key' || validateRecord(e.record, e.seq) !== null) continue
    if (best === null || e.record.gen > best.gen || (e.record.gen === best.gen && e.seq > best.seq)) {
      best = { box: e.record.box, gen: e.record.gen, seq: e.seq }
    }
  }
  return best
}

// Readers that hold no complete replica find a dm-key by a bounded
// newest-first scan (the session's dmLookupOf, 8 windows of 36 seqs), so the
// owner keeps its newest dm-key within the newest DM_KEY_REFRESH_BLOCKS
// blocks of its diary: an older one is appended again, same box and gen (a
// refresh, not a rotation).
const DM_KEY_REFRESH_BLOCKS = 256

function dmKeyCurrent (current, length, { box, gen }) {
  return current !== null && current.box === box && current.gen === gen && current.seq >= length - DM_KEY_REFRESH_BLOCKS
}

// Whether dmKeyEnsure would append (no write gate, nothing written).
async function dmKeyStale (ctx, { box, gen }) {
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) return false
    return !dmKeyCurrent(newestDmKey(await store.readAll(diary)), diary.length, { box, gen })
  })
}

// Appends a dm-key for { box, gen } unless the diary's newest valid one is
// exactly that and recent (the caller ran the write gate). -> { box, gen,
// seq | null }.
async function dmKeyEnsure (ctx, { box, gen }) {
  if (!isHex64(box) || !Number.isSafeInteger(gen) || gen < 1) throw new TypeError('chave de caixa inválida')
  return withIdentity(ctx, async ({ diary }) => {
    if (diary.length === 0) throw new Error(GENESIS_REQUIRED)
    const current = newestDmKey(await store.readAll(diary))
    if (dmKeyCurrent(current, diary.length, { box, gen })) return { box, gen, seq: null }
    const seq = await appendOwn(ctx, diary, { type: 'dm-key', box, gen, at: nowIso() })
    return { box, gen, seq }
  })
}

// The newest dm-key of `member` from local data: the own diary or a stored
// replica. -> { box, gen } (box null only for the own diary without one), or
// null when no stored replica holds a dm-key in what it has read (a replica
// may still be backfilling: the session then peeks, never answers "none"
// from a partial replica).
// A public read: it needs no identity or key pair, and it never deletes
// anything (an empty replica is left to the sync's own sweep).
async function dmLookup (ctx, member) {
  const key = String(member).toLowerCase()
  const cores = borrowedCores(ctx)
  let own = null
  if (cores !== null && hex(cores.diary.key) === key) {
    own = await readBorrowed(cores.diary, (d) => store.readAll(d))
  } else if (cores === null) {
    const status = await store.diaryStatus(ctx.storage)
    if (status.exists && status.publicKey === key) {
      const diary = await store.openDiary(ctx.storage)
      try { own = await store.readAll(diary) } finally { await diary.close() }
    }
  }
  if (own !== null) {
    const best = newestDmKey(own)
    return best === null ? { box: null, gen: null } : { box: best.box, gen: best.gen }
  }
  let entries
  const borrowed = cores === null ? null : await lentCore(cores, () => cores.replica(key))
  if (borrowed !== null) {
    entries = await readBorrowed(borrowed, async (core) => (await store.readVisible(core)).entries)
  } else {
    if (!(await store.replicaExists(ctx.storage, key))) return null
    if (cores !== null) throw needsExclusive()
    const replica = await store.openReplica(ctx.storage, key)
    try { entries = (await store.readVisible(replica)).entries } finally { await replica.close() }
  }
  const best = newestDmKey(entries)
  return best === null ? null : { box: best.box, gen: best.gen }
}

module.exports = {
  newestDmKey,
  dmKeyEnsure,
  dmKeyStale,
  DM_KEY_REFRESH_BLOCKS,
  dmLookup,
  GENESIS_REQUIRED,
  GROUP_NOT_FOUND,
  GROUP_FORBIDDEN,
  GROUP_UNCHANGED,
  COMMUNITY_NOT_FOUND,
  deepEqual,
  trustRoot,
  withIdentity,
  moderation,
  moderationStatus,
  memberBlocks,
  memberMutes,
  readerModeration,
  adminCuts,
  idCreate,
  idShow,
  identityState,
  certAdd,
  profileSet,
  postCreate,
  postReply,
  postQuote,
  postDelete,
  postShared,
  postUncovered,
  postShare,
  postEdit,
  postUnshare,
  postCover,
  shareRoom,
  listingCreate,
  listingEdit,
  listingStatus,
  listingDelete,
  listingRate,
  listingMine,
  listingLive,
  offerReceived,
  signConsent,
  ratingsOf,
  profileDelete,
  likeSet,
  repostSet,
  engagementRead,
  testimonialWrite,
  testimonialShownKeys,
  testimonialPendingRows,
  testimonialShow,
  testimonialDelete,
  scrapDraft,
  scrapWrite,
  scrapHide,
  scrapWall,
  scrapDelete,
  profileAbout,
  moodSet,
  fanSet,
  choiceSet,
  choiceMine,
  topSet,
  ownTopKeys,
  visitsState,
  visitsSet,
  groupsShow,
  searchShow,
  searchState,
  gardenOwn,
  gardenSet,
  gardenLeave,
  gardenPlay,
  gardenHelpCheck,
  gardenHelp,
  gardenTargetSeqs,
  gardenTargetVerdict,
  gardenStallOwn,
  gardenDecor,
  gardenGiveCheck,
  gardenGive,
  gardenOpenVerdict,
  gardenTake,
  gardenDrop,
  GARDEN_OFF_PLAY,
  GARDEN_SAVES_FULL,
  GARDEN_BAD_PLAY,
  GARDEN_HELP_SELF,
  GARDEN_OFF_HELP,
  GARDEN_NOT_FOLLOWING,
  GARDEN_SAME_DAY,
  GARDEN_HELPS_FULL,
  GARDEN_STALL_CLOSED,
  GARDEN_GIFT_SELF,
  GARDEN_GIFT_NOT_FOLLOWING,
  GARDEN_GIFT_SAME_DAY,
  GARDEN_GIFTS_FULL,
  GARDEN_NOT_RIPE,
  GARDEN_GIFT_GONE,
  GARDEN_TAKES_FULL,
  GARDEN_NOT_GIFT,
  profileExtraDelete,
  momentCreate,
  momentDelete,
  momentsRead,
  momentMedia,
  momentLookup,
  usernameAdd,
  ownEntries,
  ownNoticeContext,
  followAdd,
  followRemove,
  followList,
  followChange,
  queueFollowChange,
  followOpPayload,
  signFollowOp,
  verifyFollowOp,
  drainFollows,
  legacyFollows,
  confirmLegacyFollows,
  foldFollows,
  mediaPrepare,
  mediaCommit,
  mediaCommitAudio,
  mediaCommitVideo,
  mediaCommitSealed,
  declareMediaCore,
  verifyMedia,
  logRead,
  logReadRaw,
  exportBlocks,
  feedRead,
  profileRead,
  skipReason,
  groupCreate,
  groupJoin,
  groupLeave,
  groupPost,
  groupHide,
  groupReact,
  groupReactors,
  groupChoose,
  groupTopics,
  groupVoters,
  groupEvents,
  groupBan,
  groupAdmit,
  groupAdmin,
  groupMeta,
  groupImage,
  groupAbout,
  groupInvitePolicy,
  groupRekey,
  periodicRekeyPlan,
  periodicRekey,
  canSealTo,
  groupRead,
  pageGroupRead,
  pageGroupNoKey,
  pageGroupRoots,
  pageGroupSeal,
  groupList,
  groupStandalone,
  groupInfo,
  groupMembers,
  groupRequests,
  communityCreate,
  communityInfo,
  groupSeen,
  communityList,
  communitySetAdmin,
  communityJoin,
  communityLeave,
  communityMembers,
  communityRequests,
  communityAdmit,
  communityBan,
  communityMeta,
  communityImage,
  communityAbout,
  communityInvitePolicy,
  communityRemoveGroup,
  communityGroups,
  groupCommunityOf,
  deviceUpkeepPlan,
  deviceUpkeepNeeded,
  deviceUpkeep,
  deviceHello,
  deviceList,
  deviceDisconnect,
  deviceReconnect,
  deviceOff,
  deviceCopyView,
  DEVICE_PARTIAL,
  AUTO_ENROL_RESERVE,
  isNeedsExclusive,
  needsExclusive,
  lentCore,
  entriesStamp,
  replicaStamp
}

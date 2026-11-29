'use strict'

// @varanda/rpc: the JSON contract between the UI and a Varanda node
// (normative spec: docs/rpc.md). Zero dependencies, no Node built-ins.

const limits = require('./lib/limits')
const errors = require('./lib/errors')
const methods = require('./lib/methods')
const envelope = require('./lib/envelope')
const framing = require('./lib/framing')
const text = require('./lib/text')
const mentions = require('./lib/mentions')
const mediaBounds = require('./lib/media-bounds')
const audioBounds = require('./lib/audio-bounds')
const videoBounds = require('./lib/video-bounds')
const dmBudget = require('./lib/dm-budget')
const linkCard = require('./lib/link-card')
const music = require('./lib/music')
const ogParse = require('./lib/og-parse')
const musicCover = require('./lib/music-cover')
const musicGenres = require('./lib/music-genres')
const feira = require('./lib/feira')
const garden = require('./lib/garden')
const inviteCard = require('./lib/invite-card')
const reaction = require('./lib/reaction')
const profileExtra = require('./lib/profile-extra')
const poll = require('./lib/poll')
const event = require('./lib/event')
const wordCheck = require('./lib/word-check')
const exportDoc = require('./lib/export')
const { tokensEqual } = require('./lib/token')
const { createServerDispatcher } = require('./lib/server')
const { createClient } = require('./lib/client')

module.exports = {
  ...limits,
  EXPORT_FORMAT: exportDoc.EXPORT_FORMAT,
  EXPORT_VERSION: exportDoc.EXPORT_VERSION,
  EXPORT_APPEARANCES: exportDoc.EXPORT_APPEARANCES,
  exportFileName: exportDoc.exportFileName,
  followsDigest: exportDoc.followsDigest,
  exportPreferences: exportDoc.exportPreferences,
  buildExport: exportDoc.buildExport,
  checkExport: exportDoc.checkExport,
  ...errors,
  METHODS: methods.METHODS,
  MUTATING: methods.MUTATING,
  isMethod: methods.isMethod,
  isMutating: methods.isMutating,
  validateParams: methods.validateParams,
  isKey: methods.isKey,
  isRef: methods.isRef,
  EVENTS: envelope.EVENTS,
  STOP_REASONS: envelope.STOP_REASONS,
  validateRequest: envelope.validateRequest,
  validateResponse: envelope.validateResponse,
  validateEvent: envelope.validateEvent,
  encodeFrame: framing.encodeFrame,
  encodeFrameText: framing.encodeFrameText,
  createFrameDecoder: framing.createFrameDecoder,
  parseMessage: framing.parseMessage,
  displayText: text.displayText,
  findMentions: mentions.findMentions,
  mentionTokens: mentions.mentionTokens,
  mentionSegments: mentions.mentionSegments,
  activeMention: mentions.activeMention,
  MENTION_MAX: mentions.MENTION_MAX,
  mediaBounds: mediaBounds.mediaBounds,
  mediaSize: mediaBounds.mediaSize,
  MAX_MEDIA_PIXELS: mediaBounds.MAX_MEDIA_PIXELS,
  MAX_MEDIA_FRAMES: mediaBounds.MAX_MEDIA_FRAMES,
  MAX_MEDIA_TOTAL_PIXELS: mediaBounds.MAX_MEDIA_TOTAL_PIXELS,
  audioBounds: audioBounds.audioBounds,
  stripAudioMetadata: audioBounds.stripAudioMetadata,
  MAX_AUDIO_MS: audioBounds.MAX_AUDIO_MS,
  AUDIO_MS_TOLERANCE: audioBounds.AUDIO_MS_TOLERANCE,
  videoBounds: videoBounds.videoBounds,
  stripVideoMetadata: videoBounds.stripVideoMetadata,
  VIDEO_MS_TOLERANCE: videoBounds.VIDEO_MS_TOLERANCE,
  MAX_VIDEO_SAMPLES: videoBounds.MAX_VIDEO_SAMPLES,
  VIDEO_BRANDS: videoBounds.VIDEO_BRANDS,
  utf8ByteLength: text.utf8ByteLength,
  utf8Encode: text.utf8Encode,
  utf8Decode: text.utf8Decode,
  clipText: text.clipText,
  DM_INNER_KEYS: dmBudget.DM_INNER_KEYS,
  DM_INNER_KEYS_V2: dmBudget.DM_INNER_KEYS_V2,
  DM_INNER_KEYS_V4: dmBudget.DM_INNER_KEYS_V4,
  DM_INNER_KEYS_V5: dmBudget.DM_INNER_KEYS_V5,
  DM_INNER_KEYS_V6: dmBudget.DM_INNER_KEYS_V6,
  DM_INNER_KEYS_V7: dmBudget.DM_INNER_KEYS_V7,
  DM_INNER_KEYS_V8: dmBudget.DM_INNER_KEYS_V8,
  DM_INNER_KEYS_V9: dmBudget.DM_INNER_KEYS_V9,
  DM_INNER_KEYS_V10: dmBudget.DM_INNER_KEYS_V10,
  DM_INNER_KEYS_V11: dmBudget.DM_INNER_KEYS_V11,
  DM_INNER_KEYS_V12: dmBudget.DM_INNER_KEYS_V12,
  DM_INNER_DIGEST_VERSIONS: dmBudget.DM_INNER_DIGEST_VERSIONS,
  DM_BLOB_KEYS: dmBudget.DM_BLOB_KEYS,
  DM_TARGET_KEYS: dmBudget.DM_TARGET_KEYS,
  DM_MEDIA_KEYS: dmBudget.DM_MEDIA_KEYS,
  DM_CARD_KEYS: dmBudget.DM_CARD_KEYS,
  dmInnerVersion: dmBudget.innerVersion,
  canonicalDmInnerJson: dmBudget.canonicalInnerJson,
  dmTextBytes: dmBudget.dmTextBytes,
  dmTextBudget: dmBudget.dmTextBudget,
  MEMBER_CERT_STANDIN: dmBudget.MEMBER_CERT_STANDIN,
  MAX_CARD_URL: linkCard.MAX_CARD_URL,
  MAX_CARD_TITLE: linkCard.MAX_CARD_TITLE,
  MAX_CARD_DESC: linkCard.MAX_CARD_DESC,
  MAX_CARD_IMAGE_BYTES: linkCard.MAX_CARD_IMAGE_BYTES,
  isCardForbiddenChar: linkCard.isCardForbiddenChar,
  cardTextLength: linkCard.cardTextLength,
  cardText: linkCard.cardText,
  cardUrlHost: linkCard.cardUrlHost,
  MOMENT_MUSIC_KEYS: music.MOMENT_MUSIC_KEYS,
  MOMENT_SNIPPET_S: music.MOMENT_SNIPPET_S,
  isMomentMusic: music.isMomentMusic,
  MAX_OG_HTML: ogParse.MAX_OG_HTML,
  parseOg: ogParse.parseOg,
  ogText: ogParse.ogText,
  ogImageUrl: ogParse.ogImageUrl,
  YOUTUBE_COVER_HOST: musicCover.YOUTUBE_COVER_HOST,
  youtubeCoverUrl: musicCover.youtubeCoverUrl,
  MUSIC_GENRES: musicGenres.MUSIC_GENRES,
  isMusicGenre: musicGenres.isMusicGenre,
  feira,
  garden,
  profileExtra,
  THEME_IDS: profileExtra.THEME_IDS,
  isBirthday: profileExtra.isBirthday,
  poll,
  isPoll: poll.isPoll,
  isPollOption: poll.isPollOption,
  isPick: poll.isPick,
  event,
  isEvent: event.isEvent,
  isEventInstant: event.isEventInstant,
  ...inviteCard,
  isReaction: reaction.isReaction,
  REACTION_MAX_POINTS: reaction.REACTION_MAX_POINTS,
  REACTION_MAX_BYTES: reaction.REACTION_MAX_BYTES,
  BLOCKED_TERMS: wordCheck.BLOCKED_TERMS,
  indexTerms: wordCheck.indexTerms,
  termInTokens: wordCheck.termInTokens,
  tokensEqual,
  createServerDispatcher,
  createClient
}

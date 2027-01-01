// The poll of a post, inside a PostRow. The options are peer text and go
// through displayText. The totals are the seeder's claim (fetchPoll) and say
// so; the own pick is read from the own diary (choice.mine), the only verified
// number here. A vote is a public record in the voter's diary, so the notice
// shows before the first vote. 'Quem votou' lists the voters of one option:
// the seeder only points, and each voter is shown only when their own diary
// returned a signed choice for this poll and option (a seeder can omit a
// voter, never add one). Voting needs the hosted node (decided by capability,
// not by platform); without it the card is read-only. A vote is never resent
// by itself. Acting as a Page, the vote is the page's: its pick comes from the
// page's own status read and it votes with the page action 'choice'; after an
// unknown outcome the same option tapped again resends the signed vote.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { displayText } from '@varanda/rpc'
import { cardBlockText } from '../accountGate'
import { useNode } from '../node'
import { useNames } from '../names'
import { fetchPoll, fetchPollVoters } from '../indexClient'
import { choiceRef, nextPick, pollCard } from '../polls'
import { whoOf } from '../who'
import { confirmedVoters, voterSeqs } from './pollVoters'
import { learnPeeked, peekAll, readPagePick, setPagePick, useActing } from '../screens/Conversa'
import { PAGE_PICK_UNREAD, PAGE_VOTE_NOTICE, PAGE_VOTE_UNCERTAIN, choiceNotice, choicePage, ownMark, pickRef, refusalText, tapAfterUncertain } from '../pageChoice'
import { tap } from './haptics'
import { layout, type } from './theme'
import { useStyles } from './ThemeProvider'

const HEX64 = /^[0-9a-f]{64}$/
const MINE_FAILED = 'Não deu para ler o seu voto.'
const VOTE_FAILED = 'Não deu para registrar o voto. Tente de novo.'
const VOTERS_FAILED = 'Não deu para ver quem votou agora.'
const NO_VOTERS = 'Ninguém conferido nesta opção.'
const NOT_HOSTED = 'Para votar, use a versão web do Varanda.'
const INVALID = 'Não dá para votar nesta publicação.'

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

// author: the post's diary key; seq: its seq; poll: the bare options array.
export function PollCard ({ author, seq, poll }) {
  const styles = useStyles(makeStyles)
  const node = useNode()
  const names = useNames()
  const key = typeof author === 'string' ? author.toLowerCase() : ''
  const valid = HEX64.test(key) && Number.isSafeInteger(seq) && seq > 0
  const hosted = node.hosted === true && valid
  const blocked = cardBlockText({ hosted: node.hosted, valid, notHosted: NOT_HOSTED, invalid: INVALID })
  const page = choicePage(useActing())
  const ref = pickRef(key, seq)
  const { request } = node
  const online = node.online !== false
  const count = Array.isArray(poll) ? poll.length : 0
  const [own, setOwn] = useState(undefined)
  const [totals, setTotals] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [unread, setUnread] = useState(false)
  const [mineFailed, setMineFailed] = useState(false)
  const [mineTry, setMineTry] = useState(0)
  const [open, setOpen] = useState(null)
  const [voters, setVoters] = useState({ pick: null, phase: 'idle', rows: [] })
  const gen = useRef(0)
  const retryRef = useRef(null)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const nodeRef = useRef(node)
  nodeRef.current = node
  const pageRef = useRef(page)
  pageRef.current = page

  // Another identity's pick is never shown: unread until this one's is.
  useEffect(() => { setOwn(undefined); setError(''); setUnread(false); retryRef.current = null }, [page])

  const readTotals = useCallback(async () => {
    if (!hosted || !online) return
    const res = await fetchPoll(key, seq, count)
    if (alive.current && res.ok) setTotals(res.value)
  }, [hosted, online, key, seq, count])

  useEffect(() => {
    if (!hosted || !online) return undefined
    let live = true
    if (page !== null) {
      readPagePick(nodeRef.current, page, ref, count).then((pick) => {
        if (live && alive.current) { setUnread(false); setOwn(pick) }
      }, () => { if (live && alive.current) setUnread(true) })
    } else {
      request('choice.mine', { to: choiceRef(key, seq) }).then((r) => {
        if (live && alive.current && isObject(r)) { setMineFailed(false); setOwn(Number.isSafeInteger(r.pick) ? r.pick : null) }
      }, () => { if (live && alive.current) setMineFailed(true) })
    }
    readTotals()
    return () => { live = false }
  }, [hosted, online, request, key, seq, count, readTotals, page, ref, mineTry])

  const card = pollCard({ poll, totals, own })
  const vote = async (index) => {
    if (busy || card === null) return
    const plan = nextPick(card, index)
    if (!plan.write) return
    setBusy(true)
    setError('')
    tap('light')
    const pending = retryRef.current
    retryRef.current = null
    try {
      if (page !== null) {
        const again = tapAfterUncertain(pending, { page, ref, pick: plan.pick }) === 'resend'
        await (again ? pending.retry() : setPagePick(nodeRef.current, page, ref, plan.pick))
      } else {
        await request('choice.set', { to: choiceRef(key, seq), pick: plan.pick })
      }
      // The identity changed while it was in flight: the answer is not this one's.
      if (!alive.current || pageRef.current !== page) return
      setOwn(plan.pick)
      readTotals()
    } catch (err) {
      if (!alive.current || pageRef.current !== page) return
      if (page !== null && err && err.uncertain === true) {
        if (typeof err.retry === 'function') retryRef.current = { page, ref, pick: plan.pick, retry: err.retry }
        setError(PAGE_VOTE_UNCERTAIN)
      } else {
        setError(page !== null ? refusalText(err, VOTE_FAILED) : VOTE_FAILED)
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const showVoters = async (index) => {
    if (open === index) { gen.current++; setOpen(null); return }
    const mine = ++gen.current
    setOpen(index)
    setVoters({ pick: index, phase: 'loading', rows: [] })
    const fail = () => { if (mine === gen.current) setVoters({ pick: index, phase: 'error', rows: [] }) }
    try {
      const res = await fetchPollVoters(key, seq, index)
      if (mine !== gen.current) return
      if (!res.ok) return fail()
      const peeked = new Map()
      for (const it of res.value.items) await peekAll(request, [{ author: it.key, seqs: voterSeqs(it.seq) }], peeked, () => mine === gen.current)
      if (mine !== gen.current) return
      learnPeeked(names.learnMany, peeked)
      setVoters({ pick: index, phase: 'ready', rows: confirmedVoters(res.value.items, peeked, key, seq, index) })
    } catch {
      fail()
    }
  }

  if (card === null) return null
  const canVote = hosted && online && card.ownKnown && !busy
  const spoken = (row) => displayText(row.label) + (row.countLabel ? ', ' + row.countLabel : '') + (row.own ? ownMark(page, ', seu voto') : '')
  return (
    <View style={styles.card}>
      {card.options.map((row) => (
        <View key={row.index} style={styles.optionBox}>
          <Pressable
            accessibilityRole='button'
            accessibilityLabel={spoken(row)}
            accessibilityState={{ selected: row.own, disabled: !canVote }}
            disabled={!canVote}
            onPress={() => vote(row.index)}
            style={({ pressed }) => [styles.option, row.own && styles.optionOn, pressed && styles.pressed]}
          >
            <View style={[styles.fill, { width: row.percent + '%' }]} />
            <Text style={[styles.label, row.own && styles.labelOn]} numberOfLines={3}>{displayText(row.label)}</Text>
            {row.countLabel ? <Text style={styles.count}>{row.countLabel}</Text> : null}
          </Pressable>
          {row.count !== null && row.count > 0
            ? (
              <Pressable
                accessibilityRole='button'
                accessibilityLabel={'quem votou em ' + displayText(row.label)}
                accessibilityState={{ expanded: open === row.index }}
                onPress={() => showVoters(row.index)}
                style={({ pressed }) => [styles.who, pressed && styles.pressed]}
              >
                <Text style={styles.whoText}>quem votou</Text>
              </Pressable>
              )
            : null}
          {open === row.index ? <Voters state={voters} names={names} /> : null}
        </View>
      ))}
      {card.notice !== null && hosted ? <Text style={styles.note}>{choiceNotice(page, card.notice, PAGE_VOTE_NOTICE)}</Text> : null}
      {page !== null && unread && hosted && online ? <Text style={styles.note} accessibilityLiveRegion='polite'>{PAGE_PICK_UNREAD}</Text> : null}
      {blocked !== null ? <Text style={styles.note}>{blocked}</Text> : null}
      {hosted && online
        ? <Text style={styles.note}>{(card.totalLabel ? card.totalLabel + '. ' : '') + card.totalsNote + (card.claimed && card.incomplete ? ' ' + 'A contagem pode estar incompleta.' : '')}</Text>
        : null}
      {error ? <Text style={styles.error} accessibilityLiveRegion='polite'>{error}</Text> : null}
      {mineFailed && page === null
        ? (
          <Pressable accessibilityRole='button' accessibilityLabel='Tentar ler o voto de novo' onPress={() => { setMineFailed(false); setMineTry((n) => n + 1) }}>
            <Text style={styles.error} accessibilityLiveRegion='polite'>{MINE_FAILED + ' Toque para tentar de novo.'}</Text>
          </Pressable>
          )
        : null}
    </View>
  )
}

function Voters ({ state, names }) {
  const styles = useStyles(makeStyles)
  if (state.phase === 'loading') return <Text style={styles.note}>Conferindo…</Text>
  if (state.phase === 'error') return <Text style={styles.note}>{VOTERS_FAILED}</Text>
  if (state.rows.length === 0) return <Text style={styles.note}>{NO_VOTERS}</Text>
  return (
    <View style={styles.voters}>
      {state.rows.map((row) => {
        const known = names.profileOf(row.key)
        const who = whoOf(known && (known.name || known.username) ? known : { name: row.name, username: row.username })
        return <Text key={row.key} style={styles.voter} numberOfLines={1}>{displayText(who.title)}</Text>
      })}
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  card: { marginTop: 8, gap: 8 },
  optionBox: { gap: 2 },
  option: { minHeight: layout.hit, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, borderRadius: 12, overflow: 'hidden', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12, paddingVertical: 8, gap: 8 },
  optionOn: { borderColor: colors.accent },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: colors.accentSoft },
  label: { ...type.postText, color: colors.ink, flex: 1 },
  labelOn: { fontWeight: '700' },
  count: { ...type.meta, color: colors.soft },
  who: { minHeight: layout.hit, justifyContent: 'center', alignSelf: 'flex-start' },
  whoText: { ...type.meta, color: colors.accent },
  voters: { gap: 2, paddingLeft: 12 },
  voter: { ...type.meta, color: colors.ink },
  note: { ...type.meta, color: colors.soft },
  error: { ...type.meta, color: colors.danger },
  pressed: { opacity: 0.6 }
})

// Comunidade: one community (community.info, docs/rpc.md 5.59) as a list of
// its groups, Geral first, each with its newest message, the time and the
// unread count, opening the group on a tap. Someone who is not a member gets
// an invite card with one Entrar or Pedir entrada button (also from the
// seeder index; a link is never consent, only the tap joins). The creator
// also sees Novo grupo and, on repair, Tirar da lista and Devolver à lista.
// A second device has the diary role but no writer here, so it gets a
// Participar neste aparelho card above the groups instead.
// The header (its name or the info icon) opens Informações da comunidade, where sharing,
// leaving, inviting and the management panels live. A mutation that comes
// back uncertain is never resent: the screen re-reads and only then lets the
// person try again.
// Props: community (hex64 root key), afterGroup (a group to open once the
// person joined, from a /g/ link), isTop (this screen is the visible one),
// seenTick (bumped when a group was marked seen), onBack(),
// onOpenGroup(group, { unread }), onOpenInfo(community), onOpenAgenda(community, groups)
// (the Agenda row: the events of the community's public groups, hosted only). The screen runs wherever the
// node is hosted (site and installed app with an installation), like the
// Comunidades tab.

import { pictureProps } from '../groupImage'
import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import rpc from '@varanda/rpc'
import { useNode } from '../node'
import { awaitsIndex, needNames, rowTitle, rowVisibilityText } from '../communityRows'
import { shareCommunity } from '../communityShare'
import { fetchCommunity, fetchGroupAbouts } from '../indexClient'
import { relativeTime } from '../format'
import { readsAs } from '../who'
import {
  AS_PAGE_LABEL, COMMUNITY_JOIN_LABELS, DEVICE_JOIN_LABEL, DEVICE_JOIN_TEXT, DEVICE_WAIT_TEXT, GENERAL_LABEL, OWN_LABEL, PAGE_JOIN_LABEL, PAGE_LEAVE_LABEL, PRIVATE_LABEL,
  can, communityReserveReached, communitySlots, lastIsOwn, needsReserveConfirm, reserveText, slotRefusal, lastLine, membersLabel, needsDeviceJoin, pageCommunities, pageErrorText, pageMode, pageRoleLabel, pageRoleOf, reconcile, roleLabel, unreadLabel, visibilityLabel
} from '../groups'
import { NEW_GROUP_LIMIT, newGroupCount, newGroupGate } from '../newGroup'
import { pagesOn } from '../pageGate'
import { actAs, pagesGroup } from '../pages'
import { memberKeyOf, useActing } from './Conversa'
import { Body, Btn, Card, ErrorText, SectionHeader, Soft, Title, UNCERTAIN, errorText, useAction, useBottomPad, useVisibleNow } from '../ui'
import { Avatar } from '../ui/Avatar'
import { Badge } from '../ui/Badge'
import { ChatHeader } from '../ui/ChatHeader'
import { Icon } from '../ui/Icon'
import { Pill } from '../ui/Pill'
import { PressScale } from '../ui/PressScale'
import { TopBar } from '../ui/TopBar'
import { EmptyState, ErrorState, SkeletonRow } from '../ui/States'
import { radius, space, type } from '../ui/theme'
import { useStyles, useTheme } from '../ui/ThemeProvider'
import { shouldOpenQueued } from '../groupRedirect'
import { NovoGrupo } from './NovoGrupo'
import { indexImageRow, useIndexGroupImages, UNAVAILABLE_MESSAGE, UNAVAILABLE_TITLE } from './Comunidades'

const { displayText } = rpc
const HEX64 = /^[0-9a-f]{64}$/
const JOIN_OPEN_TEXT = 'Entre para conversar nos grupos desta comunidade.'
const JOIN_APPROVAL_TEXT = 'Peça entrada: um administrador aprova antes de você participar.'
const JOIN_PUBLIC_TEXT = 'Participar é público: sua entrada fica registrada no seu diário.'
const JOIN_PENDING_TEXT = 'Enviado. Aguardando a comunidade chegar a este aparelho.'
const JOIN_OFFLINE_TEXT = 'Sem internet: conecte-se para entrar.'
// community.info `repair`: the creator, back after its root's powers ended, takes a group off the list.
const DROP_GROUP_TEXT = 'Tirar este grupo da lista da comunidade? Ele deixa de aparecer aqui e ninguém mais escreve nele.'
// community.info `dropped`: with `repair`, the creator puts a group it took off back.
const UNDROP_GROUP_TEXT = 'Devolver este grupo à lista da comunidade?'
const DROPPED_LABEL = 'Grupo tirado da lista'
const INFO_LABEL = 'informações da comunidade'
const ROW_LABELS = { general: GENERAL_LABEL, private: PRIVATE_LABEL }

const inside = (role) => role === 'creator' || role === 'admin' || role === 'member' || role === 'requested'

function adminsLabel (n) {
  if (!Number.isSafeInteger(n) || n < 0) return ''
  return n === 1 ? '1 administrador' : n + ' administradores'
}

// The invite card of someone outside the community: one button, and only the
// tap joins.
function JoinCard ({ title, about, header, join, showJoin, onJoin, pending, offline, error, note }) {
  const styles = useStyles(makeStyles)
  const approval = join === 'approval'
  return (
    <View style={styles.block}>
      <Card>
        <Title>{title}</Title>
        {about ? <Text style={styles.about} numberOfLines={2}>{displayText(about)}</Text> : null}
        {header ? <Soft>{header}</Soft> : null}
        <Body>{approval ? JOIN_APPROVAL_TEXT : JOIN_OPEN_TEXT}</Body>
        {showJoin ? <Btn label={approval ? 'Pedir entrada' : 'Entrar'} onPress={onJoin} pending={pending} disabled={offline} /> : null}
        <Soft>{JOIN_PUBLIC_TEXT}</Soft>
        {offline && showJoin ? <Soft>{JOIN_OFFLINE_TEXT}</Soft> : null}
        <ErrorText>{error}</ErrorText>
        {note ? <Soft>{note}</Soft> : null}
      </Card>
    </View>
  )
}

function GroupRow ({ title, group, visibility, image, imageAuthor, catalogue, detail, own, time, unread, onPress }) {
  const styles = useStyles(makeStyles)
  const preview = displayText(detail || '')
  const spokenPreview = !own && readsAs(preview.split(':')[0], OWN_LABEL) ? preview.replace(/^[^:]+:/, 'Pessoa:') : preview
  return (
    <PressScale
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      accessibilityRole='button'
      accessibilityLabel={[title, own ? OWN_LABEL + ': ' + spokenPreview : spokenPreview, time, unread ? (unread === '1' ? '1 mensagem nova' : unread === '99+' ? '99 ou mais mensagens novas' : unread + ' mensagens novas') : '', 'abre o grupo'].filter(Boolean).join(', ')}
      onPress={onPress}
    >
      {catalogue && visibility === 'private'
        ? <Icon name='cadeira' size={48} />
        : <Avatar name={title} publicKey={group} {...pictureProps({ visibility, image, imageAuthor })} size={48} shape='square' />}
      <View style={styles.hitText}>
        <View style={styles.line}>
          <Text style={[styles.name, unread && styles.nameUnread]} numberOfLines={1}>{title}</Text>
          {time ? <Text style={[styles.time, unread && styles.timeUnread]}>{time}</Text> : null}
        </View>
        {detail || unread
          ? (
            <View style={styles.line}>
              <Text style={[styles.handle, styles.grow, unread && styles.handleUnread]} numberOfLines={1}>
                {own ? <Text style={styles.own}>{OWN_LABEL + ': '}</Text> : null}
                {displayText(detail || '')}
              </Text>
              {unread ? <Badge /> : null}
            </View>
            )
          : null}
      </View>
    </PressScale>
  )
}

// Join or leave as the page acted as. The signed statement goes out once: an
// uncertain outcome keeps err.retry, which resends the same bytes, and the
// screen never signs again on its own. The personal controls stay hidden.
function PagePanel ({ node, community, page, onJoined }) {
  const styles = useStyles(makeStyles)
  const [role, setRole] = useState(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(null)
  const [pending, setPending] = useState(false)
  const { request } = node
  // Read at call time, so the status read keeps depending on `request` only.
  const nodeRef = useRef(node)
  nodeRef.current = node

  useEffect(() => {
    let live = true
    setRole(null)
    ;(async () => {
      try {
        const member = await memberKeyOf(request, nodeRef.current)
        const status = await actAs(nodeRef.current, { member, action: 'status', page })
        const mine = pageCommunities(status).find((c) => c.community === community)
        if (live && mine) setRole(pageRoleOf(mine))
      } catch {}
    })()
    return () => { live = false }
  }, [request, community, page])

  const settle = (answer) => {
    setRetry(null)
    setError('')
    setRole(pageRoleOf(answer))
  }
  const fail = (err) => {
    if (err && err.uncertain === true && typeof err.retry === 'function') {
      setRetry(() => async () => {
        setPending(true)
        try { settle(await err.retry()) } catch (e) { fail(e) } finally { setPending(false) }
      })
      setError('Não deu para confirmar. Confira antes de tentar de novo.')
      return
    }
    setError(pageErrorText(err))
  }
  const run = async (action) => {
    setPending(true)
    setError('')
    setRetry(null)
    try {
      const member = await memberKeyOf(request, node)
      const answer = await pagesGroup(node, { member, page, action, op: { community } })
      settle(answer)
      if (action === 'community-join' && !inside && pageRoleOf(answer) === 'member' && typeof onJoined === 'function') onJoined()
    } catch (err) {
      fail(err)
    } finally {
      setPending(false)
    }
  }
  const inside = role === 'member' || role === 'requested'
  return (
    <View style={styles.block}>
      <Soft>{AS_PAGE_LABEL}{pageRoleLabel(role) ? ' · ' + pageRoleLabel(role) : ''}</Soft>
      {retry
        ? <Btn label='Conferir de novo' secondary pending={pending} onPress={retry} />
        : inside
          ? <Btn label={PAGE_LEAVE_LABEL} danger secondary pending={pending} disabled={node.online === false} onPress={() => run('community-leave')} />
          : <Btn label={PAGE_JOIN_LABEL} pending={pending} disabled={node.online === false} onPress={() => run('community-join')} />}
      <ErrorText>{error}</ErrorText>
    </View>
  )
}

export function Comunidade ({ community, afterGroup, isTop, seenTick, onBack, onOpenGroup, onOpenInfo, onOpenAgenda }) {
  const styles = useStyles(makeStyles)
  const { colors } = useTheme()
  const node = useNode()
  const hosted = node.hosted === true
  const acting = useActing()
  const asPage = pageMode({ acting, on: pagesOn({ hosted, accountOrigin: node.accountOrigin }) })
  const bottomPad = useBottomPad()
  const now = useVisibleNow(60000)
  const [info, setInfo] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  // Background reloads set loading too. The spinner tracks only a pull.
  const [refreshing, setRefreshing] = useState(false)
  const [shareNote, setShareNote] = useState('')
  const [createNote, setCreateNote] = useState(null)
  const [joinNote, setJoinNote] = useState('')
  // The seeder index supplies the community view or hints for missing group roots.
  const [idx, setIdx] = useState({ status: 'idle', name: '', groups: [], partial: false, join: null, members: null, error: '' })
  const idxGen = useRef(0)
  const aboutRequest = useRef(null)
  const [indexAbout, setIndexAbout] = useState(null)
  const [confirm, setConfirm] = useState(null)
  const [check, setCheck] = useState(null)
  const [newGroup, setNewGroup] = useState(false)
  // Set once a device join was sent (answered or not): a second tap could bind another writer.
  const [deviceJoinSent, setDeviceJoinSent] = useState(false)
  const [reserveConfirm, setReserveConfirm] = useState(false)
  const [droppedNames, setDroppedNames] = useState({})
  const act = useAction()
  const join = useAction()
  const gen = useRef(0)
  const queued = useRef(afterGroup || null)
  // The role the first answer showed: a queued group opens only after a join.
  const firstRole = useRef(null)
  const requestRef = useRef(node.request)
  requestRef.current = node.request

  const load = useCallback(async () => {
    const mine = ++gen.current
    setLoading(true)
    setLoadError('')
    try {
      const res = await requestRef.current('community.info', { community })
      if (mine !== gen.current) return
      setInfo(res && typeof res === 'object' ? res : null)
    } catch (err) {
      if (mine !== gen.current) return
      setLoadError(errorText(err))
    } finally {
      if (mine === gen.current) setLoading(false)
    }
  }, [community])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      await load()
    } finally {
      setRefreshing(false)
    }
  }, [load])

  const needIndex = hosted && ((info !== null && info.state === 'pending') || (info === null && loadError !== ''))
  const wantNames = hosted && needNames(info)
  const loadIndex = useCallback(async () => {
    const mine = ++idxGen.current
    setIdx((s) => ({ ...s, status: 'loading', error: '' }))
    const res = await fetchCommunity(community)
    if (mine !== idxGen.current) return
    if (!res || !res.ok) {
      setIdx({ status: 'error', name: '', groups: [], partial: false, join: null, members: null, error: res && res.reason === 'not-found' ? 'O servidor ainda não conhece esta comunidade.' : 'Não foi possível consultar o índice agora.' })
      return
    }
    const v = res.value
    setIdx({ status: 'done', community, name: v.name, groups: v.groups, partial: v.indexing === true || v.complete === false, join: v.join, members: v.members, error: '' })
  }, [community])
  useEffect(() => {
    if (!needIndex && !wantNames) {
      idxGen.current++
      return
    }
    loadIndex()
    return () => { idxGen.current++ }
  }, [needIndex, wantNames, loadIndex])

  const fromIndex = needIndex && idx.status === 'done'
  const indexImages = useIndexGroupImages(node, [...idx.groups, { ...info, community }], idx, fromIndex)
  useEffect(() => {
    if (!fromIndex || idx.community !== community || asPage.page) return
    if (aboutRequest.current?.community !== community) {
      aboutRequest.current = { community, result: fetchGroupAbouts([community]) }
    }
    let live = true
    aboutRequest.current.result.then((abouts) => {
      if (live) setIndexAbout({ community, about: abouts.get(community) })
    }, () => {})
    return () => { live = false }
  }, [fromIndex, idx.community, community, asPage.page])

  useEffect(() => {
    if (!hosted) return
    load()
  }, [hosted, load])

  // groups.changed also names communities: a pending or incomplete answer
  // fills in when the data arrives.
  const version = node.getGroupVersion(community)
  const lastVersion = useRef(version)
  useEffect(() => {
    if (!hosted || version === lastVersion.current) return
    lastVersion.current = version
    // Covered: record the change. Coming back reloads once.
    if (isTop === false) return
    load()
  }, [hosted, version, load])

  const groups = info && Array.isArray(info.groups) ? info.groups : []
  const ordered = groups.filter((g) => g.general === true).concat(groups.filter((g) => g.general !== true))

  // A new post emits groups.changed for its group only, not the community:
  // the newest line and the unread count need a re-read. The list may change
  // in the same render and its answer may predate the post, so any change of
  // the pairs re-reads (the gen counter drops a stale answer).
  const groupVersions = ordered.map((g) => g.group + ':' + node.getGroupVersion(g.group)).join(',')
  const lastGroupVersions = useRef(groupVersions)
  useEffect(() => {
    if (lastGroupVersions.current === groupVersions) return
    lastGroupVersions.current = groupVersions
    // Covered: record the change. Coming back reloads once.
    if (isTop === false) return
    if (hosted) load()
  }, [hosted, groupVersions, load])

  // group.seen emits nothing: coming back from a group re-reads the counts,
  // and so does the mark landing after the person already came back.
  const wasTop = useRef(isTop)
  useEffect(() => {
    const was = wasTop.current
    wasTop.current = isTop
    if (hosted && was === false && isTop === true) load()
  }, [hosted, isTop, load])
  const lastSeen = useRef(seenTick)
  useEffect(() => {
    if (seenTick === lastSeen.current) return
    lastSeen.current = seenTick
    // Covered: record the change. Coming back reloads once.
    if (isTop === false) return
    if (hosted) load()
  }, [hosted, seenTick, load])

  const role = !asPage.page && info && typeof info.role === 'string' ? info.role : null
  const isMember = role === 'creator' || role === 'admin' || role === 'member'
  // The Agenda reads the public groups only (events are public). A page reads
  // them through the service ('group-events'); a private group is never listed
  // for it (the service answers 'privado'), and a group the page has not joined
  // only makes the Agenda say it may be incomplete.
  const agendaAll = hosted && (asPage.page || isMember) && typeof onOpenAgenda === 'function'
    ? groups.filter((g) => g.visibility === 'public' && typeof g.group === 'string' && HEX64.test(g.group)).map((g) => g.group)
    : []
  const agendaGroups = agendaAll.slice(0, 12)
  // More public groups than the Agenda reads: it shows its list as partial.
  const agendaTruncated = agendaAll.length > agendaGroups.length
  const staff = isMember && (role === 'creator' || role === 'admin')
  const deviceJoin = !asPage.page && needsDeviceJoin(info)
  const writerNow = info ? info.writerHere : undefined
  useEffect(() => { if (writerNow === true) setDeviceJoinSent(false) }, [writerNow])
  useEffect(() => { setDeviceJoinSent(false); setReserveConfirm(false) }, [community])
  const gate = newGroupGate(info)
  const canCreate = isMember && can('create', role) && gate.show && gate.enabled
  const dropped = !asPage.page && info && info.repair === true && Array.isArray(info.dropped) ? info.dropped.filter((g) => typeof g === 'string' && HEX64.test(g)) : []
  const droppedKey = dropped.join(',')

  // A join note from earlier in this visit would sit next to the card's
  // Entrar after leaving on the info screen.
  const lastRole = useRef(role)
  useEffect(() => {
    if (inside(lastRole.current) && role !== null && !inside(role)) setJoinNote('')
    if (role !== null) lastRole.current = role
  }, [role])

  // community.info rows no longer name a dropped group: group.info does
  // when its root is held here.
  useEffect(() => {
    if (droppedKey === '') return
    let live = true
    for (const g of droppedKey.split(',')) {
      requestRef.current('group.info', { group: g }).then((r) => {
        if (live && r && typeof r.name === 'string' && r.name !== '') setDroppedNames((m) => ({ ...m, [g]: r.name }))
      }).catch(() => {})
    }
    return () => { live = false }
  }, [droppedKey])

  // After a /g/ link: the queued group opens once, and only when this screen
  // saw the person outside and then inside the community.
  useEffect(() => {
    if (role !== null && firstRole.current === null) firstRole.current = role
    if (queued.current === null || typeof onOpenGroup !== 'function') return
    if (!shouldOpenQueued({ queued: queued.current, firstRole: firstRole.current, role })) return
    const group = queued.current
    queued.current = null
    onOpenGroup(group)
  }, [role, onOpenGroup])

  // A page has no community role on this screen, so shouldOpenQueued never
  // fires for it: the page's own join answer opens the queued group instead.
  const openQueued = () => {
    const group = queued.current
    if (group === null || typeof onOpenGroup !== 'function') return
    queued.current = null
    onOpenGroup(group)
  }

  const mutate = async (method, params) => {
    setCheck(null)
    setConfirm(null)
    const res = await act.run(() => requestRef.current(method, params))
    if (res.ok) {
      load()
      return res
    }
    if (res.uncertain) {
      // The change may or may not have landed: re-read and let the person decide.
      setCheck(true)
      load()
    }
    return res
  }

  const doJoin = async () => {
    setJoinNote('')
    setCheck(null)
    const res = await join.run(async () => {
      try {
        return await requestRef.current('community.join', { community })
      } catch (err) {
        throw await slotRefusal(err, () => requestRef.current('community.info', { community }), communitySlots, 'comunidade')
      }
    })
    if (res.ok) {
      const v = res.value || {}
      if (v.group) setJoinNote('Você entrou no Geral.')
      else if (v.state === 'requested') setJoinNote('Pedido enviado: aguardando aprovação.')
      else if (v.state === 'pending') setJoinNote(JOIN_PENDING_TEXT)
      load()
      return
    }
    if (res.uncertain) {
      try {
        const view = await requestRef.current('community.info', { community })
        setInfo(view)
        if (reconcile({ action: 'community-join' }, { role: view && view.role }) !== 'landed') setCheck(true)
      } catch {
        setCheck(true)
      }
    }
  }

  // The role is already 'member' before a second device joins, so reconcile
  // would always read landed: an uncertain answer just re-reads, then the card
  // may come back and the person decides to tap again.
  const doDeviceJoin = async () => {
    setJoinNote('')
    setCheck(null)
    // At the reserve the first tap only shows the warning: the slot it would
    // spend (community or Geral) comes back at best by disconnecting a device.
    // The counts are read fresh: the rendered ones may predate a writer that
    // just landed.
    let fresh = info
    if (!reserveConfirm) {
      try {
        fresh = await requestRef.current('community.info', { community })
      } catch {}
    }
    if (needsReserveConfirm([fresh && fresh.writersBound, fresh && fresh.generalWritersBound], reserveConfirm)) {
      setReserveConfirm(true)
      return
    }
    const res = await join.run(async () => {
      try {
        return await requestRef.current('community.join', { community })
      } catch (err) {
        throw await slotRefusal(err, () => requestRef.current('community.info', { community }), communitySlots, 'comunidade')
      }
    })
    if (res.ok) {
      setDeviceJoinSent(true)
      load()
    } else if (res.uncertain) {
      setDeviceJoinSent(true)
      await load()
      setDeviceJoinSent(false)
    }
  }

  if (!hosted) {
    return (
      <View style={styles.root}>
        <TopBar title='Comunidade' onBack={onBack} />
        <EmptyState icon='cadeira' title={UNAVAILABLE_TITLE} body={UNAVAILABLE_MESSAGE} />
      </View>
    )
  }

  const offline = node.online === false
  const pending = info !== null && info.state === 'pending'
  const indexWait = awaitsIndex(info, idx.status)
  const indexName = idx.status === 'done' && needIndex && typeof idx.name === 'string' && idx.name !== '' ? displayText(idx.name) : ''
  const loadedName = info && typeof info.name === 'string' && info.name !== ''
    ? displayText(info.name)
    : indexName
  const title = loadedName || 'Comunidade'
  const about = typeof info?.about === 'string' ? displayText(info.about) : ''

  const share = async () => {
    setShareNote('')
    setShareNote(await shareCommunity({ community, title: loadedName }))
  }

  const openGroup = (g, options) => { if (typeof onOpenGroup === 'function') onOpenGroup(g, options) }
  // Informações holds the personal controls (leave, invite, members): a page
  // never reaches them.
  const canInfo = !asPage.page && info !== null && typeof onOpenInfo === 'function'
  const openInfo = () => onOpenInfo(community)

  const confirmBox = confirm
    ? (
      <View style={styles.block}>
        <Soft>{confirm.text}</Soft>
        <View style={styles.inline}>
          <Btn label={confirm.label} danger onPress={() => confirm.run()} pending={act.pending} />
          <Btn label='Cancelar' secondary onPress={() => setConfirm(null)} />
        </View>
      </View>
      )
    : null

  const checkBox = check
    ? (
      <View style={styles.block}>
        <ErrorText>{UNCERTAIN}</ErrorText>
        <Pill label='conferir' onPress={() => { setCheck(null); load() }} />
      </View>
      )
    : null

  let body
  if (fromIndex) {
    // The page joins through the service, as on a held community: the
    // person's card here would join the person.
    body = (
      <View>
        {asPage.page
          ? <PagePanel node={node} community={community} page={asPage.key} onJoined={openQueued} />
          : (
            <JoinCard
              title={title}
              about={indexAbout?.community === community ? indexAbout.about : undefined}
              header={[COMMUNITY_JOIN_LABELS[idx.join] || '', membersLabel(idx.members)].filter(Boolean).join(' · ')}
              join={idx.join}
              showJoin={joinNote === ''}
              onJoin={doJoin}
              pending={join.pending}
              offline={offline}
              error={join.error}
              note={joinNote}
            />
            )}
        {checkBox}
        <View style={styles.block}>
          {idx.partial ? <Soft>O índice ainda está sendo atualizado; a lista pode estar incompleta.</Soft> : null}
        </View>
        <SectionHeader>Grupos</SectionHeader>
        {idx.groups.length === 0
          ? <EmptyState icon='gente' title='Nenhum grupo ainda.' actionLabel='Voltar' onAction={onBack} />
          : idx.groups.map((row) => {
            const g = indexImageRow(row, indexImages)
            return (
              <GroupRow
                key={g.group}
                group={g.group}
                catalogue
                visibility={g.visibility}
                image={g.image}
                imageAuthor={g.imageAuthor}
                title={displayText(rowTitle(g, undefined, ROW_LABELS))}
                detail={membersLabel(g.writerCount) || (g.visibility === 'private' ? 'grupo privado' : '')}
                onPress={() => openGroup(g.group)}
              />
            )
          })}
      </View>
    )
  } else if (info === null && loadError && idx.status === 'loading') {
    body = <View>{[0, 1, 2].map((key) => <SkeletonRow key={key} />)}</View>
  } else if (info === null && loadError) {
    body = <ErrorState message={idx.status === 'error' ? idx.error : loadError} onRetry={() => { load(); loadIndex() }} pending={loading} />
  } else if (info === null) {
    body = <View>{[0, 1, 2].map((key) => <SkeletonRow key={key} />)}</View>
  } else if (indexWait) {
    // Not held here yet: the groups come from the index read still on its way.
    body = <View>{[0, 1, 2].map((key) => <SkeletonRow key={key} />)}</View>
  } else {
    // Role 'pending' on a held root: the account is in by another device and
    // its writers are still arriving here, so no newcomer join is offered.
    const joinable = !asPage.page && !isMember && role !== 'banned' && role !== 'requested' && role !== 'pending' && !pending && info.leavePending !== true
    const hintFor = (group) => idx.groups.find((row) => row.group === group)
    const groupCount = role === 'creator' ? newGroupCount(info) : null
    body = (
      <View>
        {asPage.page ? <PagePanel node={node} community={community} page={asPage.key} onJoined={openQueued} /> : null}
        {joinable
          ? (
            <JoinCard
              title={title}
              header={[COMMUNITY_JOIN_LABELS[info.join] || '', membersLabel(info.members), adminsLabel(info.admins)].filter(Boolean).join(' · ')}
              join={info.join}
              showJoin={joinNote === ''}
              onJoin={doJoin}
              pending={join.pending}
              offline={offline}
              error={join.error}
              note={joinNote}
            />
            )
          : null}
        <View style={styles.block}>
          {joinable || deviceJoin ? null : <ErrorText>{join.error}</ErrorText>}
          <ErrorText>{act.error}</ErrorText>
          {joinNote && !joinable ? <Soft>{joinNote}</Soft> : null}
          {role === 'requested' ? <Soft>Pedido enviado: aguardando aprovação de um administrador.</Soft> : null}
          {pending ? <Soft>Aguardando a sincronização desta comunidade.</Soft> : null}
          {!pending && info.incomplete === true ? <Soft>Alguns grupos ainda não chegaram a este aparelho; a lista pode estar incompleta.</Soft> : null}
          {loadError ? <ErrorText>{loadError}</ErrorText> : null}
        </View>
        {checkBox}
        {confirmBox}
        {deviceJoin && deviceJoinSent ? <View style={styles.block}><Soft>{DEVICE_WAIT_TEXT}</Soft></View> : null}
        {deviceJoin && !deviceJoinSent
          ? (
            <View style={styles.block}>
              <Soft>{DEVICE_JOIN_TEXT}</Soft>
              {reserveConfirm || communityReserveReached(info) ? <Soft>{reserveText(communitySlots(info), 'comunidade')}</Soft> : null}
              <Btn label={DEVICE_JOIN_LABEL} onPress={doDeviceJoin} pending={join.pending} disabled={offline} />
              <ErrorText>{join.error}</ErrorText>
            </View>
            )
          : null}
        {agendaGroups.length > 0
          ? (
            <PressScale accessibilityRole='link' accessibilityLabel='Agenda' onPress={() => onOpenAgenda(community, agendaGroups, agendaTruncated)} style={({ pressed }) => [styles.agenda, pressed && styles.pressed]}>
              <Icon name='evento' size={20} color={colors.accent} />
              <Text style={styles.agendaText}>Agenda</Text>
              <Icon name='seta' size={20} color={colors.soft} />
            </PressScale>
            )
          : null}
        <SectionHeader right={canCreate ? <Pill label='Novo grupo' onPress={() => { setCreateNote(null); setNewGroup(true) }} disabled={offline} /> : null}>
          {groupCount === null ? 'Grupos' : 'Grupos · ' + groupCount + ' de ' + NEW_GROUP_LIMIT}
        </SectionHeader>
        {isMember && !canCreate && gate.reason !== '' ? <View style={styles.block}><Soft>{gate.reason}</Soft></View> : null}
        {ordered.length === 0
          ? <EmptyState icon='gente' title='Nenhum grupo ainda.' actionLabel={canCreate && !offline ? 'Novo grupo' : 'Tentar de novo'} onAction={canCreate && !offline ? () => { setCreateNote(null); setNewGroup(true) } : load} secondaryLabel='Voltar' onSecondary={onBack} />
          : ordered.map((g) => {
            const hint = g.visibility === null ? hintFor(g.group) : undefined
            const name = displayText(rowTitle(g, hint, ROW_LABELS))
            const visibilityText = rowVisibilityText(g, hint, visibilityLabel)
            // As the page: no personal role, last line or unread count.
            if (asPage.page) return <GroupRow key={g.group} group={g.group} image={g.image} imageAuthor={g.imageAuthor} visibility={g.visibility} title={name} detail={[g.general === true ? 'grupo principal' : '', visibilityText].filter(Boolean).join(' · ')} onPress={() => openGroup(g.group)} />
            const last = g.last && typeof g.last === 'object' ? g.last : null
            const line = lastLine(last)
            const own = line !== '' && lastIsOwn(last)
            // 'Entrar' only for a community member: anyone else joins the community first.
            const detail = line !== '' ? line : [g.general === true ? 'grupo principal' : '', visibilityText, g.role ? roleLabel(g.role) : (isMember ? 'Entrar' : '')].filter(Boolean).join(' · ')
            const time = last !== null && typeof last.at === 'string' ? relativeTime(last.at, now) : ''
            const unread = unreadLabel(g.unread)
            if (info.repair !== true || g.general === true) return <GroupRow key={g.group} group={g.group} image={g.image} imageAuthor={g.imageAuthor} visibility={g.visibility} title={name} detail={detail} own={own} time={time} unread={unread} onPress={() => openGroup(g.group, unread !== '' ? { unread: true } : undefined)} />
            return (
              <View key={g.group}>
                <GroupRow group={g.group} image={g.image} imageAuthor={g.imageAuthor} visibility={g.visibility} title={name} detail={detail} own={own} time={time} unread={unread} onPress={() => openGroup(g.group, unread !== '' ? { unread: true } : undefined)} />
                <View style={[styles.block, styles.inline]}>
                  <Pill label='Tirar da lista' danger pending={act.pending} disabled={offline} onPress={() => setConfirm({ text: DROP_GROUP_TEXT, label: 'Tirar da lista', run: () => mutate('community.removeGroup', { community, group: g.group }) })} />
                </View>
              </View>
            )
          })}
        {dropped.length > 0
          ? (
            <View>
              <SectionHeader>Tirados da lista</SectionHeader>
              {dropped.map((g) => (
                <View key={g}>
                  <GroupRow group={g} title={typeof droppedNames[g] === 'string' ? displayText(droppedNames[g]) : DROPPED_LABEL} onPress={() => openGroup(g)} />
                  <View style={[styles.block, styles.inline]}>
                    <Pill label='Devolver à lista' pending={act.pending} disabled={offline} onPress={() => setConfirm({ text: UNDROP_GROUP_TEXT, label: 'Devolver à lista', run: () => mutate('community.removeGroup', { community, group: g, undo: true }) })} />
                  </View>
                </View>
              ))}
            </View>
            )
          : null}
        {staff && offline ? <View style={styles.block}><Soft>Sem internet: conecte-se para alterar a comunidade.</Soft></View> : null}
      </View>
    )
  }

  const subtitle = pending
    ? 'Aguardando a sincronização'
    : (info !== null && Number.isSafeInteger(info.members) ? membersLabel(info.members) : '') || 'Comunidade'

  return (
    <View style={styles.root}>
      <ChatHeader
        group
        title={pending ? (indexName || 'Comunidade ainda chegando') : title}
        subtitle={subtitle}
        publicKey={community}
        {...pictureProps(needIndex ? indexImageRow({ ...info, community }, indexImages) : info)}
        onBack={onBack}
        onPress={canInfo ? openInfo : undefined}
        pressLabel={INFO_LABEL}
        right={[
          { icon: 'compartilhar', label: 'Compartilhar', onPress: share, disabled: loadedName === '' },
          canInfo ? { icon: 'info', label: INFO_LABEL, onPress: openInfo } : null
        ]}
      />
      {shareNote ? <View style={styles.block}><Soft>{shareNote}</Soft></View> : null}
      {createNote ? <View style={styles.block}><Soft>{createNote.notice}</Soft><Btn label='Abrir grupo' onPress={() => { setCreateNote(null); openGroup(createNote.group) }} secondary /></View> : null}
      <ScrollView
        contentContainerStyle={{ paddingBottom: bottomPad }}
        keyboardShouldPersistTaps='handled'
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} colors={[colors.accent]} progressBackgroundColor={colors.card} />}
      >
        {about ? <View style={styles.block}><Text style={styles.about} numberOfLines={2}>{about}</Text></View> : null}
        {body}
      </ScrollView>
      <NovoGrupo
        community={community}
        visible={newGroup}
        onClose={() => { setNewGroup(false); load() }}
        onCreated={(group, notice = '') => {
          setCreateNote(notice ? { group, notice } : null)
          setNewGroup(false)
          load()
          if (!notice && typeof group === 'string') openGroup(group)
        }}
      />
    </View>
  )
}

const makeStyles = (colors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  block: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm },
  about: { ...type.postMeta, color: colors.soft },
  inline: { flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: 72,
    paddingVertical: 10,
    paddingHorizontal: space.lg
  },
  pressed: { backgroundColor: colors.line },
  icon: { width: 48, height: 48, borderRadius: radius.md, backgroundColor: colors.line, alignItems: 'center', justifyContent: 'center' },
  line: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  name: { ...type.postName, fontSize: 16, lineHeight: 21, fontWeight: '600', color: colors.ink, flex: 1, minWidth: 0 },
  nameUnread: { fontWeight: '700' },
  handle: { ...type.postMeta, fontSize: 14, lineHeight: 19, color: colors.soft },
  handleUnread: { color: colors.ink, fontWeight: '700' },
  own: { color: colors.accent, fontWeight: '600' },
  time: { ...type.replyMark, color: colors.soft, flexShrink: 0, textAlign: 'right' },
  // As in Conversas (ui/ConversationRow): an unread row's date takes the accent.
  timeUnread: { color: colors.accent, fontWeight: '600' },
  grow: { flex: 1, minWidth: 0 },
  agenda: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 44, paddingHorizontal: space.lg },
  agendaText: { ...type.pill, color: colors.ink, flex: 1 },
  hitText: { flex: 1, minWidth: 0, gap: 2 }
})

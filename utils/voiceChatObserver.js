/**
 * @file utils/voiceChatObserver.js
 * Lightweight passive observer for incoming WhatsApp Group Voice Chat offers.
 * Decoupled from voipPlayer/youtubeAudio so bot startup never loads VoIP/YouTube trees eagerly.
 */

const STALE_OFFER_AGE_MS = 6 * 60 * 60 * 1000

export const pendingGroupOffers = new Map()
export const observedGroupOffers = new Map()
export const observedCallIdToGroup = new Map()
export const observedGroupVoiceHints = new Map()
const observedSocks = new WeakSet()

function normalizeCallIdKey(id) {
  return String(id || '').trim().toLowerCase()
}

export function removePendingOnlyById(callId) {
  const key = normalizeCallIdKey(callId)
  if (!key) return
  const groupJid = observedCallIdToGroup.get(key)
  if (!groupJid) return
  const pending = pendingGroupOffers.get(groupJid)
  if (pending && (normalizeCallIdKey(pending.callId) === key || normalizeCallIdKey(pending.id) === key)) {
    pendingGroupOffers.delete(groupJid)
  }
}

export function removeObservedCallById(callId) {
  const key = normalizeCallIdKey(callId)
  if (!key) return
  const groupJid = observedCallIdToGroup.get(key)
  if (!groupJid) return
  observedCallIdToGroup.delete(key)
  const observed = observedGroupOffers.get(groupJid)
  if (normalizeCallIdKey(observed?.callId) === key) {
    observedGroupOffers.delete(groupJid)
    observedGroupVoiceHints.delete(groupJid)
  }
  const pending = pendingGroupOffers.get(groupJid)
  if (pending && (normalizeCallIdKey(pending.callId) === key || normalizeCallIdKey(pending.id) === key)) {
    pendingGroupOffers.delete(groupJid)
  }
}

function isDeviceOrUserJid(jid) {
  const s = String(jid || '').trim()
  if (!s || !s.includes('@')) return false
  return (
    !s.endsWith('@g.us') &&
    !s.endsWith('@call') &&
    !s.endsWith('@broadcast') &&
    !s.endsWith('@newsletter')
  )
}

function findChildNode(root, tag) {
  if (!root || typeof root !== 'object') return null
  if (root.tag === tag) return root
  if (!Array.isArray(root.content)) return null
  for (const child of root.content) {
    const found = findChildNode(child, tag)
    if (found) return found
  }
  return null
}

function extractFirstUserJidFromGroupInfo(groupInfo) {
  if (!groupInfo || !Array.isArray(groupInfo.content)) return ''
  for (const child of groupInfo.content) {
    if (!child || typeof child !== 'object') continue
    if (child.tag === 'user' || child.tag === 'participant') {
      if (Array.isArray(child.content)) {
        for (const dev of child.content) {
          if (dev?.tag === 'device' && isDeviceOrUserJid(dev.attrs?.jid)) {
            return String(dev.attrs.jid)
          }
        }
      }
      if (isDeviceOrUserJid(child.attrs?.jid)) {
        return String(child.attrs.jid)
      }
    }
  }
  return ''
}

function extractOfferGroupJid(node, child, callId = '') {
  const candidates = [
    child?.attrs?.['group-jid'],
    child?.attrs?.group_jid,
    node?.attrs?.['group-jid'],
    node?.attrs?.group_jid
  ]
  const groupInfo = findChildNode(child, 'group_info') || findChildNode(node, 'group_info')
  if (groupInfo) {
    candidates.push(groupInfo.attrs?.['group-jid'], groupInfo.attrs?.group_jid)
  }
  candidates.push(node?.attrs?.from)
  for (const cand of candidates) {
    if (cand && String(cand).endsWith('@g.us')) return String(cand)
  }
  const key = normalizeCallIdKey(callId)
  if (key) {
    const mapped = observedCallIdToGroup.get(key)
    if (mapped && String(mapped).endsWith('@g.us')) return mapped
  }
  return ''
}

function extractCallIdentity(node, child) {
  const groupInfo = findChildNode(child, 'group_info') || findChildNode(node, 'group_info')
  const relayNode = findChildNode(child, 'relay') || findChildNode(node, 'relay')
  const voipSettingsNode = findChildNode(child, 'voip_settings') || findChildNode(node, 'voip_settings')
  const callId =
    child?.attrs?.['call-id'] ||
    child?.attrs?.call_id ||
    groupInfo?.attrs?.['call-id'] ||
    node?.attrs?.['call-id'] ||
    ''
  const creatorCandidates = [
    child?.attrs?.['call-creator'],
    child?.attrs?.call_creator,
    groupInfo?.attrs?.['call-creator'],
    groupInfo?.attrs?.call_creator,
    child?.attrs?.creator,
    child?.attrs?.from,
    node?.attrs?.participant,
    node?.attrs?.from,
    extractFirstUserJidFromGroupInfo(groupInfo)
  ]
  let creator = ''
  for (const cand of creatorCandidates) {
    if (isDeviceOrUserJid(cand)) {
      creator = String(cand).trim()
      break
    }
  }
  const rawTx =
    groupInfo?.attrs?.['transaction-id'] ??
    child?.attrs?.['transaction-id'] ??
    ''
  const parsedTx = rawTx !== '' ? Number.parseInt(String(rawTx), 10) : NaN
  const transactionId = Number.isInteger(parsedTx) && parsedTx > 0 ? parsedTx : null
  const groupJid = extractOfferGroupJid(node, child, callId)
  return { callId, creator, groupJid, groupInfo, relayNode, voipSettingsNode, transactionId }
}

/**
 * Records an active Group Voice Chat announcement so `!playcall` can join ongoing chats
 * without triggering a conflicting `<offer>` (error 411). Mirrors zapo `WaJoinableCalls.follow()`.
 */
export function recordObservedGroupVoiceChat({
  groupJid,
  callId,
  creator = '',
  sourceTag = 'offer',
  node = null,
  relayNode = null,
  groupInfoNode = null,
  voipSettingsNode = null,
  transactionId = null
}) {
  if (!groupJid || !callId || !String(groupJid).endsWith('@g.us')) return null
  pruneExpiredObservedOffers()
  const prev = observedGroupOffers.get(groupJid)
  const prevKey = normalizeCallIdKey(prev?.callId)
  const nextKey = normalizeCallIdKey(callId)
  const sameCall = prevKey && prevKey === nextKey
  if (prevKey && !sameCall) {
    observedCallIdToGroup.delete(prevKey)
  }

  const cleanCreator = isDeviceOrUserJid(creator)
    ? String(creator).trim()
    : (sameCall && isDeviceOrUserJid(prev?.creator) ? prev.creator : '')

  const resolvedRelay = relayNode || (node ? findChildNode(node, 'relay') : null)
  const resolvedGroupInfo = groupInfoNode || (node ? findChildNode(node, 'group_info') : null)
  const resolvedVoipSettings = voipSettingsNode || (node ? findChildNode(node, 'voip_settings') : null)

  let nextRelayNode = sameCall ? (prev?.relayNode || null) : null
  let nextRelayTx = sameCall ? (prev?.relayTransactionId ?? null) : null
  if (resolvedRelay) {
    const staleRelay = transactionId !== null && nextRelayTx !== null && transactionId < nextRelayTx
    if (!staleRelay) {
      nextRelayNode = resolvedRelay
      if (transactionId !== null) nextRelayTx = transactionId
    }
  }

  let nextGroupInfoNode = sameCall ? (prev?.groupInfoNode || null) : null
  let nextRosterTx = sameCall ? (prev?.rosterTransactionId ?? null) : null
  if (resolvedGroupInfo) {
    const staleRoster = transactionId !== null && nextRosterTx !== null && transactionId < nextRosterTx
    if (!staleRoster) {
      nextGroupInfoNode = resolvedGroupInfo
      if (transactionId !== null) nextRosterTx = transactionId
    }
  }

  const entry = {
    groupJid,
    callId,
    creator: cleanCreator,
    sourceTag,
    node: node || (sameCall ? prev?.node || null : null),
    relayNode: nextRelayNode,
    groupInfoNode: nextGroupInfoNode,
    voipSettingsNode: resolvedVoipSettings || (sameCall ? prev?.voipSettingsNode || null : null),
    relayTransactionId: nextRelayTx,
    rosterTransactionId: nextRosterTx,
    observedAt: Date.now()
  }
  observedGroupOffers.set(groupJid, entry)
  observedCallIdToGroup.set(nextKey, groupJid)
  observedGroupVoiceHints.set(groupJid, entry)
  return entry
}

/**
 * Returns a non-expired observed Voice Chat announcement for the given group, if present.
 */
export function getObservedGroupVoiceChat(groupJid) {
  if (!groupJid) return null
  pruneExpiredObservedOffers()
  return observedGroupOffers.get(groupJid) || null
}

/**
 * Returns a non-expired Voice Chat hint (including from messages.upsert stubs) for the group.
 */
export function getObservedGroupVoiceHint(groupJid) {
  if (!groupJid) return null
  pruneExpiredObservedOffers()
  return observedGroupOffers.get(groupJid) || observedGroupVoiceHints.get(groupJid) || null
}

export function pruneExpiredObservedOffers() {
  const now = Date.now()
  for (const [groupJid, entry] of observedGroupOffers.entries()) {
    if (!entry || now - Number(entry.observedAt || 0) > STALE_OFFER_AGE_MS) {
      observedGroupOffers.delete(groupJid)
      if (entry?.callId) observedCallIdToGroup.delete(normalizeCallIdKey(entry.callId))
    }
  }
  for (const [groupJid, entry] of observedGroupVoiceHints.entries()) {
    if (!entry || now - Number(entry.observedAt || 0) > STALE_OFFER_AGE_MS) {
      observedGroupVoiceHints.delete(groupJid)
    }
  }
}

function extractVoiceChatStubFields(rawMsg) {
  if (!rawMsg || typeof rawMsg !== 'object') return null
  const groupJid = String(rawMsg.key?.remoteJid || '')
  if (!groupJid.endsWith('@g.us')) return null

  const msg = rawMsg.message || {}
  const callLog = msg.callLogMesssage || msg.callLogMessage || null
  const groupCall = msg.groupCall || msg.groupCallMessage || msg.call || null
  const stubType = rawMsg.messageStubType
  const params = Array.isArray(rawMsg.messageStubParameters) ? rawMsg.messageStubParameters : []

  const isLinkedGroupCallStub = stubType === 181 || stubType === 'LINKED_GROUP_CALL_START'
  const isVoiceChatLog =
    callLog && (callLog.callType === 2 || callLog.callType === 'VOICE_CHAT')

  if (!isLinkedGroupCallStub && !isVoiceChatLog && !groupCall) {
    return null
  }

  if (isVoiceChatLog) {
    const outcome = callLog.callOutcome
    const isEndedOutcome =
      outcome === 0 || outcome === 'CONNECTED' ||
      outcome === 1 || outcome === 'MISSED' ||
      outcome === 2 || outcome === 'FAILED' ||
      outcome === 3 || outcome === 'REJECTED' ||
      outcome === 4 || outcome === 'ACCEPTED_ELSEWHERE'
    if (isEndedOutcome && Number(callLog.durationSecs || 0) > 0) {
      return { ended: true, groupJid, callId: String(groupCall?.callId || '') }
    }
  }

  let callId =
    groupCall?.callId ||
    groupCall?.['call-id'] ||
    callLog?.callId ||
    ''
  if (!callId) {
    for (const p of params) {
      if (typeof p === 'string' && /^[0-9a-f]{16,64}$/i.test(p.trim())) {
        callId = p.trim()
        break
      }
    }
  }
  const creator =
    groupCall?.callCreator ||
    groupCall?.['call-creator'] ||
    rawMsg.key?.participant ||
    rawMsg.participant ||
    ''

  return { ended: false, groupJid, callId: String(callId || ''), creator: String(creator || '') }
}

/**
 * Tracks Voice Chat start/end system stubs received via `messages.upsert` (`callLogMesssage` / `groupCall`).
 */
export function recordIncomingVoiceChatMessage(rawMsg) {
  const info = extractVoiceChatStubFields(rawMsg)
  if (!info) return null
  if (info.ended) {
    if (info.callId) removeObservedCallById(info.callId)
    const prevObserved = observedGroupOffers.get(info.groupJid)
    if (prevObserved?.callId) removeObservedCallById(prevObserved.callId)
    observedGroupOffers.delete(info.groupJid)
    pendingGroupOffers.delete(info.groupJid)
    observedGroupVoiceHints.delete(info.groupJid)
    return null
  }
  if (info.callId) {
    return recordObservedGroupVoiceChat({
      groupJid: info.groupJid,
      callId: info.callId,
      creator: info.creator,
      sourceTag: 'messages_upsert_stub'
    })
  }
  pruneExpiredObservedOffers()
  const hint = {
    groupJid: info.groupJid,
    callId: '',
    creator: info.creator,
    sourceTag: 'messages_upsert_stub',
    observedAt: Date.now()
  }
  observedGroupVoiceHints.set(info.groupJid, hint)
  return hint
}

export function recordIncomingOfferNode(node) {
  if (node?.tag !== 'call' || !Array.isArray(node.content)) return
  pruneExpiredObservedOffers()
  for (const child of node.content) {
    if (!child || typeof child !== 'object') continue
    if (
      child.tag === 'offer' ||
      child.tag === 'offer_notice' ||
      child.tag === 'group_update' ||
      child.tag === 'transport'
    ) {
      const {
        callId,
        creator,
        groupJid,
        groupInfo,
        relayNode,
        voipSettingsNode,
        transactionId
      } = extractCallIdentity(node, child)
      if (!groupJid || !callId) continue
      if (child.tag === 'transport' && !relayNode) continue
      if (child.tag === 'group_update' && !Array.isArray(child.content) && !relayNode) continue
      recordObservedGroupVoiceChat({
        groupJid,
        callId,
        creator,
        sourceTag: child.tag,
        node,
        relayNode,
        groupInfoNode: groupInfo,
        voipSettingsNode,
        transactionId
      })
      continue
    }
    const callId = child.attrs?.['call-id']
    if (child.tag === 'terminate') {
      const reason = String(child.attrs?.reason || '').toLowerCase()
      if (reason === 'group_call_ended' || reason === 'ended_by_creator') {
        removeObservedCallById(callId)
      } else {
        removePendingOnlyById(callId)
      }
    } else if (child.tag === 'reject' && !child.attrs?.reason) {
      removePendingOnlyById(callId)
    }
  }
}

/**
 * Inspects `<notification>` stanzas (`w:gp2` / `call_log` / group voice chat notices) so
 * Voice Chats announced via group notifications are captured before `!pc` runs.
 */
export function recordIncomingNotificationNode(node) {
  if (node?.tag !== 'notification' || !Array.isArray(node.content)) return null
  pruneExpiredObservedOffers()
  const notifType = String(node.attrs?.type || '').toLowerCase()
  const topFrom = String(node.attrs?.from || '')
  const groupJid = topFrom.endsWith('@g.us')
    ? topFrom
    : (String(node.attrs?.['group-jid'] || '').endsWith('@g.us') ? String(node.attrs['group-jid']) : '')

  for (const child of node.content) {
    if (!child || typeof child !== 'object') continue
    const tag = String(child.tag || '').toLowerCase()
    const isVoiceNotif =
      notifType === 'call_log' ||
      tag === 'group_call' ||
      tag === 'call_log' ||
      tag === 'offer_notice' ||
      tag === 'voice_chat' ||
      tag === 'group_update' ||
      Boolean(child.attrs?.['call-id'] || child.attrs?.call_id)
    if (!isVoiceNotif) continue

    const extracted = extractCallIdentity(node, child)
    const resolvedGroup = extracted.groupJid || groupJid
    if (!resolvedGroup || !extracted.callId) continue
    const reason = String(child.attrs?.reason || child.attrs?.outcome || '').toLowerCase()
    if (reason === 'group_call_ended' || reason === 'ended_by_creator' || tag === 'terminate') {
      removeObservedCallById(extracted.callId)
      continue
    }
    return recordObservedGroupVoiceChat({
      groupJid: resolvedGroup,
      callId: extracted.callId,
      creator: extracted.creator,
      sourceTag: `notification_${tag || notifType || 'call'}`,
      node,
      relayNode: extracted.relayNode,
      groupInfoNode: extracted.groupInfo,
      voipSettingsNode: extracted.voipSettingsNode,
      transactionId: extracted.transactionId
    })
  }
  return null
}

/**
 * Passively tracks incoming group Voice Chat offers on the socket so `!playcall` can join
 * existing Voice Chats opened before `CallManager` was initialized.
 */
export function bindVoiceChatObserver(sock) {
  if (!sock?.ws?.on || observedSocks.has(sock)) return
  observedSocks.add(sock)

  const onCallNode = (node) => {
    recordIncomingOfferNode(node)
  }
  const onNotificationNode = (node) => {
    recordIncomingNotificationNode(node)
  }
  const onMessagesUpsert = ({ messages }) => {
    if (!Array.isArray(messages)) return
    for (const msg of messages) {
      recordIncomingVoiceChatMessage(msg)
    }
  }
  sock.ws.on('CB:call', onCallNode)
  sock.ws.on('CB:notification', onNotificationNode)
  sock.ev?.on?.('messages.upsert', onMessagesUpsert)
  sock.registerSocketEndHandler?.(() => {
    observedGroupOffers.clear()
    observedCallIdToGroup.clear()
    observedGroupVoiceHints.clear()
    pendingGroupOffers.clear()
  })
}

export default {
  pendingGroupOffers,
  observedGroupOffers,
  observedCallIdToGroup,
  observedGroupVoiceHints,
  removePendingOnlyById,
  removeObservedCallById,
  pruneExpiredObservedOffers,
  recordObservedGroupVoiceChat,
  getObservedGroupVoiceChat,
  getObservedGroupVoiceHint,
  recordIncomingOfferNode,
  recordIncomingNotificationNode,
  recordIncomingVoiceChatMessage,
  bindVoiceChatObserver
}

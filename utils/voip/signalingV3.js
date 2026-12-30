/**
 * @file utils/voip/signalingV3.js
 * WhatsApp Group Voice Chat v3 signaling engine backed by the native Go `voip-core` sidecar:
 * - Zero 31-user pre-offer fanout (single-target + phash lightweight offer, immune to 412)
 * - Auto-join active Voice Chats from CB:call / messages.upsert stubs / 411 ACK fallback
 * - Make-Before-Break dual-slot SFU migration (`primary` + `standby`) with zero audio drops
 * - Tolerant parallel Signal `<enc_rekey>` (3s/device timeout, skips dead devices cleanly)
 */

import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  encodeSignedDeviceIdentity,
  encodeWAMessage,
  isHostedLidUser,
  isHostedPnUser,
  jidDecode,
  jidNormalizedUser,
  proto
} from '@rexxhayanasidev/elaina-baileys'
import {
  getObservedGroupVoiceChat,
  getObservedGroupVoiceHint,
  recordIncomingOfferNode,
  recordObservedGroupVoiceChat,
  removeObservedCallById
} from '../voiceChatObserver.js'
import { VoipSidecarClient } from './sidecarClient.js'
import { OpusTcpFeeder } from './opusFeeder.js'

export const CallStatus = Object.freeze({
  Offering: 'offering',
  Ringing: 'ringing',
  Waiting: 'waiting',
  Connecting: 'connecting',
  Active: 'active',
  Ended: 'ended'
})

// Exact zapo-parity MLow capabilities (`ver=1`, bit 31 MLow enabled; bit 36 enable_mlow_red & bit 38 disabled so peers never emit unwrapped RED).
export const CAPABILITY_OFFER = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe4, 0xbb, 0x07])
export const CAPABILITY_PREACCEPT = Buffer.from([0x01, 0x05, 0xff, 0x09, 0xe4, 0xbb, 0x07])
// Standard Opus audio capabilities (`ver=1`, capability bit 31 MLow disabled so RFC Opus PT=120 works natively).
export const CAPABILITY_STANDARD_OPUS_OFFER = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe4, 0x3b, 0x07])
export const CAPABILITY_STANDARD_OPUS_PREACCEPT = Buffer.from([0x01, 0x05, 0xff, 0x09, 0xe4, 0x3b, 0x07])
export const STANDARD_OPUS_PT120_VOIP_SETTINGS = Buffer.from(
  '{"encode":{"use_mlow_codec_v1":"false"},"options":{"enable_48khz_rtp_clock":"false"}}',
  'utf8'
)

const REKEY_CONCURRENCY = 8
const DEVICE_REKEY_TIMEOUT_MS = 3000
const DEVICE_COOLDOWN_MS = 30 * 1000
const SESSION_TIMEOUT_MS = 3000
const SINGLE_RETRY_TIMEOUT_MS = 2000

function withTimeout(promise, ms, label = 'voip_op') {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      timer.unref?.()
    })
  ])
}

async function runBoundedParallel(items, limit, worker) {
  const results = new Array(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

function toWireDeviceJid(jid) {
  return String(jid || '').trim().replace(/:0@/, '@')
}

function toCanonicalDeviceJid(jid) {
  const clean = String(jid || '').trim()
  if (!clean) return ''
  const atIdx = clean.indexOf('@')
  if (atIdx < 0) return clean
  const userPart = clean.slice(0, atIdx)
  const serverPart = clean.slice(atIdx + 1)
  if (!userPart.includes(':')) {
    return `${userPart}:0@${serverPart}`
  }
  return clean
}

function attrFlag(val) {
  if (val == null) return false
  const s = String(val).trim().toLowerCase()
  return s !== '' && s !== '0' && s !== 'false'
}

const LEAVING_PARTICIPANT_STATES = new Set([
  'terminated',
  'invalid',
  'rejected',
  'timedout',
  'cancel_offer'
])

function isParticipantLeaving(participant) {
  if (!participant) return true
  if (participant.nacked) return true
  if (!participant.state) return false
  return LEAVING_PARTICIPANT_STATES.has(String(participant.state).trim().toLowerCase())
}

function toRawBytes(content) {
  if (!content) return null
  if (Buffer.isBuffer(content)) return content
  if (ArrayBuffer.isView(content)) return Buffer.from(content.buffer, content.byteOffset, content.byteLength)
  if (typeof content === 'string') return Buffer.from(content, 'utf8')
  return null
}

function isValidCallCreatorJid(jid) {
  const s = String(jid || '').trim()
  if (!s || !s.includes('@')) return false
  return (
    !s.endsWith('@g.us') &&
    !s.endsWith('@call') &&
    !s.endsWith('@broadcast') &&
    !s.endsWith('@newsletter')
  )
}

export function findCallIdentityDeep(rootNode) {
  let callId = ''
  let callCreator = ''
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    const attrs = node.attrs || {}
    if (!callId) {
      const cid = attrs['call-id'] || attrs.call_id || ''
      if (cid && String(cid).trim()) callId = String(cid).trim()
    }
    if (!callCreator) {
      const candidates = [attrs['call-creator'], attrs.call_creator, attrs.creator]
      for (const c of candidates) {
        if (isValidCallCreatorJid(c)) {
          callCreator = String(c).trim()
          break
        }
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        if (callId && callCreator) return
        visit(child)
      }
    }
  }
  visit(rootNode)
  return { callId, callCreator }
}

export function parseVoipSettingsNode(rootNode) {
  const settingsNode = findNode(rootNode, 'voip_settings')
  if (!settingsNode || settingsNode.content == null) return null
  try {
    let rawText = ''
    if (typeof settingsNode.content === 'string') {
      rawText = settingsNode.content.trim()
    } else {
      const bytes = toRawBytes(settingsNode.content)
      if (!bytes || bytes.length === 0) return null
      rawText = bytes.toString('utf8').trim()
    }
    if (!rawText) return null
    let jsonText = rawText
    if (!jsonText.startsWith('{')) {
      const decoded = Buffer.from(jsonText, 'base64').toString('utf8').trim()
      if (!decoded.startsWith('{')) return null
      jsonText = decoded
    }
    const parsed = JSON.parse(jsonText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const hbSec = Number(parsed?.options?.heartbeat_interval_s)
    const heartbeatIntervalMs =
      Number.isFinite(hbSec) && hbSec >= 5 && hbSec <= 60 ? Math.round(hbSec * 1000) : null
    const summaryParts = []
    const pick = (section, key, label = key) => {
      const val = parsed?.[section]?.[key]
      if (val !== undefined && val !== null && val !== '') summaryParts.push(`${label}=${val}`)
    }
    pick('encode', 'use_mlow_codec_v1', 'mlow')
    pick('encode', 'frame_ms')
    pick('encode', 'sample_rate', 'enc_sr')
    pick('encode', 'mlow_dec_cutoff_hz', 'cutoff')
    pick('audio_dev', 'force_swb', 'swb')
    pick('options', 'enable_48khz_rtp_clock', 'rtp48k')
    pick('options', 'heartbeat_interval_s', 'hb_s')
    pick('rc', 'maxfpp')
    pick('audio', 'run_eq_in_rx', 'rx_eq')
    pick('audio', 'run_rx_agc', 'rx_agc')
    return {
      raw: parsed,
      heartbeatIntervalMs,
      summary: summaryParts.join(', ')
    }
  } catch {
    return null
  }
}

export function canReregisterRelayInPlace(currentRelay, nextRelay) {
  if (!currentRelay || !nextRelay) return false
  if (currentRelay.ip !== nextRelay.ip || currentRelay.port !== nextRelay.port) return false
  const curRaw = Boolean(currentRelay.preferRawUdp)
  const nextRaw = Boolean(nextRelay.preferRawUdp)
  if (curRaw !== nextRaw) return false
  if (curRaw) {
    // Raw UDP legs authenticate per STUN Allocate packet, so token/key updates always work in place!
    return Boolean(nextRelay.relayToken && nextRelay.relayToken.length > 0)
  }
  // SCTP/DTLS legs can re-register in place on the existing DataChannel when ICE credentials stay intact.
  return (
    currentRelay.icePwd === nextRelay.icePwd &&
    currentRelay.iceUfrag === nextRelay.iceUfrag &&
    Boolean(nextRelay.relayToken && nextRelay.relayToken.length > 0)
  )
}

function findNode(root, tag) {
  if (!root || typeof root !== 'object') return null
  if (root.tag === tag) return root
  if (!Array.isArray(root.content)) return null
  for (const child of root.content) {
    const found = findNode(child, tag)
    if (found) return found
  }
  return null
}

function parseIndexedTokens(children, tagName) {
  const tokens = []
  for (const child of children || []) {
    if (!child || child.tag !== tagName) continue
    const bytes = toRawBytes(child.content)
    if (!bytes || bytes.length === 0) continue
    const rawId = child.attrs?.id
    const idx = rawId != null ? Number.parseInt(String(rawId), 10) : tokens.length
    if (!Number.isInteger(idx) || idx < 0 || idx >= 64) continue
    while (tokens.length <= idx) tokens.push(null)
    tokens[idx] = bytes
  }
  return tokens
}

function formatIpv6Bytes(bytes) {
  const parts = []
  for (let i = 0; i < 16; i += 2) {
    parts.push(bytes.readUInt16BE(i).toString(16))
  }
  return parts.join(':')
}

function parseTe2Addresses(bytes, protocol) {
  if (!bytes) return []
  if (bytes.length === 6) {
    return [
      {
        protocol,
        ip: `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`,
        isIpv6: false,
        port: bytes.readUInt16BE(4),
        rawAddressBytes: Buffer.from(bytes)
      }
    ]
  }
  if (bytes.length === 18) {
    return [
      {
        protocol,
        ip: formatIpv6Bytes(bytes.subarray(0, 16)),
        ipv6: bytes.subarray(0, 16),
        isIpv6: true,
        port: bytes.readUInt16BE(16),
        rawAddressBytes: Buffer.from(bytes)
      }
    ]
  }
  if (bytes.length === 24) {
    const v4 = bytes.subarray(0, 6)
    const v6 = bytes.subarray(6, 24)
    return [
      {
        protocol,
        ip: `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`,
        isIpv6: false,
        port: v4.readUInt16BE(4),
        rawAddressBytes: Buffer.from(v4)
      },
      {
        protocol,
        ip: formatIpv6Bytes(v6.subarray(0, 16)),
        ipv6: v6.subarray(0, 16),
        isIpv6: true,
        port: v6.readUInt16BE(16),
        rawAddressBytes: Buffer.from(v6)
      }
    ]
  }
  return []
}

export function encodeCallKeyPayload(rawEpoch32) {
  const keyBuf = Buffer.isBuffer(rawEpoch32) ? rawEpoch32 : Buffer.from(rawEpoch32)
  return encodeWAMessage({
    call: {
      callKey: keyBuf
    }
  })
}

export function decodeCallKeyPayload(plaintext) {
  const buf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext || [])
  if (buf.length === 0) return null

  const candidates = []
  const padLen = buf[buf.length - 1]
  if (padLen >= 1 && padLen <= 16 && padLen <= buf.length) {
    let validPad = true
    for (let i = buf.length - padLen; i < buf.length; i++) {
      if (buf[i] !== padLen) {
        validPad = false
        break
      }
    }
    if (validPad) {
      candidates.push(buf.subarray(0, buf.length - padLen))
    }
  }
  candidates.push(buf)

  for (const slice of candidates) {
    try {
      const decoded = proto.Message.decode(slice)
      const callKey = decoded?.call?.callKey
      if (callKey && callKey.length >= 32) {
        return Buffer.from(callKey.subarray(0, 32))
      }
    } catch {}
  }
  return null
}

export function summarizeCallAckNode(node) {
  if (!node || typeof node !== 'object') return String(node)
  const children = Array.isArray(node.content) ? node.content : []
  const describe = (c) => {
    if (!c || typeof c !== 'object') return typeof c
    const base = { tag: c.tag, attrs: c.attrs || {} }
    if (c.tag === 'relay' && Array.isArray(c.content)) {
      base.relayChildren = c.content.map((rc) => ({
        tag: rc?.tag,
        attrs: rc?.attrs || {},
        len: Buffer.isBuffer(rc?.content) || ArrayBuffer.isView(rc?.content)
          ? rc.content.byteLength
          : typeof rc?.content === 'string'
            ? rc.content.length
            : undefined
      }))
    } else if (Array.isArray(c.content)) {
      base.childTags = c.content.map((gc) => gc?.tag).filter(Boolean)
    }
    return base
  }
  return JSON.stringify({
    tag: node.tag,
    attrs: node.attrs || {},
    children: children.map(describe)
  })
}

export function parseRelayNode(rootNode, fallbackRelay = null) {
  const relayNode = findNode(rootNode, 'relay')
  if (!relayNode || !Array.isArray(relayNode.content)) return null

  const relayTokens = parseIndexedTokens(relayNode.content, 'token')
  const authTokens = parseIndexedTokens(relayNode.content, 'auth_token')
  const keyNode = relayNode.content.find((c) => c?.tag === 'key')
  const rawKeyBytes = toRawBytes(keyNode?.content)

  let integrityKey = fallbackRelay?.integrityKey || null
  let icePwd = fallbackRelay?.icePwd || ''
  const hasKey = Boolean(rawKeyBytes && rawKeyBytes.length > 0)
  if (hasKey) {
    integrityKey = rawKeyBytes
    const isPrintableAscii = rawKeyBytes.every((b) => b >= 0x21 && b <= 0x7e)
    icePwd = isPrintableAscii ? rawKeyBytes.toString('ascii') : rawKeyBytes.toString('base64')
  }

  const endpoints = []
  const hasToken = relayTokens.some(Boolean)
  const hasAuthToken = authTokens.some(Boolean)
  for (const child of relayNode.content) {
    if (child?.tag !== 'te2' && child?.tag !== 'te') continue
    const bytes = toRawBytes(child.content)
    const protoNum = Number.parseInt(String(child.attrs?.protocol ?? '0'), 10) || 0
    const parsedAddrs = parseTe2Addresses(bytes, protoNum)
    if (parsedAddrs.length === 0) continue

    const tokenId = Number.parseInt(String(child.attrs?.token_id ?? child.attrs?.xtoken_id ?? '0'), 10) || 0
    const hasAuthAttr = child.attrs?.auth_token_id != null && String(child.attrs.auth_token_id).trim() !== ''
    const authTokenId = hasAuthAttr ? Number.parseInt(String(child.attrs.auth_token_id), 10) : 0
    const relayToken = relayTokens[tokenId] || (!hasToken ? fallbackRelay?.relayToken || null : null)
    if (!relayToken || relayToken.length === 0) continue

    const ownAuthToken =
      hasAuthToken && Number.isInteger(authTokenId) && authTokenId >= 0 && authTokens[authTokenId]
        ? authTokens[authTokenId]
        : null
    // Never copy a stale auth_token from a previous relay IP onto an authless group_update reissue;
    // keep relayToken as fallback ufrag only when an SCTP fallback is ever needed, and mark preferRawUdp.
    const authToken = ownAuthToken || relayToken
    const relayId = Number.parseInt(String(child.attrs?.relay_id ?? '0'), 10) || 0
    const rawRtt = child.attrs?.c2r_rtt != null ? Number.parseInt(String(child.attrs.c2r_rtt), 10) : null
    const c2rRtt = Number.isFinite(rawRtt) ? rawRtt : null

    for (const parsedAddr of parsedAddrs) {
      if (!parsedAddr?.ip) continue
      endpoints.push({
        ip: parsedAddr.ip,
        isIpv6: Boolean(parsedAddr.isIpv6),
        port: parsedAddr.port,
        protocol: parsedAddr.protocol,
        relayId,
        c2rRtt,
        tokenId,
        authTokenId: Number.isInteger(authTokenId) && authTokenId >= 0 ? authTokenId : tokenId,
        hasExplicitAuthToken: Boolean(ownAuthToken),
        isFna: String(child.attrs?.is_fna || '') === '1',
        relayName: child.attrs?.relay_name || '',
        rawAddressBytes: parsedAddr.rawAddressBytes || null,
        relayToken,
        authToken: authToken || Buffer.alloc(0),
        iceUfrag: (authToken && authToken.length > 0 ? authToken : relayToken).toString('base64')
      })
    }
  }

  if (endpoints.length === 0) return null

  // When a relay descriptor carries NO <auth_token> (e.g. <group_update> SFU reissue), zapo dials it over
  // Raw UDP on its advertised port (3478) sorted by lowest c2r_rtt instead of forcing DTLS/SCTP port 3480.
  const preferRawUdp = !hasAuthToken || process.env.VOIP_PREFER_RAW_UDP === '1'

  endpoints.sort((a, b) => {
    const aScore =
      (a.isIpv6 ? 500 : 0) +
      (a.isFna ? 100 : 0) +
      (a.protocol === 0 ? 0 : 20) +
      (preferRawUdp
        ? (a.port === 3478 ? 0 : a.port === 3480 ? 1 : 5)
        : (a.port === 3480 ? 0 : a.port === 3478 ? 1 : 5))
    const bScore =
      (b.isIpv6 ? 500 : 0) +
      (b.isFna ? 100 : 0) +
      (b.protocol === 0 ? 0 : 20) +
      (preferRawUdp
        ? (b.port === 3478 ? 0 : b.port === 3480 ? 1 : 5)
        : (b.port === 3480 ? 0 : b.port === 3478 ? 1 : 5))
    if (aScore !== bScore) return aScore - bScore
    return (a.c2rRtt ?? Number.POSITIVE_INFINITY) - (b.c2rRtt ?? Number.POSITIVE_INFINITY)
  })

  const best = endpoints[0]
  const rawSelfPid = relayNode.attrs?.self_pid != null ? Number.parseInt(String(relayNode.attrs.self_pid), 10) : null
  const selfPid = Number.isInteger(rawSelfPid) ? rawSelfPid : (fallbackRelay?.selfPid ?? null)
  const rawWarpLen = relayNode.attrs?.warp_mi_tag_len != null
    ? Number.parseInt(String(relayNode.attrs.warp_mi_tag_len), 10)
    : null
  const warpMiTagLen = Number.isInteger(rawWarpLen) && rawWarpLen >= 1 && rawWarpLen <= 20
    ? rawWarpLen
    : (fallbackRelay?.warpMiTagLen ?? 4)

  return {
    ip: best.ip,
    isIpv6: Boolean(best.isIpv6),
    port: best.port,
    endpoints,
    relayToken: best.relayToken,
    authToken: best.authToken,
    iceUfrag: best.iceUfrag,
    icePwd,
    integrityKey,
    selfPid,
    warpMiTagLen,
    uuid: relayNode.attrs?.uuid || fallbackRelay?.uuid || '',
    hasKey,
    hasToken,
    hasAuthToken,
    preferRawUdp
  }
}

export function parseGroupInfoNode(rootNode, fallbackActionAttrs = {}) {
  const groupInfo = findNode(rootNode, 'group_info')
  if (!groupInfo) return null

  const attrs = groupInfo.attrs || {}
  const callId = attrs['call-id'] || fallbackActionAttrs['call-id'] || ''
  const callCreator = attrs['call-creator'] || fallbackActionAttrs['call-creator'] || ''
  const groupJid = attrs['group-jid'] || fallbackActionAttrs['group-jid'] || ''
  const connectedLimit = Number.parseInt(String(attrs['connected-limit'] ?? attrs.connected_limit ?? '0'), 10) || 0
  const joinable = attrFlag(attrs.joinable)

  const content = Array.isArray(groupInfo.content) ? groupInfo.content : []
  const userNodes = content.filter((n) => n?.tag === 'user' && n.attrs?.jid)
  const participantNodes = userNodes.length > 0 ? [] : content.filter((n) => n?.tag === 'participant' && n.attrs?.jid)
  const listedNodes = userNodes.length > 0 ? userNodes : participantNodes

  let highestParticipantTx = 0
  let anyParticipantRekey = false
  const participants = []

  for (const userNode of listedNodes) {
    const uAttrs = userNode.attrs || {}
    const reason = uAttrs.reason || uAttrs.error || null
    const nacked = Boolean(reason)
    const tosNotAccepted = attrFlag(uAttrs.tos_not_accepted)
    const pRekey = attrFlag(uAttrs.rekey)
    if (pRekey) anyParticipantRekey = true
    const pTx = Number.parseInt(String(uAttrs['transaction-id'] ?? '0'), 10) || 0
    if (pTx > highestParticipantTx) highestParticipantTx = pTx

    const devices = []
    for (const devNode of userNode.content || []) {
      if (devNode?.tag !== 'device' || !devNode.attrs?.jid) continue
      const pidRaw = devNode.attrs.pid
      const pid = pidRaw != null && /^\d+$/.test(String(pidRaw)) ? Number.parseInt(String(pidRaw), 10) : null
      devices.push({
        jid: devNode.attrs.jid,
        pid,
        platform: devNode.attrs.platform || null,
        state: devNode.attrs.state || null
      })
    }

    if (devices.length === 0 && !nacked) {
      devices.push({
        jid: uAttrs.jid,
        pid: null,
        platform: null,
        state: uAttrs.state || null
      })
    }

    participants.push({
      jid: uAttrs.jid,
      state: uAttrs.state || null,
      nacked,
      reason,
      tosNotAccepted,
      rekey: pRekey,
      transactionId: pTx,
      devices
    })
  }

  const transactionId =
    Number.parseInt(String(attrs['transaction-id'] ?? '0'), 10) ||
    Number.parseInt(String(fallbackActionAttrs['transaction-id'] ?? '0'), 10) ||
    highestParticipantTx ||
    0

  const rekeyRequested =
    attrFlag(attrs.rekey) ||
    attrFlag(fallbackActionAttrs.rekey) ||
    anyParticipantRekey

  return {
    callId,
    callCreator,
    groupJid,
    transactionId,
    connectedLimit,
    rekeyRequested,
    joinable,
    hasParticipantNodes: listedNodes.length > 0,
    participants
  }
}

export function parseEncRekeyNode(childNode) {
  if (!childNode || childNode.tag !== 'enc_rekey') return null
  const attrs = childNode.attrs || {}
  const callId = attrs['call-id'] || ''
  const callCreator = attrs['call-creator'] || ''
  const transactionId = Number.parseInt(String(attrs['transaction-id'] ?? '0'), 10) || 0

  const encNode = Array.isArray(childNode.content)
    ? childNode.content.find((c) => c?.tag === 'enc')
    : null
  if (!encNode) return null

  const encType = encNode.attrs?.type || 'msg'
  const ciphertext = toRawBytes(encNode.content)
  if (!callId || !ciphertext || ciphertext.length === 0) return null

  const retryCount = Number.parseInt(String(encNode.attrs?.count ?? '0'), 10) || 0
  return {
    callId,
    callCreator,
    transactionId,
    encType,
    ciphertext,
    retryCount
  }
}

export function buildGroupVoiceChatOffer({
  callId,
  stanzaId,
  callCreator,
  groupJid,
  selfUserJid,
  selfDeviceJid,
  remoteUserEntries = [],
  phash = null
}) {
  const wireCreator = toWireDeviceJid(callCreator)
  const wireSelfDevice = toWireDeviceJid(selfDeviceJid)
  const userNodes = [
    {
      tag: 'user',
      attrs: { jid: selfUserJid },
      content: [
        {
          tag: 'device',
          attrs: { jid: wireSelfDevice },
          content: [
            {
              tag: 'capability',
              attrs: { ver: '1' },
              content: CAPABILITY_OFFER
            }
          ]
        }
      ]
    }
  ]

  for (const entry of remoteUserEntries.slice(0, 1)) {
    const devJids = Array.isArray(entry.devices) && entry.devices.length > 0 ? entry.devices : [entry.jid]
    userNodes.push({
      tag: 'user',
      attrs: { jid: entry.jid },
      content: devJids.map((devJid) => ({
        tag: 'device',
        attrs: { jid: toWireDeviceJid(devJid) }
      }))
    })
  }

  const groupInfoAttrs = phash ? { phash } : {}
  const offerContent = [
    { tag: 'audio', attrs: { enc: 'opus', rate: '8000' } },
    { tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
    { tag: 'silence', attrs: { reason: 'vc_init' } },
    { tag: 'net', attrs: { medium: '3' } },
    { tag: 'group_info', attrs: groupInfoAttrs, content: userNodes }
  ]

  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'offer',
        attrs: {
          'call-id': callId,
          'call-creator': wireCreator,
          'group-jid': groupJid,
          lightweight: '1'
        },
        content: offerContent
      }
    ]
  }
}

export function buildActiveGroupPreaccept({ callId, callCreator, stanzaId }) {
  const wireCreator = toWireDeviceJid(callCreator)
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'preaccept',
        attrs: { 'call-id': callId, 'call-creator': wireCreator },
        content: [
          { tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
          { tag: 'encopt', attrs: { keygen: '2' } },
          { tag: 'capability', attrs: { ver: '1' }, content: CAPABILITY_PREACCEPT }
        ]
      }
    ]
  }
}

export function buildGroupTransport({
  callId,
  callCreator,
  stanzaId,
  messageType = '1',
  p2pCandRound = '1'
}) {
  const wireCreator = toWireDeviceJid(callCreator)
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'transport',
        attrs: {
          'call-id': callId,
          'call-creator': wireCreator,
          'transport-message-type': String(messageType),
          'p2p-cand-round': String(p2pCandRound)
        },
        content: [{ tag: 'net', attrs: { medium: '3', protocol: '0' } }]
      }
    ]
  }
}

export function buildActiveGroupAccept({ callId, callCreator, stanzaId }) {
  const wireCreator = toWireDeviceJid(callCreator)
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'accept',
        attrs: { 'call-id': callId, 'call-creator': wireCreator },
        content: [
          { tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
          { tag: 'net', attrs: { medium: '3' } },
          { tag: 'encopt', attrs: { keygen: '2' } }
        ]
      }
    ]
  }
}

export function buildGroupEncRekey({
  callId,
  callCreator,
  stanzaId,
  toDeviceJid,
  transactionId,
  encType,
  ciphertext,
  deviceIdentity = null
}) {
  const wireCreator = toWireDeviceJid(callCreator)
  const wireTo = toWireDeviceJid(toDeviceJid)
  const children = [
    { tag: 'encopt', attrs: { keygen: '2' } },
    { tag: 'enc', attrs: { v: '2', type: encType, count: '0' }, content: Buffer.from(ciphertext) }
  ]
  if (deviceIdentity && deviceIdentity.length > 0) {
    children.push({ tag: 'device-identity', attrs: {}, content: Buffer.from(deviceIdentity) })
  }

  return {
    tag: 'call',
    attrs: { to: wireTo, id: stanzaId },
    content: [
      {
        tag: 'enc_rekey',
        attrs: {
          'call-id': callId,
          'call-creator': wireCreator,
          'transaction-id': String(transactionId)
        },
        content: children
      }
    ]
  }
}

export function buildEncRekeyReceipt({ to, stanzaId, callId, callCreator }) {
  return {
    tag: 'receipt',
    attrs: { to, id: stanzaId },
    content: [
      {
        tag: 'enc_rekey',
        attrs: {
          'call-id': callId,
          'call-creator': callCreator
        }
      }
    ]
  }
}

export function buildEncRekeyRetryReceipt({ to, stanzaId, callId, callCreator, count = 1, registrationId = 0 }) {
  const regBuf = Buffer.alloc(4)
  regBuf.writeUInt32BE(registrationId >>> 0, 0)
  return {
    tag: 'receipt',
    attrs: { to, id: stanzaId, type: 'enc_rekey_retry' },
    content: [
      {
        tag: 'enc_rekey',
        attrs: {
          'call-creator': callCreator,
          'call-id': callId,
          count: String(count)
        }
      },
      {
        tag: 'registration',
        attrs: {},
        content: regBuf
      }
    ]
  }
}

export function buildTypedCallAck(node, actionType) {
  return {
    tag: 'ack',
    attrs: {
      to: node.attrs?.from,
      id: node.attrs?.id,
      class: 'call',
      type: actionType
    }
  }
}

const VALID_WIRE_TERMINATE_REASONS = new Set([
  'timeout',
  'accepted_elsewhere',
  'rejected_elsewhere',
  'group_call_ended'
])

export function buildGroupTerminate({ callId, callCreator, stanzaId, reason = null, durationMs = null }) {
  const attrs = {
    'call-id': callId,
    'call-creator': toWireDeviceJid(callCreator)
  }
  if (Number.isFinite(durationMs) && durationMs >= 0) {
    const ms = String(Math.floor(durationMs))
    attrs.duration = ms
    attrs.audio_duration = ms
  }
  const cleanReason = typeof reason === 'string' ? reason.trim().toLowerCase() : ''
  if (cleanReason && VALID_WIRE_TERMINATE_REASONS.has(cleanReason)) {
    attrs.reason = cleanReason
  }
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [{ tag: 'terminate', attrs }]
  }
}

export function buildGroupMute({ callId, callCreator, stanzaId, muted }) {
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'mute_v2',
        attrs: {
          'call-id': callId,
          'call-creator': toWireDeviceJid(callCreator),
          'mute-state': muted ? '1' : '0'
        }
      }
    ]
  }
}

export function buildCallHeartbeat({ callId, callCreator, stanzaId }) {
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'heartbeat',
        attrs: {
          'call-id': callId,
          'call-creator': toWireDeviceJid(callCreator)
        }
      }
    ]
  }
}

export function buildRelayLatencyStanza({
  callId,
  callCreator,
  stanzaId,
  relayName,
  latencyMs = 0,
  addressBytes = null
}) {
  const encodedLatency = String(0x2000000 + Math.max(0, Math.round(Number(latencyMs) || 0)))
  const teNode = {
    tag: 'te',
    attrs: {
      latency: encodedLatency,
      relay_name: relayName
    },
    ...(addressBytes ? { content: Buffer.from(addressBytes) } : {})
  }
  return {
    tag: 'call',
    attrs: { to: `${callId}@call`, id: stanzaId },
    content: [
      {
        tag: 'relaylatency',
        attrs: {
          'call-id': callId,
          'call-creator': toWireDeviceJid(callCreator)
        },
        content: [teNode]
      }
    ]
  }
}

export async function forceTerminateGroupCall(sock, { callId, callCreator, reason = null, durationMs = null }) {
  if (!sock?.ws?.isOpen || !callId || !callCreator) return false
  try {
    const stanzaId = sock.generateMessageTag()
    await sock.sendNode(
      buildGroupTerminate({
        callId,
        callCreator,
        stanzaId,
        reason,
        durationMs
      })
    )
    return true
  } catch {
    return false
  }
}

function resolveSelfLids(sock) {
  const rawLid = sock?.authState?.creds?.me?.lid || sock?.user?.lid || ''
  const rawPn = sock?.authState?.creds?.me?.id || sock?.user?.id || ''
  const cleanPn = String(rawPn).trim()
  const barePn = cleanPn ? jidNormalizedUser(cleanPn) : ''
  const devicePn = cleanPn ? toCanonicalDeviceJid(cleanPn) : ''
  if (!rawLid) return { deviceLid: '', wireDeviceLid: '', bareLid: '', devicePn, barePn }
  const clean = String(rawLid).trim()
  const bare = jidNormalizedUser(clean)
  const deviceLid = toCanonicalDeviceJid(clean)
  const wireDeviceLid = clean.replace(/:0@/, '@')
  return { deviceLid, wireDeviceLid, bareLid: bare, devicePn, barePn }
}

function isSameDevice(a, b) {
  if (!a || !b) return false
  return toCanonicalDeviceJid(a) === toCanonicalDeviceJid(b)
}

function getRelayEndpointKey(relay) {
  if (!relay) return ''
  return `${relay.ip}:${relay.port}:${relay.iceUfrag}:${relay.icePwd}:${relay.uuid || ''}`
}

function normalizeCallIdKey(id) {
  return String(id || '').trim().toLowerCase()
}

/**
 * Manages one active Group Voice Chat signaling session backed by native Go `voip-core`
 * with Make-Before-Break dual-slot SFU migration and tolerant parallel Signal rekeying.
 */
export class GroupCallSessionV3 extends EventEmitter {
  constructor(
    manager,
    { callId, callCreator, groupJid, direction, relay, groupInfo, voipSettings = null, sidecarFactory = null }
  ) {
    super()
    this.manager = manager
    this.sock = manager.sock
    this.logger = manager.logger
    this.callId = callId
    this.callCreator = callCreator
    this.groupJid = groupJid
    this.direction = direction
    this.status = direction === 'outgoing' ? CallStatus.Offering : CallStatus.Connecting
    this.explicitStop = false
    this.muted = false

    const { deviceLid, bareLid, devicePn, barePn } = resolveSelfLids(this.sock)
    this.selfDeviceLid = deviceLid
    this.selfBareLid = bareLid
    this.selfDevicePn = devicePn
    this.selfBarePn = barePn

    this.relay = relay || null
    this.relayKeySignature = getRelayEndpointKey(relay)
    this.relayWaiters = []
    this.participants = []
    this.lastGroupTxId = 0
    this.lastRekeyTxId = 0
    this.owedRekey = Boolean(groupInfo?.rekeyRequested && (!groupInfo.transactionId || groupInfo.transactionId === 0))
    this.deferredRekeyTxId = 0
    this.lastInstalledEpoch = null
    this.lastInstalledEpochTx = 0
    this.deadDeviceCooldown = new Map()
    this.keyedDeviceJids = new Set()
    this.rekeyQueue = Promise.resolve()

    // Native Go sidecar + TCP Opus feeder state
    this.sidecarFactory = sidecarFactory
    this.sidecar = null
    this.sidecarInitialized = false
    this.feeder = null
    this.relayTxSeq = 0
    this.primaryConnected = false
    this.pendingStandbyTxId = 0
    this.pendingPrimaryPromise = null
    this.heartbeatInterval = null
    this.heartbeatIntervalMs = voipSettings?.heartbeatIntervalMs || 10_000
    this.voipSettingsLogged = false
    this.initialMuteAnnounced = false
    this.lastMuteAnnounceAt = 0
    this.createdAt = Date.now()
    this.mediaDiagTimer = null
    this.mediaDiagDone = false
    this.rtpFlowLogged = false
    this.announcedRelayNames = new Set()
    this.inPlaceRedialAttempted = false
    this.redialingInPlace = false
    this.terminateSent = false
    this.ended = false
    this.endReason = null
    this.lastRelayError = ''
    this.newDeviceShareTimer = null
    this.incomingEpochFallbackTimer = null

    if (voipSettings) {
      this.applyVoipSettings(voipSettings)
    }
    if (groupInfo) {
      this.applyGroupSnapshot(groupInfo, { suppressRekey: false })
    }
  }

  applyVoipSettings(settings) {
    if (!settings || this.ended) return
    if (!this.voipSettingsLogged && settings.summary) {
      this.voipSettingsLogged = true
      this.logger?.info?.(`[PlayCall] Server voip_settings: ${settings.summary}`)
    }
    if (settings.heartbeatIntervalMs && settings.heartbeatIntervalMs !== this.heartbeatIntervalMs) {
      this.heartbeatIntervalMs = settings.heartbeatIntervalMs
      if (this.heartbeatInterval) {
        this.startHeartbeatLoop()
      }
    }
  }

  notifyRelayReady() {
    if (!this.relay || this.relayWaiters.length === 0) return
    const waiters = this.relayWaiters.splice(0, this.relayWaiters.length)
    for (const resolve of waiters) {
      try {
        resolve(this.relay)
      } catch {}
    }
  }

  waitForRelay(timeoutMs = 3500) {
    if (this.relay) return Promise.resolve(this.relay)
    if (this.ended) return Promise.resolve(null)
    return new Promise((resolve) => {
      let settled = false
      const done = (val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const idx = this.relayWaiters.indexOf(onRelay)
        if (idx >= 0) this.relayWaiters.splice(idx, 1)
        resolve(val)
      }
      const onRelay = (r) => done(r || this.relay || null)
      const timer = setTimeout(() => done(this.relay || null), timeoutMs)
      timer.unref?.()
      this.relayWaiters.push(onRelay)
    })
  }

  announceMuteState({ force = false } = {}) {
    if (this.ended || !this.sock?.ws?.isOpen) return
    const now = Date.now()
    if (!force && now - this.lastMuteAnnounceAt < 1500) return
    this.initialMuteAnnounced = true
    this.lastMuteAnnounceAt = now
    const stanzaId = this.sock.generateMessageTag()
    void this.sock
      .sendNode(
        buildGroupMute({
          callId: this.callId,
          callCreator: this.callCreator,
          stanzaId,
          muted: this.muted
        })
      )
      .catch(() => {})
  }

  get id() {
    return this.callId
  }

  get state() {
    return { status: this.status, endReason: this.endReason }
  }

  isSelfJid(jid) {
    if (!jid) return false
    if (isSameDevice(jid, this.selfDeviceLid) || isSameDevice(jid, this.selfDevicePn)) return true
    const bare = jidNormalizedUser(String(jid))
    return (Boolean(this.selfBareLid) && bare === this.selfBareLid) || (Boolean(this.selfBarePn) && bare === this.selfBarePn)
  }

  get connectedParticipants() {
    return this.participants.filter((p) => {
      if (isParticipantLeaving(p)) return false
      if (p.state === 'connected') return true
      if (Array.isArray(p.devices) && p.devices.some((d) => d?.state === 'connected')) return true
      if (!p.state && Array.isArray(p.devices) && p.devices.some((d) => d?.pid != null)) return true
      return false
    })
  }

  getActiveRemotePids() {
    const pids = new Set()
    const selfPid = this.relay?.selfPid
    for (const participant of this.participants) {
      if (isParticipantLeaving(participant)) continue
      if (this.isSelfJid(participant.jid)) continue
      for (const dev of participant.devices || []) {
        if (dev.pid == null) continue
        if (selfPid != null && dev.pid === selfPid) continue
        if (this.isSelfJid(dev.jid)) continue
        pids.add(dev.pid)
      }
    }
    return [...pids]
  }

  getConnectedRemoteDevices() {
    const out = []
    const seen = new Set()
    for (const participant of this.connectedParticipants) {
      if (participant.tosNotAccepted) continue
      if (this.isSelfJid(participant.jid)) continue
      const devices = Array.isArray(participant.devices) ? participant.devices : []
      for (const dev of devices) {
        if (dev?.state && LEAVING_PARTICIPANT_STATES.has(String(dev.state).toLowerCase())) continue
        const rawJid = dev?.jid
        if (!rawJid) continue
        const canonical = toCanonicalDeviceJid(rawJid)
        if (!canonical || seen.has(canonical)) continue
        if (isHostedPnUser(rawJid) || isHostedLidUser(rawJid) || jidDecode(rawJid)?.device === 99) continue
        if (this.isSelfJid(rawJid)) continue
        seen.add(canonical)
        out.push({ jid: rawJid, canonicalJid: canonical, pid: dev.pid ?? null })
      }
    }
    return out
  }

  async startSidecarAndConnectPrimary() {
    if (this.ended || !this.relay) return false
    const client = this.sidecarFactory
      ? this.sidecarFactory()
      : new VoipSidecarClient({ logger: this.logger })
    this.sidecar = client

    client.on('relay_answered', (evt) => {
      if (this.ended || this.sidecar !== client) return
      this.sendRelayLatencyForEvent(evt)
    })

    client.on('relay_allocated', (evt) => {
      if (this.ended || this.sidecar !== client) return
      const transport = evt.transport || 'sctp'
      if (evt.slot === 'standby' && evt.txId === this.pendingStandbyTxId) {
        this.pendingStandbyTxId = 0
        this.logger?.info?.(
          `[PlayCall] Make-Before-Break standby siap (${evt.ip}:${evt.port}, ${evt.rttMs}ms, transport=${transport}) -> switch_relay_atomic`
        )
        client.switchRelayAtomic({ fromSlot: 'primary', toSlot: 'standby' })
      } else if (evt.slot === 'primary') {
        this.primaryConnected = true
        this.logger?.info?.(`[PlayCall] Sidecar relay primary allocated (${evt.ip}:${evt.port}, ${evt.rttMs}ms, transport=${transport})`)
        this.scheduleMediaDiagnostic()
      }
      this.sendRelayLatencyForEvent(evt)
    })

    client.on('relay_switched', (evt) => {
      if (this.ended || this.sidecar !== client) return
      this.logger?.info?.(`[PlayCall] SFU handover selesai <5ms (${evt.ip}:${evt.port}, transport=${evt.transport || 'sctp'})`)
    })

    client.on('relay_reregistered', (evt) => {
      if (this.ended || this.sidecar !== client) return
      this.logger?.info?.(
        `[PlayCall] In-place relay re-register selesai (${evt.ip}:${evt.port}, transport=${evt.transport || 'sctp'})`
      )
    })

    client.on('relay_failback', (evt) => {
      if (this.ended || this.sidecar !== client) return
      this.logger?.warn?.(`[PlayCall] Failback otomatis ke relay lama (${evt.ip}:${evt.port}, transport=${evt.transport || 'sctp'})`)
    })

    client.on('stats', (evt) => {
      if (this.ended || this.sidecar !== client) return
      const tx = Number(evt?.packetsSent || 0)
      if (!this.rtpFlowLogged && tx > 0) {
        this.rtpFlowLogged = true
        this.logger?.info?.(
          `[PlayCall] Audio RTP mengalir (relay=${evt?.activeRelay || '-'}, transport=${evt?.activeTransport || 'sctp'}, tx=${tx}, rx=${Number(evt?.packetsReceived || 0)}, drop=${Number(evt?.packetsDropped || 0)})`
        )
      }
    })

    client.on('relay_error', (evt) => {
      if (this.ended || this.sidecar !== client) return
      this.lastRelayError = `${evt.code || 'ERR'}:${evt.reason || 'relay_error'}`
      this.logger?.warn?.(`[PlayCall] Sidecar relay error [${evt.slot}]: ${this.lastRelayError}`)
      if (evt.slot === 'primary' && this.primaryConnected && !this.explicitStop) {
        if (!this.inPlaceRedialAttempted && !this.redialingInPlace && this.relay) {
          this.inPlaceRedialAttempted = true
          this.redialingInPlace = true
          this.logger?.warn?.('[PlayCall] Mencoba redial primary relay in-place 1x sebelum terminasi...')
          void this.dialSlotAndWait('primary', this.relay, 8_000)
            .then((ok) => {
              this.redialingInPlace = false
              if (ok && !this.ended) {
                this.logger?.info?.('[PlayCall] Redial primary relay in-place berhasil.')
                return
              }
              if (!this.ended && !this.explicitStop) {
                this.finish({ by: 'media', reason: evt.reason || 'relay_disconnected' })
              }
            })
            .catch(() => {
              this.redialingInPlace = false
              if (!this.ended && !this.explicitStop) {
                this.finish({ by: 'media', reason: evt.reason || 'relay_disconnected' })
              }
            })
          return
        }
        if (this.redialingInPlace) return
        this.finish({ by: 'media', reason: evt.reason || 'relay_disconnected' })
      }
    })

    client.on('exit', ({ code }) => {
      if (!this.ended && !this.explicitStop) {
        this.finish({ by: 'media', reason: `sidecar_exit_${code ?? 'err'}` })
      }
    })

    const ready = await client.start(5000)
    if (this.ended) {
      await client.stopSession('ended_early')
      return false
    }

    const feeder = new OpusTcpFeeder({
      audioPort: ready.audioPort,
      authTokenBytes: ready.authTokenBytes,
      sidecar: client
    })
    await feeder.connect(4000)
    if (this.ended) {
      feeder.close()
      await client.stopSession('ended_early')
      return false
    }
    this.feeder = feeder
    feeder.on('trackEnded', () => {
      if (!this.ended) this.emit('trackEnded')
    })

    client.initSession({
      callId: this.callId,
      selfLid: this.selfDeviceLid,
      epochKeyB64: this.lastInstalledEpoch ? this.lastInstalledEpoch.toString('base64') : '',
      warpMiTagLen: this.relay.warpMiTagLen || 4
    })
    this.sidecarInitialized = true

    const ok = await this.dialSlotAndWait('primary', this.relay)
    if (ok && !this.ended) {
      this.startHeartbeatLoop()
      if (!this.initialMuteAnnounced) {
        this.announceMuteState({ force: true })
      }
      if (this.direction === 'incoming' && !this.lastInstalledEpoch && !this.incomingEpochFallbackTimer) {
        this.incomingEpochFallbackTimer = setTimeout(() => {
          this.incomingEpochFallbackTimer = null
          if (this.ended || this.lastInstalledEpoch) return
          const targets = this.getConnectedRemoteDevices()
          if (targets.length === 0) return
          const tx = Math.max(1, this.lastGroupTxId || 1)
          this.logger?.info?.(
            `[PlayCall] Tidak menerima enc_rekey dalam 1.8s setelah join; mengirim epoch key tx=${tx} ke ${targets.length} perangkat`
          )
          this.rekeyQueue = this.rekeyQueue
            .then(() => this.fanoutGroupEpoch(tx, targets))
            .catch(() => {})
        }, 1800)
        this.incomingEpochFallbackTimer.unref?.()
      }
      if (this.status === CallStatus.Offering || this.status === CallStatus.Connecting) {
        this.setStatus(this.lastInstalledEpoch ? CallStatus.Active : CallStatus.Ringing)
      }
    }
    return ok
  }

  dialSlotAndWait(slot, relayInfo, timeoutMs = 10_000) {
    if (this.ended || !this.sidecar || !relayInfo) return Promise.resolve(false)
    const txId = ++this.relayTxSeq
    if (slot === 'standby') {
      this.pendingStandbyTxId = txId
    }

    const endpoints = Array.isArray(relayInfo.endpoints) && relayInfo.endpoints.length > 0
      ? relayInfo.endpoints
      : [relayInfo]

    return new Promise((resolve) => {
      let settled = false
      const finish = (val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.sidecar?.off?.('relay_allocated', onAllocated)
        this.sidecar?.off?.('relay_error', onError)
        resolve(val)
      }

      const onAllocated = (evt) => {
        if (evt.slot === slot && evt.txId === txId) finish(true)
      }
      const onError = (evt) => {
        if (evt.slot === slot && evt.txId === txId) finish(false)
      }

      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()

      this.sidecar.on('relay_allocated', onAllocated)
      this.sidecar.on('relay_error', onError)

      this.sidecar.connectRelay({
        slot,
        txId,
        endpoints,
        keyB64: relayInfo.integrityKey ? Buffer.from(relayInfo.integrityKey).toString('base64') : '',
        icePwd: relayInfo.icePwd || '',
        selfPid: relayInfo.selfPid ?? 0,
        participantPids: this.getActiveRemotePids(),
        ...(relayInfo.pinnedFingerprint ? { pinnedFingerprint: relayInfo.pinnedFingerprint } : {}),
        ...(relayInfo.preferRawUdp && !relayInfo.pinnedFingerprint ? { preferRawUdp: true } : {})
      })
    })
  }

  sendRelayLatencyForEvent(evt) {
    if (this.ended || !this.sock?.ws?.isOpen || !this.relay) return
    const endpoints = Array.isArray(this.relay.endpoints) && this.relay.endpoints.length > 0
      ? this.relay.endpoints
      : [this.relay]
    const matched =
      (evt?.relayName && endpoints.find((ep) => ep?.relayName === evt.relayName)) ||
      (evt?.ip && endpoints.find((ep) => ep?.ip === evt.ip)) ||
      null
    const relayName = evt?.relayName || matched?.relayName || ''
    if (!relayName || this.announcedRelayNames.has(relayName)) return
    this.announcedRelayNames.add(relayName)
    const stanzaId = this.sock.generateMessageTag()
    const node = buildRelayLatencyStanza({
      callId: this.callId,
      callCreator: this.callCreator,
      stanzaId,
      relayName,
      latencyMs: evt?.rttMs ?? matched?.c2rRtt ?? 0,
      addressBytes: matched?.rawAddressBytes || null
    })
    void this.sock.sendNode(node).catch(() => {
      this.announcedRelayNames.delete(relayName)
    })
  }

  startHeartbeatLoop() {
    this.stopHeartbeatLoop()
    const intervalMs = Math.max(5_000, Math.min(60_000, Number(this.heartbeatIntervalMs) || 10_000))
    this.heartbeatInterval = setInterval(() => {
      if (this.ended || !this.sock?.ws?.isOpen) return
      const stanzaId = this.sock.generateMessageTag()
      void this.sock
        .sendNode(buildCallHeartbeat({ callId: this.callId, callCreator: this.callCreator, stanzaId }))
        .catch(() => {})
    }, intervalMs)
    this.heartbeatInterval.unref?.()
  }

  stopHeartbeatLoop() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = null
    }
  }

  setStatus(nextStatus) {
    if (this.status === nextStatus) return
    const prev = this.status
    this.status = nextStatus
    this.emit(nextStatus, prev, nextStatus)
    this.emit('stateChange', prev, nextStatus)
  }

  installEpochKey(rawEpoch32, epochTxId = 0, { source = 'local' } = {}) {
    if (!rawEpoch32 || rawEpoch32.length < 32) return 'invalid'
    const epochBuf = Buffer.from(rawEpoch32.subarray(0, 32))
    const tx = Number.isFinite(Number(epochTxId)) ? Number(epochTxId) : 0
    if (tx > 0 && this.lastInstalledEpochTx > 0) {
      if (tx < this.lastInstalledEpochTx) {
        return 'stale'
      }
      if (tx === this.lastInstalledEpochTx) {
        if (this.lastInstalledEpoch && this.lastInstalledEpoch.equals(epochBuf)) {
          return 'duplicate'
        }
        if (source === 'remote') {
          return 'conflict'
        }
      }
    }
    this.lastInstalledEpoch = epochBuf
    if (tx > this.lastInstalledEpochTx) {
      this.lastInstalledEpochTx = tx
    }
    if (this.sidecar && this.sidecarInitialized) {
      this.sidecar.setEpochKey({
        epochTxId: tx,
        keyB64: epochBuf.toString('base64')
      })
    }
    if (!this.ended) {
      this.setStatus(CallStatus.Active)
      this.scheduleMediaDiagnostic()
    }
    return 'applied'
  }

  scheduleMediaDiagnostic() {
    if (this.ended || this.mediaDiagTimer || this.mediaDiagDone || !this.primaryConnected || !this.lastInstalledEpoch) return
    this.mediaDiagTimer = setTimeout(() => {
      this.mediaDiagTimer = null
      if (this.ended || !this.sidecar) return
      this.mediaDiagDone = true
      const tx = Number(this.sidecar.packetsSent || 0)
      const rx = Number(this.sidecar.packetsReceived || 0)
      const drop = Number(this.sidecar.packetsDropped || 0)
      const msg = `[PlayCall] Diagnostik media 5s: relay=${this.sidecar.activeRelay || '-'}, transport=${this.sidecar.activeTransport || 'sctp'}, tx=${tx}, rx=${rx}, drop=${drop}, epochSet=${Boolean(this.lastInstalledEpoch)}, underruns=${Number(this.sidecar.underruns || 0)}, pids=[${this.getActiveRemotePids().join(',')}]`
      if (tx === 0 || rx === 0) {
        this.logger?.warn?.(msg)
      } else {
        this.logger?.info?.(msg)
      }
    }, 5_000)
    this.mediaDiagTimer.unref?.()
  }

  clearMediaDiagnostic() {
    if (this.mediaDiagTimer) {
      clearTimeout(this.mediaDiagTimer)
      this.mediaDiagTimer = null
    }
  }

  attachOpusStream(opusHandle) {
    if (this.ended) {
      opusHandle?.cleanup?.()
      return
    }
    if (!opusHandle) {
      this.feeder?.stopTrack?.()
      return
    }
    this.feeder?.attachTrack?.(opusHandle)
  }

  detachOpusStream() {
    this.feeder?.stopTrack?.()
  }

  applyGroupSnapshot(groupInfo, { relay = null, suppressRekey = false } = {}) {
    if (!groupInfo || this.ended) return

    const isStaleRoster = groupInfo.transactionId > 0 && groupInfo.transactionId < this.lastGroupTxId
    if (isStaleRoster && !groupInfo.rekeyRequested && !relay) {
      return
    }

    const prevConnected = new Set(this.connectedParticipants.map((p) => p.jid))
    const prevPidsKey = this.getActiveRemotePids().sort((a, b) => a - b).join(',')

    if (!isStaleRoster) {
      if (groupInfo.transactionId > 0) {
        this.lastGroupTxId = groupInfo.transactionId
      }
      if (groupInfo.hasParticipantNodes || (Array.isArray(groupInfo.participants) && groupInfo.participants.length > 0)) {
        this.participants = (groupInfo.participants || []).filter((p) => !isParticipantLeaving(p))
      }
    }

    const nextPids = this.getActiveRemotePids()
    const nextPidsKey = [...nextPids].sort((a, b) => a - b).join(',')

    if (relay) {
      const prevRelay = this.relay
      const nextSig = getRelayEndpointKey(relay)
      const tokenChanged =
        Boolean(relay.relayToken) &&
        (!prevRelay?.relayToken || !Buffer.from(prevRelay.relayToken).equals(Buffer.from(relay.relayToken)))
      const keyChanged =
        Boolean(relay.integrityKey) &&
        (!prevRelay?.integrityKey || !Buffer.from(prevRelay.integrityKey).equals(Buffer.from(relay.integrityKey)))
      const changed = nextSig !== this.relayKeySignature || tokenChanged || keyChanged
      this.relay = relay
      this.relayKeySignature = nextSig
      this.notifyRelayReady()
      if (changed && !this.ended && this.sidecar && this.primaryConnected) {
        if (canReregisterRelayInPlace(prevRelay, relay)) {
          this.logger?.info?.(
            `[PlayCall] Re-register relay in-place (${relay.ip}:${relay.port}, token=${relay.relayToken ? relay.relayToken.length : 0}B, mode=${relay.preferRawUdp ? 'raw_udp' : 'sctp'})`
          )
          this.sidecar.reregisterRelay({
            slot: 'primary',
            relayToken: relay.relayToken,
            keyB64: relay.integrityKey ? Buffer.from(relay.integrityKey).toString('base64') : '',
            participantPids: nextPids
          })
        } else {
          this.logger?.info?.(
            `[PlayCall] Make-Before-Break relay baru (${relay.ip}:${relay.port}, token=${relay.relayToken ? relay.relayToken.length : 0}B, mode=${relay.preferRawUdp ? 'raw_udp' : 'sctp'})`
          )
          const endpoints = Array.isArray(relay.endpoints) && relay.endpoints.length > 0 ? relay.endpoints : [relay]
          const txId = ++this.relayTxSeq
          this.pendingStandbyTxId = txId
          this.sidecar.connectRelay({
            slot: 'standby',
            txId,
            endpoints,
            keyB64: relay.integrityKey ? Buffer.from(relay.integrityKey).toString('base64') : '',
            icePwd: relay.icePwd || '',
            selfPid: relay.selfPid ?? 0,
            participantPids: nextPids,
            ...(relay.pinnedFingerprint ? { pinnedFingerprint: relay.pinnedFingerprint } : {}),
            ...(relay.preferRawUdp && !relay.pinnedFingerprint ? { preferRawUdp: true } : {})
          })
        }
      }
    }
    if (nextPidsKey !== prevPidsKey && this.sidecar && this.sidecarInitialized) {
      this.logger?.info?.(`[PlayCall] SFU PIDs diperbarui: [${nextPids.join(',')}]`)
      this.sidecar.refreshAllocate({ slot: 'primary', participantPids: nextPids })
    }

    const nextConnected = new Set(this.connectedParticipants.map((p) => p.jid))
    let anyRemoteArrived = false
    for (const p of this.connectedParticipants) {
      if (!prevConnected.has(p.jid)) {
        if (!this.isSelfJid(p.jid)) anyRemoteArrived = true
        this.emit('participantJoin', p)
      }
    }
    if (anyRemoteArrived && this.primaryConnected) {
      this.announceMuteState()
    }
    for (const jid of prevConnected) {
      if (!nextConnected.has(jid)) {
        this.emit('participantLeave', { jid })
      }
    }
    // Prune departed devices from keyedDeviceJids so if a user leaves and rejoins later, they get keyed again!
    const currentDeviceCanonicalSet = new Set(this.getConnectedRemoteDevices().map((d) => d.canonicalJid))
    for (const kJid of [...this.keyedDeviceJids]) {
      if (!currentDeviceCanonicalSet.has(kJid)) {
        this.keyedDeviceJids.delete(kJid)
      }
    }
    this.emit('rosterUpdate', groupInfo)

    if (groupInfo.rekeyRequested && groupInfo.transactionId === 0) {
      this.owedRekey = true
    }

    const targetDevices = this.getConnectedRemoteDevices()
    const effectiveTx = groupInfo.transactionId || this.lastGroupTxId || 0
    const rekeyWanted =
      groupInfo.rekeyRequested ||
      (this.owedRekey && effectiveTx > 0) ||
      (this.deferredRekeyTxId > 0 && effectiveTx >= this.deferredRekeyTxId)

    if (!suppressRekey && rekeyWanted && effectiveTx > this.lastRekeyTxId) {
      if (targetDevices.length > 0) {
        if (this.newDeviceShareTimer) {
          clearTimeout(this.newDeviceShareTimer)
          this.newDeviceShareTimer = null
        }
        this.owedRekey = false
        this.deferredRekeyTxId = 0
        this.lastRekeyTxId = Math.max(this.lastRekeyTxId, effectiveTx)
        this.rekeyQueue = this.rekeyQueue
          .then(() => this.fanoutGroupEpoch(effectiveTx, targetDevices))
          .catch((err) => {
            this.logger?.warn?.(`[PlayCall] Epoch fanout warning: ${err?.message || err}`)
          })
      } else if (effectiveTx > 0) {
        this.deferredRekeyTxId = Math.max(this.deferredRekeyTxId, effectiveTx)
      }
      return
    }

    // When a 2nd/3rd user joins an already-keyed call with rekey="0", share our existing epoch
    // stamped with its ORIGINAL lastInstalledEpochTx after a brief 450ms settle window (conflict-free).
    if (!suppressRekey && this.lastInstalledEpoch && this.lastInstalledEpochTx > 0) {
      const unkeyed = targetDevices.filter((d) => !this.keyedDeviceJids.has(d.canonicalJid))
      if (unkeyed.length > 0 && !this.newDeviceShareTimer) {
        const snapshotEpoch = this.lastInstalledEpoch
        const snapshotEpochTx = this.lastInstalledEpochTx
        this.newDeviceShareTimer = setTimeout(() => {
          this.newDeviceShareTimer = null
          if (this.ended || !this.lastInstalledEpoch) return
          if (!this.lastInstalledEpoch.equals(snapshotEpoch) || this.lastInstalledEpochTx !== snapshotEpochTx) {
            return
          }
          const stillUnkeyed = this.getConnectedRemoteDevices().filter(
            (d) => !this.keyedDeviceJids.has(d.canonicalJid)
          )
          if (stillUnkeyed.length === 0) return
          this.rekeyQueue = this.rekeyQueue
            .then(() => this.fanoutGroupEpoch(snapshotEpochTx, stillUnkeyed, { reuseEpoch: true }))
            .catch((err) => {
              this.logger?.warn?.(`[PlayCall] Epoch share warning: ${err?.message || err}`)
            })
        }, 450)
        this.newDeviceShareTimer.unref?.()
      }
    }
  }

  async fanoutGroupEpoch(transactionId, rawDevices, { reuseEpoch = false } = {}) {
    if (this.ended) return

    const devices = (rawDevices || []).filter((d) => d?.jid)
    const rawEpoch = reuseEpoch && this.lastInstalledEpoch
      ? Buffer.from(this.lastInstalledEpoch)
      : crypto.randomBytes(32)

    // Mirror WhatsApp 2.27 `update_srtp_tx_delay_rekey_master` (`should_delay_self_tx_key`):
    // When rotating mid-call (already have a live TX key + remote devices), send <enc_rekey> FIRST
    // and delay switching our own TX SRTP key by 250ms so peers install the new RX key before our
    // packets flip — eliminating the 1-3s SRTP auth-drop glitch every time a user joins or leaves!
    const shouldDelaySelfTxKey = !reuseEpoch && Boolean(this.lastInstalledEpoch) && devices.length > 0
    if (!reuseEpoch && !shouldDelaySelfTxKey) {
      this.installEpochKey(rawEpoch, transactionId)
    }

    if (devices.length === 0) {
      return
    }

    const encodedCallKey = encodeCallKeyPayload(rawEpoch)
    const now = Date.now()
    const allJids = devices.map((d) => d.jid)
    const warmJids = allJids.filter((jid) => (this.deadDeviceCooldown.get(jid) || 0) <= now)
    const targetJids = warmJids.length > 0 ? warmJids : allJids

    await withTimeout(this.manager.assertSessionsResilient(targetJids, false), SESSION_TIMEOUT_MS, 'rekeyAssert').catch(
      () => {}
    )
    if (this.ended) return

    const sigRepo = this.sock.signalRepository
    const creds = this.sock.authState?.creds
    const account = creds?.account

    const encryptDevice = async (jid) => {
      try {
        return await withTimeout(
          (async () => {
            try {
              const res = await sigRepo.encryptMessage({ jid, data: encodedCallKey })
              this.deadDeviceCooldown.delete(jid)
              return { ok: true, jid, type: res.type, ciphertext: res.ciphertext }
            } catch {
              const bare = String(jid).replace(/:\d+@/, '@')
              if (bare.endsWith('@lid') && sigRepo?.lidMapping?.getPNForLID && typeof sigRepo.migrateSession === 'function') {
                const pn = await sigRepo.lidMapping.getPNForLID(bare).catch(() => null)
                if (pn) {
                  const devMatch = String(jid).match(/:(\d+)@/)
                  const pnDev = devMatch ? pn.replace('@', `:${devMatch[1]}@`) : pn
                  await withTimeout(sigRepo.migrateSession(pnDev, bare), 1200, 'migrate').catch(() => {})
                }
              }
              await withTimeout(this.manager.assertSessionsResilient([jid], true), SINGLE_RETRY_TIMEOUT_MS, 'forceAssert').catch(
                () => {}
              )
              const res = await sigRepo.encryptMessage({ jid, data: encodedCallKey })
              this.deadDeviceCooldown.delete(jid)
              return { ok: true, jid, type: res.type, ciphertext: res.ciphertext }
            }
          })(),
          DEVICE_REKEY_TIMEOUT_MS,
          `rekey:${jid}`
        )
      } catch {
        this.deadDeviceCooldown.set(jid, Date.now() + DEVICE_COOLDOWN_MS)
        return { ok: false, jid }
      }
    }

    const encrypted = await runBoundedParallel(targetJids, REKEY_CONCURRENCY, encryptDevice)
    if (this.ended) return

    const deviceIdentity =
      encrypted.some((r) => r?.ok && r.type === 'pkmsg') && account
        ? encodeSignedDeviceIdentity(account, true)
        : null

    let sentCount = 0
    let failedCount = 0
    const sendTasks = []

    for (const item of encrypted) {
      if (!item?.ok) {
        failedCount++
        continue
      }
      if (item.type === 'pkmsg' && !deviceIdentity) {
        failedCount++
        continue
      }
      sentCount++
      const stanzaId = this.sock.generateMessageTag()
      const node = buildGroupEncRekey({
        callId: this.callId,
        callCreator: this.callCreator,
        stanzaId,
        toDeviceJid: item.jid,
        transactionId,
        encType: item.type,
        ciphertext: item.ciphertext,
        deviceIdentity
      })
      sendTasks.push(this.sock.sendNode(node).catch(() => {}))
    }

    await Promise.allSettled(sendTasks)
    if (this.ended) return

    if (shouldDelaySelfTxKey) {
      await new Promise((r) => setTimeout(r, 250))
      if (this.ended) return
      // Only install if no newer authoritative remote epoch superseded this transactionId while in flight.
      if (transactionId >= this.lastInstalledEpochTx) {
        this.installEpochKey(rawEpoch, transactionId)
      }
    }

    if (failedCount > 0) {
      this.logger?.warn?.(
        `[PlayCall] Rekey toleran tx=${transactionId}: ${sentCount}/${targetJids.length} perangkat terkirim (${failedCount} dilewati)`
      )
    }

    if (!reuseEpoch) {
      this.keyedDeviceJids.clear()
    }
    for (const item of encrypted) {
      if (item?.ok && item.jid) {
        this.keyedDeviceJids.add(toCanonicalDeviceJid(item.jid))
      }
    }
    if (targetJids.length > 0 && sentCount > 0) {
      this.logger?.info?.(
        `[PlayCall] Epoch key tx=${transactionId} (${reuseEpoch ? 'reuse' : 'rotate'}) terkirim ke ${sentCount}/${targetJids.length} perangkat`
      )
    }
  }

  async handleIncomingEncRekey(node, rekey) {
    if (this.ended) return
    const sender = node.attrs?.from || rekey.callCreator
    const stanzaId = node.attrs?.id
    const sigRepo = this.sock.signalRepository

    try {
      const decrypted = await sigRepo.decryptMessage({
        jid: sender,
        type: rekey.encType,
        ciphertext: Buffer.from(rekey.ciphertext)
      })
      const rawEpoch = decodeCallKeyPayload(decrypted)
      if (!rawEpoch) {
        throw new Error('Decoded enc_rekey lacks 32-byte callKey')
      }
      const outcome = this.installEpochKey(rawEpoch, rekey.transactionId, { source: 'remote' })
      if (outcome === 'applied') {
        if (this.newDeviceShareTimer) {
          clearTimeout(this.newDeviceShareTimer)
          this.newDeviceShareTimer = null
        }
        this.keyedDeviceJids.clear()
        for (const d of this.getConnectedRemoteDevices()) {
          this.keyedDeviceJids.add(d.canonicalJid)
        }
        if (sender) {
          this.keyedDeviceJids.add(toCanonicalDeviceJid(sender))
        }
        if (rekey.transactionId > 0) {
          this.lastRekeyTxId = Math.max(this.lastRekeyTxId, rekey.transactionId)
          if (rekey.transactionId >= this.deferredRekeyTxId) {
            this.deferredRekeyTxId = 0
          }
          this.owedRekey = false
        }
      }
      this.logger?.info?.(`[PlayCall] Incoming enc_rekey tx=${rekey.transactionId} (${outcome})`)
      if (stanzaId && sender) {
        await this.sock
          .sendNode(
            buildEncRekeyReceipt({
              to: sender,
              stanzaId,
              callId: rekey.callId,
              callCreator: rekey.callCreator
            })
          )
          .catch(() => {})
      }
    } catch {
      if (stanzaId && sender && rekey.retryCount < 2) {
        const regId = this.sock.authState?.creds?.registrationId || 0
        await this.sock
          .sendNode(
            buildEncRekeyRetryReceipt({
              to: sender,
              stanzaId,
              callId: rekey.callId,
              callCreator: rekey.callCreator,
              count: rekey.retryCount + 1,
              registrationId: regId
            })
          )
          .catch(() => {})
      }
    }
  }

  async setMuted(muted) {
    this.muted = Boolean(muted)
    this.sidecar?.setMuted?.(this.muted)
    this.feeder?.setPaused?.(this.muted)
    if (this.ended || !this.sock?.ws?.isOpen) return
    const stanzaId = this.sock.generateMessageTag()
    await this.sock
      .sendNode(
        buildGroupMute({
          callId: this.callId,
          callCreator: this.callCreator,
          stanzaId,
          muted: this.muted
        })
      )
      .catch(() => {})
  }

  async hangup(reason = null) {
    if (this.ended) return
    this.explicitStop = true
    const callId = this.callId
    const callCreator = this.callCreator
    const durationMs = Math.max(0, Date.now() - Number(this.createdAt || Date.now()))
    const shouldSendTerminate = !this.terminateSent
    this.terminateSent = true
    this.finish({ by: 'local', reason: reason || 'local_hangup' })
    if (shouldSendTerminate) {
      await forceTerminateGroupCall(this.sock, { callId, callCreator, reason, durationMs })
    }
  }

  async handleEncRekeyRetryReceipt(peerDeviceJid) {
    if (this.ended || !peerDeviceJid || !this.lastInstalledEpoch || this.lastInstalledEpochTx <= 0) return
    if (this.isSelfJid(peerDeviceJid)) return
    this.deadDeviceCooldown.delete(peerDeviceJid)
    await withTimeout(this.manager.assertSessionsResilient([peerDeviceJid], true), SINGLE_RETRY_TIMEOUT_MS, 'retryAssert').catch(
      () => {}
    )
    if (this.ended || !this.lastInstalledEpoch) return
    const epochTx = this.lastInstalledEpochTx
    this.rekeyQueue = this.rekeyQueue
      .then(() =>
        this.fanoutGroupEpoch(
          epochTx,
          [{ jid: peerDeviceJid, canonicalJid: toCanonicalDeviceJid(peerDeviceJid), pid: null }],
          { reuseEpoch: true }
        )
      )
      .catch(() => {})
  }

  finish(endReason = { by: 'unknown' }) {
    if (this.ended) return
    this.ended = true
    this.endReason = endReason
    const waiters = this.relayWaiters.splice(0, this.relayWaiters.length)
    for (const resolve of waiters) {
      try {
        resolve(null)
      } catch {}
    }
    if (this.newDeviceShareTimer) {
      clearTimeout(this.newDeviceShareTimer)
      this.newDeviceShareTimer = null
    }
    if (this.incomingEpochFallbackTimer) {
      clearTimeout(this.incomingEpochFallbackTimer)
      this.incomingEpochFallbackTimer = null
    }
    this.stopHeartbeatLoop()
    this.clearMediaDiagnostic()
    this.feeder?.close?.()
    this.feeder = null
    const sc = this.sidecar
    this.sidecar = null
    if (sc) {
      void sc.stopSession(endReason?.reason || 'hangup').catch(() => {})
    }
    if ((endReason?.by === 'media' || endReason?.by === 'local') && !this.terminateSent) {
      this.terminateSent = true
      const durationMs = Math.max(0, Date.now() - Number(this.createdAt || Date.now()))
      void forceTerminateGroupCall(this.sock, {
        callId: this.callId,
        callCreator: this.callCreator,
        reason: endReason?.reason || 'media_lost',
        durationMs
      })
    }
    this.manager.unregisterSession(this.callId, this)
    this.setStatus(CallStatus.Ended)
  }
}

/**
 * Manages active GroupCallSessionV3 instances, `<call>` stanza routing,
 * lightweight group Voice Chat offers, and active Voice Chat joins.
 */
export class GroupCallManagerV3 extends EventEmitter {
  constructor(sock, { logger = null, sidecarFactory = null } = {}) {
    super()
    this.sock = sock
    this.logger = logger
    this.sidecarFactory = sidecarFactory
    this.sessions = new Map()
    this.bufferedRekeys = new Map()
    this.bufferedUpdates = new Map()
    this.inFlightSessionAsserts = new Map()
    this.destroyed = false
    this.onReceiptBound = (node) => {
      if (!this.destroyed) {
        void this.handleIncomingReceiptNode(node)
      }
    }

    this.installCallHandler()
  }

  installCallHandler() {
    if (typeof this.sock?.setCallStanzaHandler === 'function') {
      this.sock.setCallStanzaHandler(async (node) => {
        if (this.destroyed) return { ack: 'baileys' }
        recordIncomingOfferNode(node)
        return await this.handleIncomingCallNode(node)
      })
    }
    this.sock?.ws?.on?.('CB:receipt', this.onReceiptBound)
  }

  async handleIncomingReceiptNode(node) {
    if (!node || node.tag !== 'receipt') return
    const isRetry =
      node.attrs?.type === 'enc_rekey_retry' ||
      Boolean(findNode(node, 'enc_rekey_retry'))
    if (!isRetry) return

    const rekeyChild = findNode(node, 'enc_rekey') || findNode(node, 'enc_rekey_retry')
    const callId = rekeyChild?.attrs?.['call-id'] || node.attrs?.['call-id'] || ''
    if (!callId) return
    const session = this.sessions.get(normalizeCallIdKey(callId))
    if (!session || session.ended) return

    const fromJid = node.attrs?.participant || node.attrs?.from || ''
    if (!fromJid || fromJid.endsWith('@g.us') || fromJid.endsWith('@call')) return
    this.logger?.info?.(`[PlayCall] Menerima enc_rekey_retry dari ${fromJid}, mengirim ulang epoch tx=${session.lastInstalledEpochTx}`)
    await session.handleEncRekeyRetryReceipt(fromJid)
  }

  unregisterSession(callId, session) {
    const key = normalizeCallIdKey(callId)
    if (this.sessions.get(key) === session) {
      this.sessions.delete(key)
    }
    this.bufferedRekeys.delete(key)
    this.bufferedUpdates.delete(key)
  }

  bufferUpdateForCall(callId, item) {
    const key = normalizeCallIdKey(callId)
    if (!key) return
    const list = this.bufferedUpdates.get(key) || []
    if (list.length < 8) {
      list.push({ ...item, receivedAt: Date.now() })
      this.bufferedUpdates.set(key, list)
    }
  }

  flushBufferedUpdates(session) {
    const key = normalizeCallIdKey(session.callId)
    const buffered = this.bufferedUpdates.get(key)
    if (!buffered || buffered.length === 0) return
    this.bufferedUpdates.delete(key)
    for (const item of buffered) {
      if (Date.now() - item.receivedAt < 15_000 && !session.ended) {
        if (item.voipSettings) session.applyVoipSettings(item.voipSettings)
        const relay = item.relay || (item.node ? parseRelayNode(item.node, session.relay) : null)
        const groupInfo = item.groupInfo || {
          callId: session.callId,
          callCreator: session.callCreator,
          groupJid: session.groupJid,
          transactionId: session.lastGroupTxId,
          connectedLimit: 0,
          rekeyRequested: false,
          joinable: true,
          participants: session.participants
        }
        session.applyGroupSnapshot(groupInfo, { relay, suppressRekey: Boolean(item.suppressRekey) })
      }
    }
  }

  async handleIncomingCallNode(node) {
    if (!node || node.tag !== 'call' || !Array.isArray(node.content)) {
      return { ack: 'baileys' }
    }

    let handled = false
    for (const child of node.content) {
      if (!child || typeof child !== 'object') continue
      const callId = child.attrs?.['call-id'] || ''

      if (child.tag === 'group_update') {
        const groupInfo = parseGroupInfoNode(child, child.attrs || {}) || parseGroupInfoNode(node, child.attrs || {})
        const resolvedCallId = groupInfo?.callId || callId
        const voipSettings = parseVoipSettingsNode(child) || parseVoipSettingsNode(node)
        const session = this.sessions.get(normalizeCallIdKey(resolvedCallId))
        if (!session || session.ended) {
          if (resolvedCallId) {
            const relay = parseRelayNode(child) || parseRelayNode(node)
            if (relay || groupInfo) {
              this.bufferUpdateForCall(resolvedCallId, { node, groupInfo, relay, voipSettings })
            }
          }
          continue
        }

        if (voipSettings) session.applyVoipSettings(voipSettings)
        const relay = parseRelayNode(child, session.relay) || parseRelayNode(node, session.relay)
        await this.sock.sendNode(buildTypedCallAck(node, 'group_update')).catch(() => {})
        session.applyGroupSnapshot(
          groupInfo || {
            callId: session.callId,
            callCreator: session.callCreator,
            groupJid: session.groupJid,
            transactionId: session.lastGroupTxId,
            connectedLimit: 0,
            rekeyRequested: false,
            joinable: true,
            participants: session.participants
          },
          { relay }
        )
        handled = true
        continue
      }

      if (child.tag === 'transport') {
        const session = this.sessions.get(normalizeCallIdKey(callId))
        if (!session || session.ended) {
          if (callId) {
            const relay = parseRelayNode(child) || parseRelayNode(node)
            if (relay) {
              this.bufferUpdateForCall(callId, { node, relay, suppressRekey: true })
            }
          }
          continue
        }
        const relay = parseRelayNode(child, session.relay) || parseRelayNode(node, session.relay)
        if (relay) {
          await this.sock.sendNode(buildTypedCallAck(node, 'transport')).catch(() => {})
          session.applyGroupSnapshot(
            {
              callId: session.callId,
              callCreator: session.callCreator,
              groupJid: session.groupJid,
              transactionId: session.lastGroupTxId,
              connectedLimit: 0,
              rekeyRequested: false,
              joinable: true,
              participants: session.participants
            },
            { relay, suppressRekey: true }
          )
          handled = true
        }
        continue
      }

      if (child.tag === 'accept') {
        const session = this.sessions.get(normalizeCallIdKey(callId))
        if (!session || session.ended) continue
        await this.sock.sendNode(buildTypedCallAck(node, 'accept')).catch(() => {})
        handled = true
        continue
      }

      if (child.tag === 'enc_rekey') {
        const rekey = parseEncRekeyNode(child)
        if (!rekey) continue
        const rekeyKey = normalizeCallIdKey(rekey.callId)
        const session = this.sessions.get(rekeyKey)
        if (!session || session.ended) {
          const list = this.bufferedRekeys.get(rekeyKey) || []
          if (list.length < 16) {
            list.push({ node, rekey, receivedAt: Date.now() })
            this.bufferedRekeys.set(rekeyKey, list)
          }
          handled = true
          continue
        }
        await session.handleIncomingEncRekey(node, rekey)
        handled = true
        continue
      }

      if (child.tag === 'terminate') {
        const session = this.sessions.get(normalizeCallIdKey(callId))
        if (!session || session.ended) continue
        const reason = String(child.attrs?.reason || '').toLowerCase()
        const from = String(node.attrs?.from || '')
        const isParticipantReject = ['rejected', 'declined', 'busy', 'no_answer', 'unavailable'].includes(reason)
        const isGroupWideEnd =
          reason === 'group_call_ended' ||
          reason === 'ended_by_creator' ||
          (from.endsWith('@call') && !isParticipantReject)
        if (isGroupWideEnd) {
          this.logger?.warn?.(`[PlayCall] Server terminate diterima (from=${from}, reason=${reason || 'none'})`)
          if (reason !== 'user_invisible') {
            removeObservedCallById(callId)
          }
          await this.sock.sendNode(buildTypedCallAck(node, 'terminate')).catch(() => {})
          session.finish({ by: 'peer', reason: reason || 'terminated' })
          handled = true
        } else if (from && !from.endsWith('@call') && !from.endsWith('@g.us')) {
          // Individual peer left/rejected: prune them from our composition & SFU subscriptions without ending the group call.
          const departedBare = jidNormalizedUser(from)
          const remaining = session.participants.filter((p) => jidNormalizedUser(p.jid) !== departedBare)
          if (remaining.length !== session.participants.length) {
            session.participants = remaining
            const nextPids = session.getActiveRemotePids()
            if (session.sidecar && (session.primaryConnected || session.pendingStandbyTxId > 0)) {
              session.sidecar.refreshAllocate({ slot: 'primary', participantPids: nextPids })
            }
          }
          await this.sock.sendNode(buildTypedCallAck(node, 'terminate')).catch(() => {})
          handled = true
        }
        continue
      }
    }

    return handled ? { ack: 'handled' } : { ack: 'baileys' }
  }

  async resolveMissingLidMappings(jids = []) {
    const lidMapping = this.sock?.signalRepository?.lidMapping
    if (typeof lidMapping?.getLIDForPN !== 'function' || typeof this.sock?.getUSyncDevices !== 'function') return
    const pnJids = [...new Set((jids || []).filter((j) => String(j).endsWith('@s.whatsapp.net')))]
    if (pnJids.length === 0) return

    const unresolved = []
    for (const pn of pnJids) {
      const bare = pn.replace(/:\d+@/, '@')
      const mapped = await lidMapping.getLIDForPN(bare).catch(() => null)
      if (!mapped) unresolved.push(bare)
    }
    if (unresolved.length > 0) {
      await this.getUSyncDevicesResilient(unresolved, true, false).catch(() => {})
    }
  }

  async getUSyncDevicesResilient(jids, useCache = true, ignoreZeroDevices = false) {
    if (typeof this.sock?.getUSyncDevices !== 'function') return []
    const unique = [...new Set((jids || []).filter(Boolean))]
    if (unique.length === 0) return []
    try {
      const res = await withTimeout(
        this.sock.getUSyncDevices(unique, useCache, ignoreZeroDevices),
        4000,
        'getUSyncDevices'
      )
      return Array.isArray(res) ? res : []
    } catch {
      const settled = await Promise.allSettled(
        unique.map((jid) => withTimeout(this.sock.getUSyncDevices([jid], useCache, ignoreZeroDevices), 2500, 'usync1'))
      )
      const collected = []
      for (const item of settled) {
        if (item.status === 'fulfilled' && Array.isArray(item.value)) {
          collected.push(...item.value)
        }
      }
      return collected
    }
  }

  async assertSessionsResilient(jids, force = false) {
    if (typeof this.sock?.assertSessions !== 'function') return false
    const unique = [...new Set((jids || []).filter(Boolean))]
    if (unique.length === 0) return false

    let candidates = unique
    if (!force && typeof this.sock?.signalRepository?.validateSession === 'function') {
      const checks = await Promise.all(
        unique.map(async (jid) => {
          try {
            const v = await this.sock.signalRepository.validateSession(jid)
            return v?.exists ? null : jid
          } catch {
            return jid
          }
        })
      )
      candidates = checks.filter(Boolean)
      if (candidates.length === 0) return false
    }

    const prefix = force ? '1:' : '0:'
    const waitPromises = []
    const toQuery = []
    for (const jid of candidates) {
      const key = `${prefix}${jid}`
      const existing = this.inFlightSessionAsserts.get(key)
      if (existing) waitPromises.push(existing)
      else toQuery.push(jid)
    }

    if (toQuery.length > 0) {
      const batchPromise = (async () => {
        await this.resolveMissingLidMappings(toQuery).catch(() => {})
        try {
          return await withTimeout(this.sock.assertSessions(toQuery, force), SESSION_TIMEOUT_MS, 'assertSessions')
        } catch {
          if (toQuery.length === 1) return false
          const settled = await Promise.allSettled(
            toQuery.map((jid) => withTimeout(this.sock.assertSessions([jid], force), SINGLE_RETRY_TIMEOUT_MS, 'assert1'))
          )
          return settled.some((r) => r.status === 'fulfilled' && r.value)
        }
      })().finally(() => {
        for (const jid of toQuery) {
          if (this.inFlightSessionAsserts.get(`${prefix}${jid}`) === batchPromise) {
            this.inFlightSessionAsserts.delete(`${prefix}${jid}`)
          }
        }
      })

      for (const jid of toQuery) {
        this.inFlightSessionAsserts.set(`${prefix}${jid}`, batchPromise)
      }
      waitPromises.push(batchPromise)
    }

    const settled = await Promise.allSettled(waitPromises)
    return settled.some((r) => r.status === 'fulfilled' && Boolean(r.value))
  }

  sendAndWatchAck(node, stanzaId, timeoutMs = 12_000) {
    const ws = this.sock.ws
    const event = `TAG:${stanzaId}`
    let cleanup = null

    const ackPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup?.()
        reject(new Error(`Timed out waiting for call stanza ack (${stanzaId})`))
      }, timeoutMs)
      timer.unref?.()

      const onAck = (ackNode) => {
        // Drop premature <receipt> stanzas sharing the same tag so server <ack class="call"> wins.
        if (!ackNode || ackNode.tag !== 'ack') return
        if (ackNode.attrs?.class && ackNode.attrs.class !== 'call') return
        cleanup?.()
        resolve(ackNode)
      }
      const onConn = ({ connection }) => {
        if (connection === 'close') {
          cleanup?.()
          reject(new Error('Socket closed waiting for call ack'))
        }
      }
      cleanup = () => {
        clearTimeout(timer)
        ws.off(event, onAck)
        this.sock.ev?.off?.('connection.update', onConn)
      }
      ws.on(event, onAck)
      this.sock.ev?.on?.('connection.update', onConn)
    })

    return this.sock.sendNode(node).then(
      () => ackPromise,
      (err) => {
        cleanup?.()
        throw err
      }
    )
  }

  async flushBufferedRekeys(session) {
    const key = normalizeCallIdKey(session.callId)
    const buffered = this.bufferedRekeys.get(key)
    if (!buffered || buffered.length === 0) return
    this.bufferedRekeys.delete(key)
    for (const item of buffered) {
      if (Date.now() - item.receivedAt < 20_000 && !session.ended) {
        await session.handleIncomingEncRekey(item.node, item.rekey)
      }
    }
  }

  async tryJoinObserved(groupJid) {
    const observed = getObservedGroupVoiceChat(groupJid) || getObservedGroupVoiceHint(groupJid)
    if (!observed?.callId) {
      return null
    }

    const callId = String(observed.callId).trim()
    let creator = isValidCallCreatorJid(observed.creator) ? String(observed.creator).trim() : ''
    if (!creator && observed.node) {
      const deep = findCallIdentityDeep(observed.node)
      if (isValidCallCreatorJid(deep.callCreator)) {
        creator = deep.callCreator
      }
    }
    if (!creator) {
      this.logger?.warn?.(
        `[PlayCall] Melewati join Voice Chat terobservasi (${callId}): call-creator tidak valid (${observed.creator || 'kosong'})`
      )
      return null
    }

    const callKey = normalizeCallIdKey(callId)
    const seededRelay = parseRelayNode(observed.relayNode || observed.node)
    const seededGroupInfo = parseGroupInfoNode(observed.groupInfoNode || observed.node, {
      'call-id': callId,
      'call-creator': creator,
      'group-jid': groupJid
    })
    const seededVoipSettings = parseVoipSettingsNode(observed.voipSettingsNode || observed.node)

    // Register session BEFORE sending <accept> so any <group_update>, <transport>, or <enc_rekey>
    // that arrives concurrently with the accept ACK is captured instead of dropped (zapo parity).
    const session = new GroupCallSessionV3(this, {
      callId,
      callCreator: creator,
      groupJid,
      direction: 'incoming',
      relay: seededRelay,
      groupInfo: seededGroupInfo,
      voipSettings: seededVoipSettings,
      sidecarFactory: this.sidecarFactory
    })
    this.sessions.set(callKey, session)
    this.flushBufferedUpdates(session)

    try {
      // Best-effort Signal session warm with call creator before accept (matches zapo lifecycle.ts:147).
      await withTimeout(this.assertSessionsResilient([creator], false), 1500, 'joinCreatorAssert').catch(() => {})

      const preId = this.sock.generateMessageTag()
      await this.sock
        .sendNode(buildActiveGroupPreaccept({ callId, callCreator: creator, stanzaId: preId }))
        .catch(() => {})

      const trId = this.sock.generateMessageTag()
      await this.sock
        .sendNode(buildGroupTransport({ callId, callCreator: creator, stanzaId: trId, messageType: '1', p2pCandRound: '1' }))
        .catch(() => {})

      const accId = this.sock.generateMessageTag()
      const ack = await this.sendAndWatchAck(
        buildActiveGroupAccept({ callId, callCreator: creator, stanzaId: accId }),
        accId,
        12_000
      )

      const childErrNode = Array.isArray(ack?.content)
        ? ack.content.find((c) => c?.tag === 'error' && (c.attrs?.code || c.attrs?.text))
        : null
      const childErrCode = String(childErrNode?.attrs?.code || '')
      const errCode = String(ack?.attrs?.error || childErrCode || '0')
      if (errCode !== '0' && errCode !== '207') {
        this.logger?.warn?.(
          `[PlayCall] Join Voice Chat (${callId}) ditolak server error=${errCode}: ${summarizeCallAckNode(ack)}`
        )
        session.terminateSent = true
        session.finish({ by: 'peer', reason: `join_rejected_${errCode}` })
        this.unregisterSession(callId, session)
        if (['404', '405', '406', '410', '423', '427'].includes(errCode)) {
          removeObservedCallById(callId)
        }
        return null
      }

      const ackVoipSettings = parseVoipSettingsNode(ack)
      if (ackVoipSettings) session.applyVoipSettings(ackVoipSettings)

      const ackRelay = parseRelayNode(ack, session.relay)
      const ackGroupInfo = parseGroupInfoNode(ack, {
        'call-id': callId,
        'call-creator': creator,
        'group-jid': groupJid
      })
      if (ackRelay || ackGroupInfo) {
        session.applyGroupSnapshot(
          ackGroupInfo || {
            callId,
            callCreator: creator,
            groupJid,
            transactionId: session.lastGroupTxId,
            connectedLimit: 0,
            rekeyRequested: false,
            joinable: true,
            participants: session.participants
          },
          { relay: ackRelay, suppressRekey: false }
        )
      }

      // If <accept> ACK omitted <relay> (standard WhatsApp behavior on active Voice Chats),
      // use the relay already observed or wait up to 3.5s for the post-accept <group_update>/<transport>.
      if (!session.relay) {
        this.logger?.info?.(
          `[PlayCall] Accept ACK (${callId}) tanpa relay langsung, menunggu <group_update>/<transport>...`
        )
        await session.waitForRelay(3500)
      }
      if (!session.relay) {
        this.logger?.warn?.(
          `[PlayCall] Join Voice Chat (${callId}) tidak menerima relay setelah accept (ack=${summarizeCallAckNode(ack)})`
        )
        await session.hangup('no_relay_after_accept').catch(() => {})
        this.unregisterSession(callId, session)
        return null
      }

      const connected = await session.startSidecarAndConnectPrimary()
      if (!connected) {
        const reason = session.lastRelayError || 'relay_connect_failed'
        this.logger?.warn?.(`[PlayCall] Gagal connect primary relay saat join (${reason})`)
        await session.hangup(reason).catch(() => {})
        this.unregisterSession(callId, session)
        return null
      }
      await this.flushBufferedRekeys(session)

      this.logger?.info?.(
        `[PlayCall] Berhasil bergabung ke Voice Chat aktif (${callId}, source=${observed.sourceTag || 'observed'})`
      )
      recordObservedGroupVoiceChat({
        groupJid,
        callId,
        creator,
        sourceTag: 'joined',
        relayNode: observed.relayNode || null,
        groupInfoNode: observed.groupInfoNode || null
      })
      return session
    } catch (err) {
      this.logger?.warn?.(`[PlayCall] Error saat join Voice Chat terobservasi (${callId}): ${err?.message || err}`)
      session.terminateSent = true
      session.finish({ by: 'local', reason: 'join_failed' })
      this.unregisterSession(callId, session)
      return null
    }
  }

  async placeOfferOnce({ groupJid, remoteUserEntries = [], phash = null }) {
    const { deviceLid, wireDeviceLid, bareLid } = resolveSelfLids(this.sock)
    if (!deviceLid) {
      throw new Error('Sesi LID bot belum tersedia untuk membuka Berbincang Grup.')
    }

    const rawCallId = crypto.randomBytes(16)
    rawCallId[0] = 0x00
    const callId = rawCallId.toString('hex')
    const stanzaId = this.sock.generateMessageTag()
    const offerNode = buildGroupVoiceChatOffer({
      callId,
      stanzaId,
      callCreator: wireDeviceLid,
      groupJid,
      selfUserJid: bareLid,
      selfDeviceJid: wireDeviceLid,
      remoteUserEntries,
      phash
    })

    const ack = await this.sendAndWatchAck(offerNode, stanzaId, 12_000)
    const childErrNode = Array.isArray(ack?.content)
      ? ack.content.find((c) => c?.tag === 'error' && (c.attrs?.code || c.attrs?.text))
      : null
    const childErrCode = String(childErrNode?.attrs?.code || '')
    const errCode = String(ack?.attrs?.error || childErrCode || '0')
    if (errCode !== '0' && errCode !== '207') {
      const ackGroupInfo = parseGroupInfoNode(ack, { 'group-jid': groupJid })
      const deepId = findCallIdentityDeep(ack)
      const nestedCallId = ackGroupInfo?.callId || childErrNode?.attrs?.['call-id'] || deepId.callId || ''
      const nestedCreator =
        (isValidCallCreatorJid(ackGroupInfo?.callCreator) ? ackGroupInfo.callCreator : '') ||
        (isValidCallCreatorJid(childErrNode?.attrs?.['call-creator']) ? childErrNode.attrs['call-creator'] : '') ||
        deepId.callCreator ||
        ''
      if (errCode === '411') {
        this.logger?.warn?.(`[PlayCall] Offer ditolak 411 (Voice Chat sudah aktif): ${summarizeCallAckNode(ack)}`)
        if (nestedCallId && nestedCreator) {
          recordObservedGroupVoiceChat({
            groupJid,
            callId: nestedCallId,
            creator: nestedCreator,
            sourceTag: 'offer_ack_411',
            node: ack
          })
        }
      }
      const err = new Error(`group offer rejected with error ${errCode}`)
      err.code = errCode
      err.ackNode = ack
      throw err
    }

    const relay = parseRelayNode(ack)
    if (!relay) {
      const ackGroupInfo = parseGroupInfoNode(ack, { 'group-jid': groupJid })
      if (ackGroupInfo?.callId && ackGroupInfo?.callCreator && normalizeCallIdKey(ackGroupInfo.callId) !== normalizeCallIdKey(callId)) {
        recordObservedGroupVoiceChat({
          groupJid,
          callId: ackGroupInfo.callId,
          creator: ackGroupInfo.callCreator,
          sourceTag: errCode === '207' ? 'offer_ack_207' : 'offer_ack_existing',
          node: ack
        })
        const err = new Error(`group offer rejected with existing call (${errCode || '411'})`)
        err.code = '411'
        err.ackNode = ack
        throw err
      }
      const ackSummary = summarizeCallAckNode(ack)
      this.logger?.warn?.(`[PlayCall] Offer ACK tanpa relay: ${ackSummary}`)
      const err = new Error(`Server ACK Berbincang Grup tidak menyertakan relay (${ackSummary})`)
      if (errCode !== '0') err.code = errCode
      err.ackNode = ack
      throw err
    }

    const groupInfo = parseGroupInfoNode(ack, {
      'call-id': callId,
      'call-creator': wireDeviceLid,
      'group-jid': groupJid
    })
    const voipSettings = parseVoipSettingsNode(ack)
    const canonicalCallId = groupInfo?.callId || callId

    const session = new GroupCallSessionV3(this, {
      callId: canonicalCallId,
      callCreator: wireDeviceLid,
      groupJid,
      direction: 'outgoing',
      relay,
      groupInfo,
      voipSettings,
      sidecarFactory: this.sidecarFactory
    })
    this.sessions.set(normalizeCallIdKey(canonicalCallId), session)
    this.flushBufferedUpdates(session)
    const connected = await session.startSidecarAndConnectPrimary()
    if (!connected) {
      const reason = session.lastRelayError || 'relay_connect_failed'
      await session.hangup(reason).catch(() => {})
      this.unregisterSession(canonicalCallId, session)
      throw new Error(`Gagal terhubung ke relay audio WhatsApp (${reason}).`)
    }
    await this.flushBufferedRekeys(session)

    recordObservedGroupVoiceChat({
      groupJid,
      callId: canonicalCallId,
      creator: wireDeviceLid,
      sourceTag: 'self_offer',
      node: ack,
      relayNode: findNode(ack, 'relay'),
      groupInfoNode: findNode(ack, 'group_info'),
      voipSettingsNode: findNode(ack, 'voip_settings')
    })
    return session
  }

  /**
   * Joins an existing Group Voice Chat when present, or starts a lightweight single-target Voice Chat
   * without pre-offer 31-user fanout (`phash` v2 + max 1 target -> immune to 412).
   */
  async joinOrStartGroupVoiceChat({ groupJid, remoteTargets = [], resolvePhash = null }) {
    const joinedFirst = await this.tryJoinObserved(groupJid)
    if (joinedFirst) {
      return { actionMode: 'joined', session: joinedFirst }
    }

    const singleTarget = (remoteTargets || []).find(Boolean) || null
    let singleTargetEntry = null
    if (singleTarget) {
      const usyncDevices = await this.getUSyncDevicesResilient([singleTarget], true, false).catch(() => [])
      const devJids = [...new Set(
        usyncDevices
          .map((d) => d?.jid)
          .filter((j) => j && !isHostedPnUser(j) && !isHostedLidUser(j) && jidDecode(j)?.device !== 99)
      )]
      const bare = jidNormalizedUser(singleTarget)
      singleTargetEntry = {
        jid: bare,
        devices: devJids.length > 0 ? devJids : [bare]
      }
    }

    const phash = typeof resolvePhash === 'function' ? await resolvePhash().catch(() => null) : null
    const primaryEntries = singleTargetEntry ? [singleTargetEntry] : []

    try {
      const session = await this.placeOfferOnce({
        groupJid,
        remoteUserEntries: primaryEntries,
        phash
      })
      return { actionMode: 'started', session }
    } catch (err) {
      let lastErr = err
      let lastCode = String(err?.code || '')

      if (lastCode === '411' || lastCode === '412') {
        await new Promise((r) => setTimeout(r, 350))
        const joinedRetry = await this.tryJoinObserved(groupJid)
        if (joinedRetry) {
          return { actionMode: 'joined', session: joinedRetry }
        }
      }

      if (lastCode === '412') {
        const fallbacks = []
        if (phash && primaryEntries.length > 0) {
          fallbacks.push({ entries: [], phash })
          fallbacks.push({ entries: primaryEntries, phash: null })
        } else if (!phash && primaryEntries.length > 0) {
          fallbacks.push({ entries: [], phash: null })
        }

        for (const attempt of fallbacks) {
          try {
            const session = await this.placeOfferOnce({
              groupJid,
              remoteUserEntries: attempt.entries,
              phash: attempt.phash
            })
            return { actionMode: 'started', session }
          } catch (retryErr) {
            lastErr = retryErr
            lastCode = String(retryErr?.code || '')
            if (lastCode !== '412' && lastCode !== '400') break
          }
        }
      }

      throw lastErr
    }
  }

  async destroy() {
    this.destroyed = true
    this.sock?.ws?.off?.('CB:receipt', this.onReceiptBound)
    if (typeof this.sock?.setCallStanzaHandler === 'function') {
      try {
        this.sock.setCallStanzaHandler(undefined)
      } catch {}
    }
    for (const session of [...this.sessions.values()]) {
      await session.hangup('manager_destroy').catch(() => {})
    }
    this.sessions.clear()
    this.bufferedRekeys.clear()
  }
}

export default {
  CallStatus,
  GroupCallSessionV3,
  GroupCallManagerV3
}

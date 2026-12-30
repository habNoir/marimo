/**
 * @file utils/groupHelper.js
 * Shared group moderation helpers: participant matching across PN/LID, safe add/kick/promote/demote, delete/edit keys.
 */

import { jidNormalizedUser } from '@rexxhayanasidev/elaina-baileys'
import store from './store.js'
import { invalidateGroupCache } from '../handler.js'
import {
  normalizePhoneToJid,
  normalizeJidSafe,
  resolveIdentity,
  isProtectedTarget
} from './accessManager.js'

export const EPHEMERAL_PRESETS = {
  off: 0,
  '0': 0,
  mati: 0,
  nonaktif: 0,
  '24h': 86400,
  '24j': 86400,
  '1d': 86400,
  '1h': 86400,
  '7d': 604800,
  '7h': 604800,
  '90d': 7776000,
  '90h': 7776000
}

export function formatEphemeralDuration(seconds) {
  const s = Number(seconds || 0)
  if (!s) return 'Nonaktif'
  if (s === 86400) return '24 Jam'
  if (s === 604800) return '7 Hari'
  if (s === 7776000) return '90 Hari'
  return `${s} Detik`
}

export function participantMatchesAny(participant, aliasSet) {
  if (!participant || !aliasSet?.size) return false
  const candidates = [participant.id, participant.jid, participant.lid, participant.phoneNumber]
  for (let i = 0; i < candidates.length; i++) {
    if (!candidates[i]) continue
    const norm = normalizeJidSafe(candidates[i])
    if (norm && aliasSet.has(norm)) return true
  }
  return false
}

export function findParticipantInGroup(groupMetadata, jid, altJid = null) {
  const participants = groupMetadata?.participants || []
  if (!participants.length || !jid) return null
  const aliases = new Set(store.getAllAliases(jid, altJid))
  return participants.find((p) => participantMatchesAny(p, aliases)) || null
}

/**
 * Resolves one or more target JIDs from reply, mentions, or raw phone number arguments.
 */
export async function resolveGroupTargets(conn, m, args = [], groupMetadata = null) {
  const rawTargets = []

  if (Array.isArray(m.mentionedJid) && m.mentionedJid.length > 0) {
    for (const jid of m.mentionedJid) {
      if (jid) rawTargets.push(jid)
    }
  }

  for (const token of args) {
    const clean = String(token || '').trim()
    if (!clean) continue
    if (clean.startsWith('@') && m.mentionedJid?.length) continue
    if (clean.includes('@s.whatsapp.net') || clean.includes('@lid')) {
      rawTargets.push(normalizeJidSafe(clean))
      continue
    }
    const digits = clean.replace(/[^0-9]/g, '')
    if (digits.length >= 7 && digits.length <= 16) {
      const pn = normalizePhoneToJid(digits)
      if (pn) rawTargets.push(pn)
    }
  }

  if (rawTargets.length === 0 && m.quoted?.sender) {
    rawTargets.push(m.quoted.sender)
  }

  const dedup = new Map()
  for (const raw of rawTargets) {
    const identity = await resolveIdentity(conn, raw)
    const matched = groupMetadata ? findParticipantInGroup(groupMetadata, identity.primaryJid, identity.altJid) : null
    const effectiveId = matched?.id || identity.pnJid || identity.primaryJid
    if (!effectiveId) continue
    const key = normalizeJidSafe(effectiveId)
    if (!dedup.has(key)) {
      dedup.set(key, {
        jid: effectiveId,
        pnJid: identity.pnJid || matched?.phoneNumber || null,
        lidJid: identity.lidJid || matched?.lid || null,
        name: identity.name || store.getName(effectiveId),
        participant: matched,
        isGroupAdmin: Boolean(matched && (matched.admin === 'admin' || matched.admin === 'superadmin')),
        isProtected: isProtectedTarget(conn, identity)
      })
    }
  }

  return [...dedup.values()]
}

/**
 * Extracts clean phone JIDs (`628xxx@s.whatsapp.net`) from arguments or reply for !add.
 */
export function extractAddPhoneJids(m, args = []) {
  const out = []
  const seen = new Set()

  for (const token of args) {
    const parts = String(token || '').split(/[,\s]+/).filter(Boolean)
    for (const part of parts) {
      const digits = part.replace(/[^0-9]/g, '')
      if (digits.length >= 7 && digits.length <= 16) {
        const pn = normalizePhoneToJid(digits)
        if (pn && !seen.has(pn)) {
          seen.add(pn)
          out.push(pn)
        }
      }
    }
  }

  if (out.length === 0 && m.quoted?.sender) {
    const pn = m.quoted.sender.endsWith('@s.whatsapp.net')
      ? m.quoted.sender
      : store.getPn(m.quoted.sender)
    if (pn && !seen.has(pn)) {
      seen.add(pn)
      out.push(pn)
    }
  }

  return out
}

/**
 * Safely adds participants to a group and maps WhatsApp status codes + optional invite link fallback.
 */
export async function safeAddGroupParticipants(conn, groupJid, phoneJids) {
  const results = await conn.groupParticipantsUpdate(groupJid, phoneJids, 'add')
  invalidateGroupCache(groupJid)

  const summary = {
    added: [],
    alreadyInGroup: [],
    privacyRestricted: [],
    notFound: [],
    otherFailed: [],
    inviteLink: null
  }

  for (const item of results || []) {
    const status = String(item?.status || '200')
    const label = String(item?.jid || '').split('@')[0]
    if (status === '200') {
      summary.added.push(label)
    } else if (status === '409') {
      summary.alreadyInGroup.push(label)
    } else if (status === '403' || status === '408') {
      summary.privacyRestricted.push({ num: label, status })
    } else if (status === '404' || status === '401') {
      summary.notFound.push({ num: label, status })
    } else {
      summary.otherFailed.push({ num: label, status })
    }
  }

  if (summary.privacyRestricted.length > 0) {
    try {
      const code = await conn.groupInviteCode(groupJid)
      if (code) summary.inviteLink = `https://chat.whatsapp.com/${code}`
    } catch {}
  }

  return summary
}

/**
 * Safely executes remove/promote/demote and invalidates cached group metadata immediately.
 */
export async function safeModifyGroupParticipants(conn, groupJid, participantJids, action) {
  const results = await conn.groupParticipantsUpdate(groupJid, participantJids, action)
  invalidateGroupCache(groupJid)
  return Array.isArray(results) ? results : []
}

/**
 * Builds an accurate WAMessageKey for deleting a quoted message in private or group chats.
 */
export function buildQuotedDeleteKey(m) {
  if (!m?.quoted?.key?.id) return null
  const stanzaId = m.quoted.key.id
  const botAliases = new Set(store.getAllAliases(m.botJid, m.botLid))
  const stored = store.getMessageRecord(m.chat, stanzaId)
  const rawParticipant = m.quoted.key.participant || stored?.participant || null
  const normParticipant = rawParticipant ? normalizeJidSafe(rawParticipant) : ''
  const isFromBot = Boolean(
    m.quoted.key.fromMe ||
    stored?.fromMe ||
    (normParticipant && botAliases.has(normParticipant))
  )

  const deleteKey = {
    remoteJid: m.chat,
    fromMe: isFromBot,
    id: stanzaId,
    ...(m.isGroup && !isFromBot && rawParticipant ? { participant: rawParticipant } : {})
  }

  return { key: deleteKey, isFromBot }
}

/**
 * Builds a WAMessageKey for editing a quoted bot-authored message.
 */
export function buildQuotedEditKey(m) {
  const built = buildQuotedDeleteKey(m)
  if (!built) return { ok: false, reason: 'no_quoted' }
  if (!built.isFromBot) return { ok: false, reason: 'not_bot_message' }

  const editKey = {
    remoteJid: m.chat,
    fromMe: true,
    id: built.key.id,
    ...(m.isGroup && m.botJid ? { participant: jidNormalizedUser(m.botJid) } : {})
  }
  return { ok: true, key: editKey }
}

/**
 * Safely fetches pending membership approval requests for a group.
 */
export async function safeListJoinRequests(conn, groupJid) {
  try {
    const list = await conn.groupRequestParticipantsList(groupJid)
    return { ok: true, list: Array.isArray(list) ? list : [] }
  } catch (err) {
    return { ok: false, list: [], error: err?.message || String(err) }
  }
}

/**
 * Safely approves or rejects pending membership requests.
 */
export async function safeUpdateJoinRequests(conn, groupJid, jids, action) {
  try {
    const res = await conn.groupRequestParticipantsUpdate(groupJid, jids, action)
    invalidateGroupCache(groupJid)
    return { ok: true, results: Array.isArray(res) ? res : [] }
  } catch (err) {
    return { ok: false, results: [], error: err?.message || String(err) }
  }
}

export default {
  EPHEMERAL_PRESETS,
  formatEphemeralDuration,
  participantMatchesAny,
  findParticipantInGroup,
  resolveGroupTargets,
  extractAddPhoneJids,
  safeAddGroupParticipants,
  safeModifyGroupParticipants,
  buildQuotedDeleteKey,
  buildQuotedEditKey,
  safeListJoinRequests,
  safeUpdateJoinRequests
}

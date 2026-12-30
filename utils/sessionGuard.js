/**
 * @file utils/sessionGuard.js
 * Hardened Signal key store, Buffer integrity reviver, SQLite recovery, and surgical Bad MAC / SenderKey auto-healer.
 */

import fs from 'node:fs'
import Database from 'better-sqlite3'
import { BufferJSON, jidNormalizedUser, proto } from '@rexxhayanasidev/elaina-baileys'

const SIGNAL_DECRYPT_ERR_REGEX =
  /Bad MAC|No matching sessions|No session record|No open session|No sessions|SessionError|MessageCounterError|No SenderKeyRecord|Invalid PreKey|SenderKey/i

const NON_SESSION_CIPHERTEXT_REASONS = new Set([
  'Message absent from node',
  'Key used already or never filled'
])

const HEAL_WINDOW_MS = 2 * 60 * 1000
const HEAL_THRESHOLD = 2
const HEAL_COOLDOWN_MS = 90 * 1000
const SEND_RETRY_COOLDOWN_MS = 30 * 1000
const MAX_TRACKED_HEALS = 500

/**
 * Safely revives nested Buffer/Uint8Array payloads without corrupting sparse numeric maps.
 */
export function deepReviveAuthBuffers(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 14) return value
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)

  if (value.type === 'Buffer') {
    if (typeof value.data === 'string') {
      try {
        return Buffer.from(value.data, 'base64')
      } catch {
        return value
      }
    }
    if (Array.isArray(value.data)) {
      return Buffer.from(value.data)
    }
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = deepReviveAuthBuffers(value[i], depth + 1)
    }
    return value
  }

  const keys = Object.keys(value)
  if (keys.length > 0 && keys.length <= 4096) {
    let contiguousBytes = true
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] !== String(i)) {
        contiguousBytes = false
        break
      }
      const v = value[keys[i]]
      if (!Number.isInteger(v) || v < 0 || v > 255) {
        contiguousBytes = false
        break
      }
    }
    if (contiguousBytes) {
      const out = Buffer.allocUnsafe(keys.length)
      for (let i = 0; i < keys.length; i++) out[i] = value[keys[i]]
      return out
    }
  }

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    value[k] = deepReviveAuthBuffers(value[k], depth + 1)
  }
  return value
}

/**
 * Safe JSON reviver that handles base64 BufferJSON and standard Node array Buffer JSON
 * without falsely turning sparse numeric maps into Buffers.
 */
export function safeAuthJsonReviver(_key, value) {
  if (value && typeof value === 'object' && value.type === 'Buffer') {
    if (typeof value.data === 'string') {
      return Buffer.from(value.data, 'base64')
    }
    if (Array.isArray(value.data)) {
      return Buffer.from(value.data)
    }
  }
  return value
}

function isByteSequence(val, minLen = 1) {
  return (Buffer.isBuffer(val) || val instanceof Uint8Array) && val.length >= minLen
}

/**
 * Validates that core Signal identity credentials are structurally intact before writing.
 */
export function validateAuthCredsIntegrity(creds) {
  if (!creds || typeof creds !== 'object') return false
  if (!isByteSequence(creds.noiseKey?.public, 32) || !isByteSequence(creds.noiseKey?.private, 32)) {
    return false
  }
  if (!isByteSequence(creds.signedIdentityKey?.public, 32) || !isByteSequence(creds.signedIdentityKey?.private, 32)) {
    return false
  }
  if (
    !isByteSequence(creds.signedPreKey?.keyPair?.public, 32) ||
    !isByteSequence(creds.signedPreKey?.keyPair?.private, 32)
  ) {
    return false
  }
  if (!Number.isInteger(creds.registrationId) || creds.registrationId <= 0) {
    return false
  }
  return true
}

/**
 * Validates a decoded Signal key value by category so corrupted rows never crash decryption batches.
 */
export function isValidSignalKeyEntry(type, value) {
  if (value === null || value === undefined) return false

  if (type === 'session') {
    if (isByteSequence(value, 4)) return true
    if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
      return true
    }
    return false
  }

  if (type === 'sender-key') {
    if (isByteSequence(value, 2)) return true
    if (Array.isArray(value)) return value.length > 0
    if (typeof value === 'object' && Object.keys(value).length > 0) return true
    return false
  }

  if (type === 'pre-key') {
    return Boolean(
      value &&
      typeof value === 'object' &&
      isByteSequence(value.public, 32) &&
      isByteSequence(value.private, 32)
    )
  }

  if (type === 'app-state-sync-key') {
    return Boolean(value && typeof value === 'object')
  }

  return true
}

/**
 * Verifies SQLite database integrity before opening and restores from .bak if corrupt.
 */
export function ensureSqliteIntegrity(dbPath, logger = null) {
  if (!dbPath || !fs.existsSync(dbPath)) return { ok: true, restored: false }

  const checkDb = (targetPath) => {
    let probe = null
    try {
      probe = new Database(targetPath, { readonly: true, fileMustExist: true })
      const rows = probe.pragma('quick_check')
      const first = Array.isArray(rows) ? rows[0] : rows
      const val = first?.quick_check || Object.values(first || {})[0]
      return String(val || '').toLowerCase() === 'ok'
    } catch {
      return false
    } finally {
      try {
        probe?.close()
      } catch {}
    }
  }

  if (checkDb(dbPath)) {
    return { ok: true, restored: false }
  }

  const backupPath = `${dbPath}.bak`
  if (fs.existsSync(backupPath) && checkDb(backupPath)) {
    const corruptCopy = `${dbPath}.corrupt.${Date.now()}`
    try {
      fs.renameSync(dbPath, corruptCopy)
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(`${dbPath}${suffix}`)) {
          fs.rmSync(`${dbPath}${suffix}`, { force: true })
        }
      }
      fs.copyFileSync(backupPath, dbPath)
      logger?.warn?.(`Corrupted SQLite database recovered automatically from backup (${backupPath}).`)
      return { ok: true, restored: true, corruptCopy }
    } catch (err) {
      logger?.warn?.(`Failed to restore SQLite backup: ${err?.message || err}`)
      return { ok: false, restored: false }
    }
  }

  return { ok: false, restored: false }
}

/**
 * Wraps the SQLite Signal key store with serialized writes, safe per-row deserialization,
 * Buffer revival, and automatic single-row corruption quarantine (never touching creds).
 */
export function createHardenedSignalKeyStore(db, rawKeys, { logger = null } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_keys (
      type TEXT NOT NULL,
      id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (type, id)
    );
    CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
  `)

  const keySelect = db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?')
  const keyUpsert = db.prepare(
    'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'
  )
  const keyDelete = db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?')
  const findKeyIdsByPrefix = db.prepare('SELECT id FROM signal_keys WHERE type = ? AND id LIKE ?')

  let writeQueue = Promise.resolve()

  const serializeWrite = (task) => {
    const next = writeQueue.then(task, task)
    writeQueue = next.catch(() => {})
    return next
  }

  const writeTx = db.transaction((entries) => {
    for (const item of entries) {
      if (item.remove) {
        keyDelete.run(item.type, item.id)
      } else {
        keyUpsert.run(item.type, item.id, item.serialized)
      }
    }
  })

  return {
    get: async (type, ids) => {
      const data = {}
      if (!type || !Array.isArray(ids) || ids.length === 0) return data

      for (const id of ids) {
        const row = keySelect.get(type, id)
        if (!row || typeof row.value !== 'string') continue

        try {
          let value = JSON.parse(row.value, safeAuthJsonReviver)
          value = deepReviveAuthBuffers(value)

          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value)
          }

          if (!isValidSignalKeyEntry(type, value)) {
            if (type === 'session' || type === 'sender-key') {
              try {
                keyDelete.run(type, id)
              } catch {}
              logger?.warn?.(`[SessionGuard] Quarantined invalid ${type} key (${id})`)
            }
            continue
          }

          data[id] = value
        } catch (err) {
          // Quarantine only the broken row so the rest of the batch decrypts cleanly.
          if (type !== 'pre-key') {
            try {
              keyDelete.run(type, id)
            } catch {}
          }
          logger?.warn?.(`[SessionGuard] Quarantined malformed ${type} row (${id}): ${err?.message || err}`)
        }
      }
      return data
    },

    set: async (data) => {
      if (!data || typeof data !== 'object') return

      const ops = []
      for (const category in data) {
        const bucket = data[category]
        if (!bucket || typeof bucket !== 'object') continue
        for (const id in bucket) {
          const value = bucket[id]
          if (value === null || value === undefined) {
            ops.push({ type: category, id, remove: true })
          } else {
            if (!isValidSignalKeyEntry(category, value)) {
              logger?.warn?.(`[SessionGuard] Skipped invalid ${category} write (${id})`)
              continue
            }
            try {
              const serialized = JSON.stringify(value, BufferJSON.replacer)
              if (serialized && serialized !== 'undefined' && serialized !== 'null') {
                ops.push({ type: category, id, remove: false, serialized })
              }
            } catch (err) {
              logger?.warn?.(`[SessionGuard] Failed to serialize ${category} (${id}): ${err?.message || err}`)
            }
          }
        }
      }

      if (ops.length === 0) return
      return await serializeWrite(async () => {
        writeTx(ops)
      })
    },

    clear: async () => {
      if (typeof rawKeys?.clear === 'function') {
        return await serializeWrite(() => rawKeys.clear())
      }
    },

    findMatchingIds: (type, likePattern) => {
      try {
        return findKeyIdsByPrefix.all(type, likePattern).map((r) => r.id)
      } catch {
        return []
      }
    }
  }
}

function normalizeUserPart(jid) {
  if (!jid || typeof jid !== 'string') return ''
  try {
    return jidNormalizedUser(jid).split('@')[0].split(':')[0]
  } catch {
    return jid.split('@')[0].split(':')[0]
  }
}

function pruneMapCap(map, maxSize) {
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

/**
 * Surgically resets only a single peer's Signal session or a group sender-key
 * through the active cacheable auth key store (keeping RAM cache and SQLite coherent).
 * Never touches login creds, pre-keys, signed pre-key, or identity keys.
 */
export async function resetPeerSignalState({
  chatJid,
  participantJid = null,
  authKeys,
  hardenedStore,
  store,
  userDevicesCache = null,
  logger = null,
  reason = 'decrypt_failure'
}) {
  if (!authKeys || !chatJid) return { clearedSessions: 0, clearedSenderKeys: 0 }

  const isGroup = String(chatJid).endsWith('@g.us')
  const targetJid = isGroup ? (participantJid || '') : chatJid
  const aliases = targetJid
    ? (typeof store?.getAllAliases === 'function' ? store.getAllAliases(targetJid) : [targetJid])
    : []

  const userIds = new Set(aliases.map(normalizeUserPart).filter(Boolean))
  const mutations = {}
  let clearedSessions = 0
  let clearedSenderKeys = 0

  if (isGroup) {
    const senderKeyDeletes = {}
    if (hardenedStore?.findMatchingIds) {
      if (userIds.size > 0) {
        for (const uid of userIds) {
          const matched = hardenedStore.findMatchingIds('sender-key', `${chatJid}::${uid}%`)
          for (const keyId of matched) {
            senderKeyDeletes[keyId] = null
            clearedSenderKeys++
          }
        }
      }
    }
    if (Object.keys(senderKeyDeletes).length > 0) {
      mutations['sender-key'] = senderKeyDeletes
    }
    mutations['sender-key-memory'] = { [chatJid]: null }
  }

  if (userIds.size > 0 && hardenedStore?.findMatchingIds) {
    const sessionDeletes = {}
    for (const uid of userIds) {
      // Match both PN ("628xxx.0") and LID ("12345_1.0") Signal Protocol address formats.
      const matched = hardenedStore.findMatchingIds('session', `${uid}%`)
      for (const keyId of matched) {
        sessionDeletes[keyId] = null
        clearedSessions++
      }
    }
    if (Object.keys(sessionDeletes).length > 0) {
      mutations.session = sessionDeletes
    }
  }

  if (Object.keys(mutations).length > 0) {
    try {
      await authKeys.set(mutations)
    } catch (err) {
      logger?.warn?.(`[SessionGuard] Failed to clear stale Signal keys: ${err?.message || err}`)
    }
  }

  if (userDevicesCache) {
    for (const uid of userIds) {
      try {
        userDevicesCache.del(uid)
      } catch {}
    }
  }

  if (clearedSessions > 0 || clearedSenderKeys > 0 || isGroup) {
    logger?.warn?.(
      `[SessionGuard] Auto-healed Signal state (${reason}) chat=${chatJid} target=${targetJid || '-'} sessions=${clearedSessions} senderKeys=${clearedSenderKeys}`
    )
  }

  return { clearedSessions, clearedSenderKeys }
}

/**
 * Monitors repeated CIPHERTEXT / Bad MAC stubs per sender and triggers surgical session healing.
 */
export function attachSessionHealthMonitor(sock, { authKeys, hardenedStore, store, userDevicesCache, logger }) {
  const failureHistory = new Map()
  const healCooldown = new Map()
  const ciphertextStub = proto?.WebMessageInfo?.StubType?.CIPHERTEXT ?? 2

  const recordDecryptFailure = async (chatJid, participantJid, reasonText = '') => {
    if (!chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@newsletter')) return
    const now = Date.now()
    const trackKey = `${chatJid}|${participantJid || chatJid}`

    const lastHeal = healCooldown.get(trackKey) || 0
    if (now - lastHeal < HEAL_COOLDOWN_MS) return

    const timestamps = (failureHistory.get(trackKey) || []).filter((ts) => now - ts <= HEAL_WINDOW_MS)
    timestamps.push(now)
    failureHistory.set(trackKey, timestamps)
    pruneMapCap(failureHistory, MAX_TRACKED_HEALS)

    if (timestamps.length < HEAL_THRESHOLD) return

    failureHistory.delete(trackKey)
    healCooldown.set(trackKey, now)
    pruneMapCap(healCooldown, MAX_TRACKED_HEALS)

    await resetPeerSignalState({
      chatJid,
      participantJid,
      authKeys,
      hardenedStore,
      store,
      userDevicesCache,
      logger,
      reason: reasonText || 'repeated_ciphertext_stub'
    })
  }

  const onMessagesUpsert = ({ messages }) => {
    if (!Array.isArray(messages) || messages.length === 0) return
    for (const msg of messages) {
      if (!msg?.key?.remoteJid) continue
      if (msg.messageStubType !== ciphertextStub) continue
      if (msg.key.isViewOnce || msg.isViewOnce) continue

      const stubReason = String(msg.messageStubParameters?.[0] || '')
      if (NON_SESSION_CIPHERTEXT_REASONS.has(stubReason)) continue

      const chatJid = msg.key.remoteJid
      const participantJid = chatJid.endsWith('@g.us')
        ? (msg.key.participant || msg.participant || null)
        : chatJid

      void recordDecryptFailure(chatJid, participantJid, stubReason || 'ciphertext_stub').catch(() => {})
    }
  }

  sock.ev.on('messages.upsert', onMessagesUpsert)

  return {
    recordDecryptFailure,
    cleanup: () => {
      try {
        sock.ev.off('messages.upsert', onMessagesUpsert)
      } catch {}
      failureHistory.clear()
      healCooldown.clear()
    }
  }
}

/**
 * Wraps sock.sendMessage with single-retry surgical session healing on transient Signal errors
 * and persists sent messages cleanly into store.
 */
export function wrapResilientSendMessage(sock, rawSendMessage, { authKeys, hardenedStore, store, userDevicesCache, logger }) {
  const sendRetryCooldown = new Map()

  return async (jid, content, options) => {
    try {
      const sent = await rawSendMessage(jid, content, options)
      if (sent?.key?.id && sent?.message) {
        const botJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null
        store.rememberMessage(sent.key.remoteJid || jid, sent.key.id, sent.message, {
          participant: botJid,
          fromMe: true,
          timestamp: Number(sent.messageTimestamp || Math.floor(Date.now() / 1000))
        })
      }
      return sent
    } catch (err) {
      const errMsg = String(err?.message || err || '')
      if (!jid || !SIGNAL_DECRYPT_ERR_REGEX.test(errMsg)) {
        throw err
      }

      const now = Date.now()
      const lastRetry = sendRetryCooldown.get(jid) || 0
      if (now - lastRetry < SEND_RETRY_COOLDOWN_MS) {
        throw err
      }
      sendRetryCooldown.set(jid, now)
      pruneMapCap(sendRetryCooldown, MAX_TRACKED_HEALS)

      await resetPeerSignalState({
        chatJid: jid,
        participantJid: null,
        authKeys,
        hardenedStore,
        store,
        userDevicesCache,
        logger,
        reason: `send_signal_error:${errMsg.slice(0, 60)}`
      })

      await new Promise((r) => setTimeout(r, 150))

      const retried = await rawSendMessage(jid, content, options)
      if (retried?.key?.id && retried?.message) {
        const botJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null
        store.rememberMessage(retried.key.remoteJid || jid, retried.key.id, retried.message, {
          participant: botJid,
          fromMe: true,
          timestamp: Number(retried.messageTimestamp || Math.floor(Date.now() / 1000))
        })
      }
      return retried
    }
  }
}

export default {
  deepReviveAuthBuffers,
  safeAuthJsonReviver,
  validateAuthCredsIntegrity,
  isValidSignalKeyEntry,
  ensureSqliteIntegrity,
  createHardenedSignalKeyStore,
  resetPeerSignalState,
  attachSessionHealthMonitor,
  wrapResilientSendMessage
}

/**
 * @file utils/store.js
 * Tuned SQLite WAL session, identity, group, chat, blacklist, view-once, and RAM cache store.
 */

import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import {
  BufferJSON,
  useSqliteAuthState,
  jidNormalizedUser
} from '@rexxhayanasidev/elaina-baileys'
import { canPersistAuthCreds, migrateLegacyAuthCreds } from './pairingGuard.js'
import {
  ensureSqliteIntegrity,
  createHardenedSignalKeyStore,
  validateAuthCredsIntegrity,
  deepReviveAuthBuffers
} from './sessionGuard.js'

function serializeMessageJson(message) {
  return JSON.stringify(message, BufferJSON.replacer)
}

function reviveLegacyBuffers(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 12) return value
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value
  if (value.type === 'Buffer') {
    if (typeof value.data === 'string') return Buffer.from(value.data, 'base64')
    if (Array.isArray(value.data)) return Buffer.from(value.data)
  }
  if (Array.isArray(value)) {
    return value.map((item) => reviveLegacyBuffers(item, depth + 1))
  }
  const keys = Object.keys(value)
  if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
    return Buffer.from(keys.sort((a, b) => Number(a) - Number(b)).map((k) => Number(value[k])))
  }
  for (const key of keys) {
    value[key] = reviveLegacyBuffers(value[key], depth + 1)
  }
  return value
}

function deserializeMessageJson(raw) {
  if (!raw) return undefined
  const parsed = JSON.parse(raw, BufferJSON.reviver)
  return reviveLegacyBuffers(parsed)
}

const DB_DIR = './database/session'
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true })
}

const DB_PATH = path.join(DB_DIR, 'session.db')
ensureSqliteIntegrity(DB_PATH)

const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('busy_timeout = 5000')
db.pragma('temp_store = MEMORY')
db.pragma('cache_size = -64000')
db.pragma('mmap_size = 268435456')

db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    name TEXT,
    notify TEXT,
    phone TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS lid_mappings (
    lid TEXT PRIMARY KEY,
    pn TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT,
    remoteJid TEXT,
    participant TEXT,
    fromMe INTEGER,
    message TEXT,
    timestamp INTEGER,
    PRIMARY KEY (remoteJid, id)
  );

  CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    subject TEXT,
    metadata TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS users (
    jid TEXT PRIMARY KEY,
    name TEXT,
    age INTEGER,
    registeredAt INTEGER,
    warnedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS blacklist (
    targetJid TEXT PRIMARY KEY,
    type TEXT,
    reason TEXT,
    blacklistedAt INTEGER,
    expiresAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS gempa_subscribers (
    chatJid TEXT PRIMARY KEY,
    enabled INTEGER,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS gempa_state (
    key TEXT PRIMARY KEY,
    value TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS viewonce (
    id TEXT PRIMARY KEY,
    chat TEXT,
    mediaType TEXT,
    mimetype TEXT,
    caption TEXT,
    sender TEXT,
    data BLOB,
    cachedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS processed_messages (
    remoteJid TEXT NOT NULL,
    id TEXT NOT NULL,
    processedAt INTEGER NOT NULL,
    PRIMARY KEY (remoteJid, id)
  );

  CREATE TABLE IF NOT EXISTS call_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    callId TEXT NOT NULL UNIQUE,
    callerJid TEXT,
    callerPn TEXT,
    callerName TEXT,
    isVideo INTEGER DEFAULT 0,
    isGroup INTEGER DEFAULT 0,
    status TEXT,
    reason TEXT,
    durationSec INTEGER DEFAULT 0,
    summary TEXT,
    rawJson TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chats (
    jid TEXT PRIMARY KEY,
    type TEXT NOT NULL DEFAULT 'private',
    name TEXT,
    muted INTEGER NOT NULL DEFAULT 0,
    mutedUntil INTEGER NOT NULL DEFAULT 0,
    muteReason TEXT,
    bypassRegister INTEGER NOT NULL DEFAULT 0,
    whitelisted INTEGER NOT NULL DEFAULT 0,
    nsfwEnabled INTEGER NOT NULL DEFAULT 0,
    commandCount INTEGER NOT NULL DEFAULT 0,
    lastActiveAt INTEGER,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS command_rules (
    command TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    tier TEXT NOT NULL DEFAULT 'free',
    minRole TEXT NOT NULL DEFAULT 'user',
    scope TEXT NOT NULL DEFAULT 'all',
    allowedChats TEXT NOT NULL DEFAULT '[]',
    deniedChats TEXT NOT NULL DEFAULT '[]',
    allowedUsers TEXT NOT NULL DEFAULT '[]',
    deniedUsers TEXT NOT NULL DEFAULT '[]',
    updatedAt INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);
  CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
  CREATE INDEX IF NOT EXISTS idx_processed_at ON processed_messages(processedAt);
  CREATE INDEX IF NOT EXISTS idx_call_logs_created ON call_logs(createdAt);
  CREATE INDEX IF NOT EXISTS idx_chats_type ON chats(type);
  CREATE INDEX IF NOT EXISTS idx_chats_last_active ON chats(lastActiveAt);
`)

/**
 * Adds a column to an existing SQLite table idempotently without losing prior data.
 */
function ensureTableColumn(tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all()
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`)
  }
}

ensureTableColumn('contacts', 'username', 'TEXT')
ensureTableColumn('users', 'pn', 'TEXT')
ensureTableColumn('users', 'lid', 'TEXT')
ensureTableColumn('users', 'lastSeenAt', 'INTEGER')
ensureTableColumn('users', 'commandCount', 'INTEGER NOT NULL DEFAULT 0')
ensureTableColumn('users', 'updatedAt', 'INTEGER')
ensureTableColumn('users', 'role', "TEXT NOT NULL DEFAULT 'user'")
ensureTableColumn('users', 'premiumUntil', 'INTEGER NOT NULL DEFAULT 0')
ensureTableColumn('users', 'premiumBy', 'TEXT')
ensureTableColumn('users', 'premiumAt', 'INTEGER')

ensureTableColumn('blacklist', 'altJid', 'TEXT')
ensureTableColumn('blacklist', 'targetName', 'TEXT')
ensureTableColumn('blacklist', 'blacklistedBy', 'TEXT')
ensureTableColumn('blacklist', 'updatedAt', 'INTEGER')
ensureTableColumn('chats', 'whitelisted', 'INTEGER NOT NULL DEFAULT 0')
ensureTableColumn('chats', 'nsfwEnabled', 'INTEGER NOT NULL DEFAULT 0')
ensureTableColumn('chats', 'reactModEnabled', 'INTEGER NOT NULL DEFAULT 0')
ensureTableColumn('chats', 'reactDelEmoji', 'TEXT')
ensureTableColumn('chats', 'reactKickEmoji', 'TEXT')

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_contacts_username ON contacts(username);
  CREATE INDEX IF NOT EXISTS idx_users_pn ON users(pn);
  CREATE INDEX IF NOT EXISTS idx_users_lid ON users(lid);
  CREATE INDEX IF NOT EXISTS idx_users_registered ON users(registeredAt);
  CREATE INDEX IF NOT EXISTS idx_blacklist_alt ON blacklist(altJid);
  CREATE INDEX IF NOT EXISTS idx_blacklist_type ON blacklist(type);
  CREATE INDEX IF NOT EXISTS idx_blacklist_expires ON blacklist(expiresAt);
`)

const stmts = {
  upsertContact: db.prepare(`
    INSERT INTO contacts (jid, name, notify, phone, username, updatedAt)
    VALUES (@jid, @name, @notify, @phone, @username, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      name = coalesce(excluded.name, contacts.name),
      notify = coalesce(excluded.notify, contacts.notify),
      phone = coalesce(excluded.phone, contacts.phone),
      username = coalesce(excluded.username, contacts.username),
      updatedAt = excluded.updatedAt
  `),
  clearContactUsername: db.prepare(`UPDATE contacts SET username = NULL, updatedAt = ? WHERE jid = ?`),
  getContactByUsername: db.prepare(`SELECT * FROM contacts WHERE lower(username) = lower(?) LIMIT 1`),

  upsertLid: db.prepare(`
    INSERT INTO lid_mappings (lid, pn, updatedAt)
    VALUES (@lid, @pn, @updatedAt)
    ON CONFLICT(lid) DO UPDATE SET
      pn = excluded.pn,
      updatedAt = excluded.updatedAt
  `),

  insertMessage: db.prepare(`
    INSERT OR REPLACE INTO messages (id, remoteJid, participant, fromMe, message, timestamp)
    VALUES (@id, @remoteJid, @participant, @fromMe, @message, @timestamp)
  `),

  getMessage: db.prepare(`
    SELECT message FROM messages WHERE remoteJid = ? AND id = ? LIMIT 1
  `),

  getMessageRecord: db.prepare(`
    SELECT id, remoteJid, participant, fromMe, message, timestamp
    FROM messages WHERE remoteJid = ? AND id = ? LIMIT 1
  `),

  getMessageById: db.prepare(`
    SELECT message FROM messages WHERE id = ? LIMIT 1
  `),

  getMessageRecordById: db.prepare(`
    SELECT id, remoteJid, participant, fromMe, message, timestamp
    FROM messages WHERE id = ? LIMIT 1
  `),

  upsertGroup: db.prepare(`
    INSERT INTO groups (id, subject, metadata, updatedAt)
    VALUES (@id, @subject, @metadata, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      subject = excluded.subject,
      metadata = excluded.metadata,
      updatedAt = excluded.updatedAt
  `),

  getContact: db.prepare(`SELECT * FROM contacts WHERE jid = ? LIMIT 1`),
  getGroup: db.prepare(`SELECT * FROM groups WHERE id = ? LIMIT 1`),
  markGroupStale: db.prepare(`UPDATE groups SET updatedAt = 0 WHERE id = ?`),
  markAllGroupsStale: db.prepare(`UPDATE groups SET updatedAt = 0`),
  listGroups: db.prepare(`SELECT * FROM groups ORDER BY updatedAt DESC`),
  getPnFromLid: db.prepare(`SELECT pn FROM lid_mappings WHERE lid = ? LIMIT 1`),
  getLidFromPn: db.prepare(`SELECT lid FROM lid_mappings WHERE pn = ? LIMIT 1`),
  getLidMappingsCount: db.prepare(`SELECT COUNT(*) as count FROM lid_mappings`),

  registerUser: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, updatedAt)
    VALUES (@jid, @pn, @lid, @name, @age, @registeredAt, @warnedAt, @lastSeenAt, @commandCount, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      name = excluded.name,
      age = excluded.age,
      registeredAt = coalesce(users.registeredAt, excluded.registeredAt),
      warnedAt = NULL,
      lastSeenAt = coalesce(excluded.lastSeenAt, users.lastSeenAt),
      updatedAt = excluded.updatedAt
  `),

  touchUser: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, updatedAt)
    VALUES (@jid, @pn, @lid, NULL, NULL, NULL, NULL, @lastSeenAt, @cmdInc, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      lastSeenAt = excluded.lastSeenAt,
      commandCount = users.commandCount + excluded.commandCount,
      updatedAt = excluded.updatedAt
  `),

  getUserByAny: db.prepare(`
    SELECT * FROM users
    WHERE jid = ? OR pn = ? OR lid = ?
    ORDER BY (registeredAt IS NOT NULL) DESC, coalesce(updatedAt, registeredAt, lastSeenAt, 0) DESC
    LIMIT 1
  `),
  getUser: db.prepare(`SELECT * FROM users WHERE jid = ? LIMIT 1`),
  listUsers: db.prepare(`
    SELECT * FROM users
    ORDER BY (registeredAt IS NOT NULL) DESC, coalesce(lastSeenAt, registeredAt, updatedAt, warnedAt, 0) DESC
  `),
  deleteUserByJid: db.prepare(`DELETE FROM users WHERE jid = ?`),
  clearUserRegistration: db.prepare(`
    UPDATE users SET name = NULL, age = NULL, registeredAt = NULL, warnedAt = NULL, updatedAt = ?
    WHERE jid = ?
  `),
  clearUserWarning: db.prepare(`UPDATE users SET warnedAt = NULL, updatedAt = ? WHERE jid = ?`),
  setUserRole: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, role, updatedAt)
    VALUES (@jid, @pn, @lid, NULL, NULL, NULL, NULL, @now, 0, @role, @now)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      role = excluded.role,
      updatedAt = excluded.updatedAt
  `),
  setUserPremium: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, premiumUntil, premiumBy, premiumAt, updatedAt)
    VALUES (@jid, @pn, @lid, NULL, NULL, NULL, NULL, @now, 0, @premiumUntil, @premiumBy, @premiumAt, @now)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      premiumUntil = excluded.premiumUntil,
      premiumBy = excluded.premiumBy,
      premiumAt = excluded.premiumAt,
      updatedAt = excluded.updatedAt
  `),
  clearExpiredPremiums: db.prepare(`
    UPDATE users SET premiumUntil = 0, premiumBy = NULL, premiumAt = NULL, updatedAt = ?
    WHERE premiumUntil > 0 AND premiumUntil <= ?
  `),
  listPremiumUsers: db.prepare(`
    SELECT * FROM users
    WHERE premiumUntil = -1 OR premiumUntil > ?
    ORDER BY (premiumUntil = -1) DESC, premiumUntil DESC
  `),
  listRoleUsers: db.prepare(`
    SELECT * FROM users
    WHERE lower(coalesce(role, 'user')) != 'user'
    ORDER BY role ASC, coalesce(updatedAt, 0) DESC
  `),
  getRegisteredUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users WHERE registeredAt IS NOT NULL`),
  getUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users WHERE registeredAt IS NOT NULL`),
  getTotalTrackedUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users`),
  setWarnedTime: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, updatedAt)
    VALUES (@jid, @pn, @lid, NULL, NULL, NULL, @warnedAt, @now, 0, @now)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      warnedAt = excluded.warnedAt,
      updatedAt = excluded.updatedAt
  `),

  addBlacklist: db.prepare(`
    INSERT INTO blacklist (targetJid, altJid, targetName, type, reason, blacklistedBy, blacklistedAt, expiresAt, updatedAt)
    VALUES (@targetJid, @altJid, @targetName, @type, @reason, @blacklistedBy, @blacklistedAt, @expiresAt, @updatedAt)
    ON CONFLICT(targetJid) DO UPDATE SET
      altJid = coalesce(excluded.altJid, blacklist.altJid),
      targetName = coalesce(excluded.targetName, blacklist.targetName),
      type = excluded.type,
      reason = excluded.reason,
      blacklistedBy = coalesce(excluded.blacklistedBy, blacklist.blacklistedBy),
      blacklistedAt = excluded.blacklistedAt,
      expiresAt = excluded.expiresAt,
      updatedAt = excluded.updatedAt
  `),

  removeBlacklist: db.prepare(`DELETE FROM blacklist WHERE targetJid = ?`),
  removeBlacklistByAny: db.prepare(`DELETE FROM blacklist WHERE targetJid = ? OR altJid = ?`),
  deleteExpiredBlacklists: db.prepare(`DELETE FROM blacklist WHERE expiresAt > 0 AND expiresAt <= ?`),
  clearAllBlacklists: db.prepare(`DELETE FROM blacklist`),
  clearBlacklistsByType: db.prepare(`DELETE FROM blacklist WHERE type = ?`),
  getBlacklist: db.prepare(`SELECT * FROM blacklist WHERE targetJid = ? LIMIT 1`),
  getBlacklistByAny: db.prepare(`SELECT * FROM blacklist WHERE targetJid = ? OR altJid = ? LIMIT 1`),
  listBlacklists: db.prepare(`SELECT * FROM blacklist ORDER BY blacklistedAt DESC`),
  getBlacklistCount: db.prepare(`SELECT COUNT(*) as count FROM blacklist WHERE expiresAt = 0 OR expiresAt > ?`),
  getContactsCount: db.prepare(`SELECT COUNT(*) as count FROM contacts`),
  getGroupsCount: db.prepare(`SELECT COUNT(*) as count FROM groups`),

  upsertChatActivity: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, 0, 0, NULL, 0, @cmdInc, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = excluded.type,
      name = coalesce(excluded.name, chats.name),
      commandCount = chats.commandCount + excluded.commandCount,
      lastActiveAt = excluded.lastActiveAt,
      updatedAt = excluded.updatedAt
  `),
  setChatMute: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, @muted, @mutedUntil, @muteReason, 0, 0, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = coalesce(excluded.type, chats.type),
      name = coalesce(excluded.name, chats.name),
      muted = excluded.muted,
      mutedUntil = excluded.mutedUntil,
      muteReason = excluded.muteReason,
      updatedAt = excluded.updatedAt
  `),
  setChatBypassRegister: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, whitelisted, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, 0, 0, NULL, @bypassRegister, 0, 0, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = coalesce(excluded.type, chats.type),
      name = coalesce(excluded.name, chats.name),
      bypassRegister = excluded.bypassRegister,
      updatedAt = excluded.updatedAt
  `),
  setChatWhitelist: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, whitelisted, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, 0, 0, NULL, 0, @whitelisted, 0, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = coalesce(excluded.type, chats.type),
      name = coalesce(excluded.name, chats.name),
      whitelisted = excluded.whitelisted,
      updatedAt = excluded.updatedAt
  `),
  getChatNsfw: db.prepare(`SELECT nsfwEnabled FROM chats WHERE jid = ? LIMIT 1`),
  setChatNsfw: db.prepare(`
    INSERT INTO chats (jid, type, nsfwEnabled, updatedAt)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET
      nsfwEnabled = excluded.nsfwEnabled,
      updatedAt = excluded.updatedAt
  `),
  getChatReactMod: db.prepare(`SELECT reactModEnabled, reactDelEmoji, reactKickEmoji FROM chats WHERE jid = ? LIMIT 1`),
  setChatReactMod: db.prepare(`
    INSERT INTO chats (jid, type, name, reactModEnabled, reactDelEmoji, reactKickEmoji, updatedAt)
    VALUES (@jid, @type, @name, @enabled, @delEmoji, @kickEmoji, @now)
    ON CONFLICT(jid) DO UPDATE SET
      name = coalesce(excluded.name, chats.name),
      reactModEnabled = excluded.reactModEnabled,
      reactDelEmoji = coalesce(excluded.reactDelEmoji, chats.reactDelEmoji),
      reactKickEmoji = coalesce(excluded.reactKickEmoji, chats.reactKickEmoji),
      updatedAt = excluded.updatedAt
  `),
  upsertCommandRule: db.prepare(`
    INSERT INTO command_rules (command, enabled, tier, minRole, scope, allowedChats, deniedChats, allowedUsers, deniedUsers, updatedAt)
    VALUES (@command, @enabled, @tier, @minRole, @scope, @allowedChats, @deniedChats, @allowedUsers, @deniedUsers, @updatedAt)
    ON CONFLICT(command) DO UPDATE SET
      enabled = excluded.enabled,
      tier = excluded.tier,
      minRole = excluded.minRole,
      scope = excluded.scope,
      allowedChats = excluded.allowedChats,
      deniedChats = excluded.deniedChats,
      allowedUsers = excluded.allowedUsers,
      deniedUsers = excluded.deniedUsers,
      updatedAt = excluded.updatedAt
  `),
  getCommandRule: db.prepare(`SELECT * FROM command_rules WHERE command = ? LIMIT 1`),
  deleteCommandRule: db.prepare(`DELETE FROM command_rules WHERE command = ?`),
  listCommandRules: db.prepare(`SELECT * FROM command_rules ORDER BY command ASC`),
  clearExpiredChatMutes: db.prepare(`
    UPDATE chats SET muted = 0, mutedUntil = 0, muteReason = NULL, updatedAt = ?
    WHERE muted = 1 AND mutedUntil > 0 AND mutedUntil <= ?
  `),
  getChat: db.prepare(`SELECT * FROM chats WHERE jid = ? LIMIT 1`),
  listChats: db.prepare(`SELECT * FROM chats ORDER BY coalesce(lastActiveAt, updatedAt, 0) DESC`),
  getChatsCount: db.prepare(`SELECT COUNT(*) as count FROM chats`),
  getActiveMutedChatsCount: db.prepare(`
    SELECT COUNT(*) as count FROM chats
    WHERE muted = 1 AND (mutedUntil = 0 OR mutedUntil > ?)
  `),

  upsertGempaSubscriber: db.prepare(`
    INSERT INTO gempa_subscribers (chatJid, enabled, updatedAt)
    VALUES (@chatJid, @enabled, @updatedAt)
    ON CONFLICT(chatJid) DO UPDATE SET
      enabled = excluded.enabled,
      updatedAt = excluded.updatedAt
  `),

  getGempaSubscriber: db.prepare(`SELECT * FROM gempa_subscribers WHERE chatJid = ? LIMIT 1`),
  listGempaSubscribers: db.prepare(`SELECT chatJid FROM gempa_subscribers WHERE enabled = 1`),

  getGempaState: db.prepare(`SELECT value FROM gempa_state WHERE key = ? LIMIT 1`),
  setGempaState: db.prepare(`
    INSERT INTO gempa_state (key, value, updatedAt)
    VALUES (@key, @value, @updatedAt)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updatedAt = excluded.updatedAt
  `),

  upsertViewOnce: db.prepare(`
    INSERT INTO viewonce (id, chat, mediaType, mimetype, caption, sender, data, cachedAt)
    VALUES (@id, @chat, @mediaType, @mimetype, @caption, @sender, @data, @cachedAt)
    ON CONFLICT(id) DO UPDATE SET
      data = excluded.data,
      cachedAt = excluded.cachedAt
  `),

  getViewOnce: db.prepare(`SELECT * FROM viewonce WHERE id = ? LIMIT 1`),
  deleteViewOnce: db.prepare(`DELETE FROM viewonce WHERE cachedAt < ?`),

  hasProcessedMsg: db.prepare(`SELECT 1 FROM processed_messages WHERE remoteJid = ? AND id = ? LIMIT 1`),
  insertProcessedMsg: db.prepare(`
    INSERT OR IGNORE INTO processed_messages (remoteJid, id, processedAt)
    VALUES (?, ?, ?)
  `),
  deleteOldProcessedMsgs: db.prepare(`DELETE FROM processed_messages WHERE processedAt < ?`),

  upsertCallLog: db.prepare(`
    INSERT INTO call_logs (
      callId, callerJid, callerPn, callerName, isVideo, isGroup,
      status, reason, durationSec, summary, rawJson, createdAt, updatedAt
    ) VALUES (
      @callId, @callerJid, @callerPn, @callerName, @isVideo, @isGroup,
      @status, @reason, @durationSec, @summary, @rawJson, @createdAt, @updatedAt
    )
    ON CONFLICT(callId) DO UPDATE SET
      callerJid = coalesce(excluded.callerJid, call_logs.callerJid),
      callerPn = coalesce(excluded.callerPn, call_logs.callerPn),
      callerName = coalesce(excluded.callerName, call_logs.callerName),
      isVideo = excluded.isVideo,
      isGroup = excluded.isGroup,
      status = excluded.status,
      reason = coalesce(excluded.reason, call_logs.reason),
      durationSec = excluded.durationSec,
      summary = excluded.summary,
      rawJson = excluded.rawJson,
      updatedAt = excluded.updatedAt
  `),
  getCallLogById: db.prepare(`SELECT * FROM call_logs WHERE id = ? LIMIT 1`),
  getCallLogByCallId: db.prepare(`SELECT * FROM call_logs WHERE callId = ? LIMIT 1`),
  getLatestCallLog: db.prepare(`SELECT * FROM call_logs ORDER BY updatedAt DESC, id DESC LIMIT 1`),
  listCallLogs: db.prepare(`SELECT * FROM call_logs ORDER BY updatedAt DESC, id DESC LIMIT ?`),
  countCallLogs: db.prepare(`SELECT COUNT(*) as count FROM call_logs`),
  pruneCallLogs: db.prepare(`
    DELETE FROM call_logs WHERE id NOT IN (
      SELECT id FROM call_logs ORDER BY updatedAt DESC, id DESC LIMIT ?
    )
  `)
}

// Bounded LRU RAM caches keep hot group metadata and message lookups off SQLite disk reads.
const GROUP_META_RAM_MAX = 300
const GROUP_META_RAM_TTL_MS = 5 * 60 * 1000
const MSG_RAM_MAX = 2000
const MSG_RAM_TTL_MS = 30 * 60 * 1000

const groupMetaRamCache = new Map()
const messageRamCache = new Map()
const messageByIdRamCache = new Map()

function setBoundedEntry(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    map.delete(oldestKey)
  }
  map.set(key, value)
}

function setGroupMetaRam(groupId, data) {
  const normId = normalizeJidSafe(groupId)
  if (!normId || !data) return
  setBoundedEntry(groupMetaRamCache, normId, { data, ts: Date.now() }, GROUP_META_RAM_MAX)
}

function getGroupMetaRam(groupId, maxAgeMs = GROUP_META_RAM_TTL_MS) {
  const normId = normalizeJidSafe(groupId)
  if (!normId) return null
  const entry = groupMetaRamCache.get(normId)
  if (!entry) return null
  const effectiveTtl = maxAgeMs > 0 ? Math.min(GROUP_META_RAM_TTL_MS, maxAgeMs) : GROUP_META_RAM_TTL_MS
  if (Date.now() - entry.ts > effectiveTtl) {
    groupMetaRamCache.delete(normId)
    return null
  }
  return entry.data
}

function deleteGroupMetaRam(groupId) {
  const normId = normalizeJidSafe(groupId)
  if (!normId) return
  groupMetaRamCache.delete(normId)
}

function setMessageRam(remoteJid, id, message, meta = null) {
  if (!id || !message) return
  const normJid = remoteJid || ''
  const now = Date.now()
  const record = {
    id,
    remoteJid: normJid,
    participant: meta?.participant || null,
    fromMe: Boolean(meta?.fromMe),
    timestamp: Number(meta?.timestamp || Math.floor(now / 1000)),
    message,
    ts: now
  }
  if (normJid) {
    setBoundedEntry(messageRamCache, `${normJid}:${id}`, record, MSG_RAM_MAX)
  }
  setBoundedEntry(messageByIdRamCache, id, record, MSG_RAM_MAX)
}

function getMessageEntryRam(remoteJid, id) {
  if (!id) return undefined
  const key = `${remoteJid || ''}:${id}`
  const entry = messageRamCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.ts > MSG_RAM_TTL_MS) {
    messageRamCache.delete(key)
    return undefined
  }
  return entry
}

function getMessageEntryByIdRam(id) {
  if (!id) return undefined
  const entry = messageByIdRamCache.get(id)
  if (!entry) return undefined
  if (Date.now() - entry.ts > MSG_RAM_TTL_MS) {
    messageByIdRamCache.delete(id)
    return undefined
  }
  return entry
}

function getMessageRam(remoteJid, id) {
  return getMessageEntryRam(remoteJid, id)?.message
}

function getMessageByIdRam(id) {
  return getMessageEntryByIdRam(id)?.message
}

const MSG_FLUSH_INTERVAL_MS = 1500
const MSG_FLUSH_BATCH_SIZE = 50
const pendingMessageWrites = new Map()
let msgFlushTimer = null

const flushMessagesTx = db.transaction((rows) => {
  for (const row of rows) {
    stmts.insertMessage.run(row)
  }
})

function flushPendingMessages() {
  if (msgFlushTimer) {
    clearTimeout(msgFlushTimer)
    msgFlushTimer = null
  }
  if (pendingMessageWrites.size === 0) return 0
  const batch = [...pendingMessageWrites.values()]
  pendingMessageWrites.clear()
  try {
    flushMessagesTx(batch)
    return batch.length
  } catch {
    return 0
  }
}

function queueMessagePersist(remoteJid, id, message, { participant = null, fromMe = false, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  if (!remoteJid || !id || !message) return
  setMessageRam(remoteJid, id, message, { participant, fromMe, timestamp })
  pendingMessageWrites.set(`${remoteJid}:${id}`, {
    id,
    remoteJid,
    participant: participant || null,
    fromMe: fromMe ? 1 : 0,
    message: serializeMessageJson(message),
    timestamp: Number(timestamp || Math.floor(Date.now() / 1000))
  })
  if (pendingMessageWrites.size >= MSG_FLUSH_BATCH_SIZE) {
    flushPendingMessages()
    return
  }
  if (!msgFlushTimer) {
    msgFlushTimer = setTimeout(() => {
      flushPendingMessages()
    }, MSG_FLUSH_INTERVAL_MS)
    msgFlushTimer.unref?.()
  }
}

const msgRetryMap = new Map()
/**
 * Bounded retry counter cache passed to Baileys to prevent unbounded memory growth.
 */
export const msgRetryCounterCache = {
  get: (key) => msgRetryMap.get(key),
  set: (key, value) => {
    msgRetryMap.set(key, value)
    if (msgRetryMap.size > 2000) {
      const firstKey = msgRetryMap.keys().next().value
      msgRetryMap.delete(firstKey)
    }
  },
  del: (key) => msgRetryMap.delete(key),
  flushAll: () => msgRetryMap.clear()
}

const USER_DEVICES_CACHE_MAX = 10_000
const USER_DEVICES_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const USER_DEVICES_HYDRATE_LIMIT = 5_000
const userDevicesCachePruners = []

/**
 * Creates a bounded LRU+TTL userDevicesCache hydrated from persisted signal_keys device-list rows.
 */
export function createHydratedUserDevicesCache() {
  const cache = new Map()

  const get = (key) => {
    if (!key) return undefined
    const entry = cache.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      cache.delete(key)
      return undefined
    }
    cache.delete(key)
    cache.set(key, entry)
    return entry.value
  }

  const set = (key, val) => {
    if (!key || val === undefined) return
    if (cache.has(key)) {
      cache.delete(key)
    } else if (cache.size >= USER_DEVICES_CACHE_MAX) {
      const oldestKey = cache.keys().next().value
      cache.delete(oldestKey)
    }
    cache.set(key, {
      value: val,
      expiresAt: Date.now() + USER_DEVICES_CACHE_TTL_MS
    })
  }

  const del = (key) => cache.delete(key)
  const flushAll = () => cache.clear()

  userDevicesCachePruners.push((now) => {
    for (const [k, v] of cache.entries()) {
      if (now > v.expiresAt) cache.delete(k)
    }
  })

  try {
    const hasSignalKeys = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signal_keys' LIMIT 1")
      .get()

    if (hasSignalKeys) {
      const lidSet = new Set()
      const pnSet = new Set()
      for (const mapping of db.prepare('SELECT lid, pn FROM lid_mappings').all()) {
        const normLid = normalizeJidSafe(mapping?.lid)
        const normPn = normalizeJidSafe(mapping?.pn)
        if (normLid) lidSet.add(normLid)
        if (normPn) pnSet.add(normPn)
      }

      const rows = db
        .prepare("SELECT id, value FROM signal_keys WHERE type = 'device-list' ORDER BY rowid DESC LIMIT ?")
        .all(USER_DEVICES_HYDRATE_LIMIT)

      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i]
        const user = String(row?.id || '').trim()
        if (!user) continue

        const server = lidSet.has(`${user}@lid`)
          ? 'lid'
          : pnSet.has(`${user}@s.whatsapp.net`)
            ? 's.whatsapp.net'
            : null
        if (!server) continue

        let parsed
        try {
          parsed = JSON.parse(row.value)
        } catch {
          continue
        }
        if (!Array.isArray(parsed) || parsed.length === 0) continue

        const devices = []
        for (const rawDev of parsed) {
          const devNum = typeof rawDev === 'object' && rawDev !== null ? Number(rawDev.device) : Number(rawDev)
          if (Number.isInteger(devNum) && devNum >= 0) {
            devices.push({ user, server, device: devNum })
          }
        }
        if (devices.length > 0) {
          set(user, devices)
        }
      }
    }
  } catch {}

  return { get, set, del, flushAll }
}

export const userDevicesCache = createHydratedUserDevicesCache()

const CHAT_NSFW_RAM_MAX = 5000
const chatNsfwRamCache = new Map()

/**
 * Checks whether NSFW commands are enabled for a chat JID, using RAM cache backed by SQLite.
 */
export function isChatNsfwEnabled(chatJid) {
  const normJid = normalizeJidSafe(chatJid)
  if (!normJid) return false
  if (chatNsfwRamCache.has(normJid)) {
    return chatNsfwRamCache.get(normJid)
  }
  const row = stmts.getChatNsfw.get(normJid)
  const enabled = Boolean(row?.nsfwEnabled)
  setBoundedEntry(chatNsfwRamCache, normJid, enabled, CHAT_NSFW_RAM_MAX)
  return enabled
}

/**
 * Persists and caches the per-chat NSFW toggle state in SQLite and RAM.
 */
export function setChatNsfw(chatJid, enabled) {
  const normJid = normalizeJidSafe(chatJid)
  if (!normJid) return false
  const flag = Boolean(enabled)
  const type = normJid.endsWith('@g.us') ? 'group' : 'private'
  stmts.setChatNsfw.run(normJid, type, flag ? 1 : 0, Date.now())
  setBoundedEntry(chatNsfwRamCache, normJid, flag, CHAT_NSFW_RAM_MAX)
  return flag
}

// Fast O(1) RAM caches for per-command policy rules and per-chat reaction moderation.
const DEFAULT_REACT_DEL_EMOJIS = ['🗑️', '🗑', '❌']
const DEFAULT_REACT_KICK_EMOJIS = ['👢', '🚫']
const VALID_ROLES = new Set(['user', 'mod', 'admin'])
const VALID_TIERS = new Set(['free', 'premium'])
const VALID_MIN_ROLES = new Set(['user', 'premium', 'mod', 'admin', 'owner'])
const VALID_SCOPES = new Set(['all', 'group', 'private'])

function safeJsonStringArray(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((v) => String(v || '').trim()).filter(Boolean))]
  if (!raw || typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? [...new Set(parsed.map((v) => String(v || '').trim()).filter(Boolean))] : []
  } catch {
    return []
  }
}

function hydrateCommandRuleRow(row) {
  if (!row) return null
  return {
    command: String(row.command || '').toLowerCase(),
    enabled: Boolean(row.enabled !== 0),
    tier: VALID_TIERS.has(String(row.tier || '').toLowerCase()) ? String(row.tier).toLowerCase() : 'free',
    minRole: VALID_MIN_ROLES.has(String(row.minRole || '').toLowerCase()) ? String(row.minRole).toLowerCase() : 'user',
    scope: VALID_SCOPES.has(String(row.scope || '').toLowerCase()) ? String(row.scope).toLowerCase() : 'all',
    allowedChats: safeJsonStringArray(row.allowedChats),
    deniedChats: safeJsonStringArray(row.deniedChats),
    allowedUsers: safeJsonStringArray(row.allowedUsers),
    deniedUsers: safeJsonStringArray(row.deniedUsers),
    updatedAt: Number(row.updatedAt || 0)
  }
}

const commandRulesRamCache = new Map()
try {
  for (const row of stmts.listCommandRules.all()) {
    const hydrated = hydrateCommandRuleRow(row)
    if (hydrated?.command) commandRulesRamCache.set(hydrated.command, hydrated)
  }
} catch {}

const CHAT_REACT_RAM_MAX = 2000
const chatReactModRamCache = new Map()

function parseEmojiList(raw, fallback) {
  if (!raw || typeof raw !== 'string') return [...fallback]
  const items = raw
    .split(/[,\s|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? [...new Set(items)] : [...fallback]
}

export function getChatReactMod(chatJid) {
  const normJid = normalizeJidSafe(chatJid)
  if (!normJid) {
    return {
      enabled: false,
      delEmojis: [...DEFAULT_REACT_DEL_EMOJIS],
      kickEmojis: [...DEFAULT_REACT_KICK_EMOJIS]
    }
  }
  if (chatReactModRamCache.has(normJid)) {
    return chatReactModRamCache.get(normJid)
  }
  const row = stmts.getChatReactMod.get(normJid)
  const cfg = {
    enabled: Boolean(row?.reactModEnabled === 1),
    delEmojis: parseEmojiList(row?.reactDelEmoji, DEFAULT_REACT_DEL_EMOJIS),
    kickEmojis: parseEmojiList(row?.reactKickEmoji, DEFAULT_REACT_KICK_EMOJIS)
  }
  setBoundedEntry(chatReactModRamCache, normJid, cfg, CHAT_REACT_RAM_MAX)
  return cfg
}

export function setChatReactMod(chatJid, { enabled, delEmoji = null, kickEmoji = null, name = null } = {}) {
  const normJid = normalizeJidSafe(chatJid)
  if (!normJid) return null
  const prev = getChatReactMod(normJid)
  const nextEnabled = enabled === undefined ? prev.enabled : Boolean(enabled)
  const nextDelRaw = delEmoji !== null && delEmoji !== undefined ? String(delEmoji).trim() : null
  const nextKickRaw = kickEmoji !== null && kickEmoji !== undefined ? String(kickEmoji).trim() : null
  const type = normJid.endsWith('@g.us') ? 'group' : 'private'

  stmts.setChatReactMod.run({
    jid: normJid,
    type,
    name: name || null,
    enabled: nextEnabled ? 1 : 0,
    delEmoji: nextDelRaw,
    kickEmoji: nextKickRaw,
    now: Date.now()
  })

  const freshRow = stmts.getChatReactMod.get(normJid)
  const cfg = {
    enabled: Boolean(freshRow?.reactModEnabled === 1),
    delEmojis: parseEmojiList(freshRow?.reactDelEmoji, DEFAULT_REACT_DEL_EMOJIS),
    kickEmojis: parseEmojiList(freshRow?.reactKickEmoji, DEFAULT_REACT_KICK_EMOJIS)
  }
  setBoundedEntry(chatReactModRamCache, normJid, cfg, CHAT_REACT_RAM_MAX)
  return cfg
}

// RAM + SQLite deduplication prevents replay of already-executed commands after reconnects.
const processedMsgSet = new Set()
const MAX_PROCESSED_KEYS = 5000

/**
 * Checks whether a message ID was already processed using RAM first and optionally SQLite.
 */
export function isMessageProcessed(remoteJid, id, checkDisk = true) {
  if (!id) return false
  const jid = remoteJid || ''
  const key = `${jid}:${id}`
  if (processedMsgSet.has(key)) return true
  if (!checkDisk) return false
  try {
    const row = stmts.hasProcessedMsg.get(jid, id)
    if (row) {
      processedMsgSet.add(key)
      return true
    }
  } catch {}
  return false
}

/**
 * Records a processed message ID in the bounded RAM set and optionally persists it to SQLite.
 */
export function markMessageProcessed(remoteJid, id, persist = true) {
  if (!id) return
  const jid = remoteJid || ''
  const key = `${jid}:${id}`
  processedMsgSet.add(key)
  if (processedMsgSet.size > MAX_PROCESSED_KEYS) {
    const firstKey = processedMsgSet.keys().next().value
    processedMsgSet.delete(firstKey)
  }
  if (!persist) return
  try {
    stmts.insertProcessedMsg.run(jid, id, Date.now())
  } catch {}
}

/**
 * Removes old processed-message rows beyond `maxAgeMs` to keep SQLite compact.
 */
export function pruneProcessedMessages(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  try {
    return stmts.deleteOldProcessedMsgs.run(Date.now() - maxAgeMs).changes
  } catch {
    return 0
  }
}

function normalizeJidSafe(jid) {
  if (!jid || typeof jid !== 'string') return ''
  const trimmed = jid.trim()
  if (!trimmed) return ''
  try {
    return jidNormalizedUser(trimmed)
  } catch {
    return trimmed
  }
}

function saveLidPairInternal(jidA, jidB, now = Date.now()) {
  const a = normalizeJidSafe(jidA)
  const b = normalizeJidSafe(jidB)
  if (!a || !b || a === b) return false
  let lid = null
  let pn = null
  if (a.endsWith('@lid') && b.endsWith('@s.whatsapp.net')) {
    lid = a
    pn = b
  } else if (b.endsWith('@lid') && a.endsWith('@s.whatsapp.net')) {
    lid = b
    pn = a
  }
  if (!lid || !pn) return false
  try {
    stmts.upsertLid.run({ lid, pn, updatedAt: now })
    return true
  } catch {
    return false
  }
}

function collectIdentityAliases(jid, extraAlt = null) {
  const set = new Set()
  const queue = [normalizeJidSafe(jid), normalizeJidSafe(extraAlt)].filter(Boolean)

  for (const item of queue) {
    if (set.has(item)) continue
    set.add(item)
    if (item.endsWith('@lid')) {
      const row = stmts.getPnFromLid.get(item)
      if (row?.pn) set.add(normalizeJidSafe(row.pn))
    } else if (item.endsWith('@s.whatsapp.net')) {
      const row = stmts.getLidFromPn.get(item)
      if (row?.lid) set.add(normalizeJidSafe(row.lid))
    }
  }

  return [...set]
}

function splitPnLidFromAliases(aliases, fallbackPn = null, fallbackLid = null) {
  let pn = normalizeJidSafe(fallbackPn) || null
  let lid = normalizeJidSafe(fallbackLid) || null
  for (const j of aliases) {
    if (!pn && j.endsWith('@s.whatsapp.net')) pn = j
    if (!lid && j.endsWith('@lid')) lid = j
  }
  return { pn, lid }
}

function findUserRowByAliases(aliases) {
  for (const alias of aliases) {
    const row = stmts.getUserByAny.get(alias, alias, alias)
    if (row) return row
  }
  return null
}

function findBlacklistRowByAliases(aliases) {
  const now = Date.now()
  for (const alias of aliases) {
    const row = stmts.getBlacklistByAny.get(alias, alias)
    if (!row) continue
    if (row.expiresAt > 0 && now >= row.expiresAt) {
      stmts.removeBlacklist.run(row.targetJid)
      continue
    }
    return row
  }
  return null
}

/**
 * Primary SQLite + RAM persistence controller for auth state, identities, groups, users, bans, and logs.
 */
export const store = {
  db,
  msgRetryCounterCache,
  userDevicesCache,
  isChatNsfwEnabled,
  setChatNsfw,
  getChatReactMod,
  setChatReactMod,
  isMessageProcessed,
  markMessageProcessed,
  pruneProcessedMessages,

  getAuthState: async () => {
    const auth = await useSqliteAuthState({ database: db })
    if (auth.state?.creds) {
      deepReviveAuthBuffers(auth.state.creds)
    }
    if (migrateLegacyAuthCreds(auth.state.creds)) {
      try {
        await auth.saveCreds()
      } catch {}
    }
    const hardenedStore = createHardenedSignalKeyStore(db, auth.state.keys)
    auth.state.keys = hardenedStore

    const rawSaveCreds = auth.saveCreds
    let credsLock = Promise.resolve()
    return {
      ...auth,
      hardenedStore,
      saveCreds: async () => {
        // Never persist incomplete mid-pairing or structurally corrupted credentials.
        if (!canPersistAuthCreds(auth.state.creds) || !validateAuthCredsIntegrity(auth.state.creds)) {
          return
        }
        const task = credsLock.then(() => rawSaveCreds(), () => rawSaveCreds())
        credsLock = task.catch(() => {})
        return await task
      }
    }
  },

  // Never prune live Signal pre-keys mid-session or decryption fails with 500 badSession disconnects.
  pruneSessionKeys: async () => {
    try {
      const threeDaysAgo = Math.floor(Date.now() / 1000) - (3 * 24 * 60 * 60)
      db.prepare('DELETE FROM messages WHERE timestamp < ?').run(threeDaysAgo)
    } catch {}
  },

  close: () => {
    flushPendingMessages()
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {}
    try {
      db.close()
    } catch {}
  },

  bind: (ev) => {
    ev.on('contacts.upsert', (contacts) => {
      const now = Date.now()
      const tx = db.transaction((items) => {
        for (const c of items) {
          const jid = jidNormalizedUser(c.id)
          const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
          const cleanUsername = typeof c.username === 'string' && c.username.trim()
            ? c.username.trim().replace(/^@+/, '')
            : null
          stmts.upsertContact.run({
            jid,
            name: c.name || null,
            notify: c.notify || null,
            phone,
            username: cleanUsername,
            updatedAt: now
          })
        }
      })
      tx(contacts)
    })

    ev.on('contacts.update', (updates) => {
      const now = Date.now()
      const tx = db.transaction((items) => {
        for (const c of items) {
          if (!c?.id) continue
          const jid = jidNormalizedUser(c.id)
          const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
          const cleanUsername = typeof c.username === 'string' && c.username.trim()
            ? c.username.trim().replace(/^@+/, '')
            : null
          stmts.upsertContact.run({
            jid,
            name: c.name || null,
            notify: c.notify || null,
            phone,
            username: cleanUsername,
            updatedAt: now
          })
        }
      })
      tx(updates)
    })

    ev.on('username.update', (update) => {
      if (!update?.id) return
      const jid = normalizeJidSafe(update.id)
      if (!jid) return
      const now = Date.now()
      if (update.operation === 'UsernameDeleteNotification' || update.username === null) {
        stmts.clearContactUsername.run(now, jid)
        return
      }
      if (typeof update.username === 'string' && update.username.trim()) {
        const cleanUsername = update.username.trim().replace(/^@+/, '')
        const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
        stmts.upsertContact.run({
          jid,
          name: update.displayName || null,
          notify: null,
          phone,
          username: cleanUsername,
          updatedAt: now
        })
      }
    })

    ev.on('lid-mapping.update', ({ lid, pn }) => {
      saveLidPairInternal(lid, pn, Date.now())
    })

    ev.on('messages.upsert', ({ messages }) => {
      if (!Array.isArray(messages) || messages.length === 0) return
      const now = Date.now()
      for (const m of messages) {
        // Harvest PN <-> LID mappings carried on message keys.
        if (m?.key) {
          if (m.key.participant && m.key.participantAlt) {
            saveLidPairInternal(m.key.participant, m.key.participantAlt, now)
          }
          if (m.key.remoteJid && m.key.remoteJidAlt) {
            saveLidPairInternal(m.key.remoteJid, m.key.remoteJidAlt, now)
          }
        }
        if (m?.key?.remoteJid === 'status@broadcast') continue
        if (!m.message) continue
        // Skip high-frequency protocol and reaction noise to minimize WAL write pressure.
        const keys = Object.keys(m.message)
        if (
          keys.length > 0 &&
          keys.every((k) => k === 'protocolMessage' || k === 'reactionMessage' || k === 'messageContextInfo')
        ) {
          continue
        }
        queueMessagePersist(m.key.remoteJid, m.key.id, m.message, {
          participant: m.key.participant || null,
          fromMe: Boolean(m.key.fromMe),
          timestamp: Number(m.messageTimestamp || Math.floor(now / 1000))
        })
      }
    })

    ev.on('groups.upsert', (groups) => {
      const now = Date.now()
      const tx = db.transaction((list) => {
        for (const g of list) {
          stmts.upsertGroup.run({
            id: g.id,
            subject: g.subject || 'Unknown Group',
            metadata: JSON.stringify(g),
            updatedAt: now
          })
          setGroupMetaRam(g.id, g)
          stmts.upsertChatActivity.run({
            jid: normalizeJidSafe(g.id),
            type: 'group',
            name: g.subject || null,
            cmdInc: 0,
            now
          })
        }
      })
      tx(groups)
    })

    ev.on('groups.update', (updates) => {
      const now = Date.now()
      for (const g of updates) {
        if (!g.id) continue
        const existing = stmts.getGroup.get(g.id)
        const oldMeta = existing ? JSON.parse(existing.metadata) : {}
        const merged = { ...oldMeta, ...g }
        stmts.upsertGroup.run({
          id: g.id,
          subject: merged.subject || 'Unknown Group',
          metadata: JSON.stringify(merged),
          updatedAt: now
        })
        setGroupMetaRam(g.id, merged)
        stmts.upsertChatActivity.run({
          jid: normalizeJidSafe(g.id),
          type: 'group',
          name: merged.subject || null,
          cmdInc: 0,
          now
        })
      }
    })

    ev.on('group-participants.update', ({ id }) => {
      if (id) store.invalidateGroupMetadata(id)
    })
  },

  rememberMessage: (remoteJid, id, message, opts = {}) => {
    queueMessagePersist(remoteJid, id, message, opts)
  },

  flushPendingMessages: () => flushPendingMessages(),

  loadMessage: async (remoteJid, id) => {
    if (!id) return undefined
    const ramHit = getMessageRam(remoteJid, id)
    if (ramHit) return ramHit
    try {
      const row = remoteJid ? stmts.getMessage.get(remoteJid, id) : undefined
      if (row) {
        const msg = deserializeMessageJson(row.message)
        if (msg) setMessageRam(remoteJid, id, msg)
        return msg
      }
      // Fallback by message ID when retry receipts arrive under a different PN/LID JID format.
      const ramById = getMessageByIdRam(id)
      if (ramById) return ramById
      const rowById = stmts.getMessageById.get(id)
      if (!rowById) return undefined
      const msgById = deserializeMessageJson(rowById.message)
      if (msgById) setMessageRam(remoteJid, id, msgById)
      return msgById
    } catch {
      return undefined
    }
  },

  loadMessageById: async (id) => {
    const ramHit = getMessageByIdRam(id)
    if (ramHit) return ramHit
    try {
      if (!id) return undefined
      const row = stmts.getMessageById.get(id)
      if (!row) return undefined
      const msg = deserializeMessageJson(row.message)
      if (msg) setMessageRam('', id, msg)
      return msg
    } catch {
      return undefined
    }
  },

  getMessageRecord: (remoteJid, id) => {
    if (!id) return null
    const ramHit = getMessageEntryRam(remoteJid, id) || getMessageEntryByIdRam(id)
    if (ramHit) {
      return {
        id: ramHit.id,
        remoteJid: ramHit.remoteJid || remoteJid || '',
        participant: ramHit.participant || null,
        fromMe: Boolean(ramHit.fromMe),
        timestamp: ramHit.timestamp || 0,
        message: ramHit.message
      }
    }
    try {
      const row =
        (remoteJid ? stmts.getMessageRecord.get(remoteJid, id) : null) ||
        stmts.getMessageRecordById.get(id)
      if (!row) return null
      const msg = deserializeMessageJson(row.message)
      if (msg) {
        setMessageRam(row.remoteJid, row.id, msg, {
          participant: row.participant,
          fromMe: Boolean(row.fromMe),
          timestamp: row.timestamp
        })
      }
      return {
        id: row.id,
        remoteJid: row.remoteJid,
        participant: row.participant || null,
        fromMe: Boolean(row.fromMe),
        timestamp: Number(row.timestamp || 0),
        message: msg || null
      }
    } catch {
      return null
    }
  },

  saveLidMapping: (lid, pn) => {
    return saveLidPairInternal(lid, pn, Date.now())
  },

  getAllAliases: (jid, extraAlt = null) => {
    return collectIdentityAliases(jid, extraAlt)
  },

  getName: (jid, extraAlt = null) => {
    if (!jid) return 'Anonymous'
    const aliases = collectIdentityAliases(jid, extraAlt)
    for (const alias of aliases) {
      if (alias.endsWith('@g.us')) {
        const g = stmts.getGroup.get(alias)
        if (g?.subject && g.subject !== 'Unknown Group') return g.subject
      }
      const user = stmts.getUserByAny.get(alias, alias, alias)
      if (user?.name) return user.name
      const contact = stmts.getContact.get(alias)
      if (contact?.name || contact?.notify) return contact.name || contact.notify
    }
    const normalized = normalizeJidSafe(jid)
    const contact = stmts.getContact.get(normalized)
    return contact?.name || contact?.notify || contact?.phone || 'Anonymous'
  },

  getContact: (jid, extraAlt = null) => {
    const aliases = collectIdentityAliases(jid, extraAlt)
    for (const alias of aliases) {
      const row = stmts.getContact.get(alias)
      if (row) return row
    }
    return null
  },

  getUsername: (jid, extraAlt = null) => {
    const aliases = collectIdentityAliases(jid, extraAlt)
    for (const alias of aliases) {
      const row = stmts.getContact.get(alias)
      if (row?.username) return row.username
    }
    return null
  },

  findJidByUsername: (username) => {
    const clean = String(username || '').trim().replace(/^@+/, '')
    if (!clean) return null
    const row = stmts.getContactByUsername.get(clean)
    return row?.jid || null
  },

  getPn: (lid) => {
    const norm = normalizeJidSafe(lid)
    if (!norm) return null
    const row = stmts.getPnFromLid.get(norm)
    return row?.pn || null
  },

  getLid: (pn) => {
    const norm = normalizeJidSafe(pn)
    if (!norm) return null
    const row = stmts.getLidFromPn.get(norm)
    return row?.lid || null
  },

  getLidMappingsCount: () => {
    return stmts.getLidMappingsCount.get()?.count || 0
  },

  getGroupMetadata: (groupId, options = {}) => {
    if (!groupId) return null
    const normId = normalizeJidSafe(groupId)
    const maxAgeMs = Number(options?.maxAgeMs || 0)
    const ramHit = getGroupMetaRam(normId, maxAgeMs > 0 ? maxAgeMs : GROUP_META_RAM_TTL_MS)
    if (ramHit) return ramHit
    const row = stmts.getGroup.get(normId)
    if (!row?.metadata) return null
    if (maxAgeMs > 0 && (!row.updatedAt || Date.now() - Number(row.updatedAt) > maxAgeMs)) {
      return undefined
    }
    try {
      const parsed = JSON.parse(row.metadata)
      if (parsed) setGroupMetaRam(normId, parsed)
      return parsed
    } catch {
      return null
    }
  },

  invalidateGroupMetadata: (groupId) => {
    if (!groupId) {
      groupMetaRamCache.clear()
      try {
        stmts.markAllGroupsStale.run()
      } catch {}
      return
    }
    deleteGroupMetaRam(groupId)
    try {
      const normId = normalizeJidSafe(groupId)
      if (normId) stmts.markGroupStale.run(normId)
    } catch {}
  },

  pruneRamCaches: () => {
    const now = Date.now()
    for (const [k, v] of groupMetaRamCache.entries()) {
      if (now - v.ts > GROUP_META_RAM_TTL_MS) groupMetaRamCache.delete(k)
    }
    for (const [k, v] of messageRamCache.entries()) {
      if (now - v.ts > MSG_RAM_TTL_MS) messageRamCache.delete(k)
    }
    for (const [k, v] of messageByIdRamCache.entries()) {
      if (now - v.ts > MSG_RAM_TTL_MS) messageByIdRamCache.delete(k)
    }
    for (const prune of userDevicesCachePruners) {
      prune(now)
    }
  },

  checkpointWal: () => {
    try {
      db.pragma('wal_checkpoint(PASSIVE)')
    } catch {}
  },

  backupSessionSnapshot: async () => {
    try {
      const credsRow = db.prepare('SELECT value FROM creds LIMIT 1').get()
      if (!credsRow?.value) return false
      const parsed = JSON.parse(credsRow.value)
      if (!parsed?.me?.id || !parsed?.registered) return false
      db.pragma('wal_checkpoint(PASSIVE)')
      const backupPath = `${DB_PATH}.bak`
      await db.backup(backupPath)
      return true
    } catch {
      return false
    }
  },

  getGroupSubject: (groupId) => {
    if (!groupId) return null
    const row = stmts.getGroup.get(normalizeJidSafe(groupId))
    return row?.subject && row.subject !== 'Unknown Group' ? row.subject : null
  },

  saveGroupMetadata: (groupId, metadata) => {
    if (!groupId || !metadata) return
    const normId = normalizeJidSafe(groupId)
    setGroupMetaRam(normId, metadata)
    const now = Date.now()
    try {
      stmts.upsertGroup.run({
        id: normId,
        subject: metadata.subject || 'Unknown Group',
        metadata: JSON.stringify(metadata),
        updatedAt: now
      })
      stmts.upsertChatActivity.run({
        jid: normId,
        type: 'group',
        name: metadata.subject || null,
        cmdInc: 0,
        now
      })
    } catch {}
  },

  registerUser: (jid, name, age, extra = {}) => {
    const now = Date.now()
    const extraAlt = extra?.altJid || (extra?.pn && extra.pn !== jid ? extra.pn : extra?.lid) || null
    if (extra?.pn && extra?.lid) saveLidPairInternal(extra.lid, extra.pn, now)

    const aliases = collectIdentityAliases(jid, extraAlt)
    const { pn, lid } = splitPnLidFromAliases(aliases, extra?.pn, extra?.lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || pn || normalizeJidSafe(jid)

    stmts.registerUser.run({
      jid: canonicalJid,
      pn: pn || existing?.pn || null,
      lid: lid || existing?.lid || null,
      name: name || 'User',
      age: Number(age) || 0,
      registeredAt: existing?.registeredAt || now,
      warnedAt: null,
      lastSeenAt: now,
      commandCount: existing?.commandCount || 0,
      updatedAt: now
    })
    return stmts.getUser.get(canonicalJid) || null
  },

  unregisterUser: (jid, extraAlt = null) => {
    if (!jid) return { removed: false, user: null }
    const aliases = collectIdentityAliases(jid, extraAlt)
    const existing = findUserRowByAliases(aliases)
    if (!existing || !existing.registeredAt) {
      return { removed: false, user: existing || null }
    }
    const now = Date.now()
    const tx = db.transaction(() => {
      for (const alias of aliases) {
        const row = stmts.getUserByAny.get(alias, alias, alias)
        if (row) stmts.clearUserRegistration.run(now, row.jid)
      }
      stmts.clearUserRegistration.run(now, existing.jid)
    })
    tx()
    return { removed: true, user: existing }
  },

  touchUserActivity: (jid, { altJid = null, pn = null, lid = null, isCommand = false } = {}) => {
    if (!jid) return null
    const now = Date.now()
    if (altJid) saveLidPairInternal(jid, altJid, now)
    if (pn && lid) saveLidPairInternal(lid, pn, now)

    const aliases = collectIdentityAliases(jid, altJid)
    const resolved = splitPnLidFromAliases(aliases, pn, lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || resolved.pn || normalizeJidSafe(jid)

    stmts.touchUser.run({
      jid: canonicalJid,
      pn: resolved.pn || existing?.pn || null,
      lid: resolved.lid || existing?.lid || null,
      lastSeenAt: now,
      cmdInc: isCommand ? 1 : 0,
      updatedAt: now
    })
    return stmts.getUser.get(canonicalJid) || null
  },

  getUser: (jid, extraAlt = null) => {
    if (!jid) return null
    const aliases = collectIdentityAliases(jid, extraAlt)
    return findUserRowByAliases(aliases)
  },

  getUsersCount: () => {
    return stmts.getRegisteredUsersCount.get()?.count || 0
  },

  getRegisteredUsersCount: () => {
    return stmts.getRegisteredUsersCount.get()?.count || 0
  },

  getTotalTrackedUsersCount: () => {
    return stmts.getTotalTrackedUsersCount.get()?.count || 0
  },

  setUserWarnedTime: (jid, timestamp, extra = {}) => {
    if (!jid) return
    const now = Date.now()
    const extraAlt = extra?.altJid || null
    if (extraAlt) saveLidPairInternal(jid, extraAlt, now)
    const aliases = collectIdentityAliases(jid, extraAlt)
    const { pn, lid } = splitPnLidFromAliases(aliases, extra?.pn, extra?.lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || pn || normalizeJidSafe(jid)

    stmts.setWarnedTime.run({
      jid: canonicalJid,
      pn: pn || existing?.pn || null,
      lid: lid || existing?.lid || null,
      warnedAt: timestamp,
      now
    })
  },

  getUserWarnedTime: (jid, extraAlt = null) => {
    if (!jid) return null
    const user = store.getUser(jid, extraAlt)
    return user?.warnedAt || null
  },

  resetUserWarning: (jid, extraAlt = null) => {
    if (!jid) return false
    const aliases = collectIdentityAliases(jid, extraAlt)
    const existing = findUserRowByAliases(aliases)
    if (!existing) return false
    stmts.clearUserWarning.run(Date.now(), existing.jid)
    return true
  },

  setUserRole: (jid, role = 'user', extra = {}) => {
    if (!jid) return null
    const cleanRole = String(role || 'user').trim().toLowerCase()
    const finalRole = VALID_ROLES.has(cleanRole) ? cleanRole : 'user'
    const now = Date.now()
    const extraAlt = extra?.altJid || (extra?.pn && extra.pn !== jid ? extra.pn : extra?.lid) || null
    if (extra?.pn && extra?.lid) saveLidPairInternal(extra.lid, extra.pn, now)
    const aliases = collectIdentityAliases(jid, extraAlt)
    const { pn, lid } = splitPnLidFromAliases(aliases, extra?.pn, extra?.lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || pn || normalizeJidSafe(jid)

    stmts.setUserRole.run({
      jid: canonicalJid,
      pn: pn || existing?.pn || null,
      lid: lid || existing?.lid || null,
      role: finalRole,
      now
    })
    return stmts.getUser.get(canonicalJid) || null
  },

  getUserRole: (jid, extraAlt = null) => {
    const user = store.getUser(jid, extraAlt)
    const r = String(user?.role || 'user').toLowerCase()
    return VALID_ROLES.has(r) ? r : 'user'
  },

  listRoleUsers: (roleFilter = 'all') => {
    const rows = stmts.listRoleUsers.all()
    const clean = String(roleFilter || 'all').toLowerCase()
    const filtered = clean === 'all' ? rows : rows.filter((r) => String(r.role || '').toLowerCase() === clean)
    return filtered.map((u) => {
      const aliases = collectIdentityAliases(u.jid, u.lid || u.pn)
      const { pn, lid } = splitPnLidFromAliases(aliases, u.pn, u.lid)
      return {
        jid: u.jid,
        pn: pn || (u.jid.endsWith('@s.whatsapp.net') ? u.jid : null),
        lid: lid || (u.jid.endsWith('@lid') ? u.jid : null),
        name: u.name || store.getName(u.jid, pn || lid),
        role: String(u.role || 'user').toLowerCase(),
        updatedAt: u.updatedAt || 0
      }
    })
  },

  setUserPremium: (jid, { durationMs = 0, permanent = false, by = null, altJid = null, pn = null, lid = null } = {}) => {
    if (!jid) return null
    const now = Date.now()
    if (altJid) saveLidPairInternal(jid, altJid, now)
    if (pn && lid) saveLidPairInternal(lid, pn, now)
    const aliases = collectIdentityAliases(jid, altJid)
    const split = splitPnLidFromAliases(aliases, pn, lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || split.pn || normalizeJidSafe(jid)

    let premiumUntil = -1
    if (!permanent && durationMs > 0) {
      const base = existing?.premiumUntil > now ? existing.premiumUntil : now
      premiumUntil = base + durationMs
    }

    stmts.setUserPremium.run({
      jid: canonicalJid,
      pn: split.pn || existing?.pn || null,
      lid: split.lid || existing?.lid || null,
      premiumUntil,
      premiumBy: by || existing?.premiumBy || null,
      premiumAt: now,
      now
    })
    return stmts.getUser.get(canonicalJid) || null
  },

  removeUserPremium: (jid, extraAlt = null) => {
    if (!jid) return { removed: false, user: null }
    const aliases = collectIdentityAliases(jid, extraAlt)
    const existing = findUserRowByAliases(aliases)
    if (!existing || (!existing.premiumUntil || existing.premiumUntil === 0)) {
      return { removed: false, user: existing || null }
    }
    const now = Date.now()
    stmts.setUserPremium.run({
      jid: existing.jid,
      pn: existing.pn || null,
      lid: existing.lid || null,
      premiumUntil: 0,
      premiumBy: null,
      premiumAt: null,
      now
    })
    return { removed: true, user: stmts.getUser.get(existing.jid) || existing }
  },

  getUserPremiumInfo: (jid, extraAlt = null) => {
    const user = store.getUser(jid, extraAlt)
    if (!user) return { active: false, permanent: false, until: 0, remainingMs: 0, by: null, at: 0 }
    const until = Number(user.premiumUntil || 0)
    if (until === -1) {
      return { active: true, permanent: true, until: -1, remainingMs: Infinity, by: user.premiumBy || null, at: user.premiumAt || 0 }
    }
    const now = Date.now()
    if (until > now) {
      return { active: true, permanent: false, until, remainingMs: until - now, by: user.premiumBy || null, at: user.premiumAt || 0 }
    }
    if (until > 0 && until <= now) {
      stmts.clearExpiredPremiums.run(now, now)
    }
    return { active: false, permanent: false, until: 0, remainingMs: 0, by: null, at: 0 }
  },

  isUserPremium: (jid, extraAlt = null) => {
    return store.getUserPremiumInfo(jid, extraAlt).active
  },

  listPremiumUsers: () => {
    const now = Date.now()
    stmts.clearExpiredPremiums.run(now, now)
    return stmts.listPremiumUsers.all(now).map((u) => {
      const aliases = collectIdentityAliases(u.jid, u.lid || u.pn)
      const { pn, lid } = splitPnLidFromAliases(aliases, u.pn, u.lid)
      const until = Number(u.premiumUntil || 0)
      return {
        jid: u.jid,
        pn: pn || (u.jid.endsWith('@s.whatsapp.net') ? u.jid : null),
        lid: lid || (u.jid.endsWith('@lid') ? u.jid : null),
        name: u.name || store.getName(u.jid, pn || lid),
        role: String(u.role || 'user').toLowerCase(),
        permanent: until === -1,
        premiumUntil: until,
        remainingMs: until === -1 ? Infinity : Math.max(0, until - now),
        premiumBy: u.premiumBy || null,
        premiumAt: u.premiumAt || 0
      }
    })
  },

  pruneExpiredPremiums: () => {
    const now = Date.now()
    return stmts.clearExpiredPremiums.run(now, now).changes
  },

  getCommandRule: (command) => {
    const key = String(command || '').trim().toLowerCase()
    if (!key) return null
    return commandRulesRamCache.get(key) || null
  },

  setCommandRule: (command, patch = {}) => {
    const key = String(command || '').trim().toLowerCase()
    if (!key) return null
    const prev = commandRulesRamCache.get(key) || {
      command: key,
      enabled: true,
      tier: 'free',
      minRole: 'user',
      scope: 'all',
      allowedChats: [],
      deniedChats: [],
      allowedUsers: [],
      deniedUsers: [],
      updatedAt: 0
    }

    const nextTier = patch.tier !== undefined && VALID_TIERS.has(String(patch.tier).toLowerCase())
      ? String(patch.tier).toLowerCase()
      : prev.tier
    const nextMinRole = patch.minRole !== undefined && VALID_MIN_ROLES.has(String(patch.minRole).toLowerCase())
      ? String(patch.minRole).toLowerCase()
      : prev.minRole
    const nextScope = patch.scope !== undefined && VALID_SCOPES.has(String(patch.scope).toLowerCase())
      ? String(patch.scope).toLowerCase()
      : prev.scope

    const merged = {
      command: key,
      enabled: patch.enabled === undefined ? prev.enabled : Boolean(patch.enabled),
      tier: nextTier,
      minRole: nextMinRole,
      scope: nextScope,
      allowedChats: patch.allowedChats !== undefined ? safeJsonStringArray(patch.allowedChats) : prev.allowedChats,
      deniedChats: patch.deniedChats !== undefined ? safeJsonStringArray(patch.deniedChats) : prev.deniedChats,
      allowedUsers: patch.allowedUsers !== undefined ? safeJsonStringArray(patch.allowedUsers) : prev.allowedUsers,
      deniedUsers: patch.deniedUsers !== undefined ? safeJsonStringArray(patch.deniedUsers) : prev.deniedUsers,
      updatedAt: Date.now()
    }

    stmts.upsertCommandRule.run({
      command: merged.command,
      enabled: merged.enabled ? 1 : 0,
      tier: merged.tier,
      minRole: merged.minRole,
      scope: merged.scope,
      allowedChats: JSON.stringify(merged.allowedChats),
      deniedChats: JSON.stringify(merged.deniedChats),
      allowedUsers: JSON.stringify(merged.allowedUsers),
      deniedUsers: JSON.stringify(merged.deniedUsers),
      updatedAt: merged.updatedAt
    })
    commandRulesRamCache.set(key, merged)
    return merged
  },

  deleteCommandRule: (command) => {
    const key = String(command || '').trim().toLowerCase()
    if (!key) return false
    const res = stmts.deleteCommandRule.run(key)
    commandRulesRamCache.delete(key)
    return res.changes > 0
  },

  listCommandRules: () => {
    return [...commandRulesRamCache.values()].sort((a, b) => a.command.localeCompare(b.command))
  },

  listUsers: ({ filter = 'all', search = '' } = {}) => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)

    const userRows = stmts.listUsers.all()
    const activeBans = stmts.listBlacklists.all().filter((b) => b.type === 'user')
    const byCanonical = new Map()

    for (const u of userRows) {
      const aliases = collectIdentityAliases(u.jid, u.lid || u.pn)
      const { pn, lid } = splitPnLidFromAliases(aliases, u.pn, u.lid)
      const contact = store.getContact(u.jid, pn || lid)
      const ban = findBlacklistRowByAliases(aliases)
      const entry = {
        jid: u.jid,
        pn: pn || (u.jid.endsWith('@s.whatsapp.net') ? u.jid : null),
        lid: lid || (u.jid.endsWith('@lid') ? u.jid : null),
        name: u.name || null,
        contactName: contact?.name || contact?.notify || null,
        username: store.getUsername(u.jid, pn || lid) || null,
        age: u.age || null,
        registered: Boolean(u.registeredAt),
        registeredAt: u.registeredAt || null,
        warnedAt: u.warnedAt || null,
        lastSeenAt: u.lastSeenAt || null,
        commandCount: Number(u.commandCount || 0),
        role: String(u.role || 'user').toLowerCase(),
        premium: Number(u.premiumUntil || 0) === -1 || Number(u.premiumUntil || 0) > now,
        premiumUntil: Number(u.premiumUntil || 0),
        blacklist: ban || null
      }
      byCanonical.set(u.jid, entry)
    }

    // Append blacklisted users who do not yet have a record in the users table.
    for (const ban of activeBans) {
      const aliases = collectIdentityAliases(ban.targetJid, ban.altJid)
      const alreadyTracked = aliases.some((a) => {
        for (const u of byCanonical.values()) {
          if (u.jid === a || u.pn === a || u.lid === a) return true
        }
        return false
      })
      if (!alreadyTracked) {
        const { pn, lid } = splitPnLidFromAliases(aliases)
        const contact = store.getContact(ban.targetJid, ban.altJid)
        byCanonical.set(ban.targetJid, {
          jid: ban.targetJid,
          pn,
          lid,
          name: null,
          contactName: ban.targetName || contact?.name || contact?.notify || null,
          username: store.getUsername(ban.targetJid, ban.altJid) || null,
          age: null,
          registered: false,
          registeredAt: null,
          warnedAt: null,
          lastSeenAt: ban.blacklistedAt || null,
          commandCount: 0,
          role: 'user',
          premium: false,
          premiumUntil: 0,
          blacklist: ban
        })
      }
    }

    let list = [...byCanonical.values()]
    const cleanFilter = String(filter || 'all').toLowerCase()
    if (cleanFilter === 'registered' || cleanFilter === 'terdaftar') {
      list = list.filter((u) => u.registered)
    } else if (cleanFilter === 'unregistered' || cleanFilter === 'belum') {
      list = list.filter((u) => !u.registered)
    } else if (cleanFilter === 'blacklist' || cleanFilter === 'banned') {
      list = list.filter((u) => Boolean(u.blacklist))
    } else if (cleanFilter === 'premium' || cleanFilter === 'prem') {
      list = list.filter((u) => u.premium)
    } else if (cleanFilter === 'role' || cleanFilter === 'staff' || cleanFilter === 'mod' || cleanFilter === 'admin') {
      list = list.filter((u) => u.role && u.role !== 'user')
    }

    const q = String(search || '').trim().toLowerCase().replace(/^@+/, '')
    if (q) {
      list = list.filter((u) => {
        const hay = [u.name, u.contactName, u.username, u.jid, u.pn, u.lid, u.blacklist?.reason]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    return list
  },

  addBlacklist: (targetJid, type, reason, durationMs = 0, meta = {}) => {
    const now = Date.now()
    const normalized = normalizeJidSafe(targetJid)
    const extraAlt = normalizeJidSafe(meta?.altJid || '') || null
    if (extraAlt) saveLidPairInternal(normalized, extraAlt, now)

    const aliases = type === 'chat' ? [normalized] : collectIdentityAliases(normalized, extraAlt)
    const existing = findBlacklistRowByAliases(aliases)
    const { pn, lid } = type === 'chat'
      ? { pn: null, lid: null }
      : splitPnLidFromAliases(aliases)

    const canonicalTarget = existing?.targetJid || (type === 'chat' ? normalized : (pn || normalized))
    const resolvedAlt = type === 'chat'
      ? null
      : (canonicalTarget === pn ? lid : pn) || extraAlt || existing?.altJid || null
    const expiresAt = durationMs > 0 ? now + durationMs : 0

    // Remove duplicate alias rows before upserting the canonical target row.
    if (type !== 'chat') {
      for (const alias of aliases) {
        if (alias !== canonicalTarget) {
          stmts.removeBlacklist.run(alias)
        }
      }
    }

    stmts.addBlacklist.run({
      targetJid: canonicalTarget,
      altJid: resolvedAlt,
      targetName: meta?.targetName || existing?.targetName || null,
      type: type || 'user',
      reason: reason || 'Tidak ada alasan',
      blacklistedBy: meta?.blacklistedBy || null,
      blacklistedAt: now,
      expiresAt,
      updatedAt: now
    })

    const entry = stmts.getBlacklist.get(canonicalTarget)
    return {
      updated: Boolean(existing),
      previous: existing || null,
      entry
    }
  },

  removeBlacklistEntry: (targetJid, extraAlt = null) => {
    if (!targetJid) return { removed: false, entry: null, removedCount: 0 }
    const aliases = collectIdentityAliases(targetJid, extraAlt)
    const existing = findBlacklistRowByAliases(aliases)
    let removedCount = 0
    const tx = db.transaction(() => {
      for (const alias of aliases) {
        removedCount += stmts.removeBlacklistByAny.run(alias, alias).changes
      }
      if (existing) {
        removedCount += stmts.removeBlacklist.run(existing.targetJid).changes
      }
    })
    tx()
    return { removed: removedCount > 0, entry: existing || null, removedCount }
  },

  removeBlacklist: (targetJid, extraAlt = null) => {
    return store.removeBlacklistEntry(targetJid, extraAlt).removed
  },

  clearBlacklists: (scope = 'all') => {
    const now = Date.now()
    const clean = String(scope || 'all').toLowerCase()
    if (clean === 'expired') {
      return stmts.deleteExpiredBlacklists.run(now).changes
    }
    if (clean === 'user') {
      return stmts.clearBlacklistsByType.run('user').changes
    }
    if (clean === 'chat' || clean === 'grup' || clean === 'group') {
      return stmts.clearBlacklistsByType.run('chat').changes
    }
    return stmts.clearAllBlacklists.run().changes
  },

  getBlacklist: (targetJid, extraAlt = null) => {
    if (!targetJid) return null
    const aliases = collectIdentityAliases(targetJid, extraAlt)
    return findBlacklistRowByAliases(aliases)
  },

  listBlacklists: ({ type = 'all', mode = 'all', search = '' } = {}) => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)
    let active = stmts.listBlacklists.all()

    const cleanType = String(type || 'all').toLowerCase()
    if (cleanType === 'user') {
      active = active.filter((row) => row.type === 'user')
    } else if (cleanType === 'chat' || cleanType === 'grup' || cleanType === 'group') {
      active = active.filter((row) => row.type === 'chat')
    }

    const cleanMode = String(mode || 'all').toLowerCase()
    if (cleanMode === 'permanent' || cleanMode === 'permanen') {
      active = active.filter((row) => !row.expiresAt || row.expiresAt <= 0)
    } else if (cleanMode === 'temporary' || cleanMode === 'sementara') {
      active = active.filter((row) => row.expiresAt > 0)
    }

    const q = String(search || '').trim().toLowerCase()
    if (q) {
      active = active.filter((row) => {
        const liveName = row.type === 'chat'
          ? store.getGroupSubject(row.targetJid)
          : store.getName(row.targetJid, row.altJid)
        const hay = [row.targetJid, row.altJid, row.targetName, liveName, row.reason]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    return active
  },

  getBlacklistCount: () => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)
    return stmts.getBlacklistCount.get(now)?.count || 0
  },

  upsertChatActivity: (jid, { type = null, name = null, isCommand = false } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    if (!norm || norm === 'status@broadcast' || norm.endsWith('@newsletter')) return null
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    const now = Date.now()
    stmts.upsertChatActivity.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      cmdInc: isCommand ? 1 : 0,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  getChat: (jid) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const row = stmts.getChat.get(norm)
    if (!row) return null
    if (row.muted === 1 && row.mutedUntil > 0 && Date.now() >= row.mutedUntil) {
      const now = Date.now()
      stmts.clearExpiredChatMutes.run(now, now)
      return stmts.getChat.get(norm) || null
    }
    return row
  },

  setChatMute: (jid, muted, { durationMs = 0, reason = '', type = null, name = null } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const now = Date.now()
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    const mutedInt = muted ? 1 : 0
    const mutedUntil = muted && durationMs > 0 ? now + durationMs : 0
    stmts.setChatMute.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      muted: mutedInt,
      mutedUntil,
      muteReason: muted ? (reason || 'Dibisukan oleh pemilik bot') : null,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  setChatBypassRegister: (jid, enabled, { type = null, name = null } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const now = Date.now()
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    stmts.setChatBypassRegister.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      bypassRegister: enabled ? 1 : 0,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  setChatWhitelist: (jid, enabled, { type = null, name = null } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const now = Date.now()
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    stmts.setChatWhitelist.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      whitelisted: enabled ? 1 : 0,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  isChatWhitelisted: (jid) => {
    if (!jid) return false
    const row = stmts.getChat.get(normalizeJidSafe(jid))
    return Boolean(row && row.whitelisted === 1)
  },

  listChats: ({ filter = 'all', search = '', defaultGroupBlacklist = false } = {}) => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)
    stmts.clearExpiredChatMutes.run(now, now)

    const chatRows = stmts.listChats.all()
    const groupRows = stmts.listGroups.all()
    const activeChatBans = stmts.listBlacklists.all().filter((b) => b.type === 'chat')
    const merged = new Map()

    for (const c of chatRows) {
      merged.set(c.jid, {
        jid: c.jid,
        type: c.type || (c.jid.endsWith('@g.us') ? 'group' : 'private'),
        name: c.name || null,
        participantCount: null,
        muted: Boolean(c.muted === 1),
        mutedUntil: c.mutedUntil || 0,
        muteReason: c.muteReason || null,
        bypassRegister: Boolean(c.bypassRegister === 1),
        whitelisted: Boolean(c.whitelisted === 1),
        nsfwEnabled: Boolean(c.nsfwEnabled === 1),
        reactModEnabled: Boolean(c.reactModEnabled === 1),
        defaultBlacklisted: false,
        commandCount: Number(c.commandCount || 0),
        lastActiveAt: c.lastActiveAt || c.updatedAt || 0,
        blacklist: null
      })
    }

    for (const g of groupRows) {
      const norm = normalizeJidSafe(g.id)
      let participantCount = null
      try {
        const meta = JSON.parse(g.metadata)
        if (Array.isArray(meta?.participants)) participantCount = meta.participants.length
      } catch {}
      const existing = merged.get(norm)
      if (existing) {
        existing.type = 'group'
        if (g.subject && g.subject !== 'Unknown Group') existing.name = g.subject
        existing.participantCount = participantCount
        if (!existing.lastActiveAt && g.updatedAt) existing.lastActiveAt = g.updatedAt
      } else {
        merged.set(norm, {
          jid: norm,
          type: 'group',
          name: g.subject && g.subject !== 'Unknown Group' ? g.subject : null,
          participantCount,
          muted: false,
          mutedUntil: 0,
          muteReason: null,
          bypassRegister: false,
          whitelisted: false,
          nsfwEnabled: false,
          defaultBlacklisted: false,
          commandCount: 0,
          lastActiveAt: g.updatedAt || 0,
          blacklist: null
        })
      }
    }

    for (const ban of activeChatBans) {
      const norm = normalizeJidSafe(ban.targetJid)
      const existing = merged.get(norm)
      if (existing) {
        existing.blacklist = ban
        if (!existing.name && ban.targetName) existing.name = ban.targetName
      } else {
        merged.set(norm, {
          jid: norm,
          type: norm.endsWith('@g.us') ? 'group' : 'private',
          name: ban.targetName || null,
          participantCount: null,
          muted: false,
          mutedUntil: 0,
          muteReason: null,
          bypassRegister: false,
          whitelisted: false,
          nsfwEnabled: false,
          defaultBlacklisted: false,
          commandCount: 0,
          lastActiveAt: ban.blacklistedAt || 0,
          blacklist: ban
        })
      }
    }

    // Populate effective ban and default-blacklist state for every tracked chat entry.
    for (const item of merged.values()) {
      if (!item.blacklist) {
        const ban = findBlacklistRowByAliases(
          item.type === 'group' ? [item.jid] : collectIdentityAliases(item.jid)
        )
        if (ban && (item.type === 'group' || ban.type === 'chat')) {
          item.blacklist = ban
        }
      }
      if (!item.name && item.type === 'private') {
        const resolvedName = store.getName(item.jid)
        if (resolvedName && resolvedName !== 'Anonymous') item.name = resolvedName
      }
      item.defaultBlacklisted = Boolean(
        defaultGroupBlacklist && item.type === 'group' && !item.whitelisted && !item.blacklist
      )
    }

    let list = [...merged.values()].sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
    const cleanFilter = String(filter || 'all').toLowerCase()
    if (cleanFilter === 'group' || cleanFilter === 'grup') {
      list = list.filter((c) => c.type === 'group')
    } else if (cleanFilter === 'private' || cleanFilter === 'pribadi') {
      list = list.filter((c) => c.type === 'private')
    } else if (cleanFilter === 'blacklist' || cleanFilter === 'banned') {
      list = list.filter((c) => Boolean(c.blacklist || c.defaultBlacklisted))
    } else if (cleanFilter === 'whitelist' || cleanFilter === 'allowed' || cleanFilter === 'izin') {
      list = list.filter((c) => c.type === 'group' && c.whitelisted && !c.blacklist)
    } else if (cleanFilter === 'mute' || cleanFilter === 'muted') {
      list = list.filter((c) => c.muted)
    } else if (cleanFilter === 'bebas' || cleanFilter === 'bypass') {
      list = list.filter((c) => c.bypassRegister)
    } else if (cleanFilter === 'nsfw') {
      list = list.filter((c) => c.nsfwEnabled)
    }

    const q = String(search || '').trim().toLowerCase()
    if (q) {
      list = list.filter((c) => {
        const hay = [c.name, c.jid, c.blacklist?.reason, c.muteReason]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    return list
  },

  getChatSummaryCounts: (defaultGroupBlacklist = false) => {
    const all = store.listChats({ filter: 'all', defaultGroupBlacklist })
    const explicitBlacklisted = all.filter((c) => Boolean(c.blacklist)).length
    const defaultBlacklisted = all.filter((c) => c.defaultBlacklisted).length
    const whitelistedGroups = all.filter((c) => c.type === 'group' && c.whitelisted && !c.blacklist).length
    return {
      total: all.length,
      groups: all.filter((c) => c.type === 'group').length,
      privates: all.filter((c) => c.type === 'private').length,
      blacklisted: explicitBlacklisted + defaultBlacklisted,
      explicitBlacklisted,
      defaultBlacklisted,
      whitelistedGroups,
      muted: all.filter((c) => c.muted).length,
      bypassRegister: all.filter((c) => c.bypassRegister).length,
      nsfw: all.filter((c) => c.nsfwEnabled).length
    }
  },

  pruneExpiredAccessControls: () => {
    const now = Date.now()
    const bl = stmts.deleteExpiredBlacklists.run(now).changes
    const mutes = stmts.clearExpiredChatMutes.run(now, now).changes
    const premiums = stmts.clearExpiredPremiums.run(now, now).changes
    return { expiredBlacklists: bl, expiredMutes: mutes, expiredPremiums: premiums }
  },

  getContactsCount: () => {
    return stmts.getContactsCount.get()?.count || 0
  },

  getGroupsCount: () => {
    return stmts.getGroupsCount.get()?.count || 0
  },

  setGempaNotify: (chatJid, enabled) => {
    if (!chatJid) return
    const normalized = jidNormalizedUser(chatJid)
    stmts.upsertGempaSubscriber.run({
      chatJid: normalized,
      enabled: enabled ? 1 : 0,
      updatedAt: Date.now()
    })
  },

  getGempaNotify: (chatJid) => {
    if (!chatJid) return false
    const normalized = jidNormalizedUser(chatJid)
    const row = stmts.getGempaSubscriber.get(normalized)
    return Boolean(row && row.enabled === 1)
  },

  getGempaSubscribers: () => {
    const rows = stmts.listGempaSubscribers.all()
    return rows.map((r) => r.chatJid)
  },

  getLastGempaState: (key) => {
    const row = stmts.getGempaState.get(key)
    return row ? row.value : null
  },

  setLastGempaState: (key, value) => {
    stmts.setGempaState.run({
      key,
      value: String(value),
      updatedAt: Date.now()
    })
  },

  saveViewOnce: (id, payload) => {
    if (!id || !payload) return false
    const mediaType = payload.mediaType || 'image'
    const isText = mediaType === 'text'
    const data = isText
      ? Buffer.from(String(payload.text || ''), 'utf8')
      : payload.buffer

    if (!Buffer.isBuffer(data) || (isText && data.length === 0)) return false

    stmts.upsertViewOnce.run({
      id,
      chat: payload.chat || null,
      mediaType,
      mimetype: payload.mimetype || (isText ? 'text/plain' : null),
      caption: isText ? String(payload.text || '') : (payload.caption || ''),
      sender: payload.sender || null,
      data,
      cachedAt: Date.now()
    })
    return true
  },

  getViewOnce: (id) => {
    if (!id) return null
    const row = stmts.getViewOnce.get(id)
    if (!row?.data) return null
    if (row.mediaType === 'text') {
      return {
        mediaType: 'text',
        text: row.caption || Buffer.from(row.data).toString('utf8'),
        mimetype: row.mimetype || 'text/plain',
        sender: row.sender,
        chat: row.chat,
        cachedAt: row.cachedAt
      }
    }
    return {
      buffer: Buffer.from(row.data),
      mediaType: row.mediaType,
      mimetype: row.mimetype,
      caption: row.caption || '',
      sender: row.sender,
      chat: row.chat,
      cachedAt: row.cachedAt
    }
  },

  pruneViewOnce: (maxAgeMs = 24 * 60 * 60 * 1000) => {
    return stmts.deleteViewOnce.run(Date.now() - maxAgeMs).changes
  },

  saveCallLog: (entry) => {
    if (!entry?.callId) return null
    const now = Date.now()
    stmts.upsertCallLog.run({
      callId: String(entry.callId),
      callerJid: entry.callerJid || null,
      callerPn: entry.callerPn || null,
      callerName: entry.callerName || null,
      isVideo: entry.isVideo ? 1 : 0,
      isGroup: entry.isGroup ? 1 : 0,
      status: entry.status || 'unknown',
      reason: entry.reason || null,
      durationSec: Number(entry.durationSec) || 0,
      summary: entry.summary || '',
      rawJson: typeof entry.rawJson === 'string' ? entry.rawJson : JSON.stringify(entry.rawJson || {}),
      createdAt: entry.createdAt || now,
      updatedAt: now
    })
    stmts.pruneCallLogs.run(100)
    return stmts.getCallLogByCallId.get(String(entry.callId)) || null
  },

  getCallLogById: (id) => {
    if (!Number.isFinite(Number(id))) return null
    return stmts.getCallLogById.get(Number(id)) || null
  },

  getCallLogByCallId: (callId) => {
    if (!callId) return null
    return stmts.getCallLogByCallId.get(String(callId)) || null
  },

  getLatestCallLog: () => {
    return stmts.getLatestCallLog.get() || null
  },

  listCallLogs: (limit = 10) => {
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50)
    return stmts.listCallLogs.all(safeLimit)
  },

  getCallLogsCount: () => {
    return stmts.countCallLogs.get()?.count || 0
  }
}

export default store
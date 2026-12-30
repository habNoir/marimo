/**
 * @file utils/companionPlatform.js
 * Companion profile config, standalone ClientPayload Android login spoof, and hint persistence.
 */

import fs from 'node:fs'
import path from 'node:path'

export const VALID_DEVICE_PROFILES = ['auto', 'desktop', 'web', 'smb_android']

const HINT_FILE_REL = path.join('database', 'companion-hint.json')
const DETECT_TIMEOUT_MS = 4500

const BUSINESS_OG_PATTERN =
  /^(?:business account|akun bisnis|cuenta de empresa|conta comercial|compte professionnel|unternehmenskonto|account business|zakelijk account|бизнес-аккаунт|حساب تجاري|व्यावसायिक खाता)$/i

const PROFILE_CONFIGS = {
  web: {
    id: 'web',
    label: 'Web Browser (Chrome Desktop)',
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    companionPlatform: 'web'
  },
  desktop: {
    id: 'desktop',
    label: 'WhatsApp Desktop (Universal Companion)',
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    companionPlatform: 'desktop'
  },
  smb_android: {
    id: 'smb_android',
    label: 'WhatsApp Business (SMB Android Companion)',
    browser: ['Android', 'Chrome', '14.0.0'],
    companionPlatform: 'smb_android'
  }
}

/**
 * Returns true when runtime ClientPayload Android login spoofing is enabled.
 * Disable by setting env RVO_PATCH=0 or MARIMO_ANDROID_SPOOF=0.
 */
export function isClientPayloadSpoofEnabled() {
  return process.env.RVO_PATCH !== '0' && process.env.MARIMO_ANDROID_SPOOF !== '0'
}

function withDynamicCapabilities(profile) {
  const spoofEnabled = isClientPayloadSpoofEnabled()
  return {
    ...profile,
    supportsViewOnce: profile.id === 'smb_android' ? true : spoofEnabled,
    androidLoginSpoof: spoofEnabled
  }
}

/**
 * Wraps proto.ClientPayload.encode once so logged-in sessions present Android UserAgent
 * (enabling View-Once, Grup Pesan Terbatas, and VoIP) while keeping initial registration
 * (devicePairingData) clean as Desktop/Web across Regular and Business accounts.
 */
export function installClientPayloadSpoof(protoObj, options = {}) {
  const CP = protoObj?.ClientPayload
  if (!CP || typeof CP.encode !== 'function') {
    return { patched: false, alreadyPatched: false }
  }

  if (CP.__marimoSpoofPatched) {
    if (typeof options.getPreferredPlatform === 'function') {
      CP.__marimoGetPreferredPlatform = options.getPreferredPlatform
    }
    return { patched: true, alreadyPatched: true }
  }

  CP.__marimoGetPreferredPlatform =
    typeof options.getPreferredPlatform === 'function' ? options.getPreferredPlatform : () => 'desktop'

  const origEncode = CP.encode

  CP.encode = function marimoSpoofedClientPayloadEncode(message, writer) {
    try {
      if (isClientPayloadSpoofEnabled() && message?.userAgent && !message.devicePairingData) {
        const preferred = String(CP.__marimoGetPreferredPlatform?.() || '').trim().toLowerCase()
        const platformEnum = CP.UserAgent?.Platform || {}
        const ANDROID = platformEnum.ANDROID ?? 0
        const SMB_ANDROID = platformEnum.SMB_ANDROID ?? 10
        const useSmbAndroid = preferred === 'smb_android' || message.userAgent.platform === SMB_ANDROID

        const prevAgent = message.userAgent
        const spoofedUserAgent = {
          ...prevAgent,
          platform: useSmbAndroid ? SMB_ANDROID : ANDROID,
          osVersion: !prevAgent.osVersion || prevAgent.osVersion === '0.1' ? '13' : prevAgent.osVersion,
          device: !prevAgent.device || prevAgent.device === 'Desktop' ? 'Android' : prevAgent.device,
          osBuildNumber:
            !prevAgent.osBuildNumber || prevAgent.osBuildNumber === '0.1' ? '13' : prevAgent.osBuildNumber
        }

        const spoofedMessage = {
          ...message,
          userAgent: spoofedUserAgent
        }
        delete spoofedMessage.webInfo

        return origEncode.call(this, spoofedMessage, writer)
      }
    } catch {}

    return origEncode.call(this, message, writer)
  }

  CP.__marimoSpoofPatched = true
  return { patched: true, alreadyPatched: false }
}

export function normalizeDeviceProfile(raw) {
  const clean = String(raw || '').trim().toLowerCase()
  if (clean === 'android') return 'desktop'
  return VALID_DEVICE_PROFILES.includes(clean) ? clean : 'auto'
}

export function getConfiguredDeviceProfile(rootDir = process.cwd()) {
  const envProfile = String(process.env.MARIMO_DEVICE_PROFILE || '').trim().toLowerCase()
  if (envProfile) {
    const normalizedEnv = normalizeDeviceProfile(envProfile)
    if (normalizedEnv !== 'auto' || envProfile === 'auto') {
      return normalizedEnv
    }
  }
  try {
    const cfgPath = path.resolve(rootDir, 'config.json')
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      return normalizeDeviceProfile(parsed?.deviceProfile)
    }
  } catch {}
  return 'auto'
}

export function readCompanionHint(rootDir = process.cwd()) {
  try {
    const p = path.resolve(rootDir, HINT_FILE_REL)
    if (!fs.existsSync(p)) return null
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export function saveCompanionHint(patch = {}, rootDir = process.cwd()) {
  try {
    const p = path.resolve(rootDir, HINT_FILE_REL)
    const dir = path.dirname(p)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const prev = readCompanionHint(rootDir) || {}
    const next = { ...prev, ...patch, updatedAt: Date.now() }
    fs.writeFileSync(p, JSON.stringify(next, null, 2) + '\n', 'utf8')
    return next
  } catch {
    return null
  }
}

export function isBusinessPlatformName(platformName) {
  const clean = String(platformName || '').trim().toLowerCase()
  return clean === 'smba' || clean === 'smbi' || clean.startsWith('smb')
}

function extractMetaContent(html, attrName, attrVal) {
  const tagRx = new RegExp(`<meta\\b[^>]*\\b${attrName}=["']${attrVal}["'][^>]*>`, 'i')
  const tag = html.match(tagRx)?.[0]
  if (!tag) return ''
  return (tag.match(/\bcontent=["']([^"']*)["']/i)?.[1] || '').trim()
}

/**
 * Detects Regular vs Business account type via wa.me metadata and local companion hints.
 */
export async function detectAccountProfile({
  phoneNumber = '',
  rootDir = process.cwd(),
  timeoutMs = DETECT_TIMEOUT_MS
} = {}) {
  const digits = String(phoneNumber || '').replace(/[^0-9]/g, '')
  const hint = readCompanionHint(rootDir)

  if (digits) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`https://wa.me/${encodeURIComponent(digits)}`, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept-Language': 'en-US,en;q=0.9'
        }
      })
      if (res.ok) {
        const html = await res.text()
        const ogDesc = extractMetaContent(html, 'property', 'og:description')
        const metaDesc = extractMetaContent(html, 'name', 'description')
        const ogTitle = extractMetaContent(html, 'property', 'og:title')

        if (BUSINESS_OG_PATTERN.test(ogDesc) || BUSINESS_OG_PATTERN.test(metaDesc)) {
          return {
            profile: 'desktop',
            accountType: 'business',
            source: 'wa.me',
            displayName: ogTitle || null
          }
        }

        if (ogDesc.toLowerCase().includes('whatsapp: more than')) {
          return {
            profile: 'desktop',
            accountType: 'regular',
            source: 'wa.me',
            displayName: null
          }
        }
      }
    } catch {
      // Fall back to local companion hint on network or timeout failure.
    } finally {
      clearTimeout(timer)
    }
  }

  if (hint?.platform) {
    const hintPhone = String(hint.phoneNumber || '').replace(/[^0-9]/g, '')
    if (!digits || !hintPhone || digits === hintPhone) {
      const biz = isBusinessPlatformName(hint.platform)
      return {
        profile: 'desktop',
        accountType: biz ? 'business' : 'regular',
        source: 'hint',
        displayName: null
      }
    }
  }

  return {
    profile: 'desktop',
    accountType: 'regular',
    source: 'default',
    displayName: null
  }
}

/**
 * Resolves the effective companion profile configuration for a socket connection.
 */
export function getCompanionProfileConfig(profileId, creds = null, rootDir = process.cwd()) {
  const normalized = normalizeDeviceProfile(profileId)
  if (normalized === 'auto') {
    const saved = normalizeDeviceProfile(creds?.companionProfile)
    if (saved !== 'auto' && PROFILE_CONFIGS[saved]) {
      return withDynamicCapabilities(PROFILE_CONFIGS[saved])
    }
    const configured = getConfiguredDeviceProfile(rootDir)
    if (configured !== 'auto' && PROFILE_CONFIGS[configured]) {
      return withDynamicCapabilities(PROFILE_CONFIGS[configured])
    }
    return withDynamicCapabilities(PROFILE_CONFIGS.desktop)
  }
  return withDynamicCapabilities(PROFILE_CONFIGS[normalized] || PROFILE_CONFIGS.desktop)
}

/**
 * Describes the active companion profile stored on socket credentials or config.
 */
export function describeActiveSessionProfile(sock, creds = null) {
  const rawSaved = creds?.companionProfile || sock?.authState?.creds?.companionProfile
  const saved = rawSaved ? normalizeDeviceProfile(rawSaved) : null
  if (saved && saved !== 'auto' && PROFILE_CONFIGS[saved]) {
    return withDynamicCapabilities(PROFILE_CONFIGS[saved])
  }
  const configured = getConfiguredDeviceProfile()
  if (configured !== 'auto' && PROFILE_CONFIGS[configured]) {
    return withDynamicCapabilities(PROFILE_CONFIGS[configured])
  }
  return withDynamicCapabilities(PROFILE_CONFIGS.desktop)
}

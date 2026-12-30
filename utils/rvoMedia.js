/**
 * @file utils/rvoMedia.js
 * Pure-Node WhatsApp encrypted media downloader and AES-256-CBC/HKDF decryptor
 * (independent of Baileys internal media/viewOnce implementation).
 */

import crypto from 'node:crypto'

const WHATSAPP_MEDIA_HOST = 'https://mmg.whatsapp.net'

const MEDIA_HKDF_INFO = {
  image: 'WhatsApp Image Keys',
  sticker: 'WhatsApp Image Keys',
  'sticker-pack': 'WhatsApp Sticker Pack Keys',
  video: 'WhatsApp Video Keys',
  ptv: 'WhatsApp Video Keys',
  gif: 'WhatsApp Video Keys',
  audio: 'WhatsApp Audio Keys',
  ptt: 'WhatsApp Audio Keys',
  document: 'WhatsApp Document Keys',
  'thumbnail-image': 'WhatsApp Image Thumbnail Keys',
  'thumbnail-video': 'WhatsApp Video Thumbnail Keys',
  'thumbnail-document': 'WhatsApp Document Thumbnail Keys',
  'thumbnail-link': 'WhatsApp Link Thumbnail Keys',
  'md-app-state': 'WhatsApp App State Keys',
  'md-msg-hist': 'WhatsApp History Keys',
  'product-catalog-image': 'WhatsApp Image Keys',
  'payment-bg-image': 'WhatsApp Payment Background Keys'
}

/**
 * Normalizes Buffer, Uint8Array, base64 strings, or numeric-keyed JSON maps into a Buffer.
 */
export function toSafeMediaBuffer(value) {
  if (!value) return undefined
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (typeof value === 'string') {
    const clean = value.trim()
    if (!clean) return undefined
    try {
      return Buffer.from(clean, 'base64')
    } catch {
      return undefined
    }
  }
  if (value?.type === 'Buffer') {
    if (typeof value.data === 'string') return Buffer.from(value.data, 'base64')
    if (Array.isArray(value.data)) return Buffer.from(value.data)
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
      return Buffer.from(keys.sort((a, b) => Number(a) - Number(b)).map((k) => Number(value[k])))
    }
  }
  return undefined
}

/**
 * Expands a 32-byte WhatsApp mediaKey using HKDF-SHA256 into iv, cipherKey, and macKey.
 */
export function deriveWhatsAppMediaKeys(mediaKey, mediaType = 'image') {
  const keyBuf = toSafeMediaBuffer(mediaKey)
  if (!keyBuf || keyBuf.length !== 32) {
    throw new Error(`Invalid WhatsApp mediaKey length (${keyBuf?.length ?? 0}, expected 32)`)
  }

  const normalizedType = String(mediaType || 'image').toLowerCase().replace(/message$/i, '')
  const info = MEDIA_HKDF_INFO[normalizedType]
  if (!info) {
    throw new Error(`Unsupported WhatsApp media type for HKDF expansion: ${mediaType}`)
  }

  const expanded = Buffer.from(
    crypto.hkdfSync('sha256', keyBuf, Buffer.alloc(0), Buffer.from(info, 'utf8'), 112)
  )

  return {
    iv: expanded.subarray(0, 16),
    cipherKey: expanded.subarray(16, 48),
    macKey: expanded.subarray(48, 80)
  }
}

/**
 * Verifies the 10-byte HMAC-SHA256 trailer and decrypts AES-256-CBC WhatsApp CDN ciphertext.
 */
export function decryptWhatsAppMediaBuffer(encryptedBuf, mediaKey, mediaType = 'image') {
  const encPayload = toSafeMediaBuffer(encryptedBuf)
  if (!encPayload || encPayload.length <= 10) {
    throw new Error('Encrypted media payload is empty or truncated')
  }

  const { iv, cipherKey, macKey } = deriveWhatsAppMediaKeys(mediaKey, mediaType)
  const cipherBody = encPayload.subarray(0, -10)
  const trailingMac = encPayload.subarray(-10)

  const expectedMac = crypto
    .createHmac('sha256', macKey)
    .update(iv)
    .update(cipherBody)
    .digest()
    .subarray(0, 10)

  if (!crypto.timingSafeEqual(expectedMac, trailingMac)) {
    throw new Error('Media MAC verification failed (corrupt payload or mismatched mediaKey)')
  }

  const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv)
  return Buffer.concat([decipher.update(cipherBody), decipher.final()])
}

/**
 * Builds deduplicated candidate CDN URLs from mediaNode.url and mediaNode.directPath.
 */
export function buildMediaCandidateUrls(mediaNode = {}) {
  const candidates = []
  const seen = new Set()

  const add = (rawUrl) => {
    const val = String(rawUrl || '').trim()
    if (!val || !/^https?:\/\//i.test(val) || seen.has(val)) return
    seen.add(val)
    candidates.push(val)
  }

  add(mediaNode.url)

  const directPath = String(mediaNode.directPath || '').trim()
  if (directPath) {
    const cleanPath = directPath.startsWith('/') ? directPath : `/${directPath}`
    add(`${WHATSAPP_MEDIA_HOST}${cleanPath}`)
  }

  return candidates
}

/**
 * Downloads encrypted media from WhatsApp CDN and decrypts it locally without Baileys helpers.
 */
export async function downloadAndDecryptWhatsAppMedia(mediaNode, mediaType = 'image', options = {}) {
  if (!mediaNode || typeof mediaNode !== 'object') {
    throw new Error('No media payload object provided')
  }

  const mediaKey = toSafeMediaBuffer(mediaNode.mediaKey)
  if (!mediaKey || mediaKey.length === 0) {
    throw new Error('Missing WhatsApp mediaKey for decryption')
  }

  const urls = buildMediaCandidateUrls(mediaNode)
  if (urls.length === 0) {
    throw new Error('No valid directPath or media URL found in target media node')
  }

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 25000
  let lastErr = null

  for (const url of urls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Origin: 'https://web.whatsapp.com',
          'User-Agent': 'WhatsApp/2.3000.0 A'
        }
      })

      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} while downloading WhatsApp media`)
        continue
      }

      const arrayBuf = await res.arrayBuffer()
      const encryptedBuf = Buffer.from(arrayBuf)
      if (!encryptedBuf.length) {
        lastErr = new Error('Downloaded ciphertext is empty (0 bytes)')
        continue
      }

      return decryptWhatsAppMediaBuffer(encryptedBuf, mediaKey, mediaType)
    } catch (err) {
      lastErr = err
    } finally {
      clearTimeout(timer)
    }
  }

  throw lastErr || new Error('Failed to download encrypted WhatsApp media from CDN')
}

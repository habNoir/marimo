/**
 * @file utils/mediaDelivery.js
 * Cross-platform WhatsApp multi-media delivery engine (Regular Android, WA Business, iOS, and Web).
 * Guarantees 100% of slides are delivered via chunked HSCROLL_CARDS carousels (strictly uniform
 * cross-platform cta_url or quick_reply buttons) with native Album and sequential fallbacks.
 */

import sharp from 'sharp'
import { getConfig, fetchBuffer } from './myfunction.js'

const CAROUSEL_MAX_CARDS = 10
const ALBUM_MAX_ITEMS = 10
const HSCROLL_CARDS_TYPE = 1 // proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType.HSCROLL_CARDS

/**
 * Fetches multiple remote media URLs in parallel while preserving original order
 * and dropping only dead links without aborting the batch.
 */
export async function fetchMediaBatchSafe(items, fetchOpts = {}) {
  const settled = await Promise.all(
    (items || []).map(async (item) => {
      try {
        const buffer = await fetchBuffer(item.url, fetchOpts)
        if (!Buffer.isBuffer(buffer) || buffer.length < 512) return null
        return { ...item, buffer }
      } catch {
        return null
      }
    })
  )
  return settled.filter(Boolean)
}

/**
 * Ensures image buffers are JPEG/PNG so Android, Business, iOS, and Web all render cleanly
 * (converts WebP/AVIF/etc. to crisp JPEG via sharp).
 */
export async function normalizeImageBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return buffer

  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
  if (isJpeg || isPng) return buffer

  try {
    return await sharp(buffer).jpeg({ quality: 92, mozjpeg: true }).toBuffer()
  } catch {
    return buffer
  }
}

/**
 * Splits N >= 2 items into batches of [2..maxSize] so ZERO items are dropped
 * and no trailing 1-item batch breaks WhatsApp carousel/album minimum requirements.
 */
export function chunkMediaSafely(items, maxSize = CAROUSEL_MAX_CARDS) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  if (list.length <= maxSize) return [list]

  const chunks = []
  let idx = 0
  while (idx < list.length) {
    const remaining = list.length - idx
    if (remaining <= maxSize) {
      chunks.push(list.slice(idx))
      break
    }
    // Avoid leaving a 1-item tail (e.g. 11 -> 9 + 2 instead of 10 + 1).
    const take = remaining === maxSize + 1 ? maxSize - 1 : maxSize
    chunks.push(list.slice(idx, idx + take))
    idx += take
  }
  return chunks
}

/**
 * Builds strictly uniform cross-platform buttons (NEVER mixing quick_reply and cta_url,
 * NEVER using single_select/listMessage/externalAdReply which fail on iOS or Regular WA).
 */
function buildCrossPlatformCardButtons(item, fallbackUrl = '', slideLabel = 'Slide') {
  // Mode 1: Pure quick_reply buttons (max 3 per card, works on Regular WA, WA Business, iOS, Web).
  if (Array.isArray(item.quickReplies) && item.quickReplies.length > 0) {
    return item.quickReplies
      .filter((b) => b?.id && b?.text)
      .slice(0, 3)
      .map((b) => ({
        type: 'quick_reply',
        text: String(b.text).slice(0, 24),
        id: String(b.id)
      }))
  }

  // Mode 2: Pure cta_url buttons (max 2 per card, universally rendered on Android, Business, iOS, Web).
  const urlButtons = []
  const primaryUrl = item.url && /^https?:\/\//i.test(item.url)
    ? item.url
    : (fallbackUrl && /^https?:\/\//i.test(fallbackUrl) ? fallbackUrl : '')

  if (primaryUrl) {
    urlButtons.push({
      type: 'cta_url',
      text: String(item.buttonText || 'Buka Tautan').slice(0, 24),
      url: primaryUrl,
      merchantUrl: primaryUrl
    })
  }
  if (item.secondaryUrl && /^https?:\/\//i.test(item.secondaryUrl) && item.secondaryUrl !== primaryUrl) {
    urlButtons.push({
      type: 'cta_url',
      text: String(item.secondaryButtonText || 'Media Asli').slice(0, 24),
      url: item.secondaryUrl,
      merchantUrl: item.secondaryUrl
    })
  }
  if (urlButtons.length > 0) return urlButtons

  // Mode 3: Fallback single quick_reply button so every carousel card remains structurally valid on iOS/Android.
  return [{
    type: 'quick_reply',
    text: String(slideLabel).slice(0, 24),
    id: `slide_info_${slideLabel}`
  }]
}

/**
 * Sends a single HD image or video message cleanly.
 */
async function sendSingleMediaItem(conn, m, item, caption = '') {
  if (item.type === 'video') {
    return await conn.sendMessage(
      m.chat,
      {
        video: item.buffer,
        hd: true,
        mimetype: 'video/mp4',
        ...(item.isGif ? { gifPlayback: true } : {}),
        ...(item.videoMeta || {}),
        ...(caption ? { caption } : {})
      },
      { quoted: m }
    )
  }

  const imgBuf = await normalizeImageBuffer(item.buffer)
  return await conn.sendMessage(
    m.chat,
    {
      image: imgBuf,
      hd: true,
      ...(caption ? { caption } : {})
    },
    { quoted: m }
  )
}

/**
 * Sends 2+ media items via native WhatsApp Media Album (`albumMessage`) in safe chunks (<= 10 per album)
 * so ZERO items are ever dropped, falling back to sequential HD messages if rejected.
 */
export async function sendNativeMediaAlbum(conn, m, rawItems, { caption = '', delayMs = 300 } = {}) {
  const items = Array.isArray(rawItems) ? rawItems : []
  if (items.length === 0) return null
  if (items.length === 1) return await sendSingleMediaItem(conn, m, items[0], caption)

  const chunks = chunkMediaSafely(items, ALBUM_MAX_ITEMS)
  let lastSend = null

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx]
    const chunkHeader = chunks.length > 1
      ? `${caption}${caption ? '\n' : ''}- Bagian : \`${cIdx + 1}/${chunks.length}\``
      : caption

    const albumEntries = []
    for (let i = 0; i < chunk.length; i++) {
      const item = chunk[i]
      const entryCaption = i === 0 ? (item.caption || chunkHeader) : (item.caption || undefined)
      if (item.type === 'video') {
        albumEntries.push({
          video: item.buffer,
          hd: true,
          mimetype: 'video/mp4',
          ...(item.isGif ? { gifPlayback: true } : {}),
          ...(item.videoMeta || {}),
          ...(entryCaption ? { caption: entryCaption } : {})
        })
      } else {
        const imgBuf = await normalizeImageBuffer(item.buffer)
        albumEntries.push({
          image: imgBuf,
          hd: true,
          ...(entryCaption ? { caption: entryCaption } : {})
        })
      }
    }

    try {
      lastSend = await conn.sendMessage(
        m.chat,
        {
          album: albumEntries,
          ...(chunkHeader ? { caption: chunkHeader } : {})
        },
        { quoted: m, delayMs }
      )
    } catch {
      for (let i = 0; i < albumEntries.length; i++) {
        lastSend = await conn.sendMessage(m.chat, albumEntries[i], { quoted: m })
      }
    }
  }

  return lastSend
}

/**
 * Sends a homogeneous batch of 2..10 media items (ALL image OR ALL video) as a cross-platform
 * WhatsApp Interactive Slide Carousel (`interactive.carousel`, `HSCROLL_CARDS`),
 * falling back cleanly to a native Album if carousel delivery fails.
 */
async function sendHomogeneousSlideBatch(conn, m, batchItems, { text = '', footer = '', fallbackUrl = '', startIndex = 1, totalCount = 0 } = {}) {
  const config = getConfig()
  const defaultFooter = footer || `${config.botName || 'Marimo'} v${config.botVersion || '3.0.0'}`
  const cards = []

  for (let i = 0; i < batchItems.length; i++) {
    const item = batchItems[i]
    const globalIdx = startIndex + i
    const total = totalCount || batchItems.length
    const slideTitle = String(item.title || `Slide ${globalIdx}/${total}`).slice(0, 60)
    const slideBody = String(item.caption || `Media ${globalIdx} dari ${total}`).slice(0, 300)
    const buttons = buildCrossPlatformCardButtons(item, fallbackUrl, `Slide ${globalIdx}/${total}`)

    const header = item.type === 'video'
      ? { title: slideTitle, video: item.buffer }
      : { title: slideTitle, image: await normalizeImageBuffer(item.buffer) }

    cards.push({
      header,
      body: slideBody,
      footer: item.footer || defaultFooter,
      buttons
    })
  }

  try {
    return await conn.sendMessage(
      m.chat,
      {
        interactive: {
          body: text || `*Media (${cards.length} Slide)*`,
          footer: defaultFooter,
          carousel: {
            cardType: HSCROLL_CARDS_TYPE,
            messageVersion: 1,
            cards
          }
        }
      },
      { quoted: m }
    )
  } catch {
    return await sendNativeMediaAlbum(conn, m, batchItems, { caption: text })
  }
}

/**
 * Cross-platform Interactive Slide Carousel delivery for ANY number of media items (1..N):
 * - 1 item -> sent directly as crisp HD image/video.
 * - 2+ items -> guaranteed 100% delivery via chunked `HSCROLL_CARDS` interactive carousels (<= 10 cards/batch).
 * - Automatically keeps each carousel homogeneous (images-only or videos-only) because WhatsApp iOS
 *   requires uniform header media types inside a single carousel!
 * - Uses ONLY universally supported buttons (`cta_url` or `quick_reply`, never mixed, never `single_select`).
 */
export async function sendInteractiveSlideCarousel(conn, m, rawItems, { text = '', footer = '', fallbackUrl = '' } = {}) {
  const items = Array.isArray(rawItems) ? rawItems : []
  if (items.length === 0) return null
  if (items.length === 1) {
    return await sendSingleMediaItem(conn, m, items[0], text || items[0].caption || '')
  }

  const images = items.filter((item) => item.type !== 'video')
  const videos = items.filter((item) => item.type === 'video')
  const isMixed = images.length > 0 && videos.length > 0

  // Homogeneous (all images OR all videos): preserve exact slide order and chunk cleanly (<= 10 per carousel).
  if (!isMixed) {
    const chunks = chunkMediaSafely(items, CAROUSEL_MAX_CARDS)
    let lastSend = null
    let offset = 1

    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx]
      const batchText = chunks.length > 1
        ? `${text}${text ? '\n' : ''}- Bagian : \`${cIdx + 1}/${chunks.length}\` (Slide \`${offset}-${offset + chunk.length - 1}\` dari \`${items.length}\`)`
        : text

      lastSend = await sendHomogeneousSlideBatch(conn, m, chunk, {
        text: batchText,
        footer,
        fallbackUrl,
        startIndex: offset,
        totalCount: items.length
      })
      offset += chunk.length
    }
    return lastSend
  }

  // Mixed photo + video post: dispatch homogeneous photo carousel(s) + homogeneous video carousel(s)
  // so WhatsApp iOS, Regular Android, Business, and Web render EVERY single item reliably without drops!
  let lastSend = null

  if (images.length >= 2) {
    const imgChunks = chunkMediaSafely(images, CAROUSEL_MAX_CARDS)
    let offset = 1
    for (let i = 0; i < imgChunks.length; i++) {
      const batchText = i === 0
        ? `${text}${imgChunks.length > 1 ? `\n- Foto Bagian : \`1/${imgChunks.length}\`` : ''}`
        : `*Foto Lanjutan (${i + 1}/${imgChunks.length})*`
      lastSend = await sendHomogeneousSlideBatch(conn, m, imgChunks[i], {
        text: batchText,
        footer,
        fallbackUrl,
        startIndex: offset,
        totalCount: images.length
      })
      offset += imgChunks[i].length
    }
  } else if (images.length === 1) {
    lastSend = await sendSingleMediaItem(conn, m, images[0], text)
  }

  if (videos.length >= 2) {
    const vidChunks = chunkMediaSafely(videos, CAROUSEL_MAX_CARDS)
    let offset = 1
    for (let i = 0; i < vidChunks.length; i++) {
      const batchText = `*Video (${videos.length} Slide${vidChunks.length > 1 ? ` - Bagian ${i + 1}/${vidChunks.length}` : ''})*`
      lastSend = await sendHomogeneousSlideBatch(conn, m, vidChunks[i], {
        text: batchText,
        footer,
        fallbackUrl,
        startIndex: offset,
        totalCount: videos.length
      })
      offset += vidChunks[i].length
    }
  } else if (videos.length === 1) {
    lastSend = await sendSingleMediaItem(
      conn,
      m,
      videos[0],
      images.length === 0 ? text : `*Video (Bagian dari Postingan)*`
    )
  }

  return lastSend
}

export default {
  fetchMediaBatchSafe,
  normalizeImageBuffer,
  chunkMediaSafely,
  sendNativeMediaAlbum,
  sendInteractiveSlideCarousel
}

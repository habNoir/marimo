/**
 * @file plugins/downloader/instagram.js
 * Downloads public Instagram posts, reels, stories, and carousels with HD media and MP3 extraction.
 */

import {
  safeFetch,
  convertBufferToMp3,
  probeVideoMetadata
} from '../../utils/myfunction.js'
import { sendInteractiveSlideCarousel } from '../../utils/mediaDelivery.js'

const IG_URL_REGEX = /https?:\/\/(?:www\.|m\.)?instagram\.com\/((?:p|reel|reels|tv)\/[A-Za-z0-9_-]+|stories\/[A-Za-z0-9._-]+\/\d+)[^\s]*/i
const INSTAFIX_MIRRORS = [
  'https://www.eeinstagram.com',
  'https://www.uuinstagram.com'
]
const EMBED_HEADERS = {
  'User-Agent': 'TelegramBot (like TwitterBot)',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
}
const VALID_MODES = ['mp3', 'mp4']

/**
 * Decodes common HTML entities in OpenGraph meta attributes.
 */
function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/')
}

/**
 * Truncates long captions cleanly to keep WhatsApp messages readable.
 */
function trimCaption(raw, maxLen = 800) {
  const clean = String(raw || '').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}...` : clean
}

/**
 * Extracts a meta tag content value by property or name attribute.
 */
function extractMeta(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i')
  ]
  for (const re of patterns) {
    const match = html.match(re)
    if (match?.[1]) return decodeHtmlEntities(match[1])
  }
  return ''
}

/**
 * Sanitizes author names into safe MP3 filename stems.
 */
function sanitizeFileName(raw, fallback = 'instagram_audio') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1F@]/g, '')
    .replace(/\s+/g, '_')
    .trim()
    .slice(0, 50)
  return cleaned || fallback
}

/**
 * Resolves a relative or absolute mirror asset URL against a base origin.
 */
function resolveMirrorUrl(origin, value) {
  if (!value) return null
  if (/^https?:\/\//i.test(value)) return value
  return `${origin}${value.startsWith('/') ? '' : '/'}${value}`
}

/**
 * Downloads a media URL and identifies whether the payload is video or image.
 */
async function downloadResolvedMedia(mediaUrl) {
  const res = await safeFetch(mediaUrl, {
    headers: EMBED_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(25000)
  })
  if (!res?.ok) return null

  const ct = (res.headers.get('content-type') || '').toLowerCase()
  if (!ct.startsWith('video/') && !ct.startsWith('image/') && !ct.startsWith('application/octet-stream')) {
    return null
  }

  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length < 512) return null

  const isVideo =
    ct.startsWith('video/') ||
    (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp')

  return { type: isVideo ? 'video' : 'image', buffer }
}

/**
 * Probes indexed carousel slide routes in parallel batches when InstaFix serves a grid collage image.
 */
async function probeCarouselSlide(origin, shortcode, index) {
  const [vid, img] = await Promise.all([
    downloadResolvedMedia(`${origin}/videos/${shortcode}/${index}`),
    downloadResolvedMedia(`${origin}/images/${shortcode}/${index}`)
  ])
  return vid || img || null
}

async function fetchCarouselSlides(origin, shortcode, startIndex = 1, maxSlides = 20) {
  const items = []
  const batchSize = 3
  for (let start = startIndex; start <= maxSlides; start += batchSize) {
    const indices = []
    for (let i = start; i < start + batchSize && i <= maxSlides; i++) indices.push(i)
    const batch = await Promise.all(indices.map((idx) => probeCarouselSlide(origin, shortcode, idx)))
    let hitEnd = false
    for (const slide of batch) {
      if (!slide) {
        hitEnd = true
        break
      }
      items.push(slide)
    }
    if (hitEnd) break
  }
  return items
}

/**
 * Fetches Instagram media metadata and buffers from OpenGraph mirror endpoints.
 */
async function fetchInstagramMedia(igPath) {
  const shortcodeMatch = igPath.match(/^(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i)
  const shortcode = shortcodeMatch ? shortcodeMatch[1] : null

  for (const origin of INSTAFIX_MIRRORS) {
    const res = await safeFetch(`${origin}/${igPath}/`, {
      headers: EMBED_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(15000)
    })
    if (!res?.ok) continue

    const ct = (res.headers.get('content-type') || '').toLowerCase()

    if (ct.startsWith('video/') || ct.startsWith('image/')) {
      const buffer = Buffer.from(await res.arrayBuffer())
      if (buffer.length >= 512) {
        const isVideo = ct.startsWith('video/') || (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp')
        return {
          author: 'instagram',
          caption: '',
          media: [{ type: isVideo ? 'video' : 'image', buffer }]
        }
      }
      continue
    }

    const html = await res.text()
    const rawAuthor = extractMeta(html, 'twitter:title') || extractMeta(html, 'og:title') || ''
    const author = rawAuthor.replace(/^@/, '').trim() || 'instagram'
    const caption = extractMeta(html, 'og:description').trim()

    const ogVideo =
      extractMeta(html, 'og:video:secure_url') ||
      extractMeta(html, 'og:video') ||
      extractMeta(html, 'twitter:player:stream')
    const ogImage = extractMeta(html, 'og:image') || extractMeta(html, 'twitter:image')

    const media = []

    if (shortcode && ogImage.includes('/grid/')) {
      const slides = await fetchCarouselSlides(origin, shortcode, 1, 20)
      if (slides.length > 0) media.push(...slides)
    }

    if (media.length === 0 && ogVideo) {
      const videoUrl = resolveMirrorUrl(origin, ogVideo)
      const item = await downloadResolvedMedia(videoUrl)
      if (item) media.push(item)
    }

    if (media.length === 0 && ogImage) {
      const imageUrl = resolveMirrorUrl(origin, ogImage)
      const item = await downloadResolvedMedia(imageUrl)
      if (item) media.push(item)
    }

    // Even when mirrors return slide #1 directly (not /grid/), probe slide #2..#20 so multi-slide carousels never stop at slide 1.
    if (media.length === 1 && shortcode) {
      const slide2 = await probeCarouselSlide(origin, shortcode, 2)
      if (slide2) {
        media.push(slide2)
        const moreSlides = await fetchCarouselSlides(origin, shortcode, 3, 20)
        if (moreSlides.length > 0) media.push(...moreSlides)
      }
    }

    if (media.length > 0) {
      return { author, caption, media }
    }
  }

  // Fallback: direct public Instagram HTML OpenGraph scrape when mirrors fail.
  const directRes = await safeFetch(`https://www.instagram.com/${igPath}/`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(14000)
  })
  if (directRes?.ok) {
    const html = await directRes.text()
    const ogVideo = extractMeta(html, 'og:video:secure_url') || extractMeta(html, 'og:video')
    const ogImage = extractMeta(html, 'og:image')
    const title = extractMeta(html, 'og:title') || ''
    const authorMatch = title.match(/^([^:(\n]+?)\s+on\s+Instagram/i)
    const author = authorMatch ? authorMatch[1].trim() : 'instagram'
    const caption = extractMeta(html, 'og:description').trim()

    if (ogVideo) {
      const item = await downloadResolvedMedia(ogVideo)
      if (item) return { author, caption, media: [item] }
    }
    if (ogImage && !/static\.cdninstagram\.com/i.test(ogImage)) {
      const item = await downloadResolvedMedia(ogImage)
      if (item) return { author, caption, media: [item] }
    }
  }

  throw new Error('Gagal mengambil media Instagram. Pastikan postingan bersifat publik dan tautan masih aktif.')
}

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  // 1. Guard: show usage guide when arguments are empty.
  if (!text || !text.trim()) {
    return await m.reply(
      `*Pengunduh Instagram*\n\n` +
      `Unduh postingan, reels, dan carousel publik Instagram kualitas HD beserta audio MP3 untuk video.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan>\`\n` +
      `\`${usedPrefix}${command} <mp3|mp4> <tautan>\`\n\n` +
      `*Mode Opsional:*\n` +
      `- Tanpa mode : Kirim media HD + audio \`MP3\` (jika video bersuara)\n` +
      `- \`mp4\` : Kirim media HD saja\n` +
      `- \`mp3\` : Kirim audio \`MP3\` saja\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://www.instagram.com/p/ABC123/\`\n` +
      `\`${usedPrefix}${command} https://www.instagram.com/reel/XYZ789/\``
    )
  }

  // 2. Validate: verify Instagram URL format and optional mp3/mp4 mode.
  const match = text.trim().match(IG_URL_REGEX)
  const rawUrl = match ? match[0] : ''
  const nonUrlTokens = args.filter((token) => !IG_URL_REGEX.test(token))

  if (nonUrlTokens.length > 1 || (nonUrlTokens.length === 1 && !VALID_MODES.includes(nonUrlTokens[0].toLowerCase()))) {
    const invalidArg = nonUrlTokens.join(' ')
    if (rawUrl) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${invalidArg}\` tidak dikenali.\n` +
        `Mode opsional yang tersedia hanya \`mp3\` atau \`mp4\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${rawUrl}\`\n` +
        `\`${usedPrefix}${command} mp3 ${rawUrl}\``
      )
    }
  }

  if (!match) {
    return await m.reply(
      `*Tautan Instagram Tidak Valid*\n\n` +
      `Masukkan tautan postingan, reels, IGTV, atau story publik Instagram yang valid.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://www.instagram.com/p/ABC123/\`\n` +
      `\`${usedPrefix}${command} https://www.instagram.com/reel/XYZ789/\``
    )
  }

  const explicitMode = nonUrlTokens.length === 1 ? nonUrlTokens[0].toLowerCase() : 'both'
  const wantVisual = explicitMode !== 'mp3'
  const wantAudio = explicitMode !== 'mp4'
  const igPath = match[1].replace(/\/+$/, '')

  // 3. Work: fetch HD visual media items and prepare summary caption.
  const { author, caption, media } = await fetchInstagramMedia(igPath)

  const videoCount = media.filter((item) => item.type === 'video').length
  const imageCount = media.length - videoCount

  let mediaLabel = 'Media HD'
  if (media.length === 1) {
    mediaLabel = videoCount === 1 ? 'Video HD' : 'Foto HD'
  } else if (videoCount > 0 && imageCount > 0) {
    mediaLabel = `${media.length} Media HD (${videoCount} Video, ${imageCount} Foto)`
  } else if (videoCount > 1) {
    mediaLabel = `${videoCount} Video HD`
  } else {
    mediaLabel = `${imageCount} Foto HD`
  }

  const infoLines = [
    `- Akun : \`@${author}\``,
    `- Media : \`${mediaLabel}\``
  ]
  if (wantAudio && videoCount > 0) {
    infoLines.push(`- Audio : \`MP3\``)
  }

  const cleanCaption = trimCaption(caption)
  const captionText = `*Instagram*\n\n${infoLines.join('\n')}${cleanCaption ? `\n\n${cleanCaption}` : ''}`
  const audioStem = sanitizeFileName(author, 'instagram_audio')

  // 4. Deliver: send ALL visual slides via cross-platform Interactive Slide Carousel (Regular WA, Business, iOS), then MP3 audio.
  const preparedItems = []
  const mp3Promises = []

  for (let i = 0; i < media.length; i++) {
    const item = media[i]
    const slideMeta = {
      title: `Instagram @${author} (${i + 1}/${media.length})`,
      caption: `${item.type === 'video' ? 'Video HD' : 'Foto HD'} - Slide ${i + 1} dari ${media.length}`,
      url: rawUrl,
      buttonText: 'Buka Postingan'
    }
    if (item.type === 'video') {
      const { hasAudio, ...videoMeta } = await probeVideoMetadata(item.buffer)
      preparedItems.push({ ...item, ...slideMeta, videoMeta })
      if (wantAudio && hasAudio) {
        mp3Promises.push(convertBufferToMp3(item.buffer))
      }
    } else {
      preparedItems.push({ ...item, ...slideMeta })
    }
  }

  let lastSend = null
  if (wantVisual && preparedItems.length > 0) {
    lastSend = await sendInteractiveSlideCarousel(conn, m, preparedItems, {
      text: captionText,
      fallbackUrl: rawUrl
    })
  }

  let audioSentCount = 0
  if (wantAudio && mp3Promises.length > 0) {
    const mp3List = await Promise.all(mp3Promises)
    for (const mp3 of mp3List) {
      if (!mp3?.buffer) continue
      audioSentCount++
      const suffix = mp3List.length > 1 ? `_${audioSentCount}` : ''
      lastSend = await conn.sendMessage(
        m.chat,
        {
          audio: mp3.buffer,
          mimetype: 'audio/mpeg',
          fileName: `${audioStem}${suffix}.mp3`,
          ptt: false
        },
        { quoted: lastSend || m }
      )
    }
  }

  if (explicitMode === 'mp3' && audioSentCount === 0) {
    return await m.reply(
      `*Audio Tidak Tersedia*\n\n` +
      `Postingan Instagram tersebut berupa foto atau video tanpa trek suara sehingga audio \`MP3\` tidak tersedia.`
    )
  }

  return lastSend
}

handler.help = ['ig <tautan>', 'instagram <tautan>']
handler.tags = ['downloader']
handler.command = ['ig', 'igdl', 'instagram', 'igstory']

export default handler

/**
 * @file utils/mediaScrapers.js
 * Pure-scrape, zero-API-key media resolvers for Twitter/X, Facebook, Pinterest, SoundCloud, and Threads.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'
import { safeFetch, fetchBuffer, convertBufferToMp3 } from './myfunction.js'

const execFileAsync = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegPath || 'ffmpeg'

export const SCRAPER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const NAV_HEADERS = {
  'User-Agent': SCRAPER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none'
}

export function sanitizeStem(raw, fallback = 'media_audio') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return cleaned || fallback
}

export function trimText(raw, maxLen = 700) {
  const clean = String(raw || '').replace(/\s+\n/g, '\n').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}...` : clean
}

function decodeHtmlEntities(str) {
  if (!str) return ''
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
}

function decodeJsonEscapedUrl(raw) {
  if (!raw) return null
  try {
    return JSON.parse(`"${raw.replace(/(?<!\\)"/g, '\\"')}"`)
  } catch {
    return raw.replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/\\u0025/gi, '%')
  }
}

async function resolveRedirectUrl(url, timeoutMs = 10000) {
  const res = await safeFetch(url, {
    method: 'GET',
    headers: NAV_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  })
  return { finalUrl: res?.url || url, response: res }
}

/**
 * Downloads an HLS (.m3u8) or direct audio URL to a 192kbps MP3 Buffer via bundled FFmpeg.
 */
async function transcodeRemoteUrlToMp3(mediaUrl, headers = {}) {
  const unique = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpOut = path.join(os.tmpdir(), `sc_hls_${unique}.mp3`)
  const headerLines = Object.entries({ 'User-Agent': SCRAPER_UA, ...headers })
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n')

  try {
    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-loglevel', 'error',
        '-headers', `${headerLines}\r\n`,
        '-i', mediaUrl,
        '-vn', '-sn', '-dn',
        '-map_metadata', '-1',
        '-c:a', 'libmp3lame',
        '-b:a', '192k',
        '-ar', '44100',
        '-ac', '2',
        tmpOut
      ],
      { timeout: 60000, windowsHide: true }
    )
    if (!fs.existsSync(tmpOut)) throw new Error('Konversi stream audio ke MP3 gagal.')
    return fs.readFileSync(tmpOut)
  } finally {
    fs.rmSync(tmpOut, { force: true })
  }
}

// ============================================================================
// 1. TWITTER / X SCRAPER (Zero API Key: FxTwitter + VxTwitter fallback)
// ============================================================================
export async function scrapeTwitterMedia(rawUrl) {
  let targetUrl = String(rawUrl || '').trim()
  if (/^https?:\/\/t\.co\//i.test(targetUrl)) {
    const { finalUrl } = await resolveRedirectUrl(targetUrl)
    targetUrl = finalUrl
  }

  const match = targetUrl.match(
    /https?:\/\/(?:www\.|mobile\.|fx|vx|fixvx|fixupx)?(?:twitter|x)\.com\/([^/\s?]+)\/status\/(\d+)/i
  )
  if (!match) {
    throw new Error('Format tautan Twitter/X tidak valid. Sertakan tautan status tweet yang lengkap.')
  }
  const user = match[1]
  const tweetId = match[2]

  const items = []
  let author = user === 'i' ? '' : user
  let authorName = ''
  let caption = ''

  const extractFxMediaList = (tweetNode) => {
    if (!tweetNode?.media) return []
    const mediaList = tweetNode.media.all || [
      ...(tweetNode.media.videos || []),
      ...(tweetNode.media.photos || [])
    ]
    const out = []
    for (const m of mediaList) {
      if (m.type === 'video' || m.type === 'gif') {
        const variants = Array.isArray(m.variants)
          ? m.variants.filter((v) => v?.url && (!v.content_type || v.content_type.includes('mp4')))
          : []
        variants.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))
        const bestUrl = variants[0]?.url || m.url
        if (bestUrl) {
          out.push({ type: 'video', url: bestUrl, isGif: m.type === 'gif' })
        }
      } else if (m.url) {
        const hdImg = m.url.includes('pbs.twimg.com') && !m.url.includes('name=')
          ? `${m.url}${m.url.includes('?') ? '&' : '?'}name=orig`
          : m.url
        out.push({ type: 'image', url: hdImg })
      }
    }
    return out
  }

  // Primary: api.fxtwitter.com (public no-key JSON with full HD variants + quote tweet fallback)
  const fxRes = await safeFetch(`https://api.fxtwitter.com/${encodeURIComponent(user)}/status/${tweetId}`, {
    headers: { 'User-Agent': SCRAPER_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(16000)
  })
  if (fxRes?.ok) {
    try {
      const fx = await fxRes.json()
      const t = fx?.tweet
      if (t) {
        author = t.author?.screen_name || author
        authorName = t.author?.name || ''
        caption = t.text || ''
        items.push(...extractFxMediaList(t))
        if (items.length === 0 && t.quote) {
          items.push(...extractFxMediaList(t.quote))
        }
      }
    } catch {}
  }

  // Fallback: api.vxtwitter.com
  if (items.length === 0) {
    const vxRes = await safeFetch(`https://api.vxtwitter.com/${encodeURIComponent(user)}/status/${tweetId}`, {
      headers: { 'User-Agent': SCRAPER_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(16000)
    })
    if (vxRes?.ok) {
      try {
        const vx = await vxRes.json()
        author = vx.user_screen_name || author
        authorName = vx.user_name || authorName
        caption = vx.text || caption
        for (const m of vx.media_extended || []) {
          if (!m?.url) continue
          if (m.type === 'video' || m.type === 'gif') {
            items.push({ type: 'video', url: m.url, isGif: m.type === 'gif' })
          } else {
            items.push({ type: 'image', url: m.url })
          }
        }
      } catch {}
    }
  }

  if (items.length === 0) {
    throw new Error('Tweet tidak memiliki media (foto/video) yang dapat diunduh atau akun bersifat privat.')
  }

  return { author, authorName, caption, items }
}

// ============================================================================
// 2. FACEBOOK SCRAPER (Zero API Key: Direct HTML + FDown fallback)
// ============================================================================
export async function scrapeFacebookMedia(rawUrl) {
  let targetUrl = String(rawUrl || '').trim()
  const { finalUrl, response } = await resolveRedirectUrl(targetUrl, 14000)
  targetUrl = finalUrl || targetUrl

  let hdUrl = null
  let sdUrl = null
  let title = ''
  let imageUrl = null

  if (response?.ok) {
    const html = await response.text()
    const hdMatch =
      html.match(/"browser_native_hd_url":"([^"]+)"/) ||
      html.match(/"playable_url_quality_hd":"([^"]+)"/) ||
      html.match(/"hd_src_no_ratelimit":"([^"]+)"/) ||
      html.match(/"hd_src":"([^"]+)"/)
    const sdMatch =
      html.match(/"browser_native_sd_url":"([^"]+)"/) ||
      html.match(/"playable_url":"([^"]+)"/) ||
      html.match(/"sd_src_no_ratelimit":"([^"]+)"/) ||
      html.match(/"sd_src":"([^"]+)"/)

    if (hdMatch?.[1]) hdUrl = decodeJsonEscapedUrl(hdMatch[1])
    if (sdMatch?.[1]) sdUrl = decodeJsonEscapedUrl(sdMatch[1])

    const titleMatch =
      html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i) ||
      html.match(/<title>([^<]+)<\/title>/i)
    if (titleMatch?.[1]) {
      title = decodeHtmlEntities(titleMatch[1]).replace(/\s*\|\s*Facebook\s*$/i, '').trim()
    }

    if (!hdUrl && !sdUrl) {
      const imgMatch = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)
      if (imgMatch?.[1] && !/rsrc\.php|static\.xx\.fbcdn\.net\/rsrc/i.test(imgMatch[1])) {
        imageUrl = decodeHtmlEntities(imgMatch[1])
      }
    }
  }

  // Fallback: fdown.net HTML form scrape (zero API key)
  if (!hdUrl && !sdUrl) {
    const body = new URLSearchParams({ URLz: targetUrl }).toString()
    const fdRes = await safeFetch('https://fdown.net/download.php', {
      method: 'POST',
      headers: {
        'User-Agent': SCRAPER_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://fdown.net',
        Referer: 'https://fdown.net/'
      },
      body,
      signal: AbortSignal.timeout(15000)
    })
    if (fdRes?.ok) {
      const fdHtml = await fdRes.text()
      const hdLink = fdHtml.match(/id="hdlink"[^>]+href="([^"]+)"/i)
      const sdLink = fdHtml.match(/id="sdlink"[^>]+href="([^"]+)"/i)
      if (hdLink?.[1]) hdUrl = decodeHtmlEntities(hdLink[1])
      if (sdLink?.[1]) sdUrl = decodeHtmlEntities(sdLink[1])
    }
  }

  const videoUrl = hdUrl || sdUrl
  if (!videoUrl && !imageUrl) {
    throw new Error('Gagal mengambil media Facebook. Pastikan tautan video/reel bersifat publik dan aktif.')
  }

  return {
    videoUrl,
    quality: hdUrl ? 'HD' : (sdUrl ? 'SD' : 'Foto'),
    imageUrl,
    title
  }
}

// ============================================================================
// 3. PINTEREST SCRAPER (Zero API Key: LD+JSON + inline video_list + Search)
// ============================================================================
function upgradePinterestImageUrl(url) {
  if (!url || typeof url !== 'string') return url
  return url.replace(/\/(?:236x|474x|564x|736x)\//i, '/originals/')
}

export async function scrapePinterestMedia(rawUrl) {
  const { response } = await resolveRedirectUrl(String(rawUrl || '').trim(), 14000)
  if (!response?.ok) {
    throw new Error('Gagal membuka halaman Pinterest. Pastikan tautan pin valid dan publik.')
  }
  const html = await response.text()

  let title = ''
  let author = ''
  let videoUrl = null
  let imageUrl = null

  // 1. Parse JSON-LD structured data for the exact Pin (never related pins).
  const ldMatches = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)]
  for (const m of ldMatches) {
    try {
      const data = JSON.parse(m[1])
      const nodes = Array.isArray(data) ? data : [data]
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue
        if (!title && (node.headline || node.name)) title = String(node.headline || node.name).trim()
        if (!author && node.author?.name) author = String(node.author.name).trim()
        if (node['@type'] === 'VideoObject' && node.contentUrl && /\.mp4/i.test(node.contentUrl)) {
          videoUrl = node.contentUrl
        }
        if (!imageUrl && typeof node.image === 'string' && node.image.includes('pinimg.com')) {
          imageUrl = upgradePinterestImageUrl(node.image)
        } else if (!imageUrl && node.image?.url && String(node.image.url).includes('pinimg.com')) {
          imageUrl = upgradePinterestImageUrl(node.image.url)
        }
      }
    } catch {}
  }

  // 2. Check embedded V_720P / V_EXP7 MP4 video blocks in Pinterest HTML.
  if (!videoUrl) {
    const v720 = html.match(/"V_720P":\{[^}]*"url":"(https:[^"]+\.mp4[^"]*)"/i)
    const vExp = html.match(/"V_EXP\d+":\{[^}]*"url":"(https:[^"]+\.mp4[^"]*)"/i)
    const vAny = html.match(/"url":"(https:\\\/\\\/v\d*\.pinimg\.com\\\/videos\\\/[^"]+\.mp4[^"]*)"/i) ||
      html.match(/(https:\/\/v\d*\.pinimg\.com\/videos\/[^"'\s\\]+\.mp4)/i)
    const rawVid = v720?.[1] || vExp?.[1] || vAny?.[1]
    if (rawVid) videoUrl = decodeJsonEscapedUrl(rawVid)
  }

  // 3. Fallback to og:image or first originals pinimg image.
  if (!videoUrl && !imageUrl) {
    const ogImg = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1]
    if (ogImg) imageUrl = upgradePinterestImageUrl(decodeHtmlEntities(ogImg))
  }
  if (!videoUrl && !imageUrl) {
    const origMatch = html.match(/https:\/\/i\.pinimg\.com\/originals\/[^"'\s\\]+\.(?:jpg|jpeg|png|webp|gif)/i)
    if (origMatch) imageUrl = origMatch[0]
  }

  if (!videoUrl && !imageUrl) {
    throw new Error('Tidak ditemukan gambar atau video pada tautan Pinterest tersebut.')
  }

  return { videoUrl, imageUrl, title, author }
}

const PINTEREST_STATIC_ASSET_BLACKLIST = new Set([
  'd53b014d86a6b6761bf649a0ed813c2b'
])
let cachedPinterestSession = null
let cachedPinterestSessionAt = 0
const PINTEREST_SESSION_TTL_MS = 45 * 60 * 1000

async function getPinterestAnonSession(forceRefresh = false) {
  if (!forceRefresh && cachedPinterestSession && Date.now() - cachedPinterestSessionAt < PINTEREST_SESSION_TTL_MS) {
    return cachedPinterestSession
  }
  const home = await safeFetch('https://www.pinterest.com/', {
    headers: { 'User-Agent': SCRAPER_UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(12000)
  })
  if (!home?.ok) return null
  const setCookies = typeof home.headers.getSetCookie === 'function'
    ? home.headers.getSetCookie()
    : [home.headers.get('set-cookie') || '']
  const cookie = setCookies.map((c) => String(c || '').split(';')[0]).filter(Boolean).join('; ')
  const csrf = cookie.match(/csrftoken=([^;]+)/)?.[1] || ''
  if (!csrf) return null
  cachedPinterestSession = { cookie, csrf }
  cachedPinterestSessionAt = Date.now()
  return cachedPinterestSession
}

function isBlacklistedPinAsset(url) {
  if (!url) return true
  for (const hash of PINTEREST_STATIC_ASSET_BLACKLIST) {
    if (url.includes(hash)) return true
  }
  return false
}

/**
 * Searches public Pinterest pins by keyword using an anonymous CSRF session (zero API key).
 */
export async function searchPinterestImages(query, limit = 6) {
  const q = String(query || '').trim()
  if (!q) return []

  const pageSize = Math.min(Math.max(limit * 2, 10), 25)
  const sourcePath = `/search/pins/?q=${encodeURIComponent(q)}`
  const apiUrl =
    `https://www.pinterest.com/resource/BaseSearchResource/get/` +
    `?source_url=${encodeURIComponent(sourcePath)}` +
    `&data=${encodeURIComponent(JSON.stringify({ options: { query: q, scope: 'pins', page_size: pageSize }, context: {} }))}`

  const results = []
  const seenUrls = new Set()

  for (let attempt = 0; attempt < 2 && results.length === 0; attempt++) {
    const sess = await getPinterestAnonSession(attempt > 0)
    if (!sess) break

    const res = await safeFetch(apiUrl, {
      headers: {
        'User-Agent': SCRAPER_UA,
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRFToken': sess.csrf,
        'X-Pinterest-AppState': 'active',
        'X-Pinterest-Source-Url': sourcePath,
        'X-Pinterest-PWS-Handler': 'www/search/[scope].js',
        Referer: 'https://www.pinterest.com/',
        Cookie: sess.cookie
      },
      signal: AbortSignal.timeout(12000)
    })

    if (res?.status === 403 && attempt === 0) continue
    if (!res?.ok) break

    try {
      const json = await res.json()
      const pins = json?.resource_response?.data?.results || []
      for (const pin of pins) {
        const rawImg = pin?.images?.orig?.url || pin?.images?.['736x']?.url || pin?.images?.['564x']?.url
        if (!rawImg || !rawImg.includes('pinimg.com') || isBlacklistedPinAsset(rawImg)) continue
        const imgUrl = upgradePinterestImageUrl(rawImg)
        if (seenUrls.has(imgUrl)) continue
        seenUrls.add(imgUrl)

        const rawTitle = String(pin.grid_title || pin.title || pin.auto_alt_text || pin.description || '').trim()
        const numericId = /^\d+$/.test(String(pin.id || '')) ? String(pin.id) : ''
        results.push({
          url: imgUrl,
          pinUrl: numericId ? `https://www.pinterest.com/pin/${numericId}/` : imgUrl,
          title: rawTitle || q,
          author: pin.pinner?.full_name || pin.pinner?.username || ''
        })
        if (results.length >= limit) break
      }
    } catch {}
  }

  return results
}

// ============================================================================
// 4. SOUNDCLOUD SCRAPER (Zero API Key: Dynamic JS client_id + __sc_hydration)
// ============================================================================
let cachedSoundCloudClientId = null
let cachedSoundCloudClientIdAt = 0
const SC_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000

async function discoverSoundCloudClientId(pageHtml = '', forceRefresh = false) {
  if (!forceRefresh && cachedSoundCloudClientId && Date.now() - cachedSoundCloudClientIdAt < SC_CLIENT_ID_TTL_MS) {
    return cachedSoundCloudClientId
  }

  let html = pageHtml
  if (!html) {
    const home = await safeFetch('https://soundcloud.com/', {
      headers: NAV_HEADERS,
      signal: AbortSignal.timeout(12000)
    })
    if (home?.ok) html = await home.text()
  }

  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g)].map((m) => m[0])
  for (const scriptUrl of scriptUrls.slice(-6).reverse()) {
    const sRes = await safeFetch(scriptUrl, {
      headers: { 'User-Agent': SCRAPER_UA },
      signal: AbortSignal.timeout(8000)
    })
    if (!sRes?.ok) continue
    const js = await sRes.text()
    const match = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/) || js.match(/client_id=([a-zA-Z0-9]{20,40})/)
    if (match?.[1]) {
      cachedSoundCloudClientId = match[1]
      cachedSoundCloudClientIdAt = Date.now()
      return cachedSoundCloudClientId
    }
  }

  return null
}

async function resolveSoundCloudStream(track, pageHtml) {
  const transcodings = Array.isArray(track?.media?.transcodings) ? track.media.transcodings : []
  if (transcodings.length === 0) {
    throw new Error('Track SoundCloud ini tidak memiliki stream audio publik (kemungkinan Go+ berbayar).')
  }

  // Prefer progressive MP3/AAC first (instant direct download), fallback to HLS.
  const ordered = [
    ...transcodings.filter((t) => t.format?.protocol === 'progressive' && /mpeg|mp3/i.test(t.format?.mime_type || '')),
    ...transcodings.filter((t) => t.format?.protocol === 'progressive'),
    ...transcodings.filter((t) => t.format?.protocol === 'hls')
  ]

  let clientId = await discoverSoundCloudClientId(pageHtml, false)
  if (!clientId) {
    throw new Error('Gagal menemukan token publik SoundCloud dari halaman sumber.')
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    for (const tr of ordered) {
      if (!tr?.url) continue
      const sep = tr.url.includes('?') ? '&' : '?'
      const authParam = track.track_authorization ? `&track_authorization=${encodeURIComponent(track.track_authorization)}` : ''
      const res = await safeFetch(`${tr.url}${sep}client_id=${clientId}${authParam}`, {
        headers: { 'User-Agent': SCRAPER_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000)
      })
      if (res?.status === 401 && attempt === 0) {
        clientId = await discoverSoundCloudClientId(pageHtml, true)
        break
      }
      if (!res?.ok) continue
      try {
        const json = await res.json()
        if (json?.url) {
          return {
            streamUrl: json.url,
            protocol: tr.format?.protocol || 'progressive',
            mimeType: tr.format?.mime_type || ''
          }
        }
      } catch {}
    }
  }

  throw new Error('Gagal mengekstrak URL stream audio SoundCloud.')
}

export async function scrapeSoundCloudTrack(rawUrl) {
  const { response } = await resolveRedirectUrl(String(rawUrl || '').trim(), 14000)
  if (!response?.ok) {
    throw new Error('Gagal mengakses halaman SoundCloud. Pastikan tautan track valid dan publik.')
  }
  const html = await response.text()

  const hydMatch = html.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);<\/script>/)
  if (!hydMatch) {
    throw new Error('Data track SoundCloud tidak ditemukan pada halaman tersebut.')
  }

  let track = null
  try {
    const hydration = JSON.parse(hydMatch[1])
    track = hydration.find((item) => item?.hydratable === 'sound')?.data || null
  } catch {}

  if (!track) {
    throw new Error('Tautan SoundCloud bukan halaman track audio tunggal yang valid.')
  }

  const stream = await resolveSoundCloudStream(track, html)
  let mp3Buffer
  if (stream.protocol === 'hls' || stream.streamUrl.includes('.m3u8')) {
    mp3Buffer = await transcodeRemoteUrlToMp3(stream.streamUrl)
  } else {
    const rawBuf = await fetchBuffer(stream.streamUrl, {
      headers: { 'User-Agent': SCRAPER_UA },
      signal: AbortSignal.timeout(45000)
    })
    const isMp3 =
      (rawBuf[0] === 0x49 && rawBuf[1] === 0x44 && rawBuf[2] === 0x33) ||
      (rawBuf[0] === 0xff && (rawBuf[1] & 0xe0) === 0xe0)
    mp3Buffer = isMp3 ? rawBuf : (await convertBufferToMp3(rawBuf)).buffer
  }

  const artwork = track.artwork_url
    ? track.artwork_url.replace('-large.', '-t500x500.')
    : (track.user?.avatar_url || null)

  return {
    title: track.title || 'SoundCloud Track',
    artist: track.user?.username || track.user?.full_name || 'Unknown',
    durationSec: Math.round(Number(track.duration || 0) / 1000),
    genre: track.genre || '',
    artworkUrl: artwork,
    mp3Buffer
  }
}

export async function searchSoundCloudFirstUrl(query) {
  const clientId = await discoverSoundCloudClientId('', false)
  if (!clientId) return null
  const res = await safeFetch(
    `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=8`,
    {
      headers: { 'User-Agent': SCRAPER_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    }
  )
  if (!res?.ok) return null
  try {
    const json = await res.json()
    const tracks = (json?.collection || []).filter((t) => t?.permalink_url && t?.media?.transcodings?.length)
    // Prefer full non-snipped tracks (avoid 30-second Go+ previews when full tracks exist).
    const fullTrack = tracks.find(
      (t) => t.policy !== 'SNIP' && t.media.transcodings.some((tr) => !tr.snipped)
    )
    return (fullTrack || tracks[0])?.permalink_url || null
  } catch {
    return null
  }
}

// ============================================================================
// 5. THREADS SCRAPER (Zero API Key: Embedded data-sjs thread_items JSON)
// ============================================================================
function pickBestCandidate(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  const sorted = [...candidates]
    .filter((c) => c?.url)
    .sort((a, b) => Number(b.width || 0) * Number(b.height || 0) - Number(a.width || 0) * Number(a.height || 0))
  return sorted[0]?.url || null
}

function extractItemsFromThreadsPost(post) {
  const items = []
  if (!post || typeof post !== 'object') return items

  if (Array.isArray(post.carousel_media) && post.carousel_media.length > 0) {
    for (const slide of post.carousel_media) {
      const vid = pickBestCandidate(slide?.video_versions)
      if (vid) {
        items.push({ type: 'video', url: vid })
      } else {
        const img = pickBestCandidate(slide?.image_versions2?.candidates)
        if (img) items.push({ type: 'image', url: img })
      }
    }
    return items
  }

  const vid = pickBestCandidate(post.video_versions)
  if (vid) {
    items.push({ type: 'video', url: vid })
    return items
  }

  const img = pickBestCandidate(post.image_versions2?.candidates)
  if (img) {
    items.push({ type: 'image', url: img })
  }
  return items
}

export async function scrapeThreadsMedia(rawUrl) {
  const normalizedUrl = String(rawUrl || '').trim().replace(/^https?:\/\/(?:www\.)?threads\.net/i, 'https://www.threads.com')
  const codeMatch = normalizedUrl.match(/\/(?:post|t)\/([A-Za-z0-9_-]+)/i)
  const targetCode = codeMatch?.[1] || ''

  const res = await safeFetch(normalizedUrl, {
    headers: NAV_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(14000)
  })
  if (!res?.ok) {
    throw new Error('Gagal mengakses postingan Threads. Pastikan tautan valid dan bersifat publik.')
  }
  if (/error=invalid_post/i.test(res.url || '')) {
    throw new Error('Postingan Threads tidak ditemukan atau sudah dihapus.')
  }

  const html = await res.text()
  const scripts = [...html.matchAll(/<script[^>]*type="application\/json"[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/gi)]

  let matchedPost = null
  let fallbackPost = null

  const scanNode = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 30 || matchedPost) return
    if (Array.isArray(node.thread_items)) {
      for (const ti of node.thread_items) {
        const p = ti?.post
        if (!p || typeof p !== 'object') continue
        if (targetCode && p.code === targetCode) {
          matchedPost = p
          return
        }
        if (!fallbackPost && (p.video_versions?.length || p.image_versions2?.candidates?.length || p.carousel_media?.length)) {
          fallbackPost = p
        }
      }
    }
    if (targetCode && node.code === targetCode && (node.video_versions || node.image_versions2 || node.carousel_media)) {
      matchedPost = node
      return
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) scanNode(node[i], depth + 1)
    } else {
      const vals = Object.values(node)
      for (let i = 0; i < vals.length; i++) scanNode(vals[i], depth + 1)
    }
  }

  for (const m of scripts) {
    if (!m[1].includes('thread_items') && !m[1].includes('video_versions') && !m[1].includes('image_versions2')) {
      continue
    }
    try {
      scanNode(JSON.parse(m[1]))
      if (matchedPost) break
    } catch {}
  }

  const post = matchedPost || fallbackPost
  const items = extractItemsFromThreadsPost(post)

  if (items.length === 0) {
    throw new Error('Postingan Threads ini tidak memuat foto atau video yang dapat diunduh.')
  }

  return {
    author: post?.user?.username || '',
    caption: post?.caption?.text || '',
    items
  }
}

export default {
  SCRAPER_UA,
  sanitizeStem,
  trimText,
  scrapeTwitterMedia,
  scrapeFacebookMedia,
  scrapePinterestMedia,
  searchPinterestImages,
  scrapeSoundCloudTrack,
  searchSoundCloudFirstUrl,
  scrapeThreadsMedia
}

/**
 * @file utils/youtubeService.js
 * Unified YouTube URL parser, search service, and HD MP4 / MP3 downloader powered by SABR + WebPO.
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ffmpegStatic from 'ffmpeg-static'
import { convertBufferToMp3 } from './myfunction.js'
import {
  searchYouTubeWithInnertube,
  downloadYouTubeAudioViaSabr,
  downloadYouTubeVideoViaSabr
} from './youtubeAudio.js'

const execFileAsync = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const TEMP_DIR = path.join(os.tmpdir(), 'marimo-yt-service')

export const MAX_VIDEO_DURATION_SEC = 30 * 60
export const MAX_AUDIO_DURATION_SEC = 60 * 60
export const MAX_VIDEO_BYTES = 95 * 1024 * 1024
export const MAX_AUDIO_BYTES = 60 * 1024 * 1024
const MAX_VIDEO_MB = Math.round(MAX_VIDEO_BYTES / (1024 * 1024))
const MAX_AUDIO_MB = Math.round(MAX_AUDIO_BYTES / (1024 * 1024))

const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

const INNERTUBE_CLIENTS = [
  {
    name: 'IOS',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US'
    }
  },
  {
    name: 'ANDROID',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip',
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 35,
      osName: 'Android',
      osVersion: '15',
      hl: 'en',
      gl: 'US'
    }
  }
]

export class YouTubeServiceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'YouTubeServiceError'
    this.code = code
  }
}

/**
 * Formats duration in seconds into `mm:ss` or `hh:mm:ss`.
 */
export function formatDurationClock(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/**
 * Extracts and validates an 11-character YouTube video ID from common YouTube URL formats.
 */
export function extractYouTubeVideoId(input) {
  const text = String(input || '').trim()
  if (!text) return null

  const normalized = /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(text)
    ? `https://${text}`
    : text

  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  let videoId = ''

  if (host === 'youtu.be') {
    videoId = parsed.pathname.split('/').filter(Boolean)[0] || ''
  } else if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v') || ''
    } else if (segments.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(segments[0])) {
      videoId = segments[1]
    }
  } else {
    return null
  }

  if (!YT_VIDEO_ID_RE.test(videoId)) return null
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`
  }
}

function parseClockDurationSec(text) {
  const parts = String(text || '').trim().split(':').map((p) => Number.parseInt(p, 10))
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return parts.length === 1 ? parts[0] : 0
}

function collectVideoRenderers(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectVideoRenderers(item, out)
    return out
  }
  if (node.videoRenderer && typeof node.videoRenderer === 'object') {
    out.push(node.videoRenderer)
    return out
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectVideoRenderers(val, out)
  }
  return out
}

async function searchYouTubeWebFallback(query, limit = 6) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA
    },
    body: JSON.stringify({
      query,
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: '2.20250101.00.00',
          hl: 'en',
          gl: 'US'
        }
      }
    }),
    signal: AbortSignal.timeout(15_000)
  })
  if (!res.ok) return []

  const data = await res.json().catch(() => null)
  const renderers = collectVideoRenderers(data)
  const out = []

  for (const vr of renderers) {
    const videoId = String(vr.videoId || '').trim()
    if (!YT_VIDEO_ID_RE.test(videoId)) continue
    const title = vr.title?.runs?.map((r) => r.text).join('') || vr.title?.simpleText || `YouTube (${videoId})`
    const author = vr.ownerText?.runs?.map((r) => r.text).join('') || 'YouTube'
    const durationText = vr.lengthText?.simpleText || ''
    const durationSec = parseClockDurationSec(durationText)
    const viewsText = vr.shortViewCountText?.simpleText || vr.viewCountText?.simpleText || '-'
    const thumbs = vr.thumbnail?.thumbnails || []
    const thumbnail = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    const isLive = Boolean(!durationText || /live/i.test(durationText))

    out.push({
      videoId,
      title: String(title).trim(),
      author: String(author).trim(),
      durationSec,
      durationText: durationText || 'LIVE',
      viewsText: String(viewsText).trim(),
      url: `https://www.youtube.com/watch?v=${videoId}`,
      thumbnail,
      isLive
    })
    if (out.length >= limit) break
  }
  return out
}

/**
 * Searches YouTube for videos matching `query` without launching a browser.
 */
export async function searchYouTube(query, { limit = 6 } = {}) {
  const cleanQuery = String(query || '').trim()
  if (!cleanQuery) return []

  try {
    const primary = await searchYouTubeWithInnertube(cleanQuery, { limit })
    if (primary.length > 0) return primary
  } catch {
    // Fallback to direct WEB search endpoint below.
  }
  return await searchYouTubeWebFallback(cleanQuery, limit)
}

async function fetchOembedMeta(canonicalUrl) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (data?.title) {
      return {
        title: String(data.title).trim(),
        author: String(data.author_name || 'YouTube').trim()
      }
    }
  } catch {}
  return null
}

async function fetchCappedBuffer(url, headers, maxBytes) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(90_000) })
  if (!res.ok || !res.body) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error(`HTTP ${res.status} saat mengunduh media YouTube.`)
  }
  const contentLen = Number(res.headers.get('content-length') || 0)
  if (maxBytes > 0 && contentLen > maxBytes) {
    await res.body.cancel().catch(() => {})
    throw new YouTubeServiceError(
      'size_exceeded',
      `Ukuran file melebihi batas maksimal ${Math.round(maxBytes / (1024 * 1024))} MB.`
    )
  }

  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const buf = Buffer.from(value)
    total += buf.length
    if (maxBytes > 0 && total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new YouTubeServiceError(
        'size_exceeded',
        `Ukuran unduhan melebihi batas maksimal ${Math.round(maxBytes / (1024 * 1024))} MB.`
      )
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function isMp3Buffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return true
  return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0
}

async function ensureMp3Buffer(rawBuffer, maxBytes = MAX_AUDIO_BYTES) {
  const mp3 = isMp3Buffer(rawBuffer) ? rawBuffer : (await convertBufferToMp3(rawBuffer)).buffer
  if (maxBytes > 0 && mp3.length > maxBytes) {
    throw new YouTubeServiceError(
      'size_exceeded',
      `Ukuran audio MP3 (${(mp3.length / (1024 * 1024)).toFixed(1)} MB) melebihi batas maksimal ${MAX_AUDIO_MB} MB.`
    )
  }
  return mp3
}

async function fetchDirectPlayerInfo(videoId, maxDurationSec) {
  for (const profile of INNERTUBE_CLIENTS) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': profile.ua
        },
        body: JSON.stringify({
          videoId,
          context: { client: profile.client },
          contentCheckOk: true,
          racyCheckOk: true
        }),
        signal: AbortSignal.timeout(15_000)
      })
      if (!res.ok) continue
      const data = await res.json()
      if (data?.playabilityStatus?.status !== 'OK') continue

      const details = data.videoDetails || {}
      const durationSec = Number(details.lengthSeconds || 0)
      if (details.isLiveContent && durationSec === 0) {
        throw new YouTubeServiceError('live_not_supported', 'Siaran langsung (live stream) YouTube tidak didukung.')
      }
      if (maxDurationSec > 0 && durationSec > maxDurationSec) {
        const capMin = Math.round(maxDurationSec / 60)
        throw new YouTubeServiceError(
          'duration_exceeded',
          `Durasi konten (${formatDurationClock(durationSec)}) melebihi batas maksimal ${capMin} menit.`
        )
      }

      return {
        title: String(details.title || '').trim(),
        author: String(details.author || '').trim(),
        durationSec,
        userAgent: profile.ua,
        formats: data?.streamingData?.formats || [],
        adaptiveFormats: data?.streamingData?.adaptiveFormats || []
      }
    } catch (err) {
      if (err instanceof YouTubeServiceError) throw err
    }
  }
  return null
}

async function resolveAudioFallback(videoId) {
  const info = await fetchDirectPlayerInfo(videoId, MAX_AUDIO_DURATION_SEC)
  if (!info) return null

  const pool = (info.adaptiveFormats || []).filter(
    (f) => typeof f?.mimeType === 'string' && f.mimeType.startsWith('audio/') && typeof f?.url === 'string'
  )
  pool.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))
  const fitting = pool.find((f) => {
    const len = Number(f.contentLength || 0)
    return len === 0 || len <= MAX_AUDIO_BYTES
  })
  const chosen = fitting || pool[0]
  if (!chosen?.url) return null

  const rawBuf = await fetchCappedBuffer(chosen.url, { 'User-Agent': info.userAgent }, MAX_AUDIO_BYTES)
  const audioBuffer = await ensureMp3Buffer(rawBuf, MAX_AUDIO_BYTES)
  return {
    title: info.title,
    author: info.author,
    durationSec: info.durationSec,
    audioBuffer
  }
}

async function resolveVideoFallback(videoId) {
  const info = await fetchDirectPlayerInfo(videoId, MAX_VIDEO_DURATION_SEC)
  if (!info) return null

  // Try adaptive video + audio mux first for genuine HD (<= 1080p) within 95 MB, then muxed progressive formats.
  const videos = (info.adaptiveFormats || [])
    .filter((f) => typeof f?.mimeType === 'string' && /video\/mp4/i.test(f.mimeType) && typeof f?.url === 'string')
    .sort((a, b) => Number(b.height || 0) - Number(a.height || 0))
  const audios = (info.adaptiveFormats || [])
    .filter((f) => typeof f?.mimeType === 'string' && /audio\/mp4/i.test(f.mimeType) && typeof f?.url === 'string')
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))

  const chosenVideo = videos.find((f) => Number(f.height || 0) <= 1080 && (Number(f.contentLength || 0) <= MAX_VIDEO_BYTES * 0.9))
  const chosenAudio = audios[0]

  if (chosenVideo?.url && chosenAudio?.url) {
    const [vBuf, aBuf] = await Promise.all([
      fetchCappedBuffer(chosenVideo.url, { 'User-Agent': info.userAgent }, MAX_VIDEO_BYTES),
      fetchCappedBuffer(chosenAudio.url, { 'User-Agent': info.userAgent }, MAX_AUDIO_BYTES)
    ])
    await fsp.mkdir(TEMP_DIR, { recursive: true })
    const stamp = Date.now()
    const vPath = path.join(TEMP_DIR, `${videoId}-${stamp}.v.mp4`)
    const aPath = path.join(TEMP_DIR, `${videoId}-${stamp}.a.m4a`)
    const outPath = path.join(TEMP_DIR, `${videoId}-${stamp}.out.mp4`)
    try {
      await Promise.all([fsp.writeFile(vPath, vBuf), fsp.writeFile(aPath, aBuf)])
      await execFileAsync(
        FFMPEG_BIN,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', vPath, '-i', aPath, '-c', 'copy', '-movflags', '+faststart', outPath],
        { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }
      )
      const videoBuffer = await fsp.readFile(outPath)
      if (videoBuffer.length > MAX_VIDEO_BYTES) {
        throw new YouTubeServiceError('size_exceeded', `Ukuran video melebihi batas maksimal ${MAX_VIDEO_MB} MB.`)
      }
      return {
        title: info.title,
        author: info.author,
        durationSec: info.durationSec,
        videoBuffer,
        rawAudioBuffer: aBuf
      }
    } finally {
      await Promise.all([
        fsp.unlink(vPath).catch(() => {}),
        fsp.unlink(aPath).catch(() => {}),
        fsp.unlink(outPath).catch(() => {})
      ])
    }
  }

  const prog = (info.formats || [])
    .filter((f) => typeof f?.mimeType === 'string' && f.mimeType.includes('mp4') && typeof f?.url === 'string')
    .sort((a, b) => Number(b.height || 0) - Number(a.height || 0))
  const chosenProg = prog.find((f) => Number(f.contentLength || 0) <= MAX_VIDEO_BYTES) || prog[0]
  if (!chosenProg?.url) return null

  const videoBuffer = await fetchCappedBuffer(chosenProg.url, { 'User-Agent': info.userAgent }, MAX_VIDEO_BYTES)
  return {
    title: info.title,
    author: info.author,
    durationSec: info.durationSec,
    videoBuffer,
    rawAudioBuffer: videoBuffer
  }
}

/**
 * Downloads YouTube video HD (<= 30m / 95 MB) and/or audio MP3 (<= 60m / 60 MB).
 */
export async function resolveYouTubeDownload(urlOrId, { mode = 'both' } = {}) {
  const cleanInput = String(urlOrId || '').trim()
  const parsed = extractYouTubeVideoId(cleanInput) ||
    (YT_VIDEO_ID_RE.test(cleanInput) ? { videoId: cleanInput, canonicalUrl: `https://www.youtube.com/watch?v=${cleanInput}` } : null)

  if (!parsed) {
    throw new YouTubeServiceError('invalid_url', 'Tautan YouTube atau ID video tidak valid.')
  }

  const normalizedMode = ['mp3', 'mp4', 'both'].includes(mode) ? mode : 'both'
  const oembedPromise = fetchOembedMeta(parsed.canonicalUrl)

  if (normalizedMode === 'mp3') {
    const sabr = await downloadYouTubeAudioViaSabr(parsed.videoId, {
      tempDir: TEMP_DIR,
      maxDurationSec: MAX_AUDIO_DURATION_SEC,
      maxBytes: MAX_AUDIO_BYTES
    })

    if (sabr?.rejection === 'live_not_supported') {
      throw new YouTubeServiceError('live_not_supported', 'Siaran langsung (live stream) YouTube tidak didukung untuk pengunduhan.')
    }
    if (sabr?.rejection === 'duration_exceeded') {
      throw new YouTubeServiceError(
        'duration_exceeded',
        `Durasi audio (${formatDurationClock(sabr.durationSec)}) melebihi batas maksimal 60 menit.`
      )
    }
    if (sabr?.rejection === 'size_exceeded') {
      throw new YouTubeServiceError('size_exceeded', `Ukuran audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`)
    }

    let rawAudio = null
    let title = sabr?.title || ''
    let author = sabr?.author || ''
    let durationSec = Number(sabr?.durationSec || 0)

    if (sabr?.ok && sabr.filePath) {
      try {
        rawAudio = await fsp.readFile(sabr.filePath)
      } finally {
        await fsp.unlink(sabr.filePath).catch(() => {})
      }
    }

    let audioBuffer = rawAudio ? await ensureMp3Buffer(rawAudio, MAX_AUDIO_BYTES) : null
    if (!audioBuffer) {
      const fb = await resolveAudioFallback(parsed.videoId)
      if (fb) {
        audioBuffer = fb.audioBuffer
        if (!title) title = fb.title
        if (!author) author = fb.author
        if (!durationSec) durationSec = fb.durationSec
      }
    }

    if (!audioBuffer) {
      throw new YouTubeServiceError('download_failed', 'Gagal mengunduh audio YouTube. Pastikan video bersifat publik.')
    }

    const oembed = (!title || !author) ? await oembedPromise : null
    const finalTitle = title || oembed?.title || `YouTube (${parsed.videoId})`
    const finalAuthor = author || oembed?.author || 'YouTube'

    return {
      title: finalTitle,
      author: finalAuthor,
      durationSec,
      url: parsed.canonicalUrl,
      audioBuffer,
      audioTitle: finalTitle
    }
  }

  const sabrVid = await downloadYouTubeVideoViaSabr(parsed.videoId, {
    tempDir: TEMP_DIR,
    maxDurationSec: MAX_VIDEO_DURATION_SEC,
    maxBytes: MAX_VIDEO_BYTES
  })

  if (sabrVid?.rejection === 'live_not_supported') {
    throw new YouTubeServiceError('live_not_supported', 'Siaran langsung (live stream) YouTube tidak didukung untuk pengunduhan.')
  }
  if (sabrVid?.rejection === 'duration_exceeded') {
    throw new YouTubeServiceError(
      'duration_exceeded',
      `Durasi video (${formatDurationClock(sabrVid.durationSec)}) melebihi batas maksimal 30 menit.`
    )
  }
  if (sabrVid?.rejection === 'size_exceeded') {
    throw new YouTubeServiceError('size_exceeded', `Ukuran video melebihi batas maksimal ${MAX_VIDEO_MB} MB.`)
  }

  let videoBuffer = sabrVid?.ok ? sabrVid.videoBuffer : null
  let rawAudioBuffer = sabrVid?.ok ? sabrVid.rawAudioBuffer : null
  let title = sabrVid?.title || ''
  let author = sabrVid?.author || ''
  let durationSec = Number(sabrVid?.durationSec || 0)

  if (!videoBuffer) {
    const fb = await resolveVideoFallback(parsed.videoId)
    if (fb) {
      videoBuffer = fb.videoBuffer
      rawAudioBuffer = fb.rawAudioBuffer
      if (!title) title = fb.title
      if (!author) author = fb.author
      if (!durationSec) durationSec = fb.durationSec
    }
  }

  if (!videoBuffer) {
    throw new YouTubeServiceError('download_failed', 'Gagal mengunduh video YouTube. Pastikan video publik dan di bawah 95 MB.')
  }

  const audioBuffer =
    normalizedMode === 'both'
      ? await ensureMp3Buffer(rawAudioBuffer || videoBuffer, MAX_AUDIO_BYTES).catch(() => null)
      : undefined

  const oembed = (!title || !author) ? await oembedPromise : null
  const finalTitle = title || oembed?.title || `YouTube (${parsed.videoId})`
  const finalAuthor = author || oembed?.author || 'YouTube'

  return {
    title: finalTitle,
    author: finalAuthor,
    durationSec,
    url: parsed.canonicalUrl,
    videoBuffer,
    ...(audioBuffer ? { audioBuffer } : {}),
    videoMime: 'video/mp4',
    audioTitle: finalTitle
  }
}

export default {
  MAX_VIDEO_DURATION_SEC,
  MAX_AUDIO_DURATION_SEC,
  MAX_VIDEO_BYTES,
  MAX_AUDIO_BYTES,
  extractYouTubeVideoId,
  formatDurationClock,
  searchYouTube,
  resolveYouTubeDownload
}

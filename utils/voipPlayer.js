/**
 * @file utils/voipPlayer.js
 * Group VoIP audio streaming controller and YouTube audio resolver powered by the custom Node VoIP engine.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import ffmpegStatic from 'ffmpeg-static'
import logger from './logger.js'
import store from './store.js'
import { extractYouTubeVideoId, formatDurationClock, searchYouTube } from './youtubeService.js'
import { CallStatus, GroupCallManagerV3, forceTerminateGroupCall } from './voip/signalingV3.js'
import { createLiveOpusFrameStream, createFileOpusFrameStream } from './voip/opusFeeder.js'
import {
  bindVoiceChatObserver,
  getObservedGroupVoiceChat,
  getObservedGroupVoiceHint,
  pendingGroupOffers,
  observedCallIdToGroup,
  removePendingOnlyById,
  removeObservedCallById
} from './voiceChatObserver.js'

export { bindVoiceChatObserver, extractYouTubeVideoId, formatDurationClock, searchYouTube }

let youtubeAudioModPromise = null
async function getYoutubeAudioMod() {
  if (!youtubeAudioModPromise) {
    youtubeAudioModPromise = import('./youtubeAudio.js')
  }
  return await youtubeAudioModPromise
}

let cachedYtDlpCheck = null
async function hasYtDlpBinary() {
  if (cachedYtDlpCheck !== null) return cachedYtDlpCheck
  const bin = process.env.YTDLP_PATH || 'yt-dlp'
  try {
    await execFileAsync(bin, ['--version'], { timeout: 2000, maxBuffer: 64 * 1024 })
    cachedYtDlpCheck = true
  } catch {
    cachedYtDlpCheck = false
  }
  return cachedYtDlpCheck
}

const execFileAsync = promisify(execFile)

if (!process.env.FFMPEG_PATH && ffmpegStatic) {
  process.env.FFMPEG_PATH = ffmpegStatic
}

const TEMP_DIR = path.join(os.tmpdir(), 'marimo-playcall')
export const MAX_DURATION_SEC = 3 * 60 * 60
export const MAX_AUDIO_BYTES = 150 * 1024 * 1024
const MAX_AUDIO_MB = Math.round(MAX_AUDIO_BYTES / (1024 * 1024))
const VOIP_SAMPLE_RATE = 16000
const VOIP_BYTES_PER_SEC = VOIP_SAMPLE_RATE * 2
const DOWNLOAD_TIMEOUT_MS = 120 * 1000
const TRANSCODE_TIMEOUT_MS = 120 * 1000
const PLAYER_TIMEOUT_MS = 15 * 1000
const STALE_FILE_AGE_MS = 6 * 60 * 60 * 1000

class ValidationRejectionError extends Error {
  constructor(reason, message, details = {}) {
    super(message)
    this.name = 'ValidationRejectionError'
    this.reason = reason
    this.details = details
  }
}

const LOADER_USER_AGENT =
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

const CALL_STATE_LABELS = {
  [CallStatus.Offering]: 'Menyiapkan Berbincang Grup',
  [CallStatus.Ringing]: 'Menunggu Anggota Bergabung',
  [CallStatus.Waiting]: 'Ruang Tunggu',
  [CallStatus.Connecting]: 'Menghubungkan Audio',
  [CallStatus.Active]: 'Berbincang Aktif (Memutar)',
  [CallStatus.Ended]: 'Berakhir'
}

const IDLE_GRACE_MS = Number(process.env.VOIP_IDLE_GRACE_MS || 10 * 60 * 1000)

let callManager = null
let callManagerInitPromise = null
let attachedSock = null
let activeSession = null
let pendingCallStart = null
let pendingTeardownPromise = null
const STREAM_WARMUP_TIMEOUT_MS = 20 * 1000

function safeUnlink(filePath) {
  if (!filePath) return
  fsp.unlink(filePath).catch(() => {})
}

async function pruneStaleTempFiles() {
  try {
    if (!fs.existsSync(TEMP_DIR)) return
    const now = Date.now()
    const entries = await fsp.readdir(TEMP_DIR, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isFile()) continue
      const fullPath = path.join(TEMP_DIR, ent.name)
      try {
        const stat = await fsp.stat(fullPath)
        if (now - stat.mtimeMs > STALE_FILE_AGE_MS) {
          await fsp.unlink(fullPath)
        }
      } catch {}
    }
  } catch {}
}

function pickBestAudioFormat(adaptiveFormats = [], durationSec = 0) {
  const allAudio = adaptiveFormats.filter(
    (f) => typeof f?.mimeType === 'string' && f.mimeType.startsWith('audio/') && typeof f?.url === 'string' && f.url
  )
  if (!allAudio.length) return null

  const fitting = allAudio.filter((f) => {
    const len = Number(f.contentLength || 0)
    return len === 0 || len <= MAX_AUDIO_BYTES
  })
  const pool = fitting.length > 0 ? fitting : allAudio

  // Use a compact bitrate ceiling on >20m mixes so downloads stay fast and friendly for VoIP Opus.
  const bitrateCap = durationSec > 20 * 60 ? 96_000 : 192_000
  const withinCap = pool.filter((f) => Number(f.bitrate || 0) <= bitrateCap)
  if (withinCap.length > 0) {
    withinCap.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))
    return withinCap[0]
  }

  pool.sort((a, b) => Number(a.bitrate || 0) - Number(b.bitrate || 0))
  return pool[0]
}

async function fetchYouTubeOembedMeta(canonicalUrl) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) return null
    const data = await res.json()
    if (data && typeof data === 'object' && data.title) {
      return {
        title: String(data.title).trim(),
        author: String(data.author_name || 'YouTube').trim()
      }
    }
  } catch {}
  return null
}

async function fetchInnerTubeAudioCandidate(videoId) {
  let lastReason = null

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
        signal: AbortSignal.timeout(PLAYER_TIMEOUT_MS)
      })

      if (!res.ok) {
        lastReason = `Server YouTube merespons status HTTP ${res.status}.`
        continue
      }

      const data = await res.json()
      const playStatus = data?.playabilityStatus?.status
      if (playStatus !== 'OK') {
        lastReason = data?.playabilityStatus?.reason || `Video tidak dapat diputar (${playStatus || 'UNKNOWN'}).`
        continue
      }

      const details = data?.videoDetails || {}
      const durationSec = Number(details.lengthSeconds || 0)
      if (details.isLiveContent && durationSec === 0) {
        throw new ValidationRejectionError(
          'live_not_supported',
          'Siaran langsung (live stream) YouTube belum didukung untuk pemutaran panggilan.'
        )
      }
      if (durationSec > MAX_DURATION_SEC) {
        throw new ValidationRejectionError(
          'duration_exceeded',
          `Durasi audio (${formatDurationClock(durationSec)}) melebihi batas maksimal ${formatDurationClock(MAX_DURATION_SEC)}.`,
          { durationSec, maxDurationSec: MAX_DURATION_SEC }
        )
      }

      const format = pickBestAudioFormat(data?.streamingData?.adaptiveFormats, durationSec)
      const declaredBytes = Number(format?.contentLength || 0)
      if (declaredBytes > MAX_AUDIO_BYTES) {
        throw new ValidationRejectionError(
          'size_exceeded',
          `Ukuran stream audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
          { sizeBytes: declaredBytes, maxBytes: MAX_AUDIO_BYTES }
        )
      }

      return {
        videoId,
        title: String(details.title || '').trim(),
        author: String(details.author || '').trim(),
        durationSec,
        format: format || null,
        userAgent: profile.ua,
        unavailableReason: null
      }
    } catch (err) {
      if (err instanceof ValidationRejectionError) {
        throw err
      }
      lastReason = err?.message || lastReason
    }
  }

  return { unavailableReason: null, fallbackReason: lastReason }
}

function isLikelyHtmlOrJsonPayload(chunk) {
  if (!chunk || chunk.length < 4) return false
  const head = Buffer.from(chunk.subarray(0, Math.min(chunk.length, 64))).toString('utf8').trimStart().toLowerCase()
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{')
}

async function downloadAudioStreamToFile(streamUrl, { headers = {}, filePath }) {
  const res = await fetch(streamUrl, {
    headers,
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  })

  if (!res.ok || !res.body) {
    await res.body?.cancel?.().catch(() => {})
    return { ok: false, status: res.status }
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    await res.body.cancel().catch(() => {})
    return { ok: false, status: 'invalid_content_type' }
  }

  const contentLen = Number(res.headers.get('content-length') || 0)
  if (contentLen > MAX_AUDIO_BYTES) {
    await res.body.cancel().catch(() => {})
    throw new ValidationRejectionError(
      'size_exceeded',
      `Ukuran audio YouTube melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
      { sizeBytes: contentLen, maxBytes: MAX_AUDIO_BYTES }
    )
  }

  let receivedBytes = 0
  const sizeLimiter = new Transform({
    transform(chunk, _enc, cb) {
      if (receivedBytes === 0 && isLikelyHtmlOrJsonPayload(chunk)) {
        cb(new Error('Upstream returned HTML/JSON error page instead of media'))
        return
      }
      receivedBytes += chunk.length
      if (receivedBytes > MAX_AUDIO_BYTES) {
        cb(
          new ValidationRejectionError(
            'size_exceeded',
            `Ukuran audio melebihi batas maksimal ${MAX_AUDIO_MB} MB saat pengunduhan.`,
            { sizeBytes: receivedBytes, maxBytes: MAX_AUDIO_BYTES }
          )
        )
        return
      }
      cb(null, chunk)
    }
  })

  try {
    await pipeline(Readable.fromWeb(res.body), sizeLimiter, fs.createWriteStream(filePath))
  } catch (err) {
    safeUnlink(filePath)
    if (err instanceof ValidationRejectionError) {
      throw err
    }
    return { ok: false, status: err?.message || 'stream_error' }
  }

  if (receivedBytes < 1024) {
    safeUnlink(filePath)
    return { ok: false, status: 'empty_payload' }
  }

  return {
    ok: true,
    sizeBytes: receivedBytes,
    contentType
  }
}

async function downloadLoaderToFormat(canonicalUrl, format, videoId) {
  const mime = format === 'm4a' ? 'audio/mp4' : 'audio/mpeg'
  const res = await fetch(
    `https://loader.to/ajax/download.php?format=${encodeURIComponent(format)}&url=${encodeURIComponent(canonicalUrl)}`,
    {
      headers: {
        'User-Agent': LOADER_USER_AGENT,
        Referer: 'https://loader.to/'
      },
      signal: AbortSignal.timeout(12000)
    }
  )
  if (!res.ok) return null
  const initData = await res.json().catch(() => null)
  const jobId = initData?.id
  if (!jobId) return null

  const title = typeof initData?.info?.title === 'string' ? initData.info.title.trim() : ''
  const progressUrl =
    typeof initData?.progress_url === 'string' && /^https?:\/\//i.test(initData.progress_url)
      ? initData.progress_url
      : `https://loader.to/ajax/progress.php?id=${encodeURIComponent(jobId)}`
  let dlUrl = null

  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 1500))
    const progRes = await fetch(progressUrl, {
      headers: {
        'User-Agent': LOADER_USER_AGENT,
        Referer: 'https://loader.to/'
      },
      signal: AbortSignal.timeout(10000)
    })
    if (!progRes.ok) continue
    const progData = await progRes.json().catch(() => null)
    if (typeof progData?.download_url === 'string' && /^https?:\/\//i.test(progData.download_url)) {
      dlUrl = progData.download_url
      break
    }
    if ((progData?.success === 1 && !progData?.download_url) || (typeof progData?.progress === 'number' && progData.progress < 0)) {
      break
    }
  }

  if (!dlUrl) return null

  const outPath = path.join(TEMP_DIR, `${videoId}-${Date.now()}.${format}`)
  const dl = await downloadAudioStreamToFile(dlUrl, {
    headers: { 'User-Agent': LOADER_USER_AGENT },
    filePath: outPath
  })
  if (dl.ok) {
    return {
      filePath: outPath,
      mimetype: mime,
      title
    }
  }
  safeUnlink(outPath)
  return null
}

async function fetchCobaltAudioCandidate(canonicalUrl) {
  const cobaltUrl = String(process.env.COBALT_API_URL || '').trim()
  if (!cobaltUrl) return null

  try {
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': LOADER_USER_AGENT
    }
    const apiKey = String(process.env.COBALT_API_KEY || '').trim()
    if (apiKey) {
      headers.Authorization = `Api-Key ${apiKey}`
    }

    const res = await fetch(cobaltUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: canonicalUrl,
        downloadMode: 'audio',
        audioFormat: 'mp3'
      }),
      signal: AbortSignal.timeout(15000)
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (
      typeof data?.url === 'string' &&
      /^https?:\/\//i.test(data.url) &&
      (data.status === 'redirect' || data.status === 'tunnel' || data.status === 'stream')
    ) {
      return {
        url: data.url,
        mimetype: 'audio/mpeg',
        ext: 'mp3',
        title: typeof data?.filename === 'string' ? data.filename.trim() : ''
      }
    }
  } catch (err) {
    if (err instanceof ValidationRejectionError) throw err
  }
  return null
}

async function downloadViaYtDlp(canonicalUrl, outputTemplate) {
  const ytdlpBin = process.env.YTDLP_PATH || 'yt-dlp'
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--max-filesize', `${MAX_AUDIO_MB}M`,
    '--js-runtimes', 'node',
    '--extractor-args', 'youtube:player_client=android,ios,mweb',
    '-f', 'bestaudio[ext=m4a]/bestaudio/best',
    '-o', outputTemplate
  ]
  if (process.env.YT_COOKIES_PATH && fs.existsSync(process.env.YT_COOKIES_PATH)) {
    args.push('--cookies', process.env.YT_COOKIES_PATH)
  }
  if (process.env.YT_PROXY) {
    args.push('--proxy', process.env.YT_PROXY)
  }
  args.push(canonicalUrl)

  try {
    await execFileAsync(ytdlpBin, args, {
      timeout: DOWNLOAD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024
    })
  } catch {
    return null
  }

  const baseDir = path.dirname(outputTemplate)
  const prefix = path.basename(outputTemplate).replace(/\.\([^)]+\)$/, '').replace(/\.%\(ext\)s$/, '')
  try {
    const entries = await fsp.readdir(baseDir)
    const match = entries.find((name) => name.startsWith(prefix) && !name.endsWith('.part'))
    if (match) {
      return path.join(baseDir, match)
    }
  } catch {}
  return null
}

async function transcodeAudioToVoipPcm(inputPath, videoId) {
  const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
  const pcmPath = path.join(TEMP_DIR, `${videoId}-${Date.now()}.pcm`)
  const filterChains = [
    'volume=0.78,highpass=f=55,lowpass=f=7600,dynaudnorm=f=150:g=15:p=0.85:m=6,alimiter=limit=0.88',
    'volume=0.75,highpass=f=55,lowpass=f=7600',
    'volume=0.75'
  ]

  for (const af of filterChains) {
    try {
      await execFileAsync(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-i', inputPath,
          '-vn',
          '-af', af,
          '-f', 's16le',
          '-ar', String(VOIP_SAMPLE_RATE),
          '-ac', '1',
          pcmPath
        ],
        { timeout: TRANSCODE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }
      )
      const stat = await fsp.stat(pcmPath).catch(() => null)
      if (stat && stat.size >= VOIP_BYTES_PER_SEC) {
        return {
          pcmPath,
          sizeBytes: stat.size,
          durationSec: Math.max(1, Math.round(stat.size / VOIP_BYTES_PER_SEC))
        }
      }
      safeUnlink(pcmPath)
    } catch {
      safeUnlink(pcmPath)
    }
  }

  return null
}

/**
 * Resolves a YouTube link, downloads its audio stream across multiple fallback tiers,
 * and pre-transcodes it into clipped-safe 16 kHz mono PCM for jitter-free VoIP streaming.
 */
export async function resolveAndDownloadYouTubeAudio(rawUrl, options = {}) {
  const { skipTranscode = false } = options
  const parsed = extractYouTubeVideoId(rawUrl)
  if (!parsed) {
    throw new ValidationRejectionError('unavailable', 'Tautan YouTube tidak valid atau ID video tidak dikenali.')
  }

  void pruneStaleTempFiles()
  await fsp.mkdir(TEMP_DIR, { recursive: true })

  const oembedPromise = fetchYouTubeOembedMeta(parsed.canonicalUrl)

  let downloadedPath = null
  let downloadedMime = 'audio/mpeg'
  let title = ''
  let author = ''
  let knownDurationSec = 0

  // Tier 1 (Primary): Pure-Node YouTube SABR (UMP) stream with BotGuard WebPO minting.
  const { downloadYouTubeAudioViaSabr } = await getYoutubeAudioMod()
  const sabrRes = await downloadYouTubeAudioViaSabr(parsed.videoId, {
    tempDir: TEMP_DIR,
    maxDurationSec: MAX_DURATION_SEC,
    maxBytes: MAX_AUDIO_BYTES,
    timeoutMs: DOWNLOAD_TIMEOUT_MS
  })

  if (sabrRes?.rejection === 'live_not_supported') {
    throw new ValidationRejectionError(
      'live_not_supported',
      'Siaran langsung (live stream) YouTube belum didukung untuk pemutaran panggilan.'
    )
  }
  if (sabrRes?.rejection === 'duration_exceeded') {
    throw new ValidationRejectionError(
      'duration_exceeded',
      `Durasi audio (${formatDurationClock(sabrRes.durationSec)}) melebihi batas maksimal ${formatDurationClock(MAX_DURATION_SEC)}.`,
      { durationSec: sabrRes.durationSec, maxDurationSec: MAX_DURATION_SEC }
    )
  }
  if (sabrRes?.rejection === 'size_exceeded') {
    throw new ValidationRejectionError(
      'size_exceeded',
      `Ukuran stream audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
      { sizeBytes: sabrRes.sizeBytes || MAX_AUDIO_BYTES, maxBytes: MAX_AUDIO_BYTES }
    )
  }

  if (sabrRes?.ok && sabrRes.filePath) {
    downloadedPath = sabrRes.filePath
    downloadedMime = sabrRes.mimetype || 'audio/webm'
    title = sabrRes.title || ''
    author = sabrRes.author || ''
    knownDurationSec = Number(sabrRes.durationSec || 0)
  }

  // Tier 2: Optional self-hosted Cobalt instance when COBALT_API_URL is configured.
  if (!downloadedPath) {
    const cobaltCandidate = await fetchCobaltAudioCandidate(parsed.canonicalUrl)
    if (cobaltCandidate?.url) {
      const fbPath = path.join(TEMP_DIR, `${parsed.videoId}-${Date.now()}.${cobaltCandidate.ext}`)
      const dl = await downloadAudioStreamToFile(cobaltCandidate.url, {
        headers: { 'User-Agent': LOADER_USER_AGENT },
        filePath: fbPath
      })
      if (dl.ok) {
        downloadedPath = fbPath
        downloadedMime = cobaltCandidate.mimetype
      } else {
        safeUnlink(fbPath)
      }
    }
  }

  // Tier 3: Host yt-dlp binary fallback (when installed on PATH or YTDLP_PATH).
  if (!downloadedPath) {
    const ytdlpTemplate = path.join(TEMP_DIR, `${parsed.videoId}-${Date.now()}.%(ext)s`)
    const ytdlpPath = await downloadViaYtDlp(parsed.canonicalUrl, ytdlpTemplate)
    if (ytdlpPath) {
      downloadedPath = ytdlpPath
      downloadedMime = 'audio/webm'
    }
  }

  // Tier 4: Capped loader.to fallback & legacy InnerTube direct URL fallback.
  if (!downloadedPath) {
    for (const fmt of ['m4a', 'mp3']) {
      try {
        const loaderRes = await downloadLoaderToFormat(parsed.canonicalUrl, fmt, parsed.videoId)
        if (loaderRes?.filePath) {
          downloadedPath = loaderRes.filePath
          downloadedMime = loaderRes.mimetype
          if (!title && loaderRes.title) title = loaderRes.title
          break
        }
      } catch (err) {
        if (err instanceof ValidationRejectionError) throw err
      }
    }
  }

  if (!downloadedPath) {
    const innerTube = await fetchInnerTubeAudioCandidate(parsed.videoId)
    if (!title && innerTube?.title) title = innerTube.title
    if (!author && innerTube?.author) author = innerTube.author
    if (!knownDurationSec && innerTube?.durationSec) knownDurationSec = Number(innerTube.durationSec)

    if (innerTube?.format?.url) {
      const mime = innerTube.format.mimeType.split(';')[0].trim()
      const ext = mime.includes('mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : 'audio'
      const directPath = path.join(TEMP_DIR, `${parsed.videoId}-${Date.now()}.${ext}`)
      const direct = await downloadAudioStreamToFile(innerTube.format.url, {
        headers: { 'User-Agent': innerTube.userAgent },
        filePath: directPath
      })
      if (direct.ok) {
        downloadedPath = directPath
        downloadedMime = mime
      } else {
        safeUnlink(directPath)
      }
    }
  }

  if (!downloadedPath) {
    throw new ValidationRejectionError(
      'unavailable',
      'Audio YouTube tidak dapat diunduh dari seluruh sumber saat ini. Coba beberapa saat lagi atau pastikan video bersifat publik.'
    )
  }

  const oembed = (!title || !author) ? await oembedPromise : null
  if (!title) title = oembed?.title || `YouTube (${parsed.videoId})`
  if (!author) author = oembed?.author || 'YouTube'

  if (!skipTranscode) {
    const transcoded = await transcodeAudioToVoipPcm(downloadedPath, parsed.videoId)
    if (transcoded) {
      safeUnlink(downloadedPath)
      if (transcoded.durationSec > MAX_DURATION_SEC) {
        safeUnlink(transcoded.pcmPath)
        throw new ValidationRejectionError(
          'duration_exceeded',
          `Durasi audio (${formatDurationClock(transcoded.durationSec)}) melebihi batas maksimal ${formatDurationClock(MAX_DURATION_SEC)}.`,
          { durationSec: transcoded.durationSec, maxDurationSec: MAX_DURATION_SEC }
        )
      }
      return {
        videoId: parsed.videoId,
        url: parsed.canonicalUrl,
        title,
        author,
        durationSec: knownDurationSec || transcoded.durationSec,
        mimetype: 'audio/pcm',
        sizeBytes: transcoded.sizeBytes,
        filePath: transcoded.pcmPath,
        rawType: true
      }
    }
  }

  const stat = await fsp.stat(downloadedPath).catch(() => null)
  return {
    videoId: parsed.videoId,
    url: parsed.canonicalUrl,
    title,
    author,
    durationSec: knownDurationSec,
    mimetype: downloadedMime,
    sizeBytes: stat?.size || 0,
    filePath: downloadedPath,
    rawType: false
  }
}

function clearSessionIdleTimer(session) {
  if (session?.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
}

function cleanupSessionFiles(session) {
  if (!session?.fileMap) return
  for (const filePath of session.fileMap.keys()) {
    safeUnlink(filePath)
  }
  session.fileMap.clear()
}

function stopActiveTrackResources(session) {
  if (!session) return
  try {
    session.call?.detachOpusStream?.()
  } catch {}
  const cleanup = session.activeTrackCleanup
  session.activeTrackCleanup = null
  if (typeof cleanup === 'function') {
    try {
      cleanup()
    } catch {}
  }
}

function teardownActiveSession(reason = 'cleanup') {
  if (!activeSession) return
  const session = activeSession
  session.explicitStop = true
  activeSession = null
  clearSessionIdleTimer(session)
  session.replacingTrack = true
  stopActiveTrackResources(session)
  const hangupPromise = Promise.resolve(session.call?.hangup?.(reason)).catch(() => {})
  pendingTeardownPromise = Promise.race([
    hangupPromise,
    new Promise((resolve) => {
      const t = setTimeout(resolve, 2500)
      t.unref?.()
    })
  ]).finally(() => {
    pendingTeardownPromise = null
  })
  cleanupSessionFiles(session)
}

function reconcileActiveSession() {
  if (!activeSession) return null
  if (activeSession.call?.status === CallStatus.Ended) {
    if (activeSession.rejoinInProgress) {
      return activeSession
    }
    const stale = activeSession
    activeSession = null
    clearSessionIdleTimer(stale)
    stale.replacingTrack = true
    stopActiveTrackResources(stale)
    cleanupSessionFiles(stale)
    return null
  }
  return activeSession
}

const SESSION_OP_TIMEOUT_MS = 4500
const SESSION_SINGLE_TIMEOUT_MS = 3000
const inFlightSessionAsserts = new Map()

function withTimeout(promise, ms, label = 'operation') {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      timer.unref?.()
    })
  ])
}

async function resolveMissingLidMappings(sock, jids = []) {
  const lidMapping = sock?.signalRepository?.lidMapping
  if (typeof lidMapping?.getLIDForPN !== 'function' || typeof sock?.getUSyncDevices !== 'function') return

  const pnJids = [...new Set((jids || []).filter((j) => String(j).endsWith('@s.whatsapp.net')))]
  if (pnJids.length === 0) return

  const unresolved = []
  for (const pn of pnJids) {
    const bare = pn.replace(/:\d+@/, '@')
    const mapped = await lidMapping.getLIDForPN(bare).catch(() => null)
    if (!mapped) unresolved.push(bare)
  }
  if (unresolved.length > 0) {
    await getUSyncDevicesResilient(sock, unresolved, true, false).catch(() => {})
  }
}

async function assertSessionsResilient(sock, jids, force = false) {
  if (typeof sock?.assertSessions !== 'function') return false
  const unique = [...new Set((jids || []).filter(Boolean))]
  if (unique.length === 0) return false

  let candidates = unique
  if (!force && typeof sock?.signalRepository?.validateSession === 'function') {
    const checks = await Promise.all(
      unique.map(async (jid) => {
        try {
          const v = await sock.signalRepository.validateSession(jid)
          return v?.exists ? null : jid
        } catch {
          return jid
        }
      })
    )
    candidates = checks.filter(Boolean)
    if (candidates.length === 0) return false
  }

  const keyPrefix = force ? '1:' : '0:'
  const waitPromises = []
  const toQuery = []
  for (const jid of candidates) {
    const k = `${keyPrefix}${jid}`
    const existing = inFlightSessionAsserts.get(k)
    if (existing) {
      waitPromises.push(existing)
    } else {
      toQuery.push(jid)
    }
  }

  let batchPromise = null
  if (toQuery.length > 0) {
    batchPromise = (async () => {
      await resolveMissingLidMappings(sock, toQuery).catch(() => {})
      try {
        return await withTimeout(sock.assertSessions(toQuery, force), SESSION_OP_TIMEOUT_MS, 'assertSessions')
      } catch {
        if (toQuery.length === 1) return false
        const results = await Promise.allSettled(
          toQuery.map((jid) => withTimeout(sock.assertSessions([jid], force), SESSION_SINGLE_TIMEOUT_MS, 'assertSession'))
        )
        return results.some((r) => r.status === 'fulfilled' && r.value)
      }
    })().finally(() => {
      for (const jid of toQuery) {
        if (inFlightSessionAsserts.get(`${keyPrefix}${jid}`) === batchPromise) {
          inFlightSessionAsserts.delete(`${keyPrefix}${jid}`)
        }
      }
    })

    for (const jid of toQuery) {
      inFlightSessionAsserts.set(`${keyPrefix}${jid}`, batchPromise)
    }
    waitPromises.push(batchPromise)
  }

  const settled = await Promise.allSettled(waitPromises)
  return settled.some((r) => r.status === 'fulfilled' && Boolean(r.value))
}

async function getUSyncDevicesResilient(sock, jids, useCache = true, ignoreZeroDevices = false) {
  if (typeof sock?.getUSyncDevices !== 'function') return []
  const unique = [...new Set((jids || []).filter(Boolean))]
  if (unique.length === 0) return []

  try {
    const res = await withTimeout(
      sock.getUSyncDevices(unique, useCache, ignoreZeroDevices),
      SESSION_OP_TIMEOUT_MS,
      'getUSyncDevices'
    )
    return Array.isArray(res) ? res : []
  } catch {
    const settled = await Promise.allSettled(
      unique.map((jid) => withTimeout(sock.getUSyncDevices([jid], useCache, ignoreZeroDevices), SESSION_SINGLE_TIMEOUT_MS, 'getUSyncDevice'))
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

function warmGroupCallSessions(sock, rawJids = [], session = null) {
  const toBare = (jid) => String(jid || '').trim().replace(/:\d+@/, '@')
  const ownBareSet = new Set(
    [sock?.user?.id, sock?.user?.lid, sock?.authState?.creds?.me?.id, sock?.authState?.creds?.me?.lid]
      .map(toBare)
      .filter(Boolean)
  )
  const warmed = session?.warmedJids instanceof Set ? session.warmedJids : null
  const targets = [...new Set(
    (rawJids || [])
      .map(toBare)
      .filter((j) => (j.endsWith('@lid') || j.endsWith('@s.whatsapp.net')) && !ownBareSet.has(j) && (!warmed || !warmed.has(j)))
  )]
  if (!sock || targets.length === 0) return

  if (session) {
    if (session.warmingInProgress) return
    session.warmingInProgress = true
  }

  // Throttle peer session warming tightly so joining calls never blast redundant USync/prekey IQs.
  const chunkSize = 4
  const maxPerPass = 16
  void (async () => {
    try {
      for (let i = 0; i < targets.length && i < maxPerPass; i += chunkSize) {
        if (session && (activeSession !== session || session.call?.status === CallStatus.Ended)) break
        const slice = targets.slice(i, i + chunkSize)
        if (warmed) {
          for (const j of slice) warmed.add(j)
        }
        let uncachedSlice = slice
        if (typeof sock?.signalRepository?.validateSession === 'function') {
          const checked = await Promise.all(
            slice.map(async (jid) => {
              const primaryDev = jid.includes('@') ? jid.replace('@', ':0@') : jid
              const okBare = await sock.signalRepository.validateSession(jid).catch(() => null)
              const okZero = okBare?.exists ? okBare : await sock.signalRepository.validateSession(primaryDev).catch(() => null)
              return okZero?.exists ? null : jid
            })
          )
          uncachedSlice = checked.filter(Boolean)
        }
        if (uncachedSlice.length === 0) continue

        const devices = await getUSyncDevicesResilient(sock, uncachedSlice, true, false).catch(() => [])
        const deviceJids = devices.map((d) => d?.jid).filter(Boolean)
        const toAssert = deviceJids.length > 0 ? deviceJids : uncachedSlice
        await assertSessionsResilient(sock, toAssert, false).catch(() => {})
        if (i + chunkSize < targets.length && i + chunkSize < maxPerPass) {
          await new Promise((r) => setTimeout(r, 250))
        }
      }
    } finally {
      if (session) {
        session.warmingInProgress = false
      }
    }
  })()
}

function isValidGroupCallTargetJid(jid) {
  if (!jid || (!jid.endsWith('@lid') && !jid.endsWith('@s.whatsapp.net'))) return false
  const user = jid.split('@')[0]?.split(':')[0] || ''
  if (!user || user === '0') return false
  if (/^1313555\d{4}$|^131655500\d{2}$/.test(user)) return false
  return true
}

async function resolveGroupVoiceChatPhash(sock, groupJid, resolvedMeta) {
  if (typeof sock?.groupQuery === 'function') {
    try {
      const res = await withTimeout(
        sock.groupQuery(groupJid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]),
        6000,
        'groupQueryPhash'
      )
      const groupNode = Array.isArray(res?.content)
        ? res.content.find((c) => c && typeof c === 'object' && c.tag === 'group')
        : null
      const serverPhash = groupNode?.attrs?.phash || groupNode?.attrs?.p_hash
      if (typeof serverPhash === 'string' && serverPhash.trim()) {
        return serverPhash.trim()
      }
    } catch {}
  }

  const rawParticipants = Array.isArray(resolvedMeta?.participants) ? resolvedMeta.participants : []
  if (rawParticipants.length === 0) return null

  const addressingMode = String(resolvedMeta?.addressingMode || '').toLowerCase()
  const useLid =
    addressingMode === 'lid' ||
    (addressingMode !== 'pn' &&
      rawParticipants.some((p) => String(p?.lid || p?.id || '').endsWith('@lid')))

  const jidSet = new Set()
  const addNormalized = (raw) => {
    if (!raw) return
    const bare = String(raw).trim().replace(/:\d+@/, '@')
    if (useLid ? bare.endsWith('@lid') : bare.endsWith('@s.whatsapp.net')) {
      jidSet.add(bare)
    }
  }

  const lidMapping = sock?.signalRepository?.lidMapping
  for (const p of rawParticipants) {
    const id = String(p?.id || '').trim().replace(/:\d+@/, '@')
    const lid = String(p?.lid || '').trim().replace(/:\d+@/, '@')
    const pn = String(p?.phoneNumber || '').trim().replace(/:\d+@/, '@')
    if (useLid) {
      if (lid.endsWith('@lid')) addNormalized(lid)
      else if (id.endsWith('@lid')) addNormalized(id)
      else if (lidMapping?.getLIDForPN) {
        const candidatePn = pn.endsWith('@s.whatsapp.net') ? pn : id.endsWith('@s.whatsapp.net') ? id : ''
        if (candidatePn) {
          const mapped = await lidMapping.getLIDForPN(candidatePn).catch(() => null)
          addNormalized(mapped)
        }
      }
    } else {
      if (pn.endsWith('@s.whatsapp.net')) addNormalized(pn)
      else if (id.endsWith('@s.whatsapp.net')) addNormalized(id)
      else if (lidMapping?.getPNForLID) {
        const candidateLid = lid.endsWith('@lid') ? lid : id.endsWith('@lid') ? id : ''
        if (candidateLid) {
          const mapped = await lidMapping.getPNForLID(candidateLid).catch(() => null)
          addNormalized(mapped)
        }
      }
    }
  }

  if (useLid) {
    addNormalized(sock?.user?.lid || sock?.authState?.creds?.me?.lid)
  } else {
    addNormalized(sock?.user?.id || sock?.authState?.creds?.me?.jid || sock?.authState?.creds?.me?.id)
  }

  if (jidSet.size === 0) return null
  const unique = [...jidSet].sort()
  const digest = createHash('sha1').update(unique.join('')).digest()
  return '1:' + digest.subarray(0, 6).toString('base64')
}

function collectRemoteGroupTargets(sock, resolvedMeta, preferredJids = []) {
  const toBare = (jid) => String(jid || '').trim().replace(/:\d+@/, '@')
  const selfIds = new Set(
    [sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.jid, sock.authState?.creds?.me?.lid, sock.user?.id, sock.user?.lid]
      .map(toBare)
      .filter(Boolean)
  )
  const preferredList = Array.isArray(preferredJids) ? preferredJids : [preferredJids]
  const preferredSet = new Set(preferredList.map(toBare).filter(Boolean))
  const seen = new Set()
  const lidTargets = []
  const pnTargets = []
  let preferredTarget = null

  for (const participant of resolvedMeta?.participants || []) {
    const id = toBare(participant?.id || participant?.jid || participant?.lid || participant?.phoneNumber)
    const lid = toBare(participant?.lid)
    const pn = toBare(participant?.phoneNumber)
    if (!id && !lid && !pn) continue
    if ([id, lid, pn].some((candidate) => candidate && selfIds.has(candidate))) continue
    const chosen = (lid && lid.endsWith('@lid')) ? lid : (isValidGroupCallTargetJid(id) ? id : pn)
    if (!isValidGroupCallTargetJid(chosen) || seen.has(chosen)) continue
    seen.add(chosen)

    const isPreferred = [chosen, id, lid, pn].some((candidate) => candidate && preferredSet.has(candidate))
    if (isPreferred && !preferredTarget) {
      preferredTarget = chosen
      continue
    }
    if (chosen.endsWith('@lid')) {
      lidTargets.push(chosen)
    } else {
      pnTargets.push(chosen)
    }
  }

  const ordered = [...lidTargets, ...pnTargets]
  return preferredTarget ? [preferredTarget, ...ordered] : ordered
}

async function ensureCallManager(sock) {
  if (!sock?.ws) {
    throw new Error('Koneksi WhatsApp belum siap untuk memulai sesi Berbincang Grup.')
  }

  bindVoiceChatObserver(sock)

  if (callManager && attachedSock === sock && !callManager.destroyed) {
    return callManager
  }

  if (callManagerInitPromise) {
    return await callManagerInitPromise
  }

  callManagerInitPromise = (async () => {
    if (callManager && (attachedSock !== sock || callManager.destroyed)) {
      teardownActiveSession('socket_reattached')
      const oldManager = callManager
      callManager = null
      attachedSock = null
      await oldManager.destroy().catch(() => {})
    }

    const manager = new GroupCallManagerV3(sock, { logger })

    manager.on('error', (err) => {
      logger.warn(`[PlayCall] Engine error: ${err?.message || err}`)
    })

    callManager = manager
    attachedSock = sock
    void getYoutubeAudioMod().then((m) => m.warmYouTubeSabrBackground?.()).catch(() => {})
    sock.registerSocketEndHandler?.(() => {
      teardownActiveSession('socket_closed')
    })
    return manager
  })()

  try {
    return await callManagerInitPromise
  } finally {
    callManagerInitPromise = null
  }
}

async function openStreamingHttpOpus(streamUrl, headers = {}) {
  const res = await fetch(streamUrl, {
    headers,
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  })
  if (!res.ok || !res.body) {
    await res.body?.cancel?.().catch(() => {})
    return null
  }
  const ct = String(res.headers.get('content-type') || '').toLowerCase()
  if (ct.includes('text/html') || ct.includes('application/json')) {
    await res.body.cancel().catch(() => {})
    return null
  }
  const contentLen = Number(res.headers.get('content-length') || 0)
  if (contentLen > MAX_AUDIO_BYTES) {
    await res.body.cancel().catch(() => {})
    throw new ValidationRejectionError(
      'size_exceeded',
      `Ukuran audio YouTube melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
      { sizeBytes: contentLen, maxBytes: MAX_AUDIO_BYTES }
    )
  }

  const nodeBody = Readable.fromWeb(res.body)
  const piped = await createLiveOpusFrameStream(nodeBody, {
    maxBytes: MAX_AUDIO_BYTES,
    warmupFrames: 20,
    warmupTimeoutMs: STREAM_WARMUP_TIMEOUT_MS,
    onAbort: () => {
      try {
        nodeBody.destroy()
      } catch {}
    }
  })
  if (!piped.ok) {
    if (piped.reason === 'size_exceeded') {
      throw new ValidationRejectionError(
        'size_exceeded',
        `Ukuran audio YouTube melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
        { maxBytes: MAX_AUDIO_BYTES }
      )
    }
    return null
  }
  return piped
}

async function openYtDlpStreamingOpus(canonicalUrl) {
  if (!(await hasYtDlpBinary())) return null
  const ytdlpBin = process.env.YTDLP_PATH || 'yt-dlp'
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--extractor-args', 'youtube:player_client=android,ios,mweb',
    '-f', 'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio/best',
    '-o', '-'
  ]
  if (process.env.YT_COOKIES_PATH && fs.existsSync(process.env.YT_COOKIES_PATH)) {
    args.push('--cookies', process.env.YT_COOKIES_PATH)
  }
  if (process.env.YT_PROXY) {
    args.push('--proxy', process.env.YT_PROXY)
  }
  args.push(canonicalUrl)

  const ytdlpProc = spawn(ytdlpBin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let killed = false
  const killYtDlp = () => {
    if (killed) return
    killed = true
    try {
      if (ytdlpProc.exitCode === null) ytdlpProc.kill('SIGKILL')
    } catch {}
  }

  ytdlpProc.once('error', () => killYtDlp())

  const piped = await createLiveOpusFrameStream(ytdlpProc.stdout, {
    maxBytes: MAX_AUDIO_BYTES,
    warmupFrames: 20,
    warmupTimeoutMs: 14 * 1000,
    onAbort: killYtDlp
  })
  if (!piped.ok) {
    killYtDlp()
    if (piped.reason === 'size_exceeded') {
      throw new ValidationRejectionError(
        'size_exceeded',
        `Ukuran stream audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
        { maxBytes: MAX_AUDIO_BYTES }
      )
    }
    return null
  }
  return piped
}

/**
 * Opens a live-streaming 60 ms Standard Opus pipeline without waiting for full download,
 * feeding the native Go `voip-core` loopback TCP audio channel.
 */
export async function openStreamingYouTubeTrack(rawUrl) {
  const parsed = extractYouTubeVideoId(rawUrl)
  if (!parsed) {
    throw new ValidationRejectionError('unavailable', 'Tautan YouTube tidak valid atau ID video tidak dikenali.')
  }

  void pruneStaleTempFiles()
  const oembedPromise = fetchYouTubeOembedMeta(parsed.canonicalUrl)

  let title = ''
  let author = ''
  let knownDurationSec = 0
  let streamPipe = null

  // Tier 1A (Fast Hybrid Sidecar): yt-dlp stdout -> FFmpeg 60 ms Opus pipe when installed.
  streamPipe = await openYtDlpStreamingOpus(parsed.canonicalUrl)

  // Tier 1B (Pure-Node Live SABR): Web ReadableStream -> FFmpeg 60 ms Opus pipe (no temp disk file).
  if (!streamPipe) {
    const { openYouTubeAudioStreamViaSabr } = await getYoutubeAudioMod()
    const sabrRes = await openYouTubeAudioStreamViaSabr(parsed.videoId, {
      maxDurationSec: MAX_DURATION_SEC,
      maxBytes: MAX_AUDIO_BYTES,
      timeoutMs: 3 * 60 * 60 * 1000
    })

    if (sabrRes?.rejection === 'live_not_supported') {
      throw new ValidationRejectionError(
        'live_not_supported',
        'Siaran langsung (live stream) YouTube belum didukung untuk pemutaran panggilan.'
      )
    }
    if (sabrRes?.rejection === 'duration_exceeded') {
      throw new ValidationRejectionError(
        'duration_exceeded',
        `Durasi audio (${formatDurationClock(sabrRes.durationSec)}) melebihi batas maksimal ${formatDurationClock(MAX_DURATION_SEC)}.`,
        { durationSec: sabrRes.durationSec, maxDurationSec: MAX_DURATION_SEC }
      )
    }
    if (sabrRes?.rejection === 'size_exceeded') {
      throw new ValidationRejectionError(
        'size_exceeded',
        `Ukuran stream audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
        { sizeBytes: sabrRes.sizeBytes || MAX_AUDIO_BYTES, maxBytes: MAX_AUDIO_BYTES }
      )
    }

    if (sabrRes?.ok && sabrRes.stream) {
      title = sabrRes.title || ''
      author = sabrRes.author || ''
      knownDurationSec = Number(sabrRes.durationSec || 0)
      const sabrPiped = await createLiveOpusFrameStream(sabrRes.stream, {
        maxBytes: MAX_AUDIO_BYTES,
        warmupFrames: 20,
        warmupTimeoutMs: STREAM_WARMUP_TIMEOUT_MS,
        onAbort: sabrRes.abort
      })
      if (sabrPiped.ok) {
        streamPipe = sabrPiped
      } else {
        sabrRes.abort?.()
        if (sabrPiped.reason === 'size_exceeded') {
          throw new ValidationRejectionError(
            'size_exceeded',
            `Ukuran stream audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
            { maxBytes: MAX_AUDIO_BYTES }
          )
        }
      }
    }
  }

  // Tier 2: Optional Cobalt HTTP stream -> FFmpeg 60 ms Opus live pipe.
  if (!streamPipe) {
    const cobaltCandidate = await fetchCobaltAudioCandidate(parsed.canonicalUrl)
    if (cobaltCandidate?.url) {
      if (!title && cobaltCandidate.title) title = cobaltCandidate.title
      streamPipe = await openStreamingHttpOpus(cobaltCandidate.url, { 'User-Agent': LOADER_USER_AGENT })
    }
  }

  // Tier 3: InnerTube direct stream -> FFmpeg 60 ms Opus live pipe.
  if (!streamPipe) {
    const innerTube = await fetchInnerTubeAudioCandidate(parsed.videoId)
    if (!title && innerTube?.title) title = innerTube.title
    if (!author && innerTube?.author) author = innerTube.author
    if (!knownDurationSec && innerTube?.durationSec) knownDurationSec = Number(innerTube.durationSec)

    if (innerTube?.format?.url) {
      streamPipe = await openStreamingHttpOpus(innerTube.format.url, { 'User-Agent': innerTube.userAgent })
    }
  }

  // Tier 4: File-download fallback wrapped in live 60 ms Opus file streamer.
  if (!streamPipe) {
    const downloaded = await resolveAndDownloadYouTubeAudio(parsed.canonicalUrl, { skipTranscode: true })
    const filePiped = await createFileOpusFrameStream(downloaded.filePath, {
      warmupFrames: 10,
      warmupTimeoutMs: STREAM_WARMUP_TIMEOUT_MS
    }).catch(() => ({ ok: false }))
    if (!filePiped.ok) {
      safeUnlink(downloaded.filePath)
      throw new ValidationRejectionError(
        'unavailable',
        'Audio YouTube berhasil diunduh namun gagal didekode ke stream Opus untuk panggilan.'
      )
    }
    return {
      videoId: downloaded.videoId,
      url: downloaded.url,
      title: downloaded.title,
      author: downloaded.author,
      durationSec: downloaded.durationSec,
      sizeBytes: downloaded.sizeBytes,
      filePath: downloaded.filePath,
      mimetype: 'audio/ogg; codecs=opus',
      streaming: true,
      opusHandle: filePiped.streamHandle,
      cleanup: () => filePiped.streamHandle?.cleanup?.()
    }
  }

  const oembed = (!title || !author) ? await oembedPromise : null
  if (!title) title = oembed?.title || `YouTube (${parsed.videoId})`
  if (!author) author = oembed?.author || 'YouTube'

  return {
    videoId: parsed.videoId,
    url: parsed.canonicalUrl,
    title,
    author,
    durationSec: knownDurationSec,
    mimetype: 'audio/ogg; codecs=opus',
    streaming: true,
    opusHandle: streamPipe.streamHandle,
    cleanup: () => streamPipe.streamHandle?.cleanup?.()
  }
}

async function resolveFastQueueTrackMeta(parsedUrl) {
  const oembed = await fetchYouTubeOembedMeta(parsedUrl.canonicalUrl)
  return {
    videoId: parsedUrl.videoId,
    url: parsedUrl.canonicalUrl,
    title: oembed?.title || `YouTube (${parsedUrl.videoId})`,
    author: oembed?.author || 'YouTube',
    durationSec: 0,
    lazyStream: true
  }
}

async function joinGroupVoiceChat({ manager, groupJid, remoteTargets, resolvePhash }) {
  const { actionMode, session } = await manager.joinOrStartGroupVoiceChat({
    groupJid,
    remoteTargets,
    resolvePhash
  })
  return { actionMode, call: session }
}

function startTrackPlayback(session, track) {
  clearSessionIdleTimer(session)
  stopActiveTrackResources(session)

  session.activeTrackCleanup = track.cleanup || (() => track.opusHandle?.cleanup?.())
  session.currentTrack = track
  session.playbackStarted = true
  session.call.attachOpusStream(track.opusHandle)
  ensureSessionPlayback(session)
}

function ensureSessionPlayback(session) {
  if (!session || activeSession !== session || session.call.status === CallStatus.Ended) return
  session.call.feeder?.setPaused?.(Boolean(session.muted))
}

async function advanceSessionQueue(session) {
  if (!session || session.advancingQueue) return
  session.advancingQueue = true
  clearSessionIdleTimer(session)

  try {
    stopActiveTrackResources(session)
    const finishedPath = session.currentTrack?.filePath
    if (finishedPath) {
      session.fileMap.delete(finishedPath)
      safeUnlink(finishedPath)
    }
    session.currentTrack = null

    while (session.queue.length > 0 && activeSession === session && session.call.status !== CallStatus.Ended) {
      let nextTrack = session.queue.shift()
      if (nextTrack?.lazyStream && nextTrack.url) {
        try {
          nextTrack = await openStreamingYouTubeTrack(nextTrack.url)
        } catch (err) {
          logger.warn(`[PlayCall] Gagal membuka stream antrean: ${err?.message || err}`)
          continue
        }
        if (activeSession !== session || session.call.status === CallStatus.Ended) {
          nextTrack?.cleanup?.()
          safeUnlink(nextTrack?.filePath)
          return
        }
        if (nextTrack?.filePath) session.fileMap.set(nextTrack.filePath, nextTrack)
      }

      session.replacingTrack = true
      try {
        startTrackPlayback(session, nextTrack)
      } finally {
        session.replacingTrack = false
      }
      return
    }

    if (session.loadingInitialTrack) return

    if (activeSession === session && session.call.status !== CallStatus.Ended) {
      session.idleTimer = setTimeout(() => {
        session.idleTimer = null
        if (activeSession !== session || session.loadingInitialTrack || session.currentTrack || session.queue.length > 0) return
        session.explicitStop = true
        session.call.hangup('idle_timeout').catch(() => {})
      }, IDLE_GRACE_MS)
      session.idleTimer.unref?.()
    }
  } finally {
    session.advancingQueue = false
  }
}

async function attemptAutoRejoinSession(oldSession, resumeUrl, preservedQueue = []) {
  if (!oldSession?.sock || oldSession.explicitStop) return
  if ((oldSession.rejoinAttempts || 0) >= 1) {
    if (activeSession === oldSession) activeSession = null
    return
  }

  oldSession.rejoinAttempts = (oldSession.rejoinAttempts || 0) + 1
  const attemptNum = oldSession.rejoinAttempts
  const { sock, groupJid, groupName, resolvedMeta, remoteTargets } = oldSession

  logger.warn(
    `[PlayCall] Sesi Voice Chat terputus tidak terduga (${groupName}). Mencoba Auto-Rejoin #${attemptNum}/1...`
  )

  try {
    await oldSession.call?.hangup?.('rejoin_cleanup').catch(() => {})
    await new Promise((r) => setTimeout(r, 900))
    if (oldSession.explicitStop || activeSession !== oldSession) return

    const manager = await resetCallManager(sock)
    let newCall = null
    try {
      const res = await joinGroupVoiceChat({
        sock,
        manager,
        groupJid,
        remoteTargets,
        resolvedMeta,
        resolvePhash: () => (resolvedMeta ? resolveGroupVoiceChatPhash(sock, groupJid, resolvedMeta) : null)
      })
      newCall = res?.call || null
    } catch {
      newCall = null
    }

    if (!newCall || oldSession.explicitStop || activeSession !== oldSession) {
      if (activeSession === oldSession) activeSession = null
      return
    }

    const recovered = {
      ...oldSession,
      call: newCall,
      callId: newCall.id,
      rejoinInProgress: false,
      loadingInitialTrack: Boolean(resumeUrl),
      playbackStarted: false,
      replacingTrack: false,
      advancingQueue: false,
      idleTimer: null,
      activeTrackCleanup: null,
      currentTrack: null,
      queue: preservedQueue.filter(Boolean)
    }

    activeSession = recovered
    attachCallLifecycle(recovered)

    if (resumeUrl) {
      const resumedTrack = await openStreamingYouTubeTrack(resumeUrl)
      if (activeSession !== recovered || recovered.call.status === CallStatus.Ended) {
        resumedTrack?.cleanup?.()
        safeUnlink(resumedTrack?.filePath)
        return
      }
      recovered.loadingInitialTrack = false
      if (resumedTrack.filePath) recovered.fileMap.set(resumedTrack.filePath, resumedTrack)
      recovered.replacingTrack = true
      try {
        startTrackPlayback(recovered, resumedTrack)
      } finally {
        recovered.replacingTrack = false
      }
    }

    logger.success(`[PlayCall] Auto-Rejoin #${attemptNum} berhasil untuk ${groupName} (${newCall.id}).`)
  } catch (err) {
    logger.warn(`[PlayCall] Auto-Rejoin #${attemptNum} gagal: ${err?.message || err}`)
    if (activeSession === oldSession) {
      activeSession = null
    }
  }
}

function attachCallLifecycle(session) {
  const { call, sock } = session

  call.on('error', (err) => {
    logger.warn(`[PlayCall] Fault panggilan (${session.callId}): ${err?.message || err}`)
  })

  call.on('participantJoin', (participant) => {
    if (participant?.jid && sock) {
      warmGroupCallSessions(sock, [participant.jid], session)
    }
    ensureSessionPlayback(session)
  })

  call.on('rosterUpdate', (update) => {
    if (sock && Array.isArray(update?.participants)) {
      const connectedJoining = update.participants
        .filter((p) => p?.state === 'connected')
        .map((p) => p?.jid)
        .filter(Boolean)
      if (connectedJoining.length > 0) {
        warmGroupCallSessions(sock, connectedJoining, session)
      }
    }
    ensureSessionPlayback(session)
  })

  call.on(CallStatus.Active, () => {
    if (sock) {
      const connectedRosterJids = (call.connectedParticipants || [])
        .map((p) => p?.jid)
        .filter(Boolean)
      if (connectedRosterJids.length > 0) {
        warmGroupCallSessions(sock, connectedRosterJids, session)
      }
    }
    ensureSessionPlayback(session)
  })

  call.on('trackEnded', () => {
    if (activeSession !== session || !session.playbackStarted || session.replacingTrack) {
      return
    }
    void advanceSessionQueue(session)
  })

  call.on(CallStatus.Ended, () => {
    if (activeSession !== session) return
    const endReason = call.endReason || {}
    const peerReasonStr = String(endReason.reason || '').toLowerCase()
    const livedMs = Date.now() - Number(session.startedAt || 0)
    const shouldRecover =
      !session.explicitStop &&
      !session.rejoinInProgress &&
      endReason.by !== 'local' &&
      endReason.by !== 'connection' &&
      peerReasonStr !== 'group_call_ended' &&
      peerReasonStr !== 'ended_by_creator' &&
      peerReasonStr !== 'empty' &&
      livedMs >= 10_000 &&
      (session.rejoinAttempts || 0) < 1 &&
      Boolean(session.currentTrack?.url || session.lastRequestedUrl || session.standbyMode)

    const resumeUrl = session.currentTrack?.url || session.lastRequestedUrl || null
    const preservedQueue = [...(session.queue || [])]

    clearSessionIdleTimer(session)
    if (session.unpauseTimer) {
      clearTimeout(session.unpauseTimer)
      session.unpauseTimer = null
    }
    session.replacingTrack = true
    stopActiveTrackResources(session)
    cleanupSessionFiles(session)

    if (shouldRecover) {
      session.rejoinInProgress = true
      void attemptAutoRejoinSession(session, resumeUrl, preservedQueue)
    } else {
      activeSession = null
    }
  })
}

/**
 * Returns conflict metadata if the bot is already running or starting a group Voice Chat in another group.
 */
export function getPlayCallConflict(groupJid) {
  const session = reconcileActiveSession()
  if (session && session.groupJid !== groupJid) {
    return {
      active: true,
      sameGroup: false,
      starting: false,
      activeGroupJid: session.groupJid,
      activeGroupName: session.groupName || session.groupJid
    }
  }
  if (pendingCallStart && pendingCallStart.groupJid !== groupJid) {
    return {
      active: true,
      sameGroup: false,
      starting: true,
      activeGroupJid: pendingCallStart.groupJid,
      activeGroupName: pendingCallStart.groupName || pendingCallStart.groupJid
    }
  }
  return null
}

async function resetCallManager(sock) {
  if (callManager) {
    const oldManager = callManager
    callManager = null
    attachedSock = null
    await oldManager.destroy().catch(() => {})
  }
  return await ensureCallManager(sock)
}

/**
 * Joins an existing group Voice Chat or opens a new standby Voice Chat room immediately
 * (Discord music bot style) so subsequent `!pc <link|query>` commands stream with zero reconnect.
 */
export async function joinOrStandbyGroupCall(
  sock,
  { groupJid, groupMetadata = null, requestedBy = '', requestedByJid = '', requestedByAltJid = '' }
) {
  const initialConflict = getPlayCallConflict(groupJid)
  if (initialConflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: initialConflict.activeGroupJid,
      activeGroupName: initialConflict.activeGroupName
    }
  }

  if (pendingCallStart && pendingCallStart.groupJid === groupJid) {
    return {
      ok: false,
      reason: 'busy_same_group',
      groupName: pendingCallStart.groupName || groupJid
    }
  }

  const existingSession = reconcileActiveSession()
  if (existingSession && existingSession.groupJid === groupJid) {
    existingSession.standbyMode = true
    if (!existingSession.currentTrack && !existingSession.loadingInitialTrack) {
      clearSessionIdleTimer(existingSession)
      existingSession.idleTimer = setTimeout(() => {
        existingSession.idleTimer = null
        if (activeSession !== existingSession || existingSession.loadingInitialTrack || existingSession.currentTrack || existingSession.queue.length > 0) return
        existingSession.explicitStop = true
        existingSession.call.hangup('idle_timeout').catch(() => {})
      }, IDLE_GRACE_MS)
      existingSession.idleTimer.unref?.()
    }
    const connectedParticipants = Array.isArray(existingSession.call?.connectedParticipants)
      ? existingSession.call.connectedParticipants.length
      : 0
    return {
      ok: true,
      action: 'already_active',
      callId: existingSession.callId,
      currentTrack: existingSession.currentTrack,
      connectedParticipants
    }
  }

  const startToken = Symbol('playcall_standby')
  pendingCallStart = {
    token: startToken,
    groupJid,
    groupName: groupMetadata?.subject || groupJid,
    startedAt: Date.now(),
    aborted: false
  }

  try {
    const [manager, resolvedMeta] = await Promise.all([
      ensureCallManager(sock),
      withTimeout(sock.groupMetadata(groupJid), 4500, 'groupMetadata').catch(() => groupMetadata),
      pendingTeardownPromise ? pendingTeardownPromise.catch(() => {}) : Promise.resolve()
    ])

    if (pendingCallStart?.token !== startToken || pendingCallStart?.aborted) {
      return { ok: false, reason: 'aborted_by_user' }
    }

    if (!resolvedMeta) {
      throw new Error('Gagal mengambil metadata grup terbaru untuk masuk ke Berbincang Grup.')
    }
    if (pendingCallStart?.token === startToken && resolvedMeta?.subject) {
      pendingCallStart.groupName = resolvedMeta.subject
    }

    const participantTotal = Number(resolvedMeta.participants?.length || resolvedMeta.size || 0)
    const requesterAliases = new Set(
      store.getAllAliases(requestedByJid, requestedByAltJid)
    )
    if (requestedByJid) requesterAliases.add(requestedByJid)
    if (requestedByAltJid) requesterAliases.add(requestedByAltJid)
    if (requestedByJid && requestedByJid.endsWith('@s.whatsapp.net')) {
      const mappedLid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(requestedByJid).catch(() => null)
      if (mappedLid) requesterAliases.add(mappedLid)
      const storedLid = store.getLid?.(requestedByJid)
      if (storedLid) requesterAliases.add(storedLid)
    }

    const remoteTargets = collectRemoteGroupTargets(sock, resolvedMeta, [...requesterAliases])
    const observedVoiceChat = getObservedGroupVoiceChat(groupJid) || getObservedGroupVoiceHint(groupJid)

    if (!observedVoiceChat) {
      if (remoteTargets.length === 0) {
        return { ok: false, reason: 'no_remote_members' }
      }
      if (resolvedMeta.isCommunityAnnounce) {
        return { ok: false, reason: 'community_announce_not_supported' }
      }
    }

    let joinResult
    try {
      joinResult = await joinGroupVoiceChat({
        sock,
        manager,
        groupJid,
        remoteTargets,
        resolvedMeta,
        resolvePhash: () => resolveGroupVoiceChatPhash(sock, groupJid, resolvedMeta)
      })
    } catch (err) {
      const msg = err?.message || String(err)
      const code = String(err?.code || msg.match(/(?:error|code)\s+(\d+)/i)?.[1] || '')
      if (code) {
        return {
          ok: false,
          reason: 'offer_rejected',
          code,
          targetCount: Math.min(31, remoteTargets.length),
          participantTotal,
          announce: Boolean(resolvedMeta.announce),
          message: msg
        }
      }
      throw err
    }

    if (pendingCallStart?.token !== startToken || pendingCallStart?.aborted) {
      await joinResult?.call?.hangup?.('user_stop').catch(() => {})
      return { ok: false, reason: 'aborted_by_user' }
    }

    const call = joinResult.call
    const actionMode = joinResult.actionMode || 'started'

    const session = {
      sock,
      groupJid,
      groupName: resolvedMeta?.subject || groupJid,
      resolvedMeta,
      remoteTargets,
      call,
      callId: call.id,
      startedAt: Date.now(),
      startedBy: requestedBy || '',
      lastRequestedUrl: '',
      standbyMode: true,
      muted: false,
      explicitStop: false,
      rejoinAttempts: 0,
      rejoinInProgress: false,
      playbackStarted: false,
      loadingInitialTrack: false,
      pendingReplaceTrack: null,
      replacingTrack: false,
      advancingQueue: false,
      idleTimer: null,
      warmedJids: new Set(),
      warmingInProgress: false,
      lastRekeyWarmAt: 0,
      activeTrackCleanup: null,
      currentTrack: null,
      queue: [],
      fileMap: new Map()
    }
    activeSession = session
    attachCallLifecycle(session)

    if (pendingCallStart?.token === startToken) {
      pendingCallStart = null
    }

    if (activeSession !== session || session.call.status === CallStatus.Ended) {
      return { ok: false, reason: 'call_ended' }
    }

    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      if (activeSession !== session || session.loadingInitialTrack || session.currentTrack || session.queue.length > 0) return
      session.explicitStop = true
      session.call.hangup('idle_timeout').catch(() => {})
    }, IDLE_GRACE_MS)
    session.idleTimer.unref?.()

    const participantsCount = Math.max(0, (resolvedMeta?.participants?.length || 1) - 1)
    const connectedParticipants = Array.isArray(call?.connectedParticipants) ? call.connectedParticipants.length : 0
    return {
      ok: true,
      action: actionMode,
      callId: call.id,
      participantCount: participantsCount,
      connectedParticipants
    }
  } finally {
    if (pendingCallStart?.token === startToken) {
      pendingCallStart = null
    }
  }
}

/**
 * Starts or joins a group VoIP call or enqueues/replaces a YouTube audio track in the active group call.
 */
export async function playYouTubeInGroupCall(
  sock,
  { groupJid, groupMetadata = null, url = '', query = '', requestedBy = '', requestedByJid = '', requestedByAltJid = '', replaceCurrent = false }
) {
  const initialConflict = getPlayCallConflict(groupJid)
  if (initialConflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: initialConflict.activeGroupJid,
      activeGroupName: initialConflict.activeGroupName
    }
  }

  if (pendingCallStart && pendingCallStart.groupJid === groupJid) {
    return {
      ok: false,
      reason: 'busy_same_group',
      groupName: pendingCallStart.groupName || groupJid
    }
  }

  let parsedUrl = extractYouTubeVideoId(url)
  if (!parsedUrl) {
    const searchText = String(query || url || '').trim()
    if (!searchText || /^https?:\/\//i.test(searchText)) {
      return {
        ok: false,
        reason: 'unavailable',
        message: 'Tautan YouTube tidak valid atau ID video tidak dikenali.'
      }
    }
    const candidates = await searchYouTube(searchText, { limit: 6 }).catch(() => [])
    const picked =
      candidates.find((item) => !item.isLive && (item.durationSec === 0 || item.durationSec <= MAX_DURATION_SEC)) ||
      candidates.find((item) => !item.isLive) ||
      null
    if (!picked) {
      return {
        ok: false,
        reason: 'search_not_found',
        query: searchText,
        message: `Tidak ditemukan hasil video YouTube non-live untuk kata kunci "${searchText}".`
      }
    }
    parsedUrl = extractYouTubeVideoId(picked.url)
  }

  if (!parsedUrl) {
    return {
      ok: false,
      reason: 'unavailable',
      message: 'Tautan YouTube tidak valid atau ID video tidak dikenali.'
    }
  }

  const existingSession = reconcileActiveSession()
  if (existingSession && existingSession.groupJid === groupJid) {
    const canLazyQueue = !replaceCurrent && (existingSession.currentTrack || existingSession.loadingInitialTrack)
    let track
    try {
      track = canLazyQueue
        ? await resolveFastQueueTrackMeta(parsedUrl)
        : await openStreamingYouTubeTrack(parsedUrl.canonicalUrl)
    } catch (err) {
      if (err instanceof ValidationRejectionError) {
        return {
          ok: false,
          reason: err.reason,
          message: err.message,
          ...err.details
        }
      }
      throw err
    }

    const session = reconcileActiveSession()
    if (!session || session.groupJid !== groupJid) {
      logger.warn(
        `[PlayCall] Sesi berakhir sebelum audio dimulai (${JSON.stringify(existingSession?.call?.endReason || {})})`
      )
      track?.cleanup?.()
      safeUnlink(track?.filePath)
      return { ok: false, reason: 'call_ended' }
    }

    if (track.filePath) session.fileMap.set(track.filePath, track)
    clearSessionIdleTimer(session)

    if (replaceCurrent) {
      for (const oldItem of session.queue) {
        oldItem?.cleanup?.()
        if (oldItem.filePath && oldItem.filePath !== session.currentTrack?.filePath) {
          session.fileMap.delete(oldItem.filePath)
          safeUnlink(oldItem.filePath)
        }
      }
      session.queue = []
      const prevPath = session.currentTrack?.filePath

      if (session.loadingInitialTrack) {
        session.pendingReplaceTrack?.cleanup?.()
        if (session.pendingReplaceTrack?.filePath && session.pendingReplaceTrack.filePath !== track.filePath) {
          session.fileMap.delete(session.pendingReplaceTrack.filePath)
          safeUnlink(session.pendingReplaceTrack.filePath)
        }
        session.pendingReplaceTrack = track
      } else {
        session.replacingTrack = true
        try {
          session.lastRequestedUrl = track.url
          startTrackPlayback(session, track)
        } finally {
          session.replacingTrack = false
        }
      }

      if (prevPath && prevPath !== track.filePath) {
        session.fileMap.delete(prevPath)
        safeUnlink(prevPath)
      }

      return {
        ok: true,
        action: 'replaced',
        callId: session.callId,
        track
      }
    }

    if (!session.currentTrack && !session.loadingInitialTrack) {
      session.lastRequestedUrl = track.url
      session.replacingTrack = true
      try {
        startTrackPlayback(session, track)
      } finally {
        session.replacingTrack = false
      }
      return {
        ok: true,
        action: 'playing_in_standby',
        callId: session.callId,
        track
      }
    }

    session.queue.push(track)
    return {
      ok: true,
      action: 'queued',
      callId: session.callId,
      position: session.queue.length + (session.loadingInitialTrack ? 1 : 0),
      track
    }
  }

  const startToken = Symbol('playcall_start')
  pendingCallStart = {
    token: startToken,
    groupJid,
    groupName: groupMetadata?.subject || groupJid,
    startedAt: Date.now(),
    aborted: false
  }

  // Warm audio stream and fetch group metadata concurrently BEFORE entering the Voice Chat
  // so track info appears immediately and audio starts with zero silent connection wait.
  const trackPromise = openStreamingYouTubeTrack(parsedUrl.canonicalUrl).then(
    (track) => ({ ok: true, track }),
    (err) => ({ ok: false, err })
  )

  try {
    let [manager, resolvedMeta, trackOutcome] = await Promise.all([
      ensureCallManager(sock),
      withTimeout(sock.groupMetadata(groupJid), 4500, 'groupMetadata').catch(() => groupMetadata),
      trackPromise,
      pendingTeardownPromise ? pendingTeardownPromise.catch(() => {}) : Promise.resolve()
    ])

    if (pendingCallStart?.token !== startToken || pendingCallStart?.aborted) {
      if (trackOutcome?.ok) {
        trackOutcome.track?.cleanup?.()
        safeUnlink(trackOutcome.track?.filePath)
      }
      return { ok: false, reason: 'aborted_by_user' }
    }

    if (!trackOutcome?.ok) {
      const err = trackOutcome?.err
      if (err instanceof ValidationRejectionError) {
        return {
          ok: false,
          reason: err.reason,
          message: err.message,
          ...err.details
        }
      }
      throw err || new Error('Gagal menyiapkan stream audio YouTube.')
    }

    const initialTrack = trackOutcome.track
    const cleanupInitialTrack = () => {
      initialTrack?.cleanup?.()
      safeUnlink(initialTrack?.filePath)
    }

    if (!resolvedMeta) {
      cleanupInitialTrack()
      throw new Error('Gagal mengambil metadata grup terbaru untuk memulai Berbincang Grup.')
    }
    if (pendingCallStart?.token === startToken && resolvedMeta?.subject) {
      pendingCallStart.groupName = resolvedMeta.subject
    }

    const postMetaConflict = getPlayCallConflict(groupJid)
    if (postMetaConflict && pendingCallStart?.token !== startToken) {
      cleanupInitialTrack()
      return {
        ok: false,
        reason: 'busy_other_group',
        activeGroupJid: postMetaConflict.activeGroupJid,
        activeGroupName: postMetaConflict.activeGroupName
      }
    }

    const participantTotal = Number(resolvedMeta.participants?.length || resolvedMeta.size || 0)
    const requesterAliases = new Set(
      store.getAllAliases(requestedByJid, requestedByAltJid)
    )
    if (requestedByJid) requesterAliases.add(requestedByJid)
    if (requestedByAltJid) requesterAliases.add(requestedByAltJid)
    if (requestedByJid && requestedByJid.endsWith('@s.whatsapp.net')) {
      const mappedLid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(requestedByJid).catch(() => null)
      if (mappedLid) requesterAliases.add(mappedLid)
      const storedLid = store.getLid?.(requestedByJid)
      if (storedLid) requesterAliases.add(storedLid)
    }

    const remoteTargets = collectRemoteGroupTargets(sock, resolvedMeta, [...requesterAliases])
    const observedVoiceChat = getObservedGroupVoiceChat(groupJid) || getObservedGroupVoiceHint(groupJid)

    if (!observedVoiceChat) {
      if (remoteTargets.length === 0) {
        cleanupInitialTrack()
        return {
          ok: false,
          reason: 'no_remote_members'
        }
      }

      if (resolvedMeta.isCommunityAnnounce) {
        cleanupInitialTrack()
        return {
          ok: false,
          reason: 'community_announce_not_supported'
        }
      }
    }

    let joinResult
    try {
      joinResult = await joinGroupVoiceChat({
        sock,
        manager,
        groupJid,
        remoteTargets,
        resolvedMeta,
        resolvePhash: () => resolveGroupVoiceChatPhash(sock, groupJid, resolvedMeta)
      })
    } catch (err) {
      cleanupInitialTrack()
      const msg = err?.message || String(err)
      const code = String(err?.code || msg.match(/(?:error|code)\s+(\d+)/i)?.[1] || '')
      if (code) {
        return {
          ok: false,
          reason: 'offer_rejected',
          code,
          targetCount: Math.min(31, remoteTargets.length),
          participantTotal,
          announce: Boolean(resolvedMeta.announce),
          message: msg
        }
      }
      throw err
    }

    if (pendingCallStart?.token !== startToken || pendingCallStart?.aborted) {
      cleanupInitialTrack()
      await joinResult?.call?.hangup?.('user_stop').catch(() => {})
      return { ok: false, reason: 'aborted_by_user' }
    }

    const call = joinResult.call
    const actionMode = joinResult.actionMode || 'started'

    const session = {
      sock,
      groupJid,
      groupName: resolvedMeta?.subject || groupJid,
      resolvedMeta,
      remoteTargets,
      call,
      callId: call.id,
      startedAt: Date.now(),
      startedBy: requestedBy || '',
      lastRequestedUrl: initialTrack.url || parsedUrl.canonicalUrl,
      muted: false,
      explicitStop: false,
      rejoinAttempts: 0,
      rejoinInProgress: false,
      playbackStarted: false,
      loadingInitialTrack: false,
      pendingReplaceTrack: null,
      replacingTrack: false,
      advancingQueue: false,
      idleTimer: null,
      warmedJids: new Set(),
      warmingInProgress: false,
      lastRekeyWarmAt: 0,
      activeTrackCleanup: null,
      currentTrack: null,
      queue: [],
      fileMap: new Map()
    }
    activeSession = session
    attachCallLifecycle(session)

    if (pendingCallStart?.token === startToken) {
      pendingCallStart = null
    }

    if (activeSession !== session || session.call.status === CallStatus.Ended) {
      logger.warn(`[PlayCall] Sesi berakhir sebelum audio dimulai (${JSON.stringify(session.call?.endReason || {})})`)
      cleanupInitialTrack()
      return { ok: false, reason: 'call_ended' }
    }

    if (initialTrack.filePath) session.fileMap.set(initialTrack.filePath, initialTrack)
    session.replacingTrack = true
    try {
      startTrackPlayback(session, initialTrack)
    } finally {
      session.replacingTrack = false
    }

    const participantsCount = Math.max(0, (resolvedMeta?.participants?.length || 1) - 1)
    return {
      ok: true,
      action: actionMode,
      callId: call.id,
      participantCount: participantsCount,
      track: initialTrack
    }
  } finally {
    if (pendingCallStart?.token === startToken) {
      pendingCallStart = null
    }
  }
}

/**
 * Skips the currently playing audio track in the group's active VoIP call.
 */
export function skipGroupCallTrack(groupJid) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session || session.groupJid !== groupJid) {
    return { ok: false, reason: 'no_active_call' }
  }
  if (!session.currentTrack) {
    return { ok: false, reason: 'nothing_playing' }
  }
  const skippedTitle = session.currentTrack.title || null
  const nextTrack = session.queue[0] || null

  session.replacingTrack = true
  try {
    stopActiveTrackResources(session)
    void advanceSessionQueue(session)
  } finally {
    session.replacingTrack = false
  }

  return {
    ok: true,
    skippedTitle,
    nextTrack,
    remainingQueue: session.queue.length
  }
}

/**
 * Ends the active VoIP call for the given group and cleans up temporary audio files.
 */
export async function stopGroupCall(groupJid, sock = null) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (session && session.groupJid === groupJid) {
    const elapsedSec = Math.floor((Date.now() - session.startedAt) / 1000)
    const lastTitle = session.currentTrack?.title || null
    teardownActiveSession('user_stop')
    if (pendingTeardownPromise) {
      await pendingTeardownPromise.catch(() => {})
    }
    return {
      ok: true,
      callId: session.callId,
      elapsedSec,
      lastTitle
    }
  }

  if (pendingCallStart && pendingCallStart.groupJid === groupJid) {
    const elapsedSec = Math.floor((Date.now() - pendingCallStart.startedAt) / 1000)
    pendingCallStart.aborted = true
    pendingCallStart = null
    const targetSock = sock || attachedSock
    const observed = getObservedGroupVoiceChat(groupJid) || getObservedGroupVoiceHint(groupJid)
    if (observed?.callId && observed?.creator && targetSock) {
      await forceTerminateGroupCall(targetSock, {
        callId: observed.callId,
        callCreator: observed.creator,
        reason: 'user_stop'
      })
      removeObservedCallById(observed.callId)
    }
    return {
      ok: true,
      abortedStart: true,
      callId: observed?.callId || 'connecting',
      elapsedSec,
      lastTitle: 'Sedang menghubungkan'
    }
  }

  const targetSock = sock || attachedSock
  const observed = getObservedGroupVoiceChat(groupJid) || getObservedGroupVoiceHint(groupJid)
  if (observed?.callId && observed?.creator && targetSock) {
    const sent = await forceTerminateGroupCall(targetSock, {
      callId: observed.callId,
      callCreator: observed.creator,
      reason: 'user_stop'
    })
    removeObservedCallById(observed.callId)
    if (sent) {
      return {
        ok: true,
        forcedLeave: true,
        callId: observed.callId,
        elapsedSec: 0,
        lastTitle: null
      }
    }
  }

  return { ok: false, reason: 'no_active_call' }
}

/**
 * Mutes or unmutes the bot's audio feed in the active group call.
 */
export async function setGroupCallMute(groupJid, muted) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session || session.groupJid !== groupJid) {
    return { ok: false, reason: 'no_active_call' }
  }
  session.muted = Boolean(muted)
  await session.call.setMuted(session.muted)
  return {
    ok: true,
    muted: session.muted,
    callId: session.callId
  }
}

/**
 * Returns the live status snapshot of the active call for the given group, if any.
 */
export function getGroupCallStatus(groupJid) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      active: true,
      sameGroup: false,
      starting: conflict.starting,
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session) {
    return { active: false, sameGroup: false }
  }
  const status = session.call?.status ?? CallStatus.Offering
  const stateLabel = session.loadingInitialTrack
    ? 'Menyiapkan Audio'
    : (session.playbackStarted && session.currentTrack && status !== CallStatus.Ended)
      ? 'Berbincang Aktif (Memutar)'
      : (!session.currentTrack && status === CallStatus.Active)
        ? 'Standby (Siap Memutar)'
        : (!session.currentTrack && session.standbyMode && status === CallStatus.Waiting)
          ? 'Standby (Menunggu Anggota)'
          : (CALL_STATE_LABELS[status] || `Status ${status}`)
  const connectedParticipants = Array.isArray(session.call?.connectedParticipants)
    ? session.call.connectedParticipants.length
    : Array.isArray(session.call?.participants)
      ? session.call.participants.length
      : 0
  return {
    active: true,
    sameGroup: true,
    callId: session.callId,
    groupName: session.groupName,
    stateLabel,
    connectedParticipants,
    muted: session.muted,
    elapsedSec: Math.floor((Date.now() - session.startedAt) / 1000),
    currentTrack: session.currentTrack,
    queue: [...session.queue]
  }
}

export default {
  MAX_DURATION_SEC,
  MAX_AUDIO_BYTES,
  extractYouTubeVideoId,
  formatDurationClock,
  searchYouTube,
  bindVoiceChatObserver,
  getPlayCallConflict,
  openStreamingYouTubeTrack,
  resolveAndDownloadYouTubeAudio,
  joinOrStandbyGroupCall,
  playYouTubeInGroupCall,
  skipGroupCallTrack,
  stopGroupCall,
  setGroupCallMute,
  getGroupCallStatus
}

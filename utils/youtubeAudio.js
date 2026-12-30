/**
 * @file utils/youtubeAudio.js
 * Pure-Node YouTube SABR audio stream extractor with BotGuard WebPO minting.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile, fork } from 'node:child_process'
import { promisify } from 'node:util'
import { Readable } from 'node:stream'
import ffmpegStatic from 'ffmpeg-static'
import { Innertube, UniversalCache, Constants, Platform, YTNodes } from 'youtubei.js'
import { SabrStream } from 'googlevideo/sabr-stream'
import { buildSabrFormat, EnabledTrackTypes } from 'googlevideo/utils'

const execFileAsync = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'

Platform.shim.eval = async (data) => new Function(data.output)()

const WEBPO_WORKER_TIMEOUT_MS = 20_000
const WEBPO_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const MAX_WEBPO_CACHE_ENTRIES = 100

let innertubeInstance = null
let innertubeVisitorData = null
let innertubePromise = null
let cachedVisitorData = null
const webpoCache = new Map()
const webpoInFlight = new Map()

function invalidateInnertube() {
  innertubeInstance = null
  innertubeVisitorData = null
  innertubePromise = null
}

function invalidateWebPoMinter() {
  cachedVisitorData = null
  webpoCache.clear()
  webpoInFlight.clear()
}

function getCachedWebPoEntry(identifier = null) {
  const cacheKey = String(identifier || '__default__')
  const entry = webpoCache.get(cacheKey)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    webpoCache.delete(cacheKey)
    return null
  }
  return entry
}

function setCachedWebPoEntry(identifier, entry) {
  const cacheKey = String(identifier || '__default__')
  if (webpoCache.has(cacheKey)) {
    webpoCache.delete(cacheKey)
  } else if (webpoCache.size >= MAX_WEBPO_CACHE_ENTRIES) {
    const oldestKey = webpoCache.keys().next().value
    webpoCache.delete(oldestKey)
  }
  webpoCache.set(cacheKey, entry)
}

async function getInnertube(visitorData = null) {
  const normalizedVd = visitorData || null
  if (innertubeInstance && (!normalizedVd || innertubeVisitorData === normalizedVd)) {
    return innertubeInstance
  }
  if (innertubePromise && (!normalizedVd || innertubeVisitorData === normalizedVd)) {
    return await innertubePromise
  }

  innertubeInstance = null
  innertubeVisitorData = normalizedVd
  innertubePromise = Innertube.create({
    cache: new UniversalCache(false),
    lang: 'en',
    location: 'US',
    ...(normalizedVd ? { visitor_data: normalizedVd } : {}),
    cookie: process.env.YT_COOKIE || undefined
  })
    .then((yt) => {
      innertubeInstance = yt
      return yt
    })
    .finally(() => {
      innertubePromise = null
    })

  return await innertubePromise
}

/**
 * Spawns a short-lived BotGuard WebPO minter worker so JSDOM memory never lingers in the main process.
 */
export async function mintWebPoInWorker({ visitorData = null, identifier = null } = {}) {
  return await new Promise((resolve, reject) => {
    const workerUrl = new URL('./workers/webpoMinter.js', import.meta.url)
    const child = fork(workerUrl, [], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        ...process.env,
        ...(visitorData ? { WEBPO_VISITOR_DATA: String(visitorData) } : {}),
        ...(identifier ? { WEBPO_IDENTIFIER: String(identifier) } : {})
      }
    })

    let settled = false
    let lastMsg = null

    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish(new Error(`WebPO minter worker timed out after ${WEBPO_WORKER_TIMEOUT_MS}ms`))
    }, WEBPO_WORKER_TIMEOUT_MS)
    timer.unref?.()

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return
      lastMsg = msg
      if (msg.ok) {
        finish(null, msg)
      } else {
        finish(new Error(msg.error || 'WebPO minter worker failed'))
      }
    })

    child.once('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)))
    })

    child.once('exit', (code, signal) => {
      if (settled) return
      if (lastMsg?.ok) {
        finish(null, lastMsg)
      } else {
        finish(new Error(lastMsg?.error || `WebPO minter worker exited (${code ?? signal ?? 'unknown'})`))
      }
    })

    if (child.connected) {
      child.send({ visitorData, identifier })
    }
  })
}

async function getWebPoToken({ visitorData = null, identifier = null, forceRefresh = false } = {}) {
  const cacheKey = String(identifier || '__default__')
  if (!forceRefresh) {
    const cached = getCachedWebPoEntry(cacheKey)
    if (cached) return cached
  }
  if (webpoInFlight.has(cacheKey)) {
    return await webpoInFlight.get(cacheKey)
  }

  const pending = mintWebPoInWorker({
    visitorData: visitorData || cachedVisitorData,
    identifier
  })
    .then((res) => {
      const poToken = String(res.poToken || '')
      const poTokenBase64 = res.poTokenBase64 || Buffer.from(
        poToken.replace(/-/g, '+').replace(/_/g, '/'),
        'base64'
      ).toString('base64')
      const poBytes = new Uint8Array(Buffer.from(poTokenBase64, 'base64'))
      const mintedAt = Number(res.mintedAt || Date.now())
      const resolvedVisitorData = res.visitorData || visitorData || cachedVisitorData || null
      if (resolvedVisitorData) {
        cachedVisitorData = resolvedVisitorData
      }
      const entry = {
        poToken,
        poTokenBase64,
        poBytes,
        visitorData: resolvedVisitorData,
        mintedAt,
        expiresAt: mintedAt + WEBPO_CACHE_TTL_MS
      }
      setCachedWebPoEntry(cacheKey, entry)
      return entry
    })
    .finally(() => {
      webpoInFlight.delete(cacheKey)
    })

  webpoInFlight.set(cacheKey, pending)
  return await pending
}

async function makePlayerRequest(innertube, videoId, reloadPlaybackContext, poTokenStr) {
  const watchEndpoint = new YTNodes.NavigationEndpoint({ watchEndpoint: { videoId } })
  const playbackContext = {
    contentPlaybackContext: {
      vis: 0,
      splay: false,
      signatureTimestamp: innertube.session.player?.signature_timestamp
    }
  }
  if (reloadPlaybackContext) {
    playbackContext.reloadPlaybackContext = reloadPlaybackContext
  }

  const reqPayload = {
    playbackContext,
    contentCheckOk: true,
    racyCheckOk: true,
    client: 'WEB',
    parse: true
  }
  if (poTokenStr) {
    reqPayload.serviceIntegrityDimensions = { poToken: poTokenStr }
  }

  return await watchEndpoint.call(innertube.actions, reqPayload)
}

async function closeWriteStream(stream) {
  if (!stream) return
  if (stream.closed || stream.destroyed) return
  await new Promise((resolve) => {
    stream.once('close', resolve)
    stream.once('error', resolve)
    stream.destroy()
  })
}

async function initSabrSession(videoId, { maxDurationSec = 0 } = {}) {
  const tokenBundle = await getWebPoToken({ visitorData: cachedVisitorData, identifier: videoId })
  const visitorData = tokenBundle.visitorData
  const innertube = await getInnertube(visitorData)
  const playerResponse = await makePlayerRequest(innertube, videoId, undefined, tokenBundle.poToken)
  const playStatus = playerResponse?.playability_status?.status
  if (playStatus !== 'OK') {
    return {
      ok: false,
      status: playStatus || 'UNKNOWN',
      reason: playerResponse?.playability_status?.reason || null
    }
  }

  const details = playerResponse.video_details || {}
  const durationSec = Number(details.duration || 0)
  if (details.is_live && durationSec === 0) {
    return { ok: false, rejection: 'live_not_supported' }
  }
  if (maxDurationSec > 0 && durationSec > maxDurationSec) {
    return { ok: false, rejection: 'duration_exceeded', durationSec }
  }

  const rawAbrUrl = playerResponse.streaming_data?.server_abr_streaming_url
  const serverAbrStreamingUrl = rawAbrUrl
    ? await innertube.session.player?.decipher(rawAbrUrl)
    : null
  const videoPlaybackUstreamerConfig =
    playerResponse.player_config?.media_common_config?.media_ustreamer_request_config?.video_playback_ustreamer_config
  const sabrFormats = (playerResponse.streaming_data?.adaptive_formats || []).map(buildSabrFormat)

  if (!serverAbrStreamingUrl || !videoPlaybackUstreamerConfig || !sabrFormats.length) {
    return { ok: false, reason: 'missing_sabr_data' }
  }

  const clientNameId = Constants.CLIENT_NAME_IDS[innertube.session.context.client.clientName]
  const clientName = parseInt(String(clientNameId || '1'), 10)
  const clientVersion = innertube.session.context.client.clientVersion

  const sabrStream = new SabrStream({
    videoId,
    formats: sabrFormats,
    serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig,
    poToken: tokenBundle.poTokenBase64,
    clientInfo: {
      clientName,
      clientVersion
    },
    callbacks: {
      onMintPoToken: async () => {
        const fresh = await getWebPoToken({ visitorData, identifier: videoId, forceRefresh: true })
        return fresh.poBytes
      },
      onReloadPlayerResponse: async (reloadPlaybackContext) => {
        const fresh = await getWebPoToken({ visitorData, identifier: videoId })
        const reloaded = await makePlayerRequest(innertube, videoId, reloadPlaybackContext, fresh.poToken)
        const nextAbrRaw = reloaded.streaming_data?.server_abr_streaming_url
        const nextAbrUrl = nextAbrRaw ? await innertube.session.player?.decipher(nextAbrRaw) : null
        const nextConfig =
          reloaded.player_config?.media_common_config?.media_ustreamer_request_config?.video_playback_ustreamer_config
        if (!nextAbrUrl || !nextConfig) {
          throw new Error('Missing SABR fields in reloaded player response')
        }
        return {
          videoPlaybackUstreamerConfig: nextConfig,
          serverAbrStreamingUrl: nextAbrUrl
        }
      }
    }
  })

  return {
    ok: true,
    sabrStream,
    sabrFormats,
    details,
    durationSec,
    title: String(details.title || '').trim(),
    author: String(details.author || '').trim()
  }
}

async function prepareSabrStreamStart(videoId, { maxDurationSec = 0, maxBytes = 0 } = {}) {
  const session = await initSabrSession(videoId, { maxDurationSec })
  if (!session.ok) return session

  const { sabrStream, details, durationSec, title, author } = session
  const started = await Promise.resolve(
    sabrStream.start({
      audioPreferences: {
        container: 'webm',
        preferredAudioCodec: 'opus',
        dynamicRangeCompression: false,
        voiceBoost: false
      },
      enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
      isPostLiveDvr: Boolean(details.is_post_live_dvr)
    })
  )

  const { audioStream, selectedFormats } = started || {}
  const selectedMime = String(selectedFormats?.audioFormat?.mimeType || 'audio/webm').split(';')[0].trim()
  const declaredSize = Number(selectedFormats?.audioFormat?.contentLength || 0)
  if (maxBytes > 0 && declaredSize > maxBytes) {
    try {
      sabrStream.abort()
    } catch {}
    return { ok: false, rejection: 'size_exceeded', sizeBytes: declaredSize }
  }
  if (!audioStream) {
    try {
      sabrStream.abort()
    } catch {}
    return { ok: false, reason: 'missing_audio_stream' }
  }

  return {
    ok: true,
    sabrStream,
    audioStream,
    selectedMime,
    title,
    author,
    durationSec,
    declaredSize
  }
}

async function pipeWebStreamToFile(webStream, outPath, { maxBytes = 0, onAbort = null } = {}) {
  const ws = fs.createWriteStream(outPath)
  let sizeBytes = 0
  let sizeExceeded = false

  const sink = new WritableStream({
    write(chunk) {
      sizeBytes += chunk.length
      if (maxBytes > 0 && sizeBytes > maxBytes) {
        sizeExceeded = true
        onAbort?.()
        return Promise.reject(new Error('SIZE_EXCEEDED'))
      }
      return new Promise((resolve, reject) => {
        ws.write(chunk, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    },
    close() {
      return new Promise((resolve, reject) => {
        ws.end((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    },
    abort() {
      try {
        ws.destroy()
      } catch {}
    }
  })

  try {
    await webStream.pipeTo(sink)
    return { ok: true, sizeBytes }
  } catch (err) {
    await closeWriteStream(ws)
    await fsp.unlink(outPath).catch(() => {})
    if (sizeExceeded || err?.message === 'SIZE_EXCEEDED') {
      return { ok: false, rejection: 'size_exceeded', sizeBytes }
    }
    throw err
  }
}

/**
 * Opens a live readable Node stream for YouTube audio via SABR without waiting for full file download.
 */
export async function openYouTubeAudioStreamViaSabr(
  videoId,
  { maxDurationSec = 0, maxBytes = 0, timeoutMs = 180000 } = {}
) {
  let sabrStream = null
  let abortTimer = null

  try {
    const prep = await prepareSabrStreamStart(videoId, { maxDurationSec, maxBytes })
    if (!prep.ok) return prep

    sabrStream = prep.sabrStream
    const nodeStream = Readable.fromWeb(prep.audioStream)

    const abort = () => {
      if (abortTimer) {
        clearTimeout(abortTimer)
        abortTimer = null
      }
      try {
        sabrStream?.abort()
      } catch {}
      try {
        nodeStream.destroy()
      } catch {}
    }

    if (timeoutMs > 0) {
      abortTimer = setTimeout(() => {
        abortTimer = null
        try {
          sabrStream?.abort()
        } catch {}
        nodeStream.destroy(new Error('sabr_timeout'))
      }, timeoutMs)
      abortTimer.unref?.()
    }

    const clearTimer = () => {
      if (abortTimer) {
        clearTimeout(abortTimer)
        abortTimer = null
      }
    }
    nodeStream.once('end', clearTimer)
    nodeStream.once('close', clearTimer)
    nodeStream.once('error', clearTimer)

    return {
      ok: true,
      stream: nodeStream,
      mimetype: prep.selectedMime,
      title: prep.title,
      author: prep.author,
      durationSec: prep.durationSec,
      sizeBytes: prep.declaredSize,
      abort
    }
  } catch (err) {
    if (abortTimer) clearTimeout(abortTimer)
    try {
      sabrStream?.abort()
    } catch {}
    if (/token|botguard|integrity|ytcfg|ytAtN/i.test(String(err?.message || ''))) {
      invalidateWebPoMinter()
    }
    if (/session|decipher|player/i.test(String(err?.message || ''))) {
      invalidateInnertube()
    }
    return { ok: false, reason: err?.message || 'sabr_error' }
  }
}

/**
 * Downloads YouTube audio stream via SABR (UMP) with BotGuard WebPO token minting.
 */
export async function downloadYouTubeAudioViaSabr(
  videoId,
  { tempDir, maxDurationSec = 0, maxBytes = 0, timeoutMs = 90000 } = {}
) {
  let sabrStream = null
  let filePath = ''
  let writeStream = null
  let abortTimer = null

  try {
    const prep = await prepareSabrStreamStart(videoId, { maxDurationSec, maxBytes })
    if (!prep.ok) return prep

    sabrStream = prep.sabrStream
    const { audioStream, selectedMime, title, author, durationSec } = prep

    await fsp.mkdir(tempDir, { recursive: true })
    const ext = selectedMime.includes('mp4') ? 'm4a' : 'webm'
    filePath = path.join(tempDir, `${videoId}-${Date.now()}.${ext}`)
    writeStream = fs.createWriteStream(filePath)

    let sizeBytes = 0
    let timedOut = false
    let sizeExceeded = false

    abortTimer = setTimeout(() => {
      timedOut = true
      try {
        sabrStream?.abort()
      } catch {}
    }, timeoutMs)
    abortTimer.unref?.()

    const sink = new WritableStream({
      write(chunk) {
        sizeBytes += chunk.length
        if (maxBytes > 0 && sizeBytes > maxBytes) {
          sizeExceeded = true
          try {
            sabrStream?.abort()
          } catch {}
          return Promise.reject(new Error('SIZE_EXCEEDED'))
        }
        return new Promise((resolve, reject) => {
          writeStream.write(chunk, (err) => {
            if (err) reject(err)
            else resolve()
          })
        })
      },
      close() {
        return new Promise((resolve, reject) => {
          writeStream.end((err) => {
            if (err) reject(err)
            else resolve()
          })
        })
      },
      abort() {
        try {
          writeStream?.destroy()
        } catch {}
      }
    })

    try {
      await audioStream.pipeTo(sink)
    } catch (pipeErr) {
      await closeWriteStream(writeStream)
      if (filePath) await fsp.unlink(filePath).catch(() => {})
      if (sizeExceeded) {
        return { ok: false, rejection: 'size_exceeded', sizeBytes }
      }
      if (timedOut) {
        return { ok: false, reason: 'sabr_timeout' }
      }
      throw pipeErr
    }

    if (sizeBytes < 1024) {
      await closeWriteStream(writeStream)
      if (filePath) await fsp.unlink(filePath).catch(() => {})
      return { ok: false, reason: 'empty_sabr_payload' }
    }

    return {
      ok: true,
      filePath,
      mimetype: selectedMime,
      title,
      author,
      durationSec,
      sizeBytes
    }
  } catch (err) {
    try {
      sabrStream?.abort()
    } catch {}
    await closeWriteStream(writeStream)
    if (filePath) await fsp.unlink(filePath).catch(() => {})
    if (/token|botguard|integrity|ytcfg|ytAtN/i.test(String(err?.message || ''))) {
      invalidateWebPoMinter()
    }
    if (/session|decipher|player/i.test(String(err?.message || ''))) {
      invalidateInnertube()
    }
    return { ok: false, reason: err?.message || 'sabr_error' }
  } finally {
    if (abortTimer) clearTimeout(abortTimer)
  }
}

let bgWarmPromise = null

function parseDurationTextToSec(text) {
  const clean = String(text || '').trim()
  if (!clean) return 0
  const parts = clean.split(':').map((p) => Number.parseInt(p, 10))
  if (parts.some((n) => !Number.isInteger(n) || n < 0)) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return parts.length === 1 ? parts[0] : 0
}

/**
 * Searches YouTube videos using the shared Innertube client without spawning browser processes.
 */
export async function searchYouTubeWithInnertube(query, { limit = 6 } = {}) {
  const cleanQuery = String(query || '').trim()
  if (!cleanQuery) return []

  const yt = await getInnertube(cachedVisitorData)
  const search = await yt.search(cleanQuery, { type: 'video' })
  const items = Array.isArray(search?.videos) ? search.videos : []

  const results = []
  for (const item of items) {
    const videoId = String(item?.video_id || item?.id || '').trim()
    if (!videoId || videoId.length !== 11) continue
    const title = String(item?.title?.text || item?.title || '').trim() || `YouTube (${videoId})`
    const author = String(item?.author?.name || item?.author?.text || 'YouTube').trim()
    const durationSec = Number(item?.duration?.seconds || parseDurationTextToSec(item?.duration?.text)) || 0
    const durationText = String(item?.duration?.text || item?.length_text?.text || (durationSec ? '' : 'LIVE')).trim()
    const viewsText = String(item?.short_view_count?.text || item?.view_count?.text || '-').trim()
    const thumb = item?.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    const isLive = Boolean(item?.is_live || (durationSec === 0 && /live/i.test(durationText)))

    results.push({
      videoId,
      title,
      author,
      durationSec,
      durationText: durationText || 'LIVE',
      viewsText,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      thumbnail: thumb,
      isLive
    })
    if (results.length >= limit) break
  }

  return results
}

/**
 * Downloads HD MP4 video (muxed via ffmpeg-static) + audio stream from YouTube SABR.
 */
export async function downloadYouTubeVideoViaSabr(
  videoId,
  { tempDir, maxDurationSec = 1800, maxBytes = 95 * 1024 * 1024, timeoutMs = 120000 } = {}
) {
  let sabrStream = null
  let videoTemp = ''
  let audioTemp = ''
  let muxedOut = ''
  let abortTimer = null

  try {
    const session = await initSabrSession(videoId, { maxDurationSec })
    if (!session.ok) return session

    sabrStream = session.sabrStream
    const { details, durationSec, title, author } = session
    const videoCapBytes = Math.floor(maxBytes * 0.94)

    const pickVideo = (formats) => {
      const videos = formats.filter((f) => f.width && f.height && !f.audioChannels)
      const h264 = videos.filter((f) => /avc1|mp4/i.test(String(f.mimeType || '')))
      const pool = h264.length > 0 ? h264 : videos
      pool.sort((a, b) => (Number(b.height || 0) - Number(a.height || 0)) || (Number(b.bitrate || 0) - Number(a.bitrate || 0)))
      const fitting = pool.find((f) => {
        const len = Number(f.contentLength || 0)
        return Number(f.height || 0) <= 1080 && (len === 0 || len <= videoCapBytes)
      })
      return fitting || pool.find((f) => Number(f.height || 0) <= 720) || pool[pool.length - 1]
    }

    const started = await Promise.resolve(
      sabrStream.start({
        videoFormat: pickVideo,
        videoPreferences: {
          quality: '1080p',
          container: 'mp4',
          preferredVideoCodec: 'h264'
        },
        audioPreferences: {
          container: 'mp4',
          dynamicRangeCompression: false,
          voiceBoost: false
        },
        enabledTrackTypes: EnabledTrackTypes.VIDEO_AND_AUDIO,
        isPostLiveDvr: Boolean(details.is_post_live_dvr)
      })
    )

    const { videoStream, audioStream, selectedFormats } = started || {}
    if (!videoStream || !audioStream) {
      try {
        sabrStream.abort()
      } catch {}
      return { ok: false, reason: 'missing_video_or_audio_stream' }
    }

    const estVideo = Number(selectedFormats?.videoFormat?.contentLength || 0)
    const estAudio = Number(selectedFormats?.audioFormat?.contentLength || 0)
    if (estVideo > 0 && estAudio > 0 && estVideo + estAudio > maxBytes * 1.05) {
      try {
        sabrStream.abort()
      } catch {}
      return { ok: false, rejection: 'size_exceeded', sizeBytes: estVideo + estAudio }
    }

    await fsp.mkdir(tempDir, { recursive: true })
    const stamp = Date.now()
    const vExt = String(selectedFormats?.videoFormat?.mimeType || '').includes('webm') ? 'webm' : 'mp4'
    const aExt = String(selectedFormats?.audioFormat?.mimeType || '').includes('mp4') ? 'm4a' : 'webm'
    videoTemp = path.join(tempDir, `${videoId}-${stamp}.v.${vExt}`)
    audioTemp = path.join(tempDir, `${videoId}-${stamp}.a.${aExt}`)
    muxedOut = path.join(tempDir, `${videoId}-${stamp}.muxed.mp4`)

    let timedOut = false
    abortTimer = setTimeout(() => {
      timedOut = true
      try {
        sabrStream?.abort()
      } catch {}
    }, timeoutMs)
    abortTimer.unref?.()

    const [vRes, aRes] = await Promise.all([
      pipeWebStreamToFile(videoStream, videoTemp, {
        maxBytes,
        onAbort: () => sabrStream?.abort()
      }),
      pipeWebStreamToFile(audioStream, audioTemp, {
        maxBytes,
        onAbort: () => sabrStream?.abort()
      })
    ])

    if (timedOut) return { ok: false, reason: 'sabr_timeout' }
    if (vRes?.rejection === 'size_exceeded' || aRes?.rejection === 'size_exceeded') {
      return { ok: false, rejection: 'size_exceeded', sizeBytes: (vRes.sizeBytes || 0) + (aRes.sizeBytes || 0) }
    }

    const canStreamCopy = vExt === 'mp4' && aExt === 'm4a'
    const ffArgs = canStreamCopy
      ? ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoTemp, '-i', audioTemp, '-c', 'copy', '-movflags', '+faststart', muxedOut]
      : ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoTemp, '-i', audioTemp, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', muxedOut]

    await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })
    const stat = await fsp.stat(muxedOut)
    if (stat.size > maxBytes) {
      return { ok: false, rejection: 'size_exceeded', sizeBytes: stat.size }
    }

    const videoBuffer = await fsp.readFile(muxedOut)
    const rawAudioBuffer = await fsp.readFile(audioTemp)

    return {
      ok: true,
      videoBuffer,
      rawAudioBuffer,
      videoMime: 'video/mp4',
      title,
      author,
      durationSec,
      sizeBytes: videoBuffer.length
    }
  } catch (err) {
    try {
      sabrStream?.abort()
    } catch {}
    if (/token|botguard|integrity|ytcfg|ytAtN/i.test(String(err?.message || ''))) {
      invalidateWebPoMinter()
    }
    if (/session|decipher|player/i.test(String(err?.message || ''))) {
      invalidateInnertube()
    }
    return { ok: false, reason: err?.message || 'sabr_video_error' }
  } finally {
    if (abortTimer) clearTimeout(abortTimer)
    if (videoTemp) await fsp.unlink(videoTemp).catch(() => {})
    if (audioTemp) await fsp.unlink(audioTemp).catch(() => {})
    if (muxedOut) await fsp.unlink(muxedOut).catch(() => {})
  }
}

/**
 * Idempotently pre-warms BotGuard WebPO minter and Innertube player metadata in the background
 * so subsequent PlayCall track requests resolve within seconds.
 */
export function warmYouTubeSabrBackground() {
  if (getCachedWebPoEntry() && innertubeInstance) {
    return Promise.resolve(true)
  }
  if (bgWarmPromise) return bgWarmPromise

  bgWarmPromise = getWebPoToken()
    .then(({ visitorData }) => getInnertube(visitorData))
    .then(() => true)
    .catch(() => false)
    .finally(() => {
      bgWarmPromise = null
    })

  return bgWarmPromise
}

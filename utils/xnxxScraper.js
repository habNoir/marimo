/**
 * @file utils/xnxxScraper.js
 * Pure-fetch XNXX search and MP4/HLS video scraper with 95 MB download cap and automatic high->low fallback.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ffmpegStatic from 'ffmpeg-static'

const execFileAsync = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'

export const DEFAULT_XNXX_MAX_BYTES = 95 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15_000
const ALLOWED_SUFFIXES = ['xnxx.com', 'xnxx.tv', 'xnxx2.com', 'xnxx3.com']
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

const BASE_HEADERS = {
  'User-Agent': BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9'
}

export class XnxxScraperError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'XnxxScraperError'
    this.code = code
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/\\'/g, "'")
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}

/**
 * Validates whether the input string points to an allowed XNXX domain.
 */
export function isXnxxUrl(input) {
  const raw = String(input || '').trim()
  if (!raw) return false
  const normalized = /^(?:https?:\/\/)/i.test(raw) ? raw : `https://${raw}`

  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false

  const host = parsed.hostname.toLowerCase()
  const matchesHost = ALLOWED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  if (!matchesHost) return false

  return parsed.pathname.length > 1
}

function normalizeXnxxUrl(input) {
  const raw = String(input || '').trim()
  return /^(?:https?:\/\/)/i.test(raw) ? raw : `https://${raw}`
}

/**
 * Parses XNXX search result `<div id="video_..." class="...thumb-block...">` blocks from HTML.
 */
export function parseXnxxSearchHtml(html, { limit = 8, baseOrigin = 'https://www.xnxx.com' } = {}) {
  const source = String(html || '')
  if (!source) return []

  const results = []
  const seenUrls = new Set()
  const blockRe = /<div\b(?=[^>]*\bid=["']video_[^"']+["'])(?=[^>]*\bclass=["'][^"']*\bthumb-block\b[^"']*["'])[^>]*>([\s\S]*?)(?=<div\b[^>]*\bid=["']video_|<\/div>\s*<\/div>\s*<div\b[^>]*pagination|$)/gi

  let match
  while ((match = blockRe.exec(source)) !== null) {
    const block = match[1]
    const hrefMatch =
      block.match(/<a[^>]+href=["'](\/video-[^"'#\s]+)["']/i) ||
      block.match(/href=["'](https?:\/\/[^"']*\/video-[^"'#\s]+)["']/i)
    if (!hrefMatch?.[1]) continue

    const rawHref = decodeHtmlEntities(hrefMatch[1])
    const fullUrl = /^https?:\/\//i.test(rawHref)
      ? rawHref
      : `${baseOrigin}${rawHref.startsWith('/') ? '' : '/'}${rawHref}`
    if (seenUrls.has(fullUrl)) continue

    const titleAttr =
      block.match(/<p>\s*<a[^>]+title=["']([^"']+)["']/i) ||
      block.match(/<a[^>]+href=["'][^"']*\/video-[^"']+["'][^>]+title=["']([^"']+)["']/i) ||
      block.match(/title=["']([^"']+)["']/i)
    const linkInnerTitle = block.match(/<p>\s*<a[^>]+>([\s\S]*?)<\/a>/i)
    const title = decodeHtmlEntities((titleAttr?.[1] || stripTags(linkInnerTitle?.[1] || '')).trim()) || 'Video Tanpa Judul'

    const metaMatch = block.match(/<p[^>]*class=["'][^"']*metadata[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)
    const metaText = metaMatch ? stripTags(metaMatch[1]) : stripTags(block)

    const durMatch =
      block.match(/<span[^>]*class=["'][^"']*duration[^"']*["'][^>]*>([^<]+)<\/span>/i) ||
      metaText.match(/(\d+(?:h|m|s|min|sec|:\d{2})+)/i)
    const resMatch = block.match(/<span[^>]*class=["'][^"']*video-hd[^"']*["'][^>]*>([^<]+)<\/span>/i) ||
      metaText.match(/\b(1080p|720p|480p|360p|4K|HD)\b/i)
    const viewsMatch = block.match(/<span[^>]*class=["'][^"']*right[^"']*["'][^>]*>([^<]+)/i) ||
      metaText.match(/(\d+(?:[.,]\d+)?\s*[kmbKMB]?\s*(?:views)?)/)

    const cleanViews = viewsMatch ? stripTags(viewsMatch[1]).replace(/\s*views?/i, '').trim() : '-'
    const duration = durMatch ? stripTags(durMatch[1]) : '-'
    const resolution = resMatch ? stripTags(resMatch[1]).toUpperCase() : 'SD'

    seenUrls.add(fullUrl)
    results.push({
      title,
      url: fullUrl,
      duration,
      resolution,
      views: cleanViews || '-'
    })

    if (results.length >= limit) break
  }

  return results
}

/**
 * Searches XNXX using pure HTTP fetch without headless browser overhead.
 */
export async function searchXnxx(query, { limit = 8, fetchImpl = fetch } = {}) {
  const cleanQuery = String(query || '').trim()
  if (!cleanQuery) return []

  const targetUrl = `https://www.xnxx.com/search/${encodeURIComponent(cleanQuery)}`
  const res = await fetchImpl(targetUrl, {
    headers: BASE_HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  })
  if (!res.ok) {
    throw new XnxxScraperError('http_error', `Server XNXX merespons status HTTP ${res.status}.`)
  }
  const html = await res.text()
  return parseXnxxSearchHtml(html, { limit })
}

function matchPlayerSetter(html, methodName) {
  const re = new RegExp(`html5player\\.${methodName}\\(\\s*(['"])((?:\\\\.|[^\\\\])*?)\\1\\s*\\)`, 'i')
  const m = html.match(re)
  return m?.[2] ? decodeHtmlEntities(m[2]).trim() : ''
}

/**
 * Extracts `html5player.setVideoUrlHigh`, `Low`, `HLS`, `Thumb169`, and title from an XNXX video page.
 */
export function parseXnxxVideoHtml(html, url = '') {
  const source = String(html || '')
  const title =
    matchPlayerSetter(source, 'setVideoTitle') ||
    decodeHtmlEntities((source.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '')
  const highUrl = matchPlayerSetter(source, 'setVideoUrlHigh')
  const lowUrl = matchPlayerSetter(source, 'setVideoUrlLow')
  const hlsUrl = matchPlayerSetter(source, 'setVideoHLS')
  const thumb =
    matchPlayerSetter(source, 'setThumbUrl169') ||
    matchPlayerSetter(source, 'setThumbUrl') ||
    decodeHtmlEntities((source.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '')
  const durMeta = source.match(/<meta[^>]+itemprop=["']duration["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    source.match(/"duration"\s*:\s*"([^"]+)"/i)?.[1] || ''

  return {
    title: title || 'Video XNXX',
    url: String(url || ''),
    thumb,
    highUrl,
    lowUrl,
    hlsUrl,
    duration: durMeta
  }
}

/**
 * Fetches an XNXX video page and parses stream endpoints from inline player script.
 */
export async function resolveXnxxVideo(url, { fetchImpl = fetch } = {}) {
  const targetUrl = normalizeXnxxUrl(url)
  if (!isXnxxUrl(targetUrl)) {
    throw new XnxxScraperError('invalid_url', 'Tautan XNXX tidak valid.')
  }

  const res = await fetchImpl(targetUrl, {
    headers: BASE_HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  })
  if (!res.ok) {
    throw new XnxxScraperError('http_error', `Gagal membuka halaman video XNXX (HTTP ${res.status}).`)
  }
  const html = await res.text()
  const info = parseXnxxVideoHtml(html, targetUrl)
  if (!info.highUrl && !info.lowUrl && !info.hlsUrl) {
    throw new XnxxScraperError('not_found', 'Tautan stream video tidak ditemukan pada halaman XNXX.')
  }
  return info
}

async function probeHeadContentLength(mediaUrl, fetchImpl) {
  try {
    const res = await fetchImpl(mediaUrl, {
      method: 'HEAD',
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!res.ok) return 0
    const len = Number(res.headers.get('content-length') || 0)
    return Number.isFinite(len) && len > 0 ? len : 0
  } catch {
    return 0
  }
}

async function fetchStreamCapped(mediaUrl, maxBytes, fetchImpl) {
  const res = await fetchImpl(mediaUrl, {
    headers: { 'User-Agent': BROWSER_UA },
    signal: AbortSignal.timeout(90_000)
  })
  if (!res.ok || !res.body) {
    await res.body?.cancel?.().catch(() => {})
    throw new XnxxScraperError('http_error', `Gagal mengunduh media (HTTP ${res.status}).`)
  }

  const headerLen = Number(res.headers.get('content-length') || 0)
  if (headerLen > maxBytes) {
    await res.body.cancel().catch(() => {})
    throw new XnxxScraperError('size_exceeded', `Ukuran video melebihi batas maksimal ${Math.round(maxBytes / (1024 * 1024))} MB.`)
  }

  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = Buffer.from(value)
    total += chunk.length
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new XnxxScraperError('size_exceeded', `Ukuran unduhan melebihi batas maksimal ${Math.round(maxBytes / (1024 * 1024))} MB.`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function remuxHlsToMp4(hlsUrl, maxBytes) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'marimo-xnxx-'))
  const outPath = path.join(tmpDir, 'video.mp4')
  try {
    await execFileAsync(
      FFMPEG_BIN,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-i', hlsUrl,
        '-fs', String(maxBytes),
        '-c', 'copy',
        '-movflags', '+faststart',
        outPath
      ],
      { timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }
    )
    if (!fs.existsSync(outPath)) {
      throw new XnxxScraperError('download_failed', 'Gagal remux stream HLS ke MP4.')
    }
    const buf = await fsp.readFile(outPath)
    if (buf.length > maxBytes) {
      throw new XnxxScraperError('size_exceeded', `Ukuran hasil remux HLS melebihi batas maksimal ${Math.round(maxBytes / (1024 * 1024))} MB.`)
    }
    return buf
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Downloads an XNXX video honoring the 95 MB cap: checks `HEAD Content-Length` on `highUrl`,
 * automatically downgrades to `lowUrl` when over limit, or remuxes `hlsUrl` via ffmpeg-static.
 */
export async function downloadXnxxVideo(videoInfo, { maxBytes = DEFAULT_XNXX_MAX_BYTES, fetchImpl = fetch } = {}) {
  const maxMb = Math.round(maxBytes / (1024 * 1024))
  const candidates = []
  if (videoInfo?.highUrl) candidates.push({ url: videoInfo.highUrl, quality: 'HD' })
  if (videoInfo?.lowUrl) candidates.push({ url: videoInfo.lowUrl, quality: 'SD' })

  let sawOversized = false
  for (const cand of candidates) {
    const headLen = await probeHeadContentLength(cand.url, fetchImpl)
    if (headLen > maxBytes) {
      sawOversized = true
      continue
    }
    try {
      const buffer = await fetchStreamCapped(cand.url, maxBytes, fetchImpl)
      return {
        buffer,
        quality: cand.quality,
        mimetype: 'video/mp4',
        sizeBytes: buffer.length
      }
    } catch (err) {
      if (err instanceof XnxxScraperError && err.code === 'size_exceeded') {
        sawOversized = true
        continue
      }
      if (!videoInfo?.lowUrl && !videoInfo?.hlsUrl) throw err
    }
  }

  if (videoInfo?.hlsUrl && !sawOversized) {
    const buffer = await remuxHlsToMp4(videoInfo.hlsUrl, maxBytes)
    return {
      buffer,
      quality: 'HLS',
      mimetype: 'video/mp4',
      sizeBytes: buffer.length
    }
  }

  if (sawOversized) {
    throw new XnxxScraperError(
      'size_exceeded',
      `Ukuran video (baik kualitas HD maupun SD) melebihi batas maksimal ${maxMb} MB.`
    )
  }

  throw new XnxxScraperError('download_failed', 'Tidak ada stream video yang dapat diunduh dari tautan tersebut.')
}

export default {
  DEFAULT_XNXX_MAX_BYTES,
  isXnxxUrl,
  parseXnxxSearchHtml,
  searchXnxx,
  parseXnxxVideoHtml,
  resolveXnxxVideo,
  downloadXnxxVideo
}

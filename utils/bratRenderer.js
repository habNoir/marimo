/**
 * @file utils/bratRenderer.js
 * Unified local Brat static and animated WebP sticker renderer using bundled Liberation Sans Narrow
 * and graceful local Apple emoji sprite fallback.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import ffmpegStatic from 'ffmpeg-static'
import { createSticker, addExif } from './sticker.js'
import { getConfig } from './myfunction.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const execFileAsync = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'

export const BRAT_FONT_PATH = path.join(REPO_ROOT, 'assets', 'fonts', 'LiberationSansNarrow-Regular.ttf')
const BRAT_FONT_FAMILY = 'BratNarrow'
const EMOJI_CACHE_CANDIDATES = [
  path.join(REPO_ROOT, 'assets', 'cache', 'emoji-apple.json'),
  path.join(REPO_ROOT, 'media', 'emoji-apple.json')
]

const BRAT_THEMES = {
  white: { bg: '#ffffff', text: '#000000' },
  green: { bg: '#8ace00', text: '#000000' },
  black: { bg: '#000000', text: '#ffffff' }
}

const SCALE_X = 0.90
const LINE_HEIGHT_RATIO = 1.10
const MAX_ANIMATED_WEBP_BYTES = 490 * 1024
const EMOJI_REGEX =
  /(\p{Emoji_Modifier_Base}\p{Emoji_Modifier}|\p{Emoji_Presentation}\uFE0F?|\p{Emoji}\uFE0F|[\u{1F1E0}-\u{1F1FF}]{2}|\p{Extended_Pictographic}\uFE0F?)/gu

let canvasModPromise = null
let sharpModPromise = null
let fontRegistered = false
let emojiMapLoaded = false
let emojiMap = null
const emojiImageCache = new Map()

async function getCanvasMod() {
  if (!canvasModPromise) canvasModPromise = import('@napi-rs/canvas')
  return await canvasModPromise
}

async function getSharp() {
  if (!sharpModPromise) sharpModPromise = import('sharp').then((m) => m.default)
  return await sharpModPromise
}

async function ensureBratFont() {
  const mod = await getCanvasMod()
  if (fontRegistered) return mod
  if (!fs.existsSync(BRAT_FONT_PATH)) {
    throw new Error(`Font lokal Brat tidak ditemukan di ${BRAT_FONT_PATH}.`)
  }
  mod.GlobalFonts.registerFromPath(BRAT_FONT_PATH, BRAT_FONT_FAMILY)
  fontRegistered = true
  return mod
}

function emojiToCodepoints(emoji) {
  return [...emoji].map((ch) => ch.codePointAt(0).toString(16).padStart(4, '0')).join('-')
}

async function loadLocalEmojiMap() {
  if (emojiMapLoaded) return emojiMap
  emojiMapLoaded = true

  for (const candidate of EMOJI_CACHE_CANDIDATES) {
    try {
      if (!fs.existsSync(candidate)) continue
      const raw = await fsp.readFile(candidate, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        emojiMap = parsed
        return emojiMap
      }
    } catch {
      // Graceful fallback when local emoji cache is corrupt or unreadable.
    }
  }
  emojiMap = null
  return null
}

async function getEmojiSprite(emoji, loadImage) {
  if (emojiImageCache.has(emoji)) return emojiImageCache.get(emoji)

  const map = await loadLocalEmojiMap()
  if (!map) {
    emojiImageCache.set(emoji, null)
    return null
  }

  const base = emojiToCodepoints(emoji)
  const stripped = base.replace(/-fe0f/gi, '')
  const variants = [
    base,
    stripped,
    `${stripped}-fe0f`,
    base.toUpperCase(),
    stripped.toUpperCase(),
    `${stripped.toUpperCase()}-FE0F`
  ]

  let b64 = null
  for (const v of variants) {
    if (map[v]) {
      b64 = map[v]
      break
    }
  }
  if (!b64) {
    emojiImageCache.set(emoji, null)
    return null
  }

  try {
    const img = await loadImage(Buffer.from(b64, 'base64'))
    emojiImageCache.set(emoji, img)
    return img
  } catch {
    emojiImageCache.set(emoji, null)
    return null
  }
}

function isEmojiToken(token) {
  if (!token) return false
  EMOJI_REGEX.lastIndex = 0
  const matched = EMOJI_REGEX.test(token)
  EMOJI_REGEX.lastIndex = 0
  return matched
}

function measureStyledSegmentWidth(ctx, text, fontSize) {
  const parts = String(text || '').split(EMOJI_REGEX)
  let width = 0
  for (const part of parts) {
    if (!part) continue
    if (isEmojiToken(part)) {
      width += fontSize * 0.92
    } else {
      width += ctx.measureText(part).width * SCALE_X
    }
  }
  return width
}

async function drawStyledSegment(ctx, loadImage, text, x, y, fontSize) {
  const parts = String(text || '').split(EMOJI_REGEX)
  let curX = x
  const emojiSize = fontSize * 0.92

  for (const part of parts) {
    if (!part) continue
    if (isEmojiToken(part)) {
      const sprite = await getEmojiSprite(part, loadImage)
      if (sprite) {
        ctx.drawImage(sprite, curX, y + fontSize * 0.04, emojiSize, emojiSize)
        curX += emojiSize
        continue
      }
    }

    ctx.save()
    ctx.translate(curX, y)
    ctx.scale(SCALE_X, 1)
    ctx.fillText(part, 0, 0)
    ctx.restore()
    curX += ctx.measureText(part).width * SCALE_X
  }
}

function wrapStyledLines(ctx, text, maxWidth, fontSize) {
  ctx.font = `500 ${fontSize}px "${BRAT_FONT_FAMILY}"`
  const words = String(text || '').trim().split(/\s+/).filter(Boolean)
  const lines = []
  let current = ''

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (current && measureStyledSegmentWidth(ctx, candidate, fontSize) > maxWidth) {
      lines.push(current)
      current = word
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)
  return lines
}

function computeBratLayout(ctx, text, { size = 512, padding = 36, minFont = 22, maxFont = 132 } = {}) {
  const maxWidth = size - padding * 2
  const maxHeight = size - padding * 2
  const words = String(text || '').trim().split(/\s+/).filter(Boolean)

  let chosenFont = minFont
  let chosenLines = wrapStyledLines(ctx, text, maxWidth, minFont)

  let lo = minFont
  let hi = maxFont
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    ctx.font = `500 ${mid}px "${BRAT_FONT_FAMILY}"`
    const lines = wrapStyledLines(ctx, text, maxWidth, mid)
    const widestWord = Math.max(...words.map((w) => measureStyledSegmentWidth(ctx, w, mid)), 0)
    const widestLine = Math.max(...lines.map((l) => measureStyledSegmentWidth(ctx, l, mid)), 0)
    const totalHeight = lines.length * mid * LINE_HEIGHT_RATIO
    if (widestWord <= maxWidth && widestLine <= maxWidth && totalHeight <= maxHeight) {
      chosenFont = mid
      chosenLines = lines
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  ctx.font = `500 ${chosenFont}px "${BRAT_FONT_FAMILY}"`
  const lineHeight = chosenFont * LINE_HEIGHT_RATIO
  const startY = (size - chosenLines.length * lineHeight) / 2
  const defaultSpaceWidth = ctx.measureText(' ').width * SCALE_X

  const wordItems = []
  for (let i = 0; i < chosenLines.length; i++) {
    const lineWords = chosenLines[i].split(' ').filter(Boolean)
    const isLastLine = i === chosenLines.length - 1
    const y = startY + i * lineHeight

    let gap = defaultSpaceWidth
    if (!isLastLine && lineWords.length > 1) {
      const totalWordsWidth = lineWords.reduce(
        (sum, w) => sum + measureStyledSegmentWidth(ctx, w, chosenFont),
        0
      )
      gap = Math.max(defaultSpaceWidth * 0.5, (maxWidth - totalWordsWidth) / (lineWords.length - 1))
    }

    let x = padding
    for (const word of lineWords) {
      const w = measureStyledSegmentWidth(ctx, word, chosenFont)
      wordItems.push({ text: word, x, y, w, h: chosenFont })
      x += w + gap
    }
  }

  return { fontSize: chosenFont, lines: chosenLines, wordItems, maxWidth }
}

/**
 * Renders a 512x512 static Brat sticker buffer (WebP with WhatsApp EXIF) using the bundled font.
 */
export async function renderBratStatic(text, { theme = 'white' } = {}) {
  const cleanText = String(text || '').trim()
  if (!cleanText) {
    throw new Error('Teks Brat tidak boleh kosong.')
  }

  const palette = BRAT_THEMES[theme] || BRAT_THEMES.white
  const [{ createCanvas, loadImage }, sharp] = await Promise.all([ensureBratFont(), getSharp()])
  const size = 512
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = palette.bg
  ctx.fillRect(0, 0, size, size)

  const { fontSize, wordItems } = computeBratLayout(ctx, cleanText, { size, padding: 36 })
  ctx.fillStyle = palette.text
  ctx.font = `500 ${fontSize}px "${BRAT_FONT_FAMILY}"`
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'

  for (const item of wordItems) {
    await drawStyledSegment(ctx, loadImage, item.text, item.x, item.y, fontSize)
  }

  const rawPng = canvas.toBuffer('image/png')
  const blurredPng = await sharp(rawPng).blur(1.35).png().toBuffer()
  return await createSticker(blurredPng)
}

function easeOutBack(x) {
  const c1 = 1.4
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2)
}

/**
 * Renders an animated Brat WebP sticker strictly under 500 KB using bundled font and ffmpeg-static.
 */
export async function renderBratAnimated(text, { theme = 'white', holdDuration = 1.0 } = {}) {
  const cleanText = String(text || '').trim()
  if (!cleanText) {
    throw new Error('Teks Brat animasi tidak boleh kosong.')
  }

  const palette = BRAT_THEMES[theme] || BRAT_THEMES.white
  const { createCanvas, loadImage } = await ensureBratFont()

  const size = 512
  const dummy = createCanvas(size, size)
  const dummyCtx = dummy.getContext('2d')
  const { fontSize, wordItems } = computeBratLayout(dummyCtx, cleanText, { size, padding: 36 })

  const totalWords = wordItems.length
  const fps = 18
  const frameStep = 1 / fps
  const staggerFrames = totalWords > 10 ? 2 : 3
  const revealFrames = 10
  const totalRevealFrames = Math.max(1, (totalWords - 1) * staggerFrames + revealFrames)

  const tasks = []
  tasks.push({
    states: wordItems.map(() => ({ scale: 0, alpha: 0, visible: false })),
    duration: 0.08
  })

  for (let f = 0; f < totalRevealFrames; f++) {
    const states = wordItems.map((_, idx) => {
      const elapsed = f - idx * staggerFrames
      if (elapsed < 0) return { scale: 0, alpha: 0, visible: false }
      if (elapsed >= revealFrames) return { scale: 1, alpha: 1, visible: true }
      const prog = elapsed / Math.max(1, revealFrames - 1)
      return {
        scale: 0.25 + 0.75 * easeOutBack(prog),
        alpha: Math.min(1, prog * 1.6),
        visible: true
      }
    })
    tasks.push({ states, duration: frameStep })
  }

  tasks.push({
    states: wordItems.map(() => ({ scale: 1, alpha: 1, visible: true })),
    duration: holdDuration
  })

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'marimo-brat-'))
  try {
    const frameEntries = []
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]
      const canvas = createCanvas(size, size)
      const ctx = canvas.getContext('2d')

      ctx.fillStyle = palette.bg
      ctx.fillRect(0, 0, size, size)
      ctx.fillStyle = palette.text
      ctx.font = `500 ${fontSize}px "${BRAT_FONT_FAMILY}"`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.filter = 'blur(1.15px)'

      for (let w = 0; w < wordItems.length; w++) {
        const st = task.states[w]
        if (!st?.visible) continue
        const item = wordItems[w]
        const cx = item.x + item.w / 2
        const cy = item.y + fontSize / 2
        ctx.save()
        ctx.globalAlpha = Math.max(0, Math.min(1, st.alpha))
        if (st.scale !== 1) {
          ctx.translate(cx, cy)
          ctx.scale(st.scale, st.scale)
          ctx.translate(-cx, -cy)
        }
        await drawStyledSegment(ctx, loadImage, item.text, item.x, item.y, fontSize)
        ctx.restore()
      }

      const framePath = path.join(tmpDir, `frame-${String(i + 1).padStart(4, '0')}.png`)
      await fsp.writeFile(framePath, canvas.toBuffer('image/png'))
      frameEntries.push({ framePath, duration: task.duration })
    }

    const concatPath = path.join(tmpDir, 'concat.txt')
    const manifest = []
    for (const ent of frameEntries) {
      manifest.push(`file '${ent.framePath.replace(/'/g, "'\\''")}'`)
      manifest.push(`duration ${ent.duration}`)
    }
    manifest.push(`file '${frameEntries[frameEntries.length - 1].framePath.replace(/'/g, "'\\''")}'`)
    await fsp.writeFile(concatPath, manifest.join('\n'), 'utf8')

    const cfg = getConfig()
    const packname = cfg.stickerData?.packname || 'Marimo'
    const author = cfg.stickerData?.author || 'habNoir'

    const ladders = [
      { dim: 512, q: 75, cl: 4 },
      { dim: 512, q: 60, cl: 5 },
      { dim: 512, q: 44, cl: 6 },
      { dim: 384, q: 55, cl: 5 },
      { dim: 384, q: 38, cl: 6 },
      { dim: 320, q: 35, cl: 6 }
    ]

    let bestSticker = null
    for (const pass of ladders) {
      const outPath = path.join(tmpDir, `out-${pass.dim}-${pass.q}.webp`)
      await execFileAsync(
        FFMPEG_BIN,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', concatPath,
          '-vf', `fps=${fps},scale=${pass.dim}:${pass.dim}:flags=lanczos,format=rgba`,
          '-c:v', 'libwebp',
          '-lossless', '0',
          '-compression_level', String(pass.cl),
          '-q:v', String(pass.q),
          '-loop', '0',
          '-preset', 'default',
          '-an',
          '-vsync', '0',
          '-f', 'webp',
          outPath
        ],
        { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 }
      )

      const rawWebp = await fsp.readFile(outPath)
      const tagged = await addExif(rawWebp, packname, author)
      bestSticker = tagged
      if (tagged.length <= MAX_ANIMATED_WEBP_BYTES) {
        return tagged
      }
    }

    if (bestSticker && bestSticker.length < 500 * 1024) {
      return bestSticker
    }
    throw new Error('Hasil stiker Brat animasi melebihi batas 500 KB.')
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export default {
  BRAT_FONT_PATH,
  renderBratStatic,
  renderBratAnimated
}

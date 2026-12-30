/**
 * @file plugins/downloader/twitter.js
 * Downloads Twitter/X HD videos, GIFs, and photos with automatic MP3 audio delivery (zero API key).
 */

import {
  fetchBuffer,
  convertBufferToMp3,
  probeVideoMetadata
} from '../../utils/myfunction.js'
import {
  SCRAPER_UA,
  sanitizeStem,
  trimText,
  scrapeTwitterMedia
} from '../../utils/mediaScrapers.js'
import {
  fetchMediaBatchSafe,
  sendInteractiveSlideCarousel
} from '../../utils/mediaDelivery.js'

const TWITTER_URL_REGEX =
  /https?:\/\/(?:www\.|mobile\.|fx|vx|fixvx|fixupx)?(?:twitter\.com|x\.com|t\.co)\/[^\s]+/i
const VALID_MODES = ['mp3', 'mp4']

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  // 1. Guard: display usage guide when invoked without arguments.
  if (!text || !text.trim()) {
    return await m.reply(
      `*Pengunduh Twitter / X*\n\n` +
      `Unduh video HD, GIF, atau foto dari Twitter/X beserta audio MP3 otomatis tanpa API key.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan>\`\n` +
      `\`${usedPrefix}${command} <mp3|mp4> <tautan>\`\n\n` +
      `*Mode Opsional:*\n` +
      `- Tanpa mode : Kirim media HD + audio \`MP3\` (jika video ber-audio)\n` +
      `- \`mp4\` : Kirim media HD saja\n` +
      `- \`mp3\` : Ekstrak audio \`MP3\` saja\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://x.com/user/status/1234567890\``
    )
  }

  // 2. Validate: verify URL and optional mode flag.
  const urlMatch = text.match(TWITTER_URL_REGEX)
  const url = urlMatch ? urlMatch[0] : ''
  const nonUrlTokens = args.filter((token) => !TWITTER_URL_REGEX.test(token))

  if (nonUrlTokens.length > 1 || (nonUrlTokens.length === 1 && !VALID_MODES.includes(nonUrlTokens[0].toLowerCase()))) {
    if (url) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${nonUrlTokens.join(' ')}\` tidak dikenali. Gunakan \`mp3\` atau \`mp4\`.`
      )
    }
  }

  if (!url) {
    return await m.reply(
      `*Tautan Twitter / X Tidak Valid*\n\n` +
      `Masukkan tautan postingan Twitter/X yang valid.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://x.com/user/status/1234567890\``
    )
  }

  const explicitMode = nonUrlTokens.length === 1 ? nonUrlTokens[0].toLowerCase() : 'both'

  // 3. Work: scrape media variants via zero-key resolver.
  const { author, caption, items } = await scrapeTwitterMedia(url)
  const wantVisual = explicitMode !== 'mp3'
  const wantAudio = explicitMode !== 'mp4'
  const fetchOpts = { headers: { 'User-Agent': SCRAPER_UA }, signal: AbortSignal.timeout(45000) }

  const videos = items.filter((i) => i.type === 'video')
  const photos = items.filter((i) => i.type === 'image')

  if (explicitMode === 'mp3' && videos.length === 0) {
    return await m.reply(
      `*Audio Tidak Tersedia*\n\n` +
      `Tweet ini hanya berisi foto tanpa trek audio.`
    )
  }

  const mediaSummary = videos.length > 0 && photos.length > 0
    ? `${videos.length} Video HD + ${photos.length} Foto HD`
    : (videos.length > 0 ? `${videos.length} Video HD` : `${photos.length} Foto HD`)

  const infoLines = []
  if (author) infoLines.push(`- Akun : \`@${author}\``)
  infoLines.push(`- Media : \`${mediaSummary}\``)
  if (wantAudio && videos.length > 0) infoLines.push(`- Audio : \`MP3\``)

  const cleanCaption = trimText(caption)
  const fullCaption = `*Twitter / X*\n\n${infoLines.join('\n')}${cleanCaption ? `\n\n${cleanCaption}` : ''}`
  const audioFileName = `${sanitizeStem(author || cleanCaption, 'twitter_audio')}.mp3`

  let firstVideoBuf = null
  let firstVideoHasAudio = false
  let lastSend = null

  // 4. Deliver: send ALL visual items via cross-platform Interactive Slide Carousel and follow with MP3 audio when available.
  if (wantVisual) {
    const fetched = await fetchMediaBatchSafe(items, fetchOpts)
    if (fetched.length === 0) {
      throw new Error('Gagal mengunduh media dari server Twitter/X.')
    }
    const prepared = []
    for (let i = 0; i < fetched.length; i++) {
      const item = fetched[i]
      const slideMeta = {
        title: `Twitter / X ${author ? `@${author} ` : ''}(${i + 1}/${fetched.length})`,
        caption: `${item.type === 'video' ? 'Video HD' : 'Foto HD'} - Slide ${i + 1} dari ${fetched.length}`,
        url,
        buttonText: 'Buka Postingan',
        secondaryUrl: item.url,
        secondaryButtonText: 'Media Asli'
      }
      if (item.type === 'video') {
        const { hasAudio, ...videoMeta } = await probeVideoMetadata(item.buffer)
        if (!firstVideoBuf) {
          firstVideoBuf = item.buffer
          firstVideoHasAudio = Boolean(hasAudio)
        }
        prepared.push({ ...item, ...slideMeta, videoMeta })
      } else {
        prepared.push({ ...item, ...slideMeta })
      }
    }
    lastSend = await sendInteractiveSlideCarousel(conn, m, prepared, {
      text: fullCaption,
      fallbackUrl: url
    })
  } else if (videos.length > 0) {
    firstVideoBuf = await fetchBuffer(videos[0].url, fetchOpts)
    const meta = await probeVideoMetadata(firstVideoBuf)
    firstVideoHasAudio = Boolean(meta.hasAudio)
    if (!firstVideoHasAudio) {
      return await m.reply(
        `*Audio Tidak Tersedia*\n\n` +
        `Video/GIF pada tweet ini tidak memiliki saluran audio.`
      )
    }
  }

  if (wantAudio && firstVideoBuf && firstVideoHasAudio) {
    const { buffer: mp3Buf } = await convertBufferToMp3(firstVideoBuf)
    await conn.sendMessage(
      m.chat,
      {
        audio: mp3Buf,
        mimetype: 'audio/mpeg',
        fileName: audioFileName,
        ptt: false
      },
      { quoted: lastSend || m }
    )
  }
}

handler.help = ['twitter <tautan>', 'x <tautan>', 'tw <mp3|mp4> <tautan>']
handler.tags = ['downloader']
handler.command = ['twitter', 'tw', 'twdl', 'x', 'xdl']

export default handler

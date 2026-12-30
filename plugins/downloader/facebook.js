/**
 * @file plugins/downloader/facebook.js
 * Downloads Facebook HD/SD videos and reels with automatic MP3 audio delivery (zero API key).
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
  scrapeFacebookMedia
} from '../../utils/mediaScrapers.js'

const FB_URL_REGEX = /https?:\/\/(?:www\.|m\.|mbasic\.|web\.)?(?:facebook\.com|fb\.watch|fb\.com)\/[^\s]+/i
const VALID_MODES = ['mp3', 'mp4']

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  // 1. Guard: display usage guide when arguments are empty.
  if (!text || !text.trim()) {
    return await m.reply(
      `*Pengunduh Facebook*\n\n` +
      `Unduh video, Reels, atau postingan publik Facebook kualitas HD beserta audio MP3 otomatis tanpa API key.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan>\`\n` +
      `\`${usedPrefix}${command} <mp3|mp4> <tautan>\`\n\n` +
      `*Mode Opsional:*\n` +
      `- Tanpa mode : Kirim video HD + audio \`MP3\`\n` +
      `- \`mp4\` : Kirim video HD saja\n` +
      `- \`mp3\` : Kirim audio \`MP3\` saja\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://www.facebook.com/watch/?v=10153231379946729\``
    )
  }

  // 2. Validate: verify Facebook URL and optional mode flag.
  const urlMatch = text.match(FB_URL_REGEX)
  const url = urlMatch ? urlMatch[0] : ''
  const nonUrlTokens = args.filter((token) => !FB_URL_REGEX.test(token))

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
      `*Tautan Facebook Tidak Valid*\n\n` +
      `Masukkan tautan video, Reels, atau \`fb.watch\` Facebook yang valid.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://fb.watch/abc123/\``
    )
  }

  const explicitMode = nonUrlTokens.length === 1 ? nonUrlTokens[0].toLowerCase() : 'both'

  // 3. Work: scrape HD/SD video or image URL directly.
  const { videoUrl, quality, imageUrl, title } = await scrapeFacebookMedia(url)
  const wantVisual = explicitMode !== 'mp3'
  const wantAudio = explicitMode !== 'mp4'
  const fetchOpts = { headers: { 'User-Agent': SCRAPER_UA }, signal: AbortSignal.timeout(60000) }

  if (explicitMode === 'mp3' && !videoUrl) {
    return await m.reply(
      `*Audio Tidak Tersedia*\n\n` +
      `Tautan Facebook ini hanya memuat gambar tanpa saluran audio.`
    )
  }

  const cleanTitle = trimText(title)
  const infoLines = [`- Kualitas : \`${quality}\``]
  if (wantAudio && videoUrl) infoLines.push(`- Audio : \`MP3\``)
  const caption = `*Facebook*\n\n${infoLines.join('\n')}${cleanTitle ? `\n\n${cleanTitle}` : ''}`
  const audioFileName = `${sanitizeStem(cleanTitle, 'facebook_audio')}.mp3`

  let videoBuf = null
  let videoHasAudio = false
  let lastSend = null

  // 4. Deliver: send HD visual first, then MP3 audio if present.
  if (videoUrl) {
    videoBuf = await fetchBuffer(videoUrl, fetchOpts)
    const { hasAudio, ...videoMeta } = await probeVideoMetadata(videoBuf)
    videoHasAudio = Boolean(hasAudio)

    if (wantVisual) {
      lastSend = await conn.sendMessage(
        m.chat,
        {
          video: videoBuf,
          hd: true,
          mimetype: 'video/mp4',
          ...videoMeta,
          caption
        },
        { quoted: m }
      )
    } else if (!videoHasAudio) {
      return await m.reply(
        `*Audio Tidak Tersedia*\n\n` +
        `Video Facebook ini tidak memiliki trek audio.`
      )
    }
  } else if (imageUrl && wantVisual) {
    const imgBuf = await fetchBuffer(imageUrl, fetchOpts)
    await conn.sendMessage(
      m.chat,
      {
        image: imgBuf,
        hd: true,
        caption
      },
      { quoted: m }
    )
    return
  }

  if (wantAudio && videoBuf && videoHasAudio) {
    const { buffer: mp3Buf } = await convertBufferToMp3(videoBuf)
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

handler.help = ['facebook <tautan>', 'fb <mp3|mp4> <tautan>']
handler.tags = ['downloader']
handler.command = ['facebook', 'fb', 'fbdl']

export default handler

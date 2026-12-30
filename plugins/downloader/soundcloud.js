/**
 * @file plugins/downloader/soundcloud.js
 * Searches and downloads SoundCloud tracks as MP3 audio directly via pure scraping (zero API key).
 */

import { formatRuntime, fetchBuffer } from '../../utils/myfunction.js'
import {
  SCRAPER_UA,
  sanitizeStem,
  scrapeSoundCloudTrack,
  searchSoundCloudFirstUrl
} from '../../utils/mediaScrapers.js'
import { normalizeImageBuffer } from '../../utils/mediaDelivery.js'

const SC_URL_REGEX = /https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/[^\s]+/i

const handler = async (m, { conn, text, command, usedPrefix }) => {
  // 1. Guard: display usage guide when empty.
  if (!text || !text.trim()) {
    return await m.reply(
      `*Pengunduh SoundCloud*\n\n` +
      `Cari atau unduh lagu SoundCloud langsung menjadi audio \`MP3\` tanpa API key.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}${command} <tautan>\` : Unduh dari tautan SoundCloud\n` +
      `- \`${usedPrefix}${command} <judul lagu>\` : Cari & unduh otomatis\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://soundcloud.com/forss/flickermood\`\n` +
      `\`${usedPrefix}${command} lofi beats\``
    )
  }

  // 2. Validate: resolve URL directly or search by keyword.
  const urlMatch = text.match(SC_URL_REGEX)
  let targetUrl = urlMatch ? urlMatch[0] : ''

  if (!targetUrl) {
    if (/^https?:\/\//i.test(text.trim())) {
      return await m.reply(
        `*Tautan SoundCloud Tidak Valid*\n\n` +
        `Masukkan tautan \`soundcloud.com\` yang valid atau ketik judul lagu untuk pencarian.`
      )
    }
    targetUrl = await searchSoundCloudFirstUrl(text.trim())
    if (!targetUrl) {
      return await m.reply(
        `*Lagu Tidak Ditemukan*\n\n` +
        `Tidak ada track SoundCloud publik yang cocok dengan \`${text.trim()}\`.`
      )
    }
  }

  // 3. Work: scrape track metadata and stream into MP3 buffer.
  const track = await scrapeSoundCloudTrack(targetUrl)
  const fileName = `${sanitizeStem(`${track.artist} - ${track.title}`, 'soundcloud_audio')}.mp3`

  const infoLines = [
    `- Judul : ${track.title}`,
    `- Artis : \`${track.artist}\``
  ]
  if (track.durationSec > 0) infoLines.push(`- Durasi : \`${formatRuntime(track.durationSec)}\``)
  if (track.genre) infoLines.push(`- Genre : \`${track.genre}\``)
  infoLines.push(`- Format : \`MP3\``)

  const caption = `*SoundCloud*\n\n${infoLines.join('\n')}`

  // 4. Deliver: send cover artwork (if available) + MP3 audio directly.
  let headerMsg = null
  if (track.artworkUrl) {
    const coverBuf = await normalizeImageBuffer(
      await fetchBuffer(track.artworkUrl, {
        headers: { 'User-Agent': SCRAPER_UA },
        signal: AbortSignal.timeout(15000)
      })
    )
    headerMsg = await conn.sendMessage(
      m.chat,
      { image: coverBuf, hd: true, caption },
      { quoted: m }
    )
  } else {
    headerMsg = await m.reply(caption)
  }

  await conn.sendMessage(
    m.chat,
    {
      audio: track.mp3Buffer,
      mimetype: 'audio/mpeg',
      fileName,
      ptt: false
    },
    { quoted: headerMsg || m }
  )
}

handler.help = ['soundcloud <tautan|judul>', 'sc <tautan|judul>']
handler.tags = ['downloader']
handler.command = ['soundcloud', 'sc', 'scdl']

export default handler

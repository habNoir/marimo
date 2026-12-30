/**
 * @file plugins/downloader/pinterest.js
 * Downloads Pinterest HD images/videos from URLs or searches HD pins by keyword (zero API key).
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
  scrapePinterestMedia,
  searchPinterestImages
} from '../../utils/mediaScrapers.js'
import {
  fetchMediaBatchSafe,
  normalizeImageBuffer,
  sendInteractiveSlideCarousel
} from '../../utils/mediaDelivery.js'

const PIN_URL_REGEX = /https?:\/\/(?:[a-z]{2}\.|www\.)?(?:pinterest\.[a-z.]+|pin\.it)\/[^\s]+/i
const VALID_MODES = ['mp3', 'mp4']

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  // 1. Guard: display usage guide when empty.
  if (!text || !text.trim()) {
    return await m.reply(
      `*Pengunduh & Pencari Pinterest*\n\n` +
      `Unduh foto resolusi asli atau video HD dari tautan Pinterest, atau cari gambar HD berdasarkan kata kunci.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}${command} <tautan>\` : Unduh pin HD (+ MP3 jika video)\n` +
      `- \`${usedPrefix}${command} <mp3|mp4> <tautan>\` : Mode audio atau video saja\n` +
      `- \`${usedPrefix}${command} <kata kunci>\` : Cari gambar HD di Pinterest\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://pin.it/abc123\`\n` +
      `\`${usedPrefix}${command} wallpaper cyberpunk\``
    )
  }

  const urlMatch = text.match(PIN_URL_REGEX)
  const url = urlMatch ? urlMatch[0] : ''
  const fetchOpts = { headers: { 'User-Agent': SCRAPER_UA }, signal: AbortSignal.timeout(45000) }

  // Keyword Search Mode (when input is not a Pinterest URL).
  if (!url) {
    const query = text.trim()
    if (/^https?:\/\//i.test(query)) {
      return await m.reply(
        `*Tautan Pinterest Tidak Valid*\n\n` +
        `Masukkan tautan \`pinterest.com\` / \`pin.it\` yang valid atau kata kunci pencarian.`
      )
    }

    const results = await searchPinterestImages(query, 6)
    if (results.length === 0) {
      return await m.reply(
        `*Hasil Tidak Ditemukan*\n\n` +
        `Tidak ada gambar Pinterest yang cocok dengan kata kunci \`${query}\`.`
      )
    }

    const downloaded = await fetchMediaBatchSafe(results, fetchOpts)
    if (downloaded.length === 0) {
      return await m.reply(
        `*Gagal Mengunduh Gambar*\n\n` +
        `Hasil ditemukan untuk \`${query}\`, tetapi gambar gagal diunduh dari server Pinterest.`
      )
    }

    const slides = downloaded.map((item, idx) => ({
      type: 'image',
      buffer: item.buffer,
      title: trimText(item.title, 55) || `${query} #${idx + 1}`,
      caption: item.author ? `${trimText(item.title, 180)}\n- Pembuat : ${item.author}` : trimText(item.title, 200),
      url: item.pinUrl || item.url,
      buttonText: 'Buka Pin',
      secondaryUrl: item.url,
      secondaryButtonText: 'Gambar Asli'
    }))

    await sendInteractiveSlideCarousel(conn, m, slides, {
      text:
        `*Pencarian Pinterest*\n\n` +
        `- Kata Kunci : \`${query}\`\n` +
        `- Ditemukan : \`${slides.length} Gambar HD\``
    })
    return
  }

  // URL Download Mode
  const nonUrlTokens = args.filter((token) => !PIN_URL_REGEX.test(token))
  if (nonUrlTokens.length > 1 || (nonUrlTokens.length === 1 && !VALID_MODES.includes(nonUrlTokens[0].toLowerCase()))) {
    return await m.reply(
      `*Mode Tidak Valid*\n\n` +
      `Mode \`${nonUrlTokens.join(' ')}\` tidak dikenali. Gunakan \`mp3\` atau \`mp4\`.`
    )
  }

  const explicitMode = nonUrlTokens.length === 1 ? nonUrlTokens[0].toLowerCase() : 'both'
  const wantVisual = explicitMode !== 'mp3'
  const wantAudio = explicitMode !== 'mp4'

  // 3. Work: scrape exact pin media.
  const { videoUrl, imageUrl, title, author } = await scrapePinterestMedia(url)

  if (explicitMode === 'mp3' && !videoUrl) {
    return await m.reply(
      `*Audio Tidak Tersedia*\n\n` +
      `Pin ini hanya berupa gambar tanpa trek audio.`
    )
  }

  const infoLines = []
  if (author) infoLines.push(`- Pembuat : ${author}`)
  infoLines.push(`- Media : \`${videoUrl ? 'Video HD' : 'Foto Asli (HD)'}\``)
  if (wantAudio && videoUrl) infoLines.push(`- Audio : \`MP3\``)

  const cleanTitle = trimText(title, 500)
  const caption = `*Pinterest*\n\n${infoLines.join('\n')}${cleanTitle ? `\n\n${cleanTitle}` : ''}`
  const audioFileName = `${sanitizeStem(cleanTitle || author, 'pinterest_audio')}.mp3`

  // 4. Deliver: send video/photo HD + optional MP3.
  if (videoUrl) {
    const videoBuf = await fetchBuffer(videoUrl, fetchOpts)
    const { hasAudio, ...videoMeta } = await probeVideoMetadata(videoBuf)

    let lastSend = null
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
    } else if (!hasAudio) {
      return await m.reply(
        `*Audio Tidak Tersedia*\n\n` +
        `Video Pinterest ini tidak memiliki saluran audio.`
      )
    }

    if (wantAudio && hasAudio) {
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
    return
  }

  const imgBuf = await normalizeImageBuffer(await fetchBuffer(imageUrl, fetchOpts))
  await conn.sendMessage(
    m.chat,
    {
      image: imgBuf,
      hd: true,
      caption
    },
    { quoted: m }
  )
}

handler.help = ['pinterest <tautan|kata kunci>', 'pin <tautan|kata kunci>']
handler.tags = ['downloader']
handler.command = ['pinterest', 'pin', 'pindl']

export default handler

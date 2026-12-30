/**
 * @file plugins/downloader/xnxx.js
 * NSFW-guarded XNXX video search and HD MP4 downloader plugin.
 */

import store from '../../utils/store.js'
import { getConfig, convertBufferToMp3, hasAudioStream, probeVideoMetadata } from '../../utils/myfunction.js'
import { isXnxxUrl, searchXnxx, resolveXnxxVideo, downloadXnxxVideo } from '../../utils/xnxxScraper.js'

const URL_LIKE_RE = /^https?:\/\/|^\S+\.[a-z]{2,}(?:\/|$)/i
const MAX_VIDEO_MB = 95

function sanitizeFileName(raw, fallback = 'xnxx_audio') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  return cleaned || fallback
}

function buildSearchReply(results, query, usedPrefix) {
  const lines = [
    '*Hasil Pencarian XNXX*',
    '',
    `- Kata Kunci : \`${query}\``,
    `- Ditemukan : \`${results.length}\` video`,
    ''
  ]

  results.forEach((item, idx) => {
    lines.push(`*${idx + 1}. ${item.title}*`)
    lines.push(`- Durasi : \`${item.duration}\` | Kualitas : \`${item.resolution}\` | Tayangan : \`${item.views}\``)
    lines.push(`- Tautan : ${item.url}`)
    lines.push('')
  })

  lines.push('*Cara Mengunduh:*')
  lines.push(`\`${usedPrefix}xnxx <tautan>\``)
  return lines.join('\n').trim()
}

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  // 1. GUARD AKSES — periksa kebijakan NSFW global, grup, dan chat pribadi sebelum proses apa pun.
  const config = getConfig()
  if (config.nsfw?.enabled === false) {
    return await m.reply(
      `*Fitur NSFW Dinonaktifkan*\n\n` +
      `Fitur NSFW saat ini dinonaktifkan secara global oleh pemilik bot.`
    )
  }

  if (m.isGroup && !store.isChatNsfwEnabled(m.chat)) {
    return await m.reply(
      `*NSFW Nonaktif di Grup Ini*\n\n` +
      `Fitur NSFW belum diaktifkan untuk grup ini.\n` +
      `Admin grup atau pemilik bot dapat mengaktifkannya dengan perintah:\n` +
      `- \`${usedPrefix}nsfw on\``
    )
  }

  if (m.isPrivate && config.nsfw?.allowPrivate === false && !m.isOwner) {
    return await m.reply(
      `*Akses NSFW Dibatasi*\n\n` +
      `Penggunaan fitur NSFW di chat pribadi saat ini dinonaktifkan untuk non-pemilik.`
    )
  }

  const cleanText = (text || '').trim()
  const cmd = String(command || '').toLowerCase()

  // 2. GUARD INPUT — tampilkan panduan penggunaan ketika argumen kosong.
  if (!cleanText) {
    return await m.reply(
      `*Pencarian & Pengunduh XNXX*\n\n` +
      `Mencari video atau mengunduh video MP4 kualitas terbaik (maksimal \`${MAX_VIDEO_MB}\` MB) dari XNXX.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}xnxx <kata_kunci>\` : Cari 8 video teratas\n` +
      `- \`${usedPrefix}xnxx <tautan>\` : Unduh video MP4 HD/SD\n` +
      `- \`${usedPrefix}xnxx mp3 <tautan>\` : Ekstrak audio MP3 saja\n` +
      `- \`${usedPrefix}xnxxsearch <kata_kunci>\` / \`${usedPrefix}xnxxdl <tautan>\`\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}xnxx japanese\`\n` +
      `- \`${usedPrefix}xnxx https://www.xnxx.com/video-abc123/judul\``
    )
  }

  // 3. VALIDATE — pisahkan mode eksplisit (mp3/search/dl) dan validasi domain tautan.
  const firstTok = String(args[0] || '').trim().toLowerCase()
  const restText = args.slice(1).join(' ').trim()

  if (cmd === 'xnxxsearch') {
    const results = await searchXnxx(cleanText, { limit: 8 })
    if (results.length === 0) {
      return await m.reply(
        `*Hasil Tidak Ditemukan*\n\n` +
        `Tidak ada video XNXX yang cocok dengan kata kunci \`${cleanText}\`.`
      )
    }
    return await m.reply(buildSearchReply(results, cleanText, usedPrefix))
  }

  const wantMp3Only = firstTok === 'mp3'
  const rawTarget = wantMp3Only ? restText : cleanText

  if (wantMp3Only && !rawTarget) {
    return await m.reply(
      `*Tautan XNXX Diperlukan*\n\n` +
      `Mode \`mp3\` wajib diikuti tautan video XNXX.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} mp3 <tautan>\``
    )
  }

  const targetIsUrl = isXnxxUrl(rawTarget)
  if (cmd === 'xnxxdl' && !targetIsUrl) {
    return await m.reply(
      `*Tautan Tidak Valid*\n\n` +
      `Masukan \`${rawTarget}\` bukan tautan video XNXX yang valid.\n\n` +
      `*Domain Didukung:*\n` +
      `- \`xnxx.com\`, \`xnxx.tv\`, \`xnxx2.com\`, \`xnxx3.com\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://www.xnxx.com/video-abc123/judul\``
    )
  }

  if (!targetIsUrl) {
    if (wantMp3Only || URL_LIKE_RE.test(rawTarget)) {
      return await m.reply(
        `*Tautan Tidak Valid*\n\n` +
        `Masukan \`${rawTarget}\` bukan tautan domain XNXX yang valid.\n\n` +
        `*Domain Didukung:*\n` +
        `- \`xnxx.com\`, \`xnxx.tv\`, \`xnxx2.com\`, \`xnxx3.com\``
      )
    }

    const results = await searchXnxx(cleanText, { limit: 8 })
    if (results.length === 0) {
      return await m.reply(
        `*Hasil Tidak Ditemukan*\n\n` +
        `Tidak ada video XNXX yang cocok dengan kata kunci \`${cleanText}\`.`
      )
    }
    return await m.reply(buildSearchReply(results, cleanText, usedPrefix))
  }

  // 4. WORK & DELIVER — resolusi stream video XNXX dan kirim MP4 HD (atau MP3 jika diminta eksplisit).
  const videoInfo = await resolveXnxxVideo(rawTarget)
  const dl = await downloadXnxxVideo(videoInfo, { maxBytes: MAX_VIDEO_MB * 1024 * 1024 })

  if (wantMp3Only) {
    const audioOk = await hasAudioStream(dl.buffer)
    if (!audioOk) {
      return await m.reply(
        `*Audio Tidak Tersedia*\n\n` +
        `Video tersebut tidak memiliki trek audio untuk diekstrak ke \`MP3\`.`
      )
    }
    const mp3 = await convertBufferToMp3(dl.buffer)
    return await conn.sendMessage(
      m.chat,
      {
        audio: mp3.buffer,
        mimetype: 'audio/mpeg',
        fileName: `${sanitizeFileName(videoInfo.title)}.mp3`,
        ptt: false
      },
      { quoted: m }
    )
  }

  const { hasAudio: _hasAudio, ...videoMeta } = await probeVideoMetadata(dl.buffer)
  const sizeMb = (dl.sizeBytes / (1024 * 1024)).toFixed(1)
  const caption =
    `*XNXX*\n\n` +
    `- Kualitas : \`${dl.quality}\`\n` +
    `- Ukuran : \`${sizeMb} MB\`\n\n` +
    `${videoInfo.title}`

  return await conn.sendMessage(
    m.chat,
    {
      video: dl.buffer,
      hd: true,
      mimetype: 'video/mp4',
      ...videoMeta,
      caption
    },
    { quoted: m }
  )
}

handler.help = ['xnxx <kata_kunci>', 'xnxx <tautan>', 'xnxx mp3 <tautan>']
handler.tags = ['downloader']
handler.command = ['xnxx', 'xnxxsearch', 'xnxxdl']

export default handler

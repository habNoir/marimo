/**
 * @file plugins/downloader/youtube.js
 * Unified YouTube search and HD MP4 / MP3 downloader supporting !yt, !yts, !ytmp3, !ytmp4, and !play.
 */

import { probeVideoMetadata } from '../../utils/myfunction.js'
import {
  fetchMediaBatchSafe,
  sendInteractiveSlideCarousel
} from '../../utils/mediaDelivery.js'
import {
  MAX_VIDEO_DURATION_SEC,
  MAX_AUDIO_DURATION_SEC,
  extractYouTubeVideoId,
  formatDurationClock,
  searchYouTube,
  resolveYouTubeDownload
} from '../../utils/youtubeService.js'

const VALID_MODES = ['mp3', 'mp4']
const URL_LIKE_RE = /^(?:https?:\/\/|www\.|m\.|music\.|youtube\.com\/|youtu\.be\/)/i

function sanitizeFileName(raw, fallback = 'youtube_audio') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  return cleaned || fallback
}

function buildSearchResultReply(results, query, usedPrefix) {
  const lines = [
    '*Hasil Pencarian YouTube*',
    '',
    `- Kata Kunci : \`${query}\``,
    `- Ditemukan : \`${results.length}\` video`,
    ''
  ]

  results.forEach((item, idx) => {
    const durLabel = item.isLive ? 'LIVE' : item.durationText || formatDurationClock(item.durationSec)
    lines.push(`*${idx + 1}. ${item.title}*`)
    lines.push(`- Kanal : \`${item.author}\` | Durasi : \`${durLabel}\` | Tayangan : \`${item.viewsText}\``)
    lines.push(`- Tautan : ${item.url}`)
    lines.push('')
  })

  lines.push('*Unduh Hasil:*')
  lines.push(`- Video + Audio : \`${usedPrefix}yt <tautan>\``)
  lines.push(`- Audio MP3 : \`${usedPrefix}yt mp3 <tautan>\``)
  return lines.join('\n').trim()
}

async function deliverSearchResults(conn, m, results, query, usedPrefix) {
  const withThumbs = await fetchMediaBatchSafe(
    results.map((item) => ({
      ...item,
      type: 'image',
      url: item.thumbnail || `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`,
      videoUrl: item.url
    })),
    { signal: AbortSignal.timeout(12000) }
  )

  if (withThumbs.length >= 2) {
    const slides = withThumbs.map((item, idx) => {
      const durLabel = item.isLive ? 'LIVE' : (item.durationText || formatDurationClock(item.durationSec))
      return {
        type: 'image',
        buffer: item.buffer,
        title: `${idx + 1}. ${item.title}`.slice(0, 60),
        caption:
          `*${item.title}*\n` +
          `- Kanal : \`${item.author}\`\n` +
          `- Durasi : \`${durLabel}\` | Tayangan : \`${item.viewsText}\``,
        quickReplies: item.isLive
          ? [{ text: 'Info Video', id: `${usedPrefix}yt ${item.videoUrl}` }]
          : [
              { text: 'Unduh MP4', id: `${usedPrefix}yt mp4 ${item.videoUrl}` },
              { text: 'Unduh MP3', id: `${usedPrefix}yt mp3 ${item.videoUrl}` }
            ]
      }
    })

    return await sendInteractiveSlideCarousel(conn, m, slides, {
      text:
        `*Hasil Pencarian YouTube*\n\n` +
        `- Kata Kunci : \`${query}\`\n` +
        `- Ditemukan : \`${slides.length}\` video\n` +
        `Geser kartu lalu tekan tombol untuk mengunduh langsung.`
    })
  }

  return await m.reply(buildSearchResultReply(results, query, usedPrefix))
}

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  const cleanText = (text || '').trim()
  const cmd = String(command || '').toLowerCase()

  // 1. GUARD — tampilkan panduan penggunaan ketika input kosong.
  if (!cleanText) {
    return await m.reply(
      `*Pencarian & Pengunduh YouTube*\n\n` +
      `Cari video YouTube maupun unduh video kualitas HD dan audio MP3 dalam satu perintah.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}yt <tautan>\` : Unduh video HD + audio \`MP3\`\n` +
      `- \`${usedPrefix}yt mp3 <tautan>\` / \`${usedPrefix}ytmp3 <tautan>\` : Audio \`MP3\` saja\n` +
      `- \`${usedPrefix}yt mp4 <tautan>\` / \`${usedPrefix}ytmp4 <tautan>\` : Video HD saja\n` +
      `- \`${usedPrefix}yts <kata_kunci>\` / \`${usedPrefix}yt <kata_kunci>\` : Cari 6 video teratas\n` +
      `- \`${usedPrefix}play <judul_lagu>\` : Unduh langsung audio \`MP3\` teratas\n\n` +
      `*Ketentuan:*\n` +
      `- Video maksimal \`30\` menit dan ukuran \`95\` MB\n` +
      `- Audio \`MP3\` maksimal \`60\` menit dan ukuran \`60\` MB\n` +
      `- Siaran langsung tidak didukung untuk unduhan\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}yts lofi chill beats\`\n` +
      `- \`${usedPrefix}play never gonna give you up\`\n` +
      `- \`${usedPrefix}yt https://youtu.be/dQw4w9WgXcQ\``
    )
  }

  // 2. VALIDATE — pisahkan alur pencarian (!yts / !yt search / non-URL), !play, dan unduhan tautan (!yt / !ytmp3 / !ytmp4).
  const firstTok = String(args[0] || '').trim().toLowerCase()
  const restText = args.slice(1).join(' ').trim()

  if (cmd === 'yts' || ((cmd === 'yt' || cmd === 'youtube') && (firstTok === 'search' || firstTok === 'cari'))) {
    const query = cmd === 'yts' ? cleanText : restText
    if (!query) {
      return await m.reply(
        `*Kata Kunci Diperlukan*\n\n` +
        `Masukkan judul atau kata kunci video YouTube yang ingin dicari.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command}${cmd === 'yts' ? '' : ` ${firstTok}`} <kata_kunci>\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}yts lofi hip hop\``
      )
    }
    const results = await searchYouTube(query, { limit: 6 })
    if (results.length === 0) {
      return await m.reply(
        `*Hasil Tidak Ditemukan*\n\n` +
        `Tidak ada video YouTube yang cocok dengan kata kunci \`${query}\`.`
      )
    }
    return await deliverSearchResults(conn, m, results, query, usedPrefix)
  }

  if (cmd === 'play') {
    const parsedDirect = extractYouTubeVideoId(cleanText)
    if (!parsedDirect && URL_LIKE_RE.test(cleanText)) {
      return await m.reply(
        `*Tautan YouTube Tidak Valid*\n\n` +
        `Masukan \`${cleanText}\` bukan tautan video YouTube yang valid.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} <judul_lagu|tautan_yt>\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} never gonna give you up\``
      )
    }

    let targetUrl = parsedDirect?.canonicalUrl || ''
    if (!targetUrl) {
      const candidates = await searchYouTube(cleanText, { limit: 6 })
      const nonLive = candidates.filter((item) => !item.isLive)
      if (nonLive.length === 0) {
        return await m.reply(
          `*Lagu Tidak Ditemukan*\n\n` +
          `Tidak ditemukan hasil video YouTube non-live untuk \`${cleanText}\`.`
        )
      }
      const fitting = nonLive.find((item) => item.durationSec === 0 || item.durationSec <= MAX_AUDIO_DURATION_SEC)
      if (!fitting) {
        return await m.reply(
          `*Durasi Audio Melebihi Batas*\n\n` +
          `Hasil pencarian untuk \`${cleanText}\` seluruhnya berdurasi melebihi batas \`60\` menit.\n` +
          `- Hasil Teratas : \`${nonLive[0].durationText}\``
        )
      }
      targetUrl = fitting.url
    }

    const res = await resolveYouTubeDownload(targetUrl, { mode: 'mp3' })
    const durLabel = res.durationSec > 0 ? formatDurationClock(res.durationSec) : '-'
    await m.reply(
      `*Pemutar Audio YouTube*\n\n` +
      `- Judul : \`${res.title}\`\n` +
      `- Kanal : \`${res.author}\`\n` +
      `- Durasi : \`${durLabel}\`\n` +
      `- Format : \`MP3\`\n` +
      `- Tautan : ${res.url}`
    )
    return await conn.sendMessage(
      m.chat,
      {
        audio: res.audioBuffer,
        mimetype: 'audio/mpeg',
        fileName: `${sanitizeFileName(res.audioTitle || res.title)}.mp3`,
        ptt: false
      },
      { quoted: m }
    )
  }

  let explicitMode = cmd === 'ytmp3' ? 'mp3' : cmd === 'ytmp4' ? 'mp4' : null
  let rawUrl = cleanText

  if (!explicitMode && VALID_MODES.includes(firstTok)) {
    explicitMode = firstTok
    rawUrl = restText
    if (!rawUrl) {
      return await m.reply(
        `*Tautan YouTube Diperlukan*\n\n` +
        `Mode \`${explicitMode}\` wajib diikuti tautan video YouTube.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} ${explicitMode} <tautan>\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${explicitMode} https://youtu.be/dQw4w9WgXcQ\``
      )
    }
  } else if (!explicitMode && args.length >= 2) {
    const possibleUrl = args.find((tok) => extractYouTubeVideoId(tok) || URL_LIKE_RE.test(tok))
    if (possibleUrl && firstTok !== possibleUrl.toLowerCase()) {
      const badMode = args.filter((tok) => tok !== possibleUrl).join(' ')
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${badMode}\` tidak dikenali.\n` +
        `Mode opsional yang tersedia hanya \`mp3\` atau \`mp4\`.\n\n` +
        `*Contoh:*\n` +
        `- \`${usedPrefix}${command} ${possibleUrl}\`\n` +
        `- \`${usedPrefix}${command} mp3 ${possibleUrl}\``
      )
    }
  }

  const parsedUrl = extractYouTubeVideoId(rawUrl)
  if (!parsedUrl) {
    if (!explicitMode && !URL_LIKE_RE.test(cleanText)) {
      const results = await searchYouTube(cleanText, { limit: 6 })
      if (results.length === 0) {
        return await m.reply(
          `*Hasil Tidak Ditemukan*\n\n` +
          `Tidak ada video YouTube yang cocok dengan kata kunci \`${cleanText}\`.`
        )
      }
      return await deliverSearchResults(conn, m, results, cleanText, usedPrefix)
    }

    return await m.reply(
      `*Tautan YouTube Tidak Valid*\n\n` +
      `Masukan \`${rawUrl}\` bukan tautan video YouTube yang valid.\n\n` +
      `*Format Didukung:*\n` +
      `- \`https://www.youtube.com/watch?v=...\`\n` +
      `- \`https://youtu.be/...\`\n` +
      `- \`https://music.youtube.com/watch?v=...\``
    )
  }

  const mode = explicitMode || 'both'

  // 3. WORK — unduh video HD / audio MP3 dengan validasi batas 30m/95MB dan 60m/60MB.
  const dl = await resolveYouTubeDownload(parsedUrl.canonicalUrl, { mode })
  const durLabel = dl.durationSec > 0 ? formatDurationClock(dl.durationSec) : '-'
  const audioFileName = `${sanitizeFileName(dl.audioTitle || dl.title)}.mp3`

  // 4. DELIVER — kirim media HD dan/atau audio MP3 sesuai mode.
  if (mode === 'mp3') {
    await m.reply(
      `*YouTube Audio*\n\n` +
      `- Judul : \`${dl.title}\`\n` +
      `- Kanal : \`${dl.author}\`\n` +
      `- Durasi : \`${durLabel}\`\n` +
      `- Audio : \`MP3\``
    )
    return await conn.sendMessage(
      m.chat,
      {
        audio: dl.audioBuffer,
        mimetype: 'audio/mpeg',
        fileName: audioFileName,
        ptt: false
      },
      { quoted: m }
    )
  }

  const { hasAudio, ...videoMeta } = await probeVideoMetadata(dl.videoBuffer)
  const captionLines = [
    '*YouTube*',
    '',
    `- Kanal : \`${dl.author}\``,
    `- Durasi : \`${durLabel}\``,
    '- Media : `Video HD`',
    ...(mode === 'both' && dl.audioBuffer ? ['- Audio : `MP3`'] : []),
    '',
    dl.title
  ]

  const videoSend = await conn.sendMessage(
    m.chat,
    {
      video: dl.videoBuffer,
      hd: true,
      mimetype: dl.videoMime || 'video/mp4',
      ...videoMeta,
      caption: captionLines.join('\n')
    },
    { quoted: m }
  )

  if (mode === 'both' && dl.audioBuffer && (hasAudio || dl.audioBuffer.length > 0)) {
    return await conn.sendMessage(
      m.chat,
      {
        audio: dl.audioBuffer,
        mimetype: 'audio/mpeg',
        fileName: audioFileName,
        ptt: false
      },
      { quoted: m }
    )
  }

  return videoSend
}

handler.help = [
  'yt <tautan|kata_kunci>',
  'yt mp3 <tautan>',
  'yt mp4 <tautan>',
  'yts <kata_kunci>',
  'play <judul>'
]
handler.tags = ['downloader']
handler.command = ['yt', 'youtube', 'yts', 'ytmp3', 'ytmp4', 'play']

export default handler

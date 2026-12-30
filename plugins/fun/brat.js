/**
 * @file plugins/fun/brat.js
 * Unified Brat sticker maker supporting static and animated modes with white, green, and black themes.
 */

import { renderBratStatic, renderBratAnimated } from '../../utils/bratRenderer.js'

const THEME_ALIASES = {
  white: 'white',
  putih: 'white',
  green: 'green',
  hijau: 'green',
  black: 'black',
  hitam: 'black'
}

const ANIM_TOKENS = new Set(['vid', 'anim', 'gif'])
const MAX_STATIC_LEN = 100
const MAX_ANIMATED_LEN = 80

const handler = async (m, { conn, args, text, usedPrefix, command }) => {
  const cleanText = (text || '').trim()

  // 1. GUARD — tampilkan panduan lengkap ketika input kosong.
  if (!cleanText) {
    return await m.reply(
      `*Stiker Brat*\n\n` +
      `Ubah teks menjadi stiker bergaya Brat statis maupun animasi secara lokal.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}brat <teks>\` : Stiker statis tema putih\n` +
      `- \`${usedPrefix}brat <tema> <teks>\` : Pilih tema (\`white\`, \`green\`, \`black\`)\n` +
      `- \`${usedPrefix}brat vid [tema] <teks>\` : Stiker animasi WebP\n\n` +
      `*Tema Tersedia:*\n` +
      `- \`white\` / \`putih\` (latar putih, teks hitam)\n` +
      `- \`green\` / \`hijau\` (latar hijau Brat, teks hitam)\n` +
      `- \`black\` / \`hitam\` (latar hitam, teks putih)\n\n` +
      `*Ketentuan:*\n` +
      `- Mode statis maksimal \`${MAX_STATIC_LEN}\` karakter\n` +
      `- Mode animasi maksimal \`${MAX_ANIMATED_LEN}\` karakter\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}brat halo dunia\`\n` +
      `- \`${usedPrefix}brat green anak muda\`\n` +
      `- \`${usedPrefix}brat vid uang besar tidak datang bersih\``
    )
  }

  // 2. VALIDATE — uraikan mode (statis/animasi), tema opsional, dan panjang teks.
  const cmdLower = String(command || '').toLowerCase()
  let isAnimated = cmdLower === 'bratvid' || cmdLower === 'brat2'
  let theme = 'white'
  let seenMode = isAnimated
  let seenTheme = false

  const tokens = Array.isArray(args) && args.length > 0 ? [...args] : cleanText.split(/\s+/)
  while (tokens.length > 0) {
    const head = tokens[0].toLowerCase()
    if (!seenMode && ANIM_TOKENS.has(head)) {
      isAnimated = true
      seenMode = true
      tokens.shift()
      continue
    }
    if (!seenTheme && THEME_ALIASES[head]) {
      theme = THEME_ALIASES[head]
      seenTheme = true
      tokens.shift()
      continue
    }
    break
  }

  const contentText = tokens.join(' ').trim()
  if (!contentText) {
    return await m.reply(
      `*Teks Diperlukan*\n\n` +
      `Masukkan teks yang ingin dijadikan stiker setelah opsi mode atau tema.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} ${isAnimated ? 'vid ' : ''}${theme !== 'white' ? `${theme} ` : ''}<teks>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${isAnimated ? 'vid ' : ''}${theme !== 'white' ? `${theme} ` : ''}halo dunia\``
    )
  }

  const maxLen = isAnimated ? MAX_ANIMATED_LEN : MAX_STATIC_LEN
  if (contentText.length > maxLen) {
    return await m.reply(
      `*Teks Terlalu Panjang*\n\n` +
      `Panjang teks maksimal untuk mode ${isAnimated ? 'animasi' : 'statis'} adalah \`${maxLen}\` karakter.\n` +
      `- Input kamu : \`${contentText.length}\` karakter\n` +
      `- Kelebihan : \`${contentText.length - maxLen}\` karakter`
    )
  }

  // 3. WORK — render stiker WebP Brat menggunakan renderer lokal.
  const stickerBuffer = isAnimated
    ? await renderBratAnimated(contentText, { theme })
    : await renderBratStatic(contentText, { theme })

  // 4. DELIVER — kirim hasil stiker WebP langsung ke chat.
  return await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m })
}

handler.help = ['brat <teks>', 'brat vid <teks>', 'brat green <teks>']
handler.tags = ['fun']
handler.command = ['brat', 'bratvid', 'brat2']

export default handler

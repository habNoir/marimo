/**
 * @file plugins/group/edit.js
 * Edits the text of a quoted message sent by the bot.
 */

import { buildQuotedEditKey } from '../../utils/groupHelper.js'

const handler = async (m, { conn, text, command, usedPrefix }) => {
  // 1. Guard: require replying to a bot message with replacement text.
  if (!m.quoted || !text || !text.trim()) {
    return await m.reply(
      `*Edit Pesan Bot*\n\n` +
      `Balas pesan yang dikirim oleh bot lalu tulis teks penggantinya.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <teks baru>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} Pengumuman diperbarui pukul 19.00 WIB\``
    )
  }

  // 2. Validate: in groups, require admin or owner; verify target message belongs to bot.
  if (m.isGroup && !m.isAdmin && !m.isOwner) {
    return await m.reply(
      `*Izin Diperlukan*\n\n` +
      `Hanya admin grup atau pemilik bot yang dapat mengedit pesan bot di dalam grup.`
    )
  }

  const built = buildQuotedEditKey(m)
  if (!built.ok) {
    return await m.reply(
      `*Tidak Dapat Mengedit Pesan*\n\n` +
      `WhatsApp hanya mengizinkan pengeditan pada pesan teks yang dikirim oleh bot sendiri.`
    )
  }

  // 3. Work & 4. Deliver: apply WhatsApp protocol message edit.
  await conn.sendMessage(m.chat, {
    text: text.trim(),
    edit: built.key
  })
}

handler.help = ['edit <teks baru> (balas pesan bot)']
handler.tags = ['group']
handler.command = ['edit']

export default handler

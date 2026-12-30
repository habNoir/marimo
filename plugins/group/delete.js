/**
 * @file plugins/group/delete.js
 * Deletes a quoted message (own bot message anywhere, or any group member message when bot is admin).
 */

import { buildQuotedDeleteKey } from '../../utils/groupHelper.js'

const handler = async (m, { conn, command, usedPrefix }) => {
  // 1. Guard: require replying to the target message.
  if (!m.quoted) {
    return await m.reply(
      `*Hapus Pesan*\n\n` +
      `Balas pesan yang ingin dihapus dengan \`${usedPrefix}${command}\`.\n` +
      `Di dalam grup, menghapus pesan anggota lain memerlukan hak admin grup dan bot sebagai admin.`
    )
  }

  const built = buildQuotedDeleteKey(m)
  if (!built) {
    return await m.reply(
      `*Pesan Tidak Dapat Dihapus*\n\n` +
      `Identitas pesan yang dibalas tidak valid atau tidak lengkap.`
    )
  }

  // 2. Validate: check admin privileges when deleting another member's message.
  if (!built.isFromBot) {
    if (!m.isGroup) {
      return await m.reply(
        `*Tidak Diizinkan*\n\n` +
        `Di chat pribadi, bot hanya dapat menghapus pesan yang dikirim oleh bot sendiri.`
      )
    }
    if (!m.isAdmin && !m.isOwner) {
      return await m.reply(
        `*Izin Diperlukan*\n\n` +
        `Hanya admin grup yang dapat menghapus pesan anggota lain.`
      )
    }
    if (!m.isBotAdmin) {
      return await m.reply(
        `*Izin Bot Diperlukan*\n\n` +
        `Jadikan bot sebagai admin grup terlebih dahulu untuk menghapus pesan anggota lain.`
      )
    }
  } else if (m.isGroup && !m.isAdmin && !m.isOwner) {
    return await m.reply(
      `*Izin Diperlukan*\n\n` +
      `Hanya admin grup atau pemilik bot yang dapat menghapus pesan bot di grup.`
    )
  }

  // 3. Work & 4. Deliver: dispatch protocol delete directly.
  await conn.sendMessage(m.chat, { delete: built.key })
}

handler.help = ['del (balas pesan)', 'delete (balas pesan)']
handler.tags = ['group']
handler.command = ['del', 'delete']

export default handler

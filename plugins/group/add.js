/**
 * @file plugins/group/add.js
 * Adds one or more users to a group by phone number, handling privacy-restricted 403 responses cleanly.
 */

import {
  extractAddPhoneJids,
  safeAddGroupParticipants
} from '../../utils/groupHelper.js'

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const phoneJids = extractAddPhoneJids(m, args)

  // 1. Guard: require at least one valid phone number.
  if (phoneJids.length === 0) {
    return await m.reply(
      `*Tambah Anggota Grup*\n\n` +
      `Masukkan satu atau beberapa nomor telepon yang ingin ditambahkan ke grup.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <nomor>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} 6281234567890\`\n` +
      `\`${usedPrefix}${command} 08123456789 6289876543210\``
    )
  }

  // 2. Validate: cap batch size to avoid WhatsApp rate-limits.
  if (phoneJids.length > 10) {
    return await m.reply(
      `*Terlalu Banyak Target*\n\n` +
      `Maksimal \`10\` nomor dalam satu kali perintah untuk mencegah pembatasan WhatsApp.`
    )
  }

  // 3. Work: add participants and inspect status codes.
  const summary = await safeAddGroupParticipants(conn, m.chat, phoneJids)

  // 4. Deliver: clear per-status report.
  const lines = [`*Hasil Tambah Anggota*`, ``]

  if (summary.added.length > 0) {
    lines.push(`- Ditambahkan : ${summary.added.map((n) => `\`+${n}\``).join(', ')}`)
  }
  if (summary.alreadyInGroup.length > 0) {
    lines.push(`- Sudah di Grup : ${summary.alreadyInGroup.map((n) => `\`+${n}\``).join(', ')}`)
  }
  if (summary.privacyRestricted.length > 0) {
    lines.push(
      `- Dibatasi Privasi : ${summary.privacyRestricted.map((p) => `\`+${p.num}\``).join(', ')}`
    )
  }
  if (summary.notFound.length > 0) {
    lines.push(`- Tidak Terdaftar : ${summary.notFound.map((p) => `\`+${p.num}\``).join(', ')}`)
  }
  if (summary.otherFailed.length > 0) {
    lines.push(
      `- Gagal Lainnya : ${summary.otherFailed.map((p) => `\`+${p.num}\` (\`${p.status}\`)`).join(', ')}`
    )
  }
  if (summary.inviteLink) {
    lines.push(``)
    lines.push(`*Tautan Undangan (untuk nomor berprivasi):*`)
    lines.push(summary.inviteLink)
  }

  return await m.reply(lines.join('\n'))
}

handler.help = ['add <nomor...>']
handler.tags = ['group']
handler.command = ['add', 'invite']
handler.group = true
handler.admin = true
handler.botAdmin = true

export default handler

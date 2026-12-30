/**
 * @file plugins/group/kick.js
 * Removes one or more non-admin members from a group via reply, mention, or phone number.
 */

import {
  resolveGroupTargets,
  safeModifyGroupParticipants
} from '../../utils/groupHelper.js'

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const targets = await resolveGroupTargets(conn, m, args, m.groupMetadata)

  // 1. Guard: show usage instructions when no target is given.
  if (targets.length === 0) {
    return await m.reply(
      `*Keluarkan Anggota Grup*\n\n` +
      `Keluarkan anggota grup melalui balasan pesan, mention, atau nomor telepon.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} @user\`\n` +
      `\`${usedPrefix}${command} 6281234567890\`\n` +
      `Atau balas pesan anggota dengan \`${usedPrefix}${command}\`.`
    )
  }

  // 2. Validate: filter out protected targets (bot, owner, group admins, non-members).
  const removable = []
  const skipped = []

  for (const t of targets) {
    const label = (t.pnJid || t.jid).split('@')[0]
    if (!t.participant) {
      skipped.push(`- \`${label}\` : Bukan anggota grup ini`)
    } else if (t.isProtected) {
      skipped.push(`- \`${label}\` : Pemilik atau bot dilindungi`)
    } else if (t.isGroupAdmin) {
      skipped.push(`- \`${label}\` : Admin grup (turunkan terlebih dahulu)`)
    } else {
      removable.push(t)
    }
  }

  if (removable.length === 0) {
    return await m.reply(
      `*Tidak Dapat Mengeluarkan Target*\n\n` +
      `${skipped.join('\n')}`
    )
  }

  // 3. Work: execute participant removal on WhatsApp.
  const jids = removable.map((t) => t.jid)
  const results = await safeModifyGroupParticipants(conn, m.chat, jids, 'remove')

  const removedList = []
  const failedList = []
  for (const r of results) {
    const num = String(r.jid || '').split('@')[0]
    if (String(r.status || '200') === '200') {
      removedList.push(`\`+${num}\``)
    } else {
      failedList.push(`- \`+${num}\` (kode \`${r.status}\`)`)
    }
  }

  // 4. Deliver: structured summary.
  const lines = [`*Anggota Dikeluarkan*`, ``]
  if (removedList.length > 0) {
    lines.push(`- Berhasil : ${removedList.join(', ')}`)
  }
  if (failedList.length > 0) {
    lines.push(`- Gagal :\n${failedList.join('\n')}`)
  }
  if (skipped.length > 0) {
    lines.push(`\n*Dilewati:*\n${skipped.join('\n')}`)
  }

  return await m.reply(lines.join('\n'))
}

handler.help = ['kick <@user|nomor|reply>']
handler.tags = ['group']
handler.command = ['kick', 'remove']
handler.group = true
handler.admin = true
handler.botAdmin = true

export default handler

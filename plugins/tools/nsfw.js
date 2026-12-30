/**
 * @file plugins/tools/nsfw.js
 * Group NSFW toggle command restricting adult downloader plugins per group by Admin or Owner.
 */

import store from '../../utils/store.js'
import { getConfig } from '../../utils/myfunction.js'

const ON_TOKENS = new Set(['on', 'aktif', 'enable', '1', 'true'])
const OFF_TOKENS = new Set(['off', 'nonaktif', 'disable', '0', 'false'])

const handler = async (m, { args, usedPrefix, command }) => {
  const config = getConfig()
  if (config.nsfw?.enabled === false) {
    return await m.reply(
      `*Fitur NSFW Dinonaktifkan*\n\n` +
      `Fitur NSFW saat ini dinonaktifkan secara global oleh pemilik bot.`
    )
  }

  const sub = String(args[0] || '').trim().toLowerCase()
  const currentEnabled = store.isChatNsfwEnabled(m.chat)

  // 1. GUARD — tampilkan status NSFW grup saat ini dan panduan penggunaan ketika kosong atau status.
  if (!sub || sub === 'status') {
    return await m.reply(
      `*Pengaturan NSFW Grup*\n\n` +
      `Mengatur izin penggunaan perintah konten dewasa (seperti \`${usedPrefix}xnxx\`) di grup ini.\n\n` +
      `- Status Saat Ini : \`${currentEnabled ? 'Aktif' : 'Nonaktif'}\`\n\n` +
      `*Format (Khusus Admin / Pemilik):*\n` +
      `- \`${usedPrefix}${command} on\` : Aktifkan fitur NSFW di grup ini\n` +
      `- \`${usedPrefix}${command} off\` : Nonaktifkan fitur NSFW di grup ini\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} on\``
    )
  }

  // 2. VALIDATE — tolak opsi tidak dikenal sebelum memeriksa izin perubahan.
  const isEnable = ON_TOKENS.has(sub)
  const isDisable = OFF_TOKENS.has(sub)
  if (!isEnable && !isDisable) {
    return await m.reply(
      `*Mode Tidak Valid*\n\n` +
      `Opsi \`${sub}\` tidak dikenali untuk \`${usedPrefix}${command}\`.\n\n` +
      `*Opsi Valid:*\n` +
      `- \`on\` / \`aktif\`\n` +
      `- \`off\` / \`nonaktif\`\n` +
      `- \`status\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} on\``
    )
  }

  if (!m.isAdmin && !m.isOwner) {
    return await m.reply(
      `*Izin Admin Diperlukan*\n\n` +
      `Hanya admin grup atau pemilik bot yang dapat mengubah mode NSFW pada grup ini.`
    )
  }

  // 3. WORK — simpan pembaruan status NSFW grup ke SQLite dan RAM cache.
  const targetState = Boolean(isEnable)
  const saved = store.setChatNsfw(m.chat, targetState)

  // 4. DELIVER — konfirmasi status terbaru kepada pengguna.
  return await m.reply(
    `*Mode NSFW Grup Diperbarui*\n\n` +
    `- Grup : \`${m.groupMetadata?.subject || m.chat}\`\n` +
    `- Status NSFW : \`${saved ? 'Aktif' : 'Nonaktif'}\`\n\n` +
    (saved
      ? `Anggota grup sekarang dapat menggunakan \`${usedPrefix}xnxx\` di grup ini.`
      : `Seluruh perintah NSFW diblokir di grup ini sampai diaktifkan kembali.`)
  )
}

handler.help = ['nsfw', 'nsfw on', 'nsfw off']
handler.tags = ['tools']
handler.command = ['nsfw']
handler.group = true

export default handler

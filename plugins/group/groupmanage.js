/**
 * @file plugins/group/groupmanage.js
 * Complete group permission, metadata, member role, invite link, mention, and reaction-moderation manager.
 */

import store from '../../utils/store.js'
import { invalidateGroupCache } from '../../handler.js'
import { downloadMedia } from '../../utils/myfunction.js'
import {
  EPHEMERAL_PRESETS,
  formatEphemeralDuration,
  resolveGroupTargets,
  safeModifyGroupParticipants,
  safeListJoinRequests,
  safeUpdateJoinRequests
} from '../../utils/groupHelper.js'

const VALID_ACTIONS = [
  'info',
  'open',
  'buka',
  'close',
  'tutup',
  'lock',
  'kunci',
  'unlock',
  'bukakunci',
  'memberadd',
  'approve',
  'ephemeral',
  'disappearing',
  'promote',
  'demote',
  'setname',
  'setdesc',
  'setpp',
  'link',
  'revoke',
  'hidetag',
  'tagall',
  'reactmod',
  'reactdel',
  'reactkick',
  'requests',
  'approveall',
  'rejectall'
]

const BOT_ADMIN_ACTIONS = new Set([
  'open',
  'buka',
  'close',
  'tutup',
  'lock',
  'kunci',
  'unlock',
  'bukakunci',
  'memberadd',
  'approve',
  'ephemeral',
  'disappearing',
  'promote',
  'demote',
  'setname',
  'setdesc',
  'setpp',
  'link',
  'revoke',
  'requests',
  'approveall',
  'rejectall'
])

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  const cmd = String(command || '').toLowerCase()
  let action = String(args[0] || '').trim().toLowerCase()
  let restArgs = args.slice(1)
  let restText = restArgs.join(' ').trim()

  // Direct shortcut aliases so admins can type !open, !close, !promote, !demote, !hidetag, !tagall, !linkgc directly.
  const aliasMap = {
    open: 'open',
    close: 'close',
    promote: 'promote',
    demote: 'demote',
    hidetag: 'hidetag',
    tagall: 'tagall',
    linkgc: 'link',
    setname: 'setname',
    setdesc: 'setdesc',
    setppgc: 'setpp',
    reactmod: 'reactmod'
  }
  if (aliasMap[cmd]) {
    action = aliasMap[cmd]
    restArgs = args
    restText = String(text || '').trim()
  }

  // 1. Guard: display full group permission & command guide.
  if (!action) {
    return await m.reply(
      `*Manajemen Grup & Perizinan*\n\n` +
      `Atur seluruh perizinan grup, anggota, tautan undangan, dan moderasi reaksi langsung dari perintah.\n\n` +
      `*Perizinan Grup:*\n` +
      `- \`${usedPrefix}group info\` : Lihat status semua perizinan grup\n` +
      `- \`${usedPrefix}group open|close\` : Izin kirim pesan (semua / hanya admin)\n` +
      `- \`${usedPrefix}group lock|unlock\` : Izin edit info grup (hanya admin / semua)\n` +
      `- \`${usedPrefix}group memberadd <all|admin>\` : Izin tambah anggota\n` +
      `- \`${usedPrefix}group approve <on|off>\` : Persetujuan admin untuk anggota baru\n` +
      `- \`${usedPrefix}group ephemeral <off|24h|7d|90d>\` : Pesan sementara\n` +
      `- \`${usedPrefix}group requests|approveall|rejectall\` : Kelola permintaan gabung\n\n` +
      `*Pengelolaan & Anggota:*\n` +
      `- \`${usedPrefix}group promote|demote <target>\` : Naikkan/turunkan admin\n` +
      `- \`${usedPrefix}group setname <nama>\` : Ubah nama grup\n` +
      `- \`${usedPrefix}group setdesc <deskripsi|clear>\` : Ubah/hapus deskripsi grup\n` +
      `- \`${usedPrefix}group setpp\` : Ubah foto profil grup (balas/kirim gambar)\n` +
      `- \`${usedPrefix}group link|revoke\` : Ambil atau reset tautan undangan\n` +
      `- \`${usedPrefix}group hidetag|tagall <teks>\` : Sebut semua anggota\n\n` +
      `*Moderasi Reaksi (Del & Kick):*\n` +
      `- \`${usedPrefix}group reactmod <on|off>\` : Aktifkan/matikan del & kick via reaksi\n` +
      `- \`${usedPrefix}group reactdel <emoji>\` : Ubah emoji hapus pesan\n` +
      `- \`${usedPrefix}group reactkick <emoji>\` : Ubah emoji kick anggota`
    )
  }

  // 2. Validate: check action validity and botAdmin requirement.
  if (!VALID_ACTIONS.includes(action)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Subperintah \`${action}\` tidak dikenali. Gunakan \`${usedPrefix}group\` untuk melihat daftar lengkap.`
    )
  }

  if (BOT_ADMIN_ACTIONS.has(action) && !m.isBotAdmin) {
    return await m.reply(
      `*Izin Bot Diperlukan*\n\n` +
      `Jadikan bot sebagai admin grup terlebih dahulu untuk menjalankan \`${usedPrefix}group ${action}\`.`
    )
  }

  const meta = m.groupMetadata || (await conn.groupMetadata(m.chat))

  if (action === 'info') {
    const reactCfg = store.getChatReactMod(m.chat)
    const admins = (meta?.participants || []).filter((p) => p.admin === 'admin' || p.admin === 'superadmin').length
    const total = (meta?.participants || []).length

    return await m.reply(
      `*Info & Perizinan Grup*\n\n` +
      `- Nama Grup : ${meta?.subject || '-'}\n` +
      `- Anggota : \`${total}\` (Admin: \`${admins}\`)\n` +
      `- Kirim Pesan : \`${meta?.announce ? 'Hanya Admin' : 'Semua Anggota'}\`\n` +
      `- Edit Info Grup : \`${meta?.restrict ? 'Hanya Admin' : 'Semua Anggota'}\`\n` +
      `- Tambah Anggota : \`${meta?.memberAddMode ? 'Semua Anggota' : 'Hanya Admin'}\`\n` +
      `- Persetujuan Gabung : \`${meta?.joinApprovalMode ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Pesan Sementara : \`${formatEphemeralDuration(meta?.ephemeralDuration)}\`\n\n` +
      `*Moderasi Reaksi (Admin/Owner):*\n` +
      `- Status : \`${reactCfg.enabled ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Reaksi Hapus Pesan : ${reactCfg.delEmojis.map((e) => `\`${e}\``).join(', ')}\n` +
      `- Reaksi Kick Anggota : ${reactCfg.kickEmojis.map((e) => `\`${e}\``).join(', ')}`
    )
  }

  if (action === 'open' || action === 'buka') {
    await conn.groupSettingUpdate(m.chat, 'not_announcement')
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Grup Dibuka*\n\n` +
      `- Izin Kirim Pesan : \`Semua Anggota\``
    )
  }

  if (action === 'close' || action === 'tutup') {
    await conn.groupSettingUpdate(m.chat, 'announcement')
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Grup Ditutup*\n\n` +
      `- Izin Kirim Pesan : \`Hanya Admin\``
    )
  }

  if (action === 'lock' || action === 'kunci') {
    await conn.groupSettingUpdate(m.chat, 'locked')
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Info Grup Dikunci*\n\n` +
      `- Izin Edit Info Grup : \`Hanya Admin\``
    )
  }

  if (action === 'unlock' || action === 'bukakunci') {
    await conn.groupSettingUpdate(m.chat, 'unlocked')
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Info Grup Dibuka*\n\n` +
      `- Izin Edit Info Grup : \`Semua Anggota\``
    )
  }

  if (action === 'memberadd') {
    const modeArg = String(restArgs[0] || '').trim().toLowerCase()
    const mode = ['all', 'semua', 'on', 'member'].includes(modeArg)
      ? 'all_member_add'
      : (['admin', 'off', 'onlyadmin'].includes(modeArg) ? 'admin_add' : '')

    if (!mode) {
      return await m.reply(
        `*Mode Tambah Anggota Tidak Valid*\n\n` +
        `Pilih \`all\` (semua anggota) atau \`admin\` (hanya admin).\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}group memberadd admin\``
      )
    }
    await conn.groupMemberAddMode(m.chat, mode)
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Perizinan Tambah Anggota Diperbarui*\n\n` +
      `- Izin Tambah Anggota : \`${mode === 'all_member_add' ? 'Semua Anggota' : 'Hanya Admin'}\``
    )
  }

  if (action === 'approve') {
    const flag = String(restArgs[0] || '').trim().toLowerCase()
    const mode = ['on', 'aktif', 'enable', '1'].includes(flag)
      ? 'on'
      : (['off', 'nonaktif', 'disable', '0'].includes(flag) ? 'off' : '')

    if (!mode) {
      return await m.reply(
        `*Mode Persetujuan Tidak Valid*\n\n` +
        `Pilih \`on\` atau \`off\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}group approve on\``
      )
    }
    await conn.groupJoinApprovalMode(m.chat, mode)
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Persetujuan Anggota Baru Diperbarui*\n\n` +
      `- Status : \`${mode === 'on' ? 'Aktif (Wajib Persetujuan Admin)' : 'Nonaktif'}\``
    )
  }

  if (action === 'ephemeral' || action === 'disappearing') {
    const presetKey = String(restArgs[0] || '').trim().toLowerCase()
    if (!(presetKey in EPHEMERAL_PRESETS)) {
      return await m.reply(
        `*Durasi Pesan Sementara Tidak Valid*\n\n` +
        `Pilihan durasi yang didukung WhatsApp: \`off\`, \`24h\`, \`7d\`, atau \`90d\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}group ephemeral 7d\``
      )
    }
    const seconds = EPHEMERAL_PRESETS[presetKey]
    await conn.groupToggleEphemeral(m.chat, seconds)
    invalidateGroupCache(m.chat)
    return await m.reply(
      `*Pesan Sementara Diperbarui*\n\n` +
      `- Durasi : \`${formatEphemeralDuration(seconds)}\``
    )
  }

  if (action === 'requests') {
    const res = await safeListJoinRequests(conn, m.chat)
    if (!res.ok) {
      return await m.reply(`*Gagal Memuat Permintaan*\n\n- Detail : \`${res.error}\``)
    }
    if (res.list.length === 0) {
      return await m.reply(`*Permintaan Gabung Grup*\n\nTidak ada permintaan gabung yang menunggu persetujuan.`)
    }
    const rows = res.list.map((r, i) => `${i + 1}. \`+${String(r.jid || '').split('@')[0]}\``)
    return await m.reply(
      `*Permintaan Gabung Menunggu (${res.list.length})*\n\n` +
      `${rows.join('\n')}\n\n` +
      `Gunakan \`${usedPrefix}group approveall\` atau \`${usedPrefix}group rejectall\`.`
    )
  }

  if (action === 'approveall' || action === 'rejectall') {
    const listed = await safeListJoinRequests(conn, m.chat)
    if (!listed.ok) {
      return await m.reply(`*Gagal Memuat Permintaan*\n\n- Detail : \`${listed.error}\``)
    }
    if (listed.list.length === 0) {
      return await m.reply(`*Tidak Ada Permintaan*\n\nTidak ada permintaan gabung yang tertunda.`)
    }
    const jids = listed.list.map((r) => r.jid).filter(Boolean)
    const mode = action === 'approveall' ? 'approve' : 'reject'
    const updated = await safeUpdateJoinRequests(conn, m.chat, jids, mode)
    if (!updated.ok) {
      return await m.reply(`*Gagal Memproses Permintaan*\n\n- Detail : \`${updated.error}\``)
    }
    return await m.reply(
      `*Permintaan Gabung Diproses*\n\n` +
      `- Aksi : \`${mode === 'approve' ? 'Disetujui' : 'Ditolak'}\`\n` +
      `- Jumlah : \`${updated.results.length}\` permintaan`
    )
  }

  if (action === 'promote' || action === 'demote') {
    const targets = await resolveGroupTargets(conn, m, restArgs, meta)
    if (targets.length === 0) {
      return await m.reply(
        `*Target Anggota Diperlukan*\n\n` +
        `Balas pesan anggota, mention \`@user\`, atau masukkan nomor telepon.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}group ${action} @user\``
      )
    }
    const valid = targets.filter((t) => t.participant)
    if (valid.length === 0) {
      return await m.reply(`*Target Tidak Ditemukan*\n\nPengguna yang dipilih bukan anggota grup ini.`)
    }
    const jids = valid.map((t) => t.jid)
    await safeModifyGroupParticipants(conn, m.chat, jids, action)
    const labels = valid.map((t) => `\`+${(t.pnJid || t.jid).split('@')[0]}\``).join(', ')
    return await m.reply(
      `*Status Admin Diperbarui*\n\n` +
      `- Aksi : \`${action === 'promote' ? 'Dijadikan Admin' : 'Diturunkan dari Admin'}\`\n` +
      `- Target : ${labels}`
    )
  }

  if (action === 'setname') {
    if (!restText) {
      return await m.reply(
        `*Nama Grup Diperlukan*\n\n` +
        `*Contoh:* \`${usedPrefix}group setname Komunitas NodeJS\``
      )
    }
    if (restText.length > 100) {
      return await m.reply(`*Nama Terlalu Panjang*\n\nNama grup maksimal \`100\` karakter.`)
    }
    await conn.groupUpdateSubject(m.chat, restText)
    invalidateGroupCache(m.chat)
    return await m.reply(`*Nama Grup Diperbarui*\n\n- Nama Baru : ${restText}`)
  }

  if (action === 'setdesc') {
    if (!restText) {
      return await m.reply(
        `*Deskripsi Grup Diperlukan*\n\n` +
        `Masukkan deskripsi baru atau ketik \`clear\` untuk menghapus deskripsi.\n\n` +
        `*Contoh:* \`${usedPrefix}group setdesc Grup diskusi resmi\``
      )
    }
    const nextDesc = restText.toLowerCase() === 'clear' ? '' : restText
    await conn.groupUpdateDescription(m.chat, nextDesc)
    invalidateGroupCache(m.chat)
    return await m.reply(
      nextDesc
        ? `*Deskripsi Grup Diperbarui*\n\n${nextDesc}`
        : `*Deskripsi Grup Dihapus*\n\nDeskripsi grup berhasil dikosongkan.`
    )
  }

  if (action === 'setpp') {
    const mediaTarget = m.type === 'imageMessage' ? m.msg : (m.quoted?.type === 'imageMessage' ? m.quoted.msg : null)
    if (!mediaTarget) {
      return await m.reply(
        `*Gambar Diperlukan*\n\n` +
        `Kirim atau balas gambar dengan perintah \`${usedPrefix}group setpp\`.`
      )
    }
    const imgBuf = await downloadMedia(mediaTarget, 'image')
    await conn.updateProfilePicture(m.chat, imgBuf)
    return await m.reply(`*Foto Profil Grup Diperbarui*\n\nFoto profil grup berhasil diganti.`)
  }

  if (action === 'link') {
    const code = await conn.groupInviteCode(m.chat)
    return await m.reply(
      `*Tautan Undangan Grup*\n\n` +
      `- Grup : ${meta?.subject || '-'}\n` +
      `- Tautan : https://chat.whatsapp.com/${code}`
    )
  }

  if (action === 'revoke') {
    const code = await conn.groupRevokeInvite(m.chat)
    return await m.reply(
      `*Tautan Undangan Direset*\n\n` +
      `- Grup : ${meta?.subject || '-'}\n` +
      `- Tautan Baru : https://chat.whatsapp.com/${code}`
    )
  }

  if (action === 'hidetag') {
    const msgText = restText || m.quoted?.text || ''
    if (!msgText) {
      return await m.reply(
        `*Teks Diperlukan*\n\n` +
        `Masukkan teks atau balas pesan untuk dikirim dengan \`hidetag\`.\n\n` +
        `*Contoh:* \`${usedPrefix}hidetag Rapat dimulai 10 menit lagi\``
      )
    }
    const mentions = (meta?.participants || []).map((p) => p.id).filter(Boolean)
    await conn.sendMessage(m.chat, { text: msgText, mentions })
    return
  }

  if (action === 'tagall') {
    const header = restText || 'Perhatian untuk seluruh anggota grup'
    const participants = (meta?.participants || []).filter((p) => p.id)
    const mentions = participants.map((p) => p.id)
    const listLines = participants.map((p, i) => `${i + 1}. @${(p.phoneNumber || p.id).split('@')[0]}`)
    await conn.sendMessage(
      m.chat,
      {
        text: `*${header}*\n\n${listLines.join('\n')}`,
        mentions
      },
      { quoted: m }
    )
    return
  }

  if (action === 'reactmod') {
    const flag = String(restArgs[0] || '').trim().toLowerCase()
    if (!flag) {
      const cfg = store.getChatReactMod(m.chat)
      return await m.reply(
        `*Moderasi Reaksi Grup*\n\n` +
        `- Status : \`${cfg.enabled ? 'Aktif' : 'Nonaktif'}\`\n` +
        `- Reaksi Hapus Pesan : ${cfg.delEmojis.map((e) => `\`${e}\``).join(', ')}\n` +
        `- Reaksi Kick Anggota : ${cfg.kickEmojis.map((e) => `\`${e}\``).join(', ')}\n\n` +
        `*Format:*\n` +
        `- \`${usedPrefix}group reactmod on|off\`\n` +
        `- \`${usedPrefix}group reactdel <emoji>\`\n` +
        `- \`${usedPrefix}group reactkick <emoji>\``
      )
    }
    const nextEnabled = ['on', 'aktif', 'enable', '1'].includes(flag)
      ? true
      : (['off', 'nonaktif', 'disable', '0'].includes(flag) ? false : null)
    if (nextEnabled === null) {
      return await m.reply(
        `*Pilihan Tidak Valid*\n\n` +
        `Gunakan \`on\` atau \`off\`. Contoh: \`${usedPrefix}group reactmod on\``
      )
    }
    const updated = store.setChatReactMod(m.chat, {
      enabled: nextEnabled,
      name: meta?.subject || null
    })
    return await m.reply(
      `*Moderasi Reaksi Diperbarui*\n\n` +
      `- Status : \`${updated.enabled ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Reaksi Hapus : ${updated.delEmojis.map((e) => `\`${e}\``).join(', ')}\n` +
      `- Reaksi Kick : ${updated.kickEmojis.map((e) => `\`${e}\``).join(', ')}\n\n` +
      `Hanya admin grup dan pemilik bot yang dapat memicu aksi reaksi.`
    )
  }

  if (action === 'reactdel' || action === 'reactkick') {
    if (!restText) {
      return await m.reply(
        `*Emoji Diperlukan*\n\n` +
        `Masukkan satu atau lebih emoji dipisahkan spasi.\n\n` +
        `*Contoh:* \`${usedPrefix}group ${action} ${action === 'reactdel' ? '🗑️ ❌' : '👢 🚫'}\``
      )
    }
    const patch = action === 'reactdel'
      ? { delEmoji: restText, name: meta?.subject || null }
      : { kickEmoji: restText, name: meta?.subject || null }
    const updated = store.setChatReactMod(m.chat, patch)
    return await m.reply(
      `*Emoji Moderasi Reaksi Diperbarui*\n\n` +
      `- Status : \`${updated.enabled ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Reaksi Hapus : ${updated.delEmojis.map((e) => `\`${e}\``).join(', ')}\n` +
      `- Reaksi Kick : ${updated.kickEmojis.map((e) => `\`${e}\``).join(', ')}`
    )
  }
}

handler.help = [
  'group info',
  'group open|close',
  'group lock|unlock',
  'group memberadd <all|admin>',
  'group approve <on|off>',
  'group ephemeral <off|24h|7d|90d>',
  'group reactmod <on|off>',
  'promote <target>',
  'demote <target>',
  'hidetag <teks>',
  'tagall [teks]'
]
handler.tags = ['group']
handler.command = [
  'group',
  'gc',
  'grup',
  'open',
  'close',
  'promote',
  'demote',
  'hidetag',
  'tagall',
  'linkgc',
  'setname',
  'setdesc',
  'setppgc',
  'reactmod'
]
handler.group = true
handler.admin = true

export default handler

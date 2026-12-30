/**
 * @file plugins/owner/rolemanage.js
 * Manages user roles (user/mod/admin) and timed or permanent Premium access.
 */

import store from '../../utils/store.js'
import {
  resolveCommandTarget,
  resolveIdentity,
  parseDuration,
  formatDuration,
  formatRemaining,
  formatRoleLabel,
  VALID_ASSIGNABLE_ROLES,
  PERMANENT_KEYWORDS,
  isProtectedTarget
} from '../../utils/accessManager.js'

function formatTargetPhone(user) {
  const num = (user?.pnJid || user?.pn || user?.primaryJid || user?.jid || '').replace(/[^0-9]/g, '')
  return num ? `+${num}` : (user?.primaryJid || user?.jid || '-')
}

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const cmd = String(command || '').toLowerCase()

  // Shortcut aliases: !addprem, !delprem, !listprem map directly into !prem subcommands.
  if (cmd === 'addprem') {
    args = ['add', ...args]
  } else if (cmd === 'delprem') {
    args = ['del', ...args]
  } else if (cmd === 'listprem') {
    args = ['list', ...args]
  }

  const isRoleCmd = cmd === 'role'
  const sub = String(args[0] || '').trim().toLowerCase()

  if (isRoleCmd) {
    // 1. Guard: usage guide for !role.
    if (!sub) {
      return await m.reply(
        `*Manajemen Role Pengguna*\n\n` +
        `Kelola hak akses role pengguna (\`user\`, \`mod\`, \`admin\`).\n\n` +
        `*Format:*\n` +
        `- \`${usedPrefix}role set <target> <user|mod|admin>\` : Ubah role pengguna\n` +
        `- \`${usedPrefix}role del <target>\` : Kembalikan role ke \`user\`\n` +
        `- \`${usedPrefix}role info <target>\` : Lihat detail role & premium\n` +
        `- \`${usedPrefix}role list [mod|admin]\` : Lihat daftar pengguna ber-role\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}role set 6281234567890 mod\``
      )
    }

    if (!['set', 'del', 'remove', 'info', 'list'].includes(sub)) {
      return await m.reply(
        `*Subperintah Tidak Valid*\n\n` +
        `Subperintah \`${sub}\` tidak dikenali. Gunakan \`set\`, \`del\`, \`info\`, atau \`list\`.`
      )
    }

    if (sub === 'list') {
      const filterRole = String(args[1] || 'all').toLowerCase()
      const rows = store.listRoleUsers(filterRole)
      if (rows.length === 0) {
        return await m.reply(
          `*Daftar Role Pengguna*\n\n` +
          `Belum ada pengguna dengan role khusus (\`mod\` atau \`admin\`).`
        )
      }
      const list = rows.map(
        (u, i) => `${i + 1}. ${u.name || 'Tanpa Nama'} (\`${formatTargetPhone(u)}\`) - \`${formatRoleLabel(u.role)}\``
      )
      return await m.reply(`*Daftar Role Pengguna (${rows.length})*\n\n${list.join('\n')}`)
    }

    const rest = args.slice(1)
    let requestedRole = 'user'
    let targetTokens = rest

    if (sub === 'set') {
      if (rest.length === 0) {
        return await m.reply(
          `*Target dan Role Diperlukan*\n\n` +
          `*Format:* \`${usedPrefix}role set <target> <user|mod|admin>\``
        )
      }
      const lastToken = String(rest[rest.length - 1] || '').toLowerCase()
      if (VALID_ASSIGNABLE_ROLES.includes(lastToken)) {
        requestedRole = lastToken
        targetTokens = rest.slice(0, -1)
      } else if (rest.length === 1 && m.quoted) {
        return await m.reply(
          `*Role Tidak Valid*\n\n` +
          `Role \`${lastToken}\` tidak dikenali. Gunakan \`user\`, \`mod\`, atau \`admin\`.`
        )
      } else {
        return await m.reply(
          `*Role Tidak Valid*\n\n` +
          `Masukkan role valid di akhir perintah: \`user\`, \`mod\`, atau \`admin\`.\n\n` +
          `*Contoh:*\n` +
          `\`${usedPrefix}role set 6281234567890 mod\``
        )
      }
    }

    const resolved = resolveCommandTarget(m, targetTokens, {})
    if (!resolved.ok || resolved.type === 'chat') {
      return await m.reply(
        `*Target Pengguna Tidak Valid*\n\n` +
        `Balas pesan pengguna, mention \`@user\`, atau masukkan nomor telepon.`
      )
    }

    const t = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
    const targetCanonical = t.pnJid || t.primaryJid
    if (sub === 'info') {
      const dbRole = store.getUserRole(targetCanonical, t.altJid)
      const prem = store.getUserPremiumInfo(targetCanonical, t.altJid)
      const ownerTag = isProtectedTarget(conn, t) ? 'Owner' : formatRoleLabel(dbRole)
      const premText = prem.active
        ? (prem.permanent ? 'Permanen' : `Aktif (sisa ${formatRemaining(prem.until)})`)
        : 'Tidak Aktif'

      return await m.reply(
        `*Info Akses Pengguna*\n\n` +
        `- Nama : ${t.name || 'Tanpa Nama'}\n` +
        `- Target : \`${formatTargetPhone(t)}\`\n` +
        `- Role : \`${ownerTag}\`\n` +
        `- Premium : \`${premText}\``
      )
    }

    const nextRole = sub === 'set' ? requestedRole : 'user'
    store.setUserRole(targetCanonical, nextRole, {
      altJid: t.altJid,
      pn: t.pnJid,
      lid: t.lidJid
    })

    return await m.reply(
      `*Role Pengguna Diperbarui*\n\n` +
      `- Nama : ${t.name || 'Tanpa Nama'}\n` +
      `- Target : \`${formatTargetPhone(t)}\`\n` +
      `- Role Baru : \`${formatRoleLabel(nextRole)}\``
    )
  }

  // Premium management (!prem / !premium / !addprem / !delprem / !listprem).
  if (!sub) {
    return await m.reply(
      `*Manajemen Pengguna Premium*\n\n` +
      `Berikan atau cabut akses Premium (permanen atau berdurasi).\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}prem add <target> [durasi|permanen]\` : Tambah/perpanjang Premium\n` +
      `- \`${usedPrefix}prem del <target>\` : Cabut akses Premium\n` +
      `- \`${usedPrefix}prem info <target>\` : Cek masa aktif Premium\n` +
      `- \`${usedPrefix}prem list\` : Lihat semua pengguna Premium aktif\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}prem add 6281234567890 30d\`\n` +
      `\`${usedPrefix}prem add @user permanen\``
    )
  }

  if (!['add', 'del', 'remove', 'info', 'list'].includes(sub)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Subperintah \`${sub}\` tidak dikenali. Gunakan \`add\`, \`del\`, \`info\`, atau \`list\`.`
    )
  }

  if (sub === 'list') {
    const rows = store.listPremiumUsers()
    if (rows.length === 0) {
      return await m.reply(
        `*Daftar Pengguna Premium*\n\n` +
        `Belum ada pengguna dengan status Premium aktif.`
      )
    }

    const lines = rows.map((u, i) => {
      const exp = u.permanent ? 'Permanen' : `Sisa ${formatRemaining(u.premiumUntil)}`
      return `${i + 1}. ${u.name || 'Tanpa Nama'} (\`${formatTargetPhone(u)}\`) - \`${exp}\``
    })
    return await m.reply(`*Daftar Pengguna Premium (${rows.length})*\n\n${lines.join('\n')}`)
  }

  const rest = args.slice(1)
  let durationMs = 0
  let permanent = true
  let targetTokens = rest

  if (sub === 'add') {
    if (rest.length > 0) {
      const last = String(rest[rest.length - 1] || '').trim().toLowerCase()
      if (PERMANENT_KEYWORDS.has(last)) {
        permanent = true
        targetTokens = rest.slice(0, -1)
      } else {
        const parsed = parseDuration(last)
        if (parsed.ok) {
          permanent = false
          durationMs = parsed.ms
          targetTokens = rest.slice(0, -1)
        }
      }
    }
  }

  const resolved = resolveCommandTarget(m, targetTokens, {})
  if (!resolved.ok || resolved.type === 'chat') {
    return await m.reply(
      `*Target Pengguna Tidak Valid*\n\n` +
      `Balas pesan pengguna, mention \`@user\`, atau masukkan nomor telepon.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}prem ${sub} 6281234567890${sub === 'add' ? ' 30d' : ''}\``
    )
  }

  const t = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
  const targetCanonical = t.pnJid || t.primaryJid

  if (sub === 'info') {
    const prem = store.getUserPremiumInfo(targetCanonical, t.altJid)
    const dbRole = store.getUserRole(targetCanonical, t.altJid)
    const statusText = prem.active
      ? (prem.permanent ? 'Aktif (Permanen)' : `Aktif (sisa ${formatRemaining(prem.until)})`)
      : 'Tidak Aktif'

    return await m.reply(
      `*Status Premium Pengguna*\n\n` +
      `- Nama : ${t.name || 'Tanpa Nama'}\n` +
      `- Target : \`${formatTargetPhone(t)}\`\n` +
      `- Role : \`${formatRoleLabel(dbRole)}\`\n` +
      `- Premium : \`${statusText}\``
    )
  }

  if (sub === 'del' || sub === 'remove') {
    const res = store.removeUserPremium(targetCanonical, t.altJid)
    if (!res.removed) {
      return await m.reply(
        `*Status Tidak Berubah*\n\n` +
        `Pengguna \`${formatTargetPhone(t)}\` tidak sedang memiliki status Premium aktif.`
      )
    }
    return await m.reply(
      `*Premium Dicabut*\n\n` +
      `- Nama : ${t.name || 'Tanpa Nama'}\n` +
      `- Target : \`${formatTargetPhone(t)}\`\n` +
      `- Status : \`Free\``
    )
  }

  // sub === 'add'
  const updated = store.setUserPremium(targetCanonical, {
    durationMs,
    permanent,
    by: m.sender,
    altJid: t.altJid,
    pn: t.pnJid,
    lid: t.lidJid
  })
  const masaAktif = permanent
    ? 'Permanen'
    : `${formatDuration(durationMs)} (sisa ${formatRemaining(updated?.premiumUntil || 0)})`

  return await m.reply(
    `*Premium Diaktifkan*\n\n` +
    `- Nama : ${t.name || 'Tanpa Nama'}\n` +
    `- Target : \`${formatTargetPhone(t)}\`\n` +
    `- Masa Aktif : \`${masaAktif}\``
  )
}

handler.help = [
  'prem add <target> [durasi]',
  'prem del <target>',
  'prem list',
  'role set <target> <user|mod|admin>',
  'role list'
]
handler.tags = ['owner']
handler.command = ['role', 'prem', 'premium', 'addprem', 'delprem', 'listprem']
handler.owner = true

export default handler

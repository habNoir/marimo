/**
 * @file plugins/owner/cmdaccess.js
 * Manages per-command access policies: enable/disable, free/premium tier, minimum role, chat scope, and chat/user ACLs.
 */

import store from '../../utils/store.js'
import {
  resolveCommandTarget,
  resolveIdentity,
  formatRoleLabel,
  normalizeJidSafe,
  CURRENT_CHAT_KEYWORDS
} from '../../utils/accessManager.js'

const VALID_ACTIONS = [
  'list',
  'info',
  'enable',
  'disable',
  'tier',
  'role',
  'scope',
  'allowchat',
  'unallowchat',
  'denychat',
  'undenychat',
  'allowuser',
  'unallowuser',
  'denyuser',
  'undenyuser',
  'reset'
]

function findMountedCommandInfo(plugins, rawCmd) {
  const target = String(rawCmd || '').trim().toLowerCase().replace(/^[!./#]+/, '')
  if (!target) return null

  for (const [pluginPath, mod] of plugins.entries()) {
    const fn = mod?.default || mod
    const cmds = fn?.command || mod?.command
    if (!cmds) continue
    const list = Array.isArray(cmds) ? cmds : [cmds]
    const matched = list.some((c) => (typeof c === 'string' ? c.toLowerCase() === target : c instanceof RegExp && c.test(target)))
    if (matched) {
      const primary = String(list.find((c) => typeof c === 'string') || target).toLowerCase()
      return {
        command: target,
        primary,
        aliases: list.filter((c) => typeof c === 'string').map((c) => c.toLowerCase()),
        plugin: fn,
        pluginPath
      }
    }
  }
  return null
}

function formatChatLabel(jid) {
  if (!jid) return '-'
  if (jid.endsWith('@g.us')) {
    const subj = store.getGroupSubject(jid)
    return subj ? `${subj} (\`${jid}\`)` : `\`${jid}\``
  }
  const name = store.getName(jid)
  return name && name !== 'Anonymous' ? `${name} (\`${jid}\`)` : `\`${jid}\``
}

function buildRuleSummary(cmdKey, rule, mounted) {
  const effectiveEnabled = rule ? rule.enabled : true
  const effectiveTier = rule?.tier || (mounted?.plugin?.premium ? 'premium' : 'free')
  const effectiveRole = rule?.minRole && rule.minRole !== 'user'
    ? rule.minRole
    : (mounted?.plugin?.role || (mounted?.plugin?.owner ? 'owner' : 'user'))
  const effectiveScope = rule?.scope && rule.scope !== 'all'
    ? rule.scope
    : (mounted?.plugin?.group ? 'group' : (mounted?.plugin?.private ? 'private' : 'all'))

  const lines = [
    `*Kebijakan Perintah*`,
    ``,
    `- Perintah : \`${cmdKey}\``,
    `- Status : \`${effectiveEnabled ? 'Aktif' : 'Nonaktif'}\``,
    `- Tier : \`${effectiveTier === 'premium' ? 'Premium' : 'Free'}\``,
    `- Role Minimum : \`${formatRoleLabel(effectiveRole)}\``,
    `- Konteks Chat : \`${effectiveScope}\``
  ]

  if (mounted?.aliases?.length > 1) {
    lines.push(`- Alias : ${mounted.aliases.map((a) => `\`${a}\``).join(', ')}`)
  }
  if (rule?.allowedChats?.length) {
    lines.push(`- Chat Diizinkan : ${rule.allowedChats.map(formatChatLabel).join(', ')}`)
  }
  if (rule?.deniedChats?.length) {
    lines.push(`- Chat Diblokir : ${rule.deniedChats.map(formatChatLabel).join(', ')}`)
  }
  if (rule?.allowedUsers?.length) {
    lines.push(`- User Diizinkan : ${rule.allowedUsers.map(formatChatLabel).join(', ')}`)
  }
  if (rule?.deniedUsers?.length) {
    lines.push(`- User Diblokir : ${rule.deniedUsers.map(formatChatLabel).join(', ')}`)
  }
  return lines.join('\n')
}

function resolveChatTargetArg(m, rawArg) {
  const token = String(rawArg || '').trim()
  if (!token || CURRENT_CHAT_KEYWORDS.has(token.toLowerCase())) {
    return normalizeJidSafe(m.chat)
  }
  if (token.includes('@')) return normalizeJidSafe(token)
  const digits = token.replace(/[^0-9]/g, '')
  if (digits.length >= 8) {
    return digits.startsWith('120363') ? `${digits}@g.us` : `${digits}@s.whatsapp.net`
  }
  return ''
}

const handler = async (m, { conn, args, command, usedPrefix, plugins }) => {
  const action = String(args[0] || '').trim().toLowerCase()

  // 1. Guard: display compact usage guide when no subcommand is provided.
  if (!action) {
    return await m.reply(
      `*Manajemen Akses Perintah*\n\n` +
      `Atur perintah mana yang aktif, \`free\` atau \`prem\`, role minimum, serta batasan grup/chat dan pengguna secara langsung.\n\n` +
      `*Subperintah:*\n` +
      `- \`${usedPrefix}${command} list\` : Lihat semua aturan aktif\n` +
      `- \`${usedPrefix}${command} info <cmd>\` : Cek kebijakan perintah\n` +
      `- \`${usedPrefix}${command} enable|disable <cmd>\` : Aktifkan/nonaktifkan perintah\n` +
      `- \`${usedPrefix}${command} tier <cmd> <free|prem>\` : Atur tier perintah\n` +
      `- \`${usedPrefix}${command} role <cmd> <user|prem|mod|admin|owner>\` : Atur role minimum\n` +
      `- \`${usedPrefix}${command} scope <cmd> <all|group|private>\` : Batasi konteks chat\n` +
      `- \`${usedPrefix}${command} allowchat|denychat <cmd> [here|jid]\` : Whitelist/blokir chat\n` +
      `- \`${usedPrefix}${command} unallowchat|undenychat <cmd> [here|jid]\` : Hapus chat dari daftar\n` +
      `- \`${usedPrefix}${command} allowuser|denyuser <cmd> <target>\` : Whitelist/blokir user\n` +
      `- \`${usedPrefix}${command} unallowuser|undenyuser <cmd> <target>\` : Hapus user dari daftar\n` +
      `- \`${usedPrefix}${command} reset <cmd>\` : Kembalikan ke bawaan plugin\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} tier youtube prem\`\n` +
      `\`${usedPrefix}${command} denychat xnxx here\``
    )
  }

  // 2. Validate: reject unknown subcommands clearly.
  if (!VALID_ACTIONS.includes(action)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Subperintah \`${action}\` tidak dikenali.\n` +
      `Gunakan \`${usedPrefix}${command}\` untuk melihat daftar subperintah yang tersedia.`
    )
  }

  if (action === 'list') {
    const rules = store.listCommandRules()
    if (rules.length === 0) {
      return await m.reply(
        `*Daftar Aturan Perintah*\n\n` +
        `Belum ada aturan khusus yang diatur. Semua perintah mengikuti konfigurasi bawaan plugin.`
      )
    }

    const lines = rules.map((r, i) => {
      const flags = [
        r.enabled ? 'Aktif' : 'Nonaktif',
        r.tier === 'premium' ? 'Prem' : 'Free',
        `Role:${formatRoleLabel(r.minRole)}`,
        `Scope:${r.scope}`
      ]
      if (r.allowedChats.length) flags.push(`AllowChat:${r.allowedChats.length}`)
      if (r.deniedChats.length) flags.push(`DenyChat:${r.deniedChats.length}`)
      if (r.allowedUsers.length) flags.push(`AllowUser:${r.allowedUsers.length}`)
      if (r.deniedUsers.length) flags.push(`DenyUser:${r.deniedUsers.length}`)
      return `${i + 1}. \`${r.command}\` - ${flags.join(' | ')}`
    })

    return await m.reply(
      `*Daftar Aturan Perintah (${rules.length})*\n\n` +
      `${lines.join('\n')}`
    )
  }

  const rawCmdArg = String(args[1] || '').trim().toLowerCase().replace(/^[!./#]+/, '')
  if (!rawCmdArg) {
    return await m.reply(
      `*Nama Perintah Diperlukan*\n\n` +
      `Masukkan nama perintah yang ingin diatur.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${action} youtube\``
    )
  }

  const mounted = findMountedCommandInfo(plugins, rawCmdArg)
  if (!mounted && action !== 'reset' && action !== 'info') {
    return await m.reply(
      `*Perintah Tidak Ditemukan*\n\n` +
      `Perintah \`${rawCmdArg}\` tidak terdaftar pada plugin yang aktif saat ini.`
    )
  }

  // Apply rules on the plugin's canonical primary command so all aliases inherit the policy automatically.
  const targetCmd = mounted?.primary || rawCmdArg

  if (action === 'info') {
    const rule = store.getCommandRule(targetCmd) || store.getCommandRule(rawCmdArg)
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }

  if (action === 'reset') {
    const removedPrimary = store.deleteCommandRule(targetCmd)
    const removedAlias = targetCmd !== rawCmdArg ? store.deleteCommandRule(rawCmdArg) : false
    if (!removedPrimary && !removedAlias) {
      return await m.reply(
        `*Tidak Ada Aturan Khusus*\n\n` +
        `Perintah \`${targetCmd}\` sudah menggunakan konfigurasi bawaan plugin.`
      )
    }
    return await m.reply(
      `*Aturan Perintah Direset*\n\n` +
      `- Perintah : \`${targetCmd}\`\n` +
      `- Status : Kembali ke pengaturan bawaan plugin`
    )
  }

  if (action === 'enable' || action === 'disable') {
    const enabled = action === 'enable'
    const rule = store.setCommandRule(targetCmd, { enabled })
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }

  if (action === 'tier') {
    const rawTier = String(args[2] || '').trim().toLowerCase()
    const normalizedTier = rawTier === 'prem' || rawTier === 'premium'
      ? 'premium'
      : (rawTier === 'free' || rawTier === 'gratis' ? 'free' : '')

    if (!normalizedTier) {
      return await m.reply(
        `*Tier Tidak Valid*\n\n` +
        `Pilih tier \`free\` atau \`prem\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} tier ${targetCmd} prem\``
      )
    }
    const rule = store.setCommandRule(targetCmd, { tier: normalizedTier })
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }

  if (action === 'role') {
    const rawRole = String(args[2] || '').trim().toLowerCase()
    const roleAlias = rawRole === 'prem' ? 'premium' : rawRole
    const allowedRoles = ['user', 'premium', 'mod', 'admin', 'owner']
    if (!allowedRoles.includes(roleAlias)) {
      return await m.reply(
        `*Role Tidak Valid*\n\n` +
        `Pilihan role yang tersedia: \`user\`, \`premium\`, \`mod\`, \`admin\`, \`owner\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} role ${targetCmd} mod\``
      )
    }
    const rule = store.setCommandRule(targetCmd, { minRole: roleAlias })
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }

  if (action === 'scope') {
    const rawScope = String(args[2] || '').trim().toLowerCase()
    const scopeMap = {
      all: 'all',
      semua: 'all',
      group: 'group',
      grup: 'group',
      gc: 'group',
      private: 'private',
      pribadi: 'private',
      pc: 'private',
      dm: 'private'
    }
    const resolvedScope = scopeMap[rawScope] || ''
    if (!resolvedScope) {
      return await m.reply(
        `*Konteks Chat Tidak Valid*\n\n` +
        `Pilihan konteks yang tersedia: \`all\`, \`group\`, atau \`private\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} scope ${targetCmd} group\``
      )
    }
    const rule = store.setCommandRule(targetCmd, { scope: resolvedScope })
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }

  if (['allowchat', 'unallowchat', 'denychat', 'undenychat'].includes(action)) {
    const chatJid = resolveChatTargetArg(m, args[2])
    if (!chatJid) {
      return await m.reply(
        `*Target Chat Tidak Valid*\n\n` +
        `Gunakan \`here\` untuk chat ini atau masukkan JID grup/pengguna yang valid.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${action} ${targetCmd} here\``
      )
    }

    const current = store.getCommandRule(targetCmd)
    const allowedChats = new Set(current?.allowedChats || [])
    const deniedChats = new Set(current?.deniedChats || [])

    if (action === 'allowchat') {
      allowedChats.add(chatJid)
      deniedChats.delete(chatJid)
    } else if (action === 'unallowchat') {
      allowedChats.delete(chatJid)
    } else if (action === 'denychat') {
      deniedChats.add(chatJid)
      allowedChats.delete(chatJid)
    } else if (action === 'undenychat') {
      deniedChats.delete(chatJid)
    }

    const rule = store.setCommandRule(targetCmd, {
      allowedChats: [...allowedChats],
      deniedChats: [...deniedChats]
    })
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }

  if (['allowuser', 'unallowuser', 'denyuser', 'undenyuser'].includes(action)) {
    const resolved = resolveCommandTarget(m, args.slice(2), {})
    if (!resolved.ok || resolved.type === 'chat') {
      return await m.reply(
        `*Target Pengguna Tidak Valid*\n\n` +
        `Balas pesan pengguna, mention \`@user\`, atau masukkan nomor telepon.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${action} ${targetCmd} 6281234567890\``
      )
    }

    const identity = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
    const targetJid = identity.pnJid || identity.primaryJid
    const current = store.getCommandRule(targetCmd)
    const allowedUsers = new Set(current?.allowedUsers || [])
    const deniedUsers = new Set(current?.deniedUsers || [])

    if (action === 'allowuser') {
      allowedUsers.add(targetJid)
      deniedUsers.delete(targetJid)
    } else if (action === 'unallowuser') {
      allowedUsers.delete(targetJid)
    } else if (action === 'denyuser') {
      deniedUsers.add(targetJid)
      allowedUsers.delete(targetJid)
    } else if (action === 'undenyuser') {
      deniedUsers.delete(targetJid)
    }

    const rule = store.setCommandRule(targetCmd, {
      allowedUsers: [...allowedUsers],
      deniedUsers: [...deniedUsers]
    })
    return await m.reply(buildRuleSummary(targetCmd, rule, mounted))
  }
}

handler.help = ['cmdaccess <aksi> <perintah>', 'setcmd <aksi> <perintah>']
handler.tags = ['owner']
handler.command = ['cmdaccess', 'setcmd', 'cmd']
handler.owner = true

export default handler

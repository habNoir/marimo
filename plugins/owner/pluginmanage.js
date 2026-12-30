/**
 * @file plugins/owner/pluginmanage.js
 * Owner plugin manager for listing, inspecting, adding, deleting, and hot-reloading plugins live.
 */

import { downloadMedia, formatSize } from '../../utils/myfunction.js'
import {
  listMountedPlugins,
  readPluginSource,
  saveAndMountPlugin,
  removeAndUnmountPlugin,
  reloadPluginsLive
} from '../../utils/pluginManager.js'

const VALID_ACTIONS = ['list', 'get', 'add', 'save', 'del', 'remove', 'rm', 'reload']

function stripCodeFences(raw) {
  const text = String(raw || '').trim()
  const fence = text.match(/^```(?:js|javascript|mjs)?\s*\r?\n([\s\S]*?)\r?\n```$/i)
  return fence ? fence[1] : text
}

const handler = async (m, { conn, args, text, command, usedPrefix, plugins }) => {
  const cmd = String(command || '').toLowerCase()

  let action = String(args[0] || '').trim().toLowerCase()
  let restArgs = args.slice(1)

  if (cmd === 'plugins') {
    action = 'list'
    restArgs = args
  } else if (cmd === 'getplugin' || cmd === 'gp') {
    action = 'get'
    restArgs = args
  } else if (cmd === 'addplugin' || cmd === 'saveplugin') {
    action = 'add'
    restArgs = args
  } else if (cmd === 'delplugin' || cmd === 'rmplugin') {
    action = 'del'
    restArgs = args
  } else if (cmd === 'reloadplugin') {
    action = 'reload'
    restArgs = args
  }

  // 1. Guard: display compact usage guide when invoked without subcommand.
  if (!action) {
    return await m.reply(
      `*Manajemen Plugin (Hot Reload)*\n\n` +
      `Kelola plugin secara langsung tanpa restart bot, lengkap dengan validasi sintaks otomatis.\n\n` +
      `*Subperintah:*\n` +
      `- \`${usedPrefix}plugin list [kategori]\` : Daftar plugin terpasang\n` +
      `- \`${usedPrefix}plugin get <nama|path|cmd> [file]\` : Lihat atau unduh kode plugin\n` +
      `- \`${usedPrefix}plugin add <kategori/nama.js>\` : Tambah/timpa plugin (balas kode atau file \`.js\`)\n` +
      `- \`${usedPrefix}plugin del <nama|path|cmd>\` : Hapus dan unmount plugin\n` +
      `- \`${usedPrefix}plugin reload [nama|all]\` : Muat ulang plugin secara langsung\n\n` +
      `*Alias Cepat:*\n` +
      `\`${usedPrefix}plugins\`, \`${usedPrefix}getplugin\`, \`${usedPrefix}addplugin\`, \`${usedPrefix}delplugin\`, \`${usedPrefix}reloadplugin\``
    )
  }

  // 2. Validate: reject unsupported actions clearly.
  if (!VALID_ACTIONS.includes(action)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Subperintah \`${action}\` tidak dikenali. Gunakan \`list\`, \`get\`, \`add\`, \`del\`, atau \`reload\`.`
    )
  }

  if (action === 'list') {
    const categoryFilter = String(restArgs[0] || '').trim().toLowerCase()
    const items = listMountedPlugins(plugins, { category: categoryFilter })

    if (items.length === 0) {
      return await m.reply(
        `*Daftar Plugin Kosong*\n\n` +
        (categoryFilter
          ? `Tidak ditemukan plugin pada kategori \`${categoryFilter}\`.`
          : `Belum ada plugin yang terpasang.`)
      )
    }

    const grouped = new Map()
    for (const item of items) {
      if (!grouped.has(item.category)) grouped.set(item.category, [])
      grouped.get(item.category).push(item)
    }

    const lines = [
      `*Daftar Plugin Aktif (${items.length})*`,
      categoryFilter ? `- Kategori : \`${categoryFilter}\`` : `- Total Kategori : \`${grouped.size}\``,
      ``
    ]

    for (const [cat, list] of grouped.entries()) {
      lines.push(`*${cat.toUpperCase()} (${list.length})*`)
      for (const p of list) {
        const cmdPreview = p.commands.slice(0, 4).map((c) => `\`${c}\``).join(', ') || '-'
        const extra = p.commands.length > 4 ? ` +${p.commands.length - 4}` : ''
        lines.push(`- \`${p.category}/${p.fileName}\` (${formatSize(p.sizeBytes)}) : ${cmdPreview}${extra}`)
      }
      lines.push('')
    }

    return await m.reply(lines.join('\n').trim())
  }

  if (action === 'get') {
    const targetQuery = String(restArgs[0] || '').trim()
    const forceFile = String(restArgs[1] || '').trim().toLowerCase() === 'file'

    if (!targetQuery) {
      return await m.reply(
        `*Target Plugin Diperlukan*\n\n` +
        `Masukkan nama file, path, atau nama perintah plugin.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}getplugin sticker\`\n` +
        `\`${usedPrefix}getplugin owner/stats.js file\``
      )
    }

    const res = readPluginSource(targetQuery, plugins)
    if (!res.ok) {
      return await m.reply(
        `*Plugin Tidak Ditemukan*\n\n` +
        `Plugin \`${targetQuery}\` tidak ditemukan di daftar plugin aktif.`
      )
    }

    const header =
      `*Sumber Plugin*\n\n` +
      `- Path : \`${res.relPath}\`\n` +
      `- Ukuran : \`${formatSize(res.sizeBytes)}\` (\`${res.lineCount}\` baris)\n` +
      `- Perintah : ${res.commands.map((c) => `\`${c}\``).join(', ') || '-'}`

    if (forceFile || res.source.length > 3500) {
      await conn.sendMessage(
        m.chat,
        {
          document: res.buffer,
          mimetype: 'application/javascript',
          fileName: res.fileName,
          caption: header
        },
        { quoted: m }
      )
      return
    }

    return await m.reply(`${header}\n\n\`\`\`javascript\n${res.source}\n\`\`\``)
  }

  if (action === 'add' || action === 'save') {
    const targetPath = String(restArgs[0] || '').trim()
    if (!targetPath) {
      return await m.reply(
        `*Path Plugin Diperlukan*\n\n` +
        `Tentukan lokasi plugin dengan format \`kategori/nama.js\`, lalu balas pesan berisi kode atau dokumen \`.js\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}addplugin tools/ping.js\``
      )
    }

    let codePayload = null
    if (m.quoted?.type === 'documentMessage') {
      codePayload = await downloadMedia(m.quoted.msg, 'document')
    } else if (m.quoted?.text) {
      codePayload = stripCodeFences(m.quoted.text)
    } else if (restArgs.length > 1) {
      const idx = text.indexOf(targetPath)
      const trailing = idx >= 0 ? text.slice(idx + targetPath.length).trim() : restArgs.slice(1).join(' ')
      codePayload = stripCodeFences(trailing)
    }

    if (!codePayload || (Buffer.isBuffer(codePayload) ? codePayload.length === 0 : !String(codePayload).trim())) {
      return await m.reply(
        `*Kode Plugin Kosong*\n\n` +
        `Balas pesan teks kode JavaScript atau dokumen \`.js\`, atau tulis kode langsung setelah path.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}addplugin kategori/nama.js\``
      )
    }

    const res = await saveAndMountPlugin(targetPath, codePayload, { plugins })
    if (!res.ok) {
      const titleMap = {
        invalid_path: 'Path Plugin Tidak Valid',
        empty_code: 'Kode Plugin Kosong',
        syntax_error: 'Sintaks JavaScript Tidak Valid',
        import_error: 'Gagal Memuat Modul Plugin'
      }
      return await m.reply(
        `*${titleMap[res.code] || 'Gagal Menyimpan Plugin'}*\n\n` +
        (res.relPath ? `- Path : \`${res.relPath}\`\n` : '') +
        `- Detail : \`${res.error}\`\n\n` +
        `Plugin lama (jika ada) tetap dipertahankan.`
      )
    }

    return await m.reply(
      `*Plugin ${res.isNew ? 'Ditambahkan' : 'Diperbarui'}*\n\n` +
      `- Path : \`${res.relPath}\`\n` +
      `- Status : \`Aktif (Hot Reload)\`\n` +
      `- Perintah : ${res.commands.map((c) => `\`${usedPrefix}${c}\``).join(', ') || '-'}`
    )
  }

  if (action === 'del' || action === 'remove' || action === 'rm') {
    const targetQuery = String(restArgs[0] || '').trim()
    if (!targetQuery) {
      return await m.reply(
        `*Target Plugin Diperlukan*\n\n` +
        `Masukkan nama file, path, atau perintah plugin yang ingin dihapus.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}delplugin tools/ping.js\``
      )
    }

    const res = removeAndUnmountPlugin(targetQuery, { plugins })
    if (!res.ok) {
      if (res.code === 'protected') {
        return await m.reply(`*Plugin Dilindungi*\n\n${res.error}`)
      }
      return await m.reply(
        `*Plugin Tidak Ditemukan*\n\n` +
        `Plugin \`${targetQuery}\` tidak ditemukan.`
      )
    }

    return await m.reply(
      `*Plugin Dihapus*\n\n` +
      `- Path : \`${res.relPath}\`\n` +
      `- Status : \`Dihapus & Di-unmount\`\n` +
      `- Perintah : ${res.commands.map((c) => `\`${c}\``).join(', ') || '-'}`
    )
  }

  if (action === 'reload') {
    const targetQuery = String(restArgs[0] || 'all').trim()
    const res = await reloadPluginsLive(targetQuery, { plugins })

    if (!res.ok) {
      if (res.code === 'not_found') {
        return await m.reply(
          `*Plugin Tidak Ditemukan*\n\n` +
          `Plugin \`${targetQuery}\` tidak ditemukan.`
        )
      }
      return await m.reply(
        `*Gagal Memuat Ulang Plugin*\n\n` +
        (res.relPath ? `- Path : \`${res.relPath}\`\n` : '') +
        `- Detail : \`${res.error || res.code}\``
      )
    }

    if (res.mode === 'all') {
      const failLines = res.failed.length
        ? `\n\n*Gagal Dimuat (${res.failed.length}):*\n` +
          res.failed.map((f) => `- \`${f.relPath}\` : ${f.error.split('\n')[0]}`).join('\n')
        : ''

      return await m.reply(
        `*Hot Reload Semua Plugin Selesai*\n\n` +
        `- Berhasil Dimuat : \`${res.reloaded.length}\`\n` +
        `- Dihapus dari RAM : \`${res.removed}\`\n` +
        `- Total Aktif : \`${res.total}\`${failLines}`
      )
    }

    return await m.reply(
      `*Plugin Dimuat Ulang*\n\n` +
      `- Path : \`${res.relPath}\`\n` +
      `- Perintah : ${res.commands.map((c) => `\`${usedPrefix}${c}\``).join(', ') || '-'}`
    )
  }
}

handler.help = [
  'plugin list [kategori]',
  'plugin get <nama|path>',
  'plugin add <kategori/nama.js>',
  'plugin del <nama|path>',
  'plugin reload [nama|all]'
]
handler.tags = ['owner']
handler.command = [
  'plugin',
  'plugins',
  'getplugin',
  'gp',
  'addplugin',
  'saveplugin',
  'delplugin',
  'rmplugin',
  'reloadplugin'
]
handler.owner = true

export default handler

/**
 * @file plugins/tools/playcall.js
 * Group VoIP call music player streaming YouTube audio via elaina-baileys VoIP engine.
 */

let voipPlayerPromise = null
async function getVoipPlayer() {
  if (!voipPlayerPromise) {
    voipPlayerPromise = import('../../utils/voipPlayer.js')
  }
  return await voipPlayerPromise
}

const DEFAULT_MAX_DURATION_SEC = 3 * 60 * 60

function formatLocalDurationClock(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

const SUBCOMMAND_LIST = ['join', 'standby', 'masuk', 'gabung', 'status', 'info', 'queue', 'skip', 'next', 'stop', 'end', 'leave', 'mute', 'unmute', 'now', 'replace', 'add']

function buildOfferRejectedReply(result, usedPrefix, command) {
  const sizeHint = result.participantTotal > 31
    ? ` pada grup besar (\`${result.participantTotal}\` anggota)`
    : ''
  const adminHint = result.announce
    ? `\n- Pastikan bot berstatus *Admin* karena grup ini mengaktifkan mode *Hanya Admin*`
    : ''
  const detail = result.code === '411'
    ? `Server WhatsApp menolak membuka Berbincang Grup baru (kode \`411\`) karena sudah ada Berbincang Grup aktif yang belum memiliki undangan ke sesi bot saat ini.\n\n` +
      `*Cara Mengatasi:*\n` +
      `- Akhiri dulu Berbincang Grup yang sedang berjalan, lalu kirim ulang \`${usedPrefix}${command} join\` atau \`${usedPrefix}${command} <tautan_yt>\`\n` +
      `- Atau pastikan bot sudah online ketika Berbincang Grup dibuka agar bot otomatis menerima undangan dan bisa langsung bergabung`
    : result.code === '412'
      ? `Server WhatsApp menolak pembukaan Berbincang Grup${sizeHint} (kode \`412\` Precondition Failed). Umumnya terjadi karena grup besar melebihi batas/aturan Voice Chat server, masih ada sesi Voice Chat tersisa tanpa undangan bot, atau grup membatasi panggilan.\n\n` +
        `*Cara Mengatasi:*\n` +
        `- Pastikan tidak ada Berbincang Grup yang masih menggantung di grup ini${adminHint}\n` +
        `- Jika grup memiliki ratusan anggota, buka Voice Chat manual lebih dulu saat bot online agar bot otomatis bergabung`
      : `Server WhatsApp menolak permintaan Berbincang Grup (kode \`${result.code}\`).`
  return (
    `*Gagal Memulai Berbincang Grup*\n\n` +
    `${detail}`
  )
}

function buildBusyOtherGroupReply(res, usedPrefix, command) {
  const statusLine = res.starting ? 'Sedang memulai sesi' : 'Sedang aktif'
  return (
    `*Berbincang Grup Lain Sedang Berjalan*\n\n` +
    `Bot hanya dapat menjalankan satu sesi Berbincang Grup aktif dalam satu waktu.\n` +
    `- Grup Aktif : \`${res.activeGroupName}\`\n` +
    `- Status : \`${statusLine}\`\n\n` +
    `Tunggu sesi tersebut selesai atau hentikan dari grup terkait dengan \`${usedPrefix}${command} stop\`.`
  )
}

function buildNoActiveCallReply(usedPrefix, command) {
  return (
    `*Tidak Ada Berbincang Grup Aktif*\n\n` +
    `Saat ini bot tidak sedang membuka sesi Berbincang Grup di chat ini.\n\n` +
    `*Format:*\n` +
    `\`${usedPrefix}${command} <tautan_youtube>\``
  )
}

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  const cleanText = (text || '').trim()

  // 1. GUARD — tampilkan panduan lengkap ketika input kosong.
  if (!cleanText) {
    return await m.reply(
      `*Pemutar Audio Berbincang Grup*\n\n` +
      `Membuka sesi Berbincang Grup (Voice Chat senyap tanpa panggilan dering penuh) dan memutar audio YouTube ke stream grup.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}${command} join\` : Masuk atau buka Berbincang Grup lalu standby\n` +
      `- \`${usedPrefix}${command} <tautan|judul_lagu>\` : Putar audio atau tambah antrean\n` +
      `- \`${usedPrefix}${command} now <tautan|judul_lagu>\` : Putar langsung dan ganti antrean\n` +
      `- \`${usedPrefix}${command} status\` : Lihat status sesi dan antrean\n` +
      `- \`${usedPrefix}${command} skip\` : Lewati lagu yang sedang diputar\n` +
      `- \`${usedPrefix}${command} mute\` / \`unmute\` : Bisu atau bunyikan audio bot\n` +
      `- \`${usedPrefix}${command} stop\` : Akhiri sesi Berbincang Grup\n\n` +
      `*Ketentuan:*\n` +
      `- Mendukung tautan YouTube (\`youtube.com\` / \`youtu.be\`) maupun kata kunci judul lagu\n` +
      `- Durasi maksimal \`${formatLocalDurationClock(DEFAULT_MAX_DURATION_SEC)}\` dan bukan siaran langsung aktif\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command} https://youtu.be/dQw4w9WgXcQ\`\n` +
      `- \`${usedPrefix}${command} never gonna give you up\``
    )
  }

  const {
    MAX_DURATION_SEC,
    MAX_AUDIO_BYTES,
    extractYouTubeVideoId,
    formatDurationClock,
    getPlayCallConflict,
    joinOrStandbyGroupCall,
    playYouTubeInGroupCall,
    skipGroupCallTrack,
    stopGroupCall,
    setGroupCallMute,
    getGroupCallStatus
  } = await getVoipPlayer()

  // 2. VALIDATE STRICT — tolak perintah jika bot sedang aktif atau memulai sesi di grup lain.
  const activeConflict = getPlayCallConflict(m.chat)
  if (activeConflict) {
    return await m.reply(buildBusyOtherGroupReply(activeConflict, usedPrefix, command))
  }

  const firstToken = String(args[0] || '').trim().toLowerCase()
  const restText = args.slice(1).join(' ').trim()

  // Subperintah: join / standby / masuk / gabung (mode bot standby seperti Discord).
  if (firstToken === 'join' || firstToken === 'standby' || firstToken === 'masuk' || firstToken === 'gabung') {
    const res = await joinOrStandbyGroupCall(conn, {
      groupJid: m.chat,
      groupMetadata: m.groupMetadata,
      requestedBy: m.pushName || m.senderNumber || '',
      requestedByJid: m.sender || '',
      requestedByAltJid: m.senderAlt || ''
    })
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      if (res.reason === 'busy_same_group') {
        return await m.reply(
          `*Permintaan Sebelumnya Masih Diproses*\n\n` +
          `Bot masih menyiapkan koneksi Berbincang Grup untuk grup ini. Tunggu beberapa saat.`
        )
      }
      if (res.reason === 'no_remote_members') {
        return await m.reply(
          `*Tidak Ada Anggota Lain di Grup*\n\n` +
          `Bot membutuhkan minimal satu anggota lain di dalam grup untuk membuka sesi Berbincang Grup.`
        )
      }
      if (res.reason === 'community_announce_not_supported') {
        return await m.reply(
          `*Grup Pengumuman Komunitas Tidak Didukung*\n\n` +
          `Saluran pengumuman komunitas tidak mendukung pembukaan Berbincang Grup.`
        )
      }
      if (res.reason === 'offer_rejected') {
        return await m.reply(buildOfferRejectedReply(res, usedPrefix, command))
      }
      return await m.reply(
        `*Gagal Masuk Berbincang Grup*\n\n` +
        `${res.message || 'Sesi Berbincang Grup tidak dapat disambungkan saat ini.'}`
      )
    }

    if (res.action === 'already_active') {
      const playingNote = res.currentTrack?.title
        ? `- Sedang Diputar : \`${res.currentTrack.title}\`\n`
        : `- Status : \`Standby (Siap Memutar)\`\n`
      return await m.reply(
        `*Bot Sudah Berada di Berbincang Grup*\n\n` +
        `${playingNote}` +
        `- Peserta Terhubung : \`${res.connectedParticipants}\`\n` +
        `- ID Sesi : \`${res.callId}\`\n\n` +
        `Kirim \`${usedPrefix}${command} <tautan|judul_lagu>\` untuk langsung memutar audio.`
      )
    }

    if (res.action === 'joined') {
      return await m.reply(
        `*Bot Bergabung & Standby di Berbincang Grup*\n\n` +
        `Bot langsung masuk ke Berbincang Grup yang sudah aktif dan siap memutar musik tanpa menyambung ulang.\n` +
        `- Status : \`Standby\`\n` +
        `- ID Sesi : \`${res.callId}\`\n\n` +
        `Kirim \`${usedPrefix}${command} <tautan|judul_lagu>\` untuk langsung memutar audio atau \`${usedPrefix}${command} stop\` untuk keluar.`
      )
    }

    return await m.reply(
      `*Ruang Berbincang Grup Dibuka (Standby)*\n\n` +
      `Bot telah membuka ruang Berbincang Grup dan standby di dalam ruang. Anggota dapat langsung bergabung sekarang.\n` +
      `- Total Anggota : \`${res.participantCount}\` peserta\n` +
      `- ID Sesi : \`${res.callId}\`\n\n` +
      `Kirim \`${usedPrefix}${command} <tautan|judul_lagu>\` kapan saja untuk langsung memutar audio.`
    )
  }

  // Subperintah: status / info / queue (tanpa tautan baru).
  if (firstToken === 'status' || firstToken === 'info' || (firstToken === 'queue' && !restText)) {
    const status = getGroupCallStatus(m.chat)
    if (!status.active) {
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }
    if (!status.sameGroup) {
      return await m.reply(buildBusyOtherGroupReply(status, usedPrefix, command))
    }

    const nowTitle = status.currentTrack?.title || (status.stateLabel.includes('Standby') ? 'Standby (belum ada lagu)' : 'Menunggu koneksi aktif')
    const nowDuration = status.currentTrack?.durationSec
      ? formatDurationClock(status.currentTrack.durationSec)
      : '-'
    const queueLines = status.queue.length
      ? status.queue
          .slice(0, 5)
          .map((item, idx) => `${idx + 1}. \`${item.title}\` (${formatDurationClock(item.durationSec)})`)
          .join('\n')
      : `- Antrean kosong`

    return await m.reply(
      `*Status Berbincang Grup*\n\n` +
      `- Status : \`${status.stateLabel}\`\n` +
      `- Peserta Terhubung : \`${status.connectedParticipants}\`\n` +
      `- Durasi Sesi : \`${formatDurationClock(status.elapsedSec)}\`\n` +
      `- Audio Bot : \`${status.muted ? 'Dibisukan' : 'Aktif'}\`\n` +
      `- Sedang Diputar : \`${nowTitle}\` (\`${nowDuration}\`)\n` +
      `- Total Antrean : \`${status.queue.length}\` lagu\n\n` +
      `*Daftar Antrean:*\n` +
      `${queueLines}`
    )
  }

  // Subperintah: skip / next.
  if (firstToken === 'skip' || firstToken === 'next') {
    const res = skipGroupCallTrack(m.chat)
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      if (res.reason === 'nothing_playing') {
        return await m.reply(
          `*Tidak Ada Lagu Aktif*\n\n` +
          `Audio sedang tidak memutar track apa pun untuk dilewati.\n` +
          `Gunakan \`${usedPrefix}${command} <tautan_yt>\` untuk memutar lagu.`
        )
      }
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }

    return await m.reply(
      `*Lagu Dilewati*\n\n` +
      `- Dilewati : \`${res.skippedTitle || 'Track sebelumnya'}\`\n` +
      `- Berikutnya : \`${res.nextTrack ? res.nextTrack.title : 'Tidak ada (antrean selesai)'}\``
    )
  }

  // Subperintah: stop / end / leave.
  if (firstToken === 'stop' || firstToken === 'end' || firstToken === 'leave') {
    const res = await stopGroupCall(m.chat, conn)
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }

    if (res.abortedStart) {
      return await m.reply(
        `*Proses Koneksi Dibatalkan*\n\n` +
        `- ID Sesi : \`${res.callId}\`\n` +
        `- Durasi : \`${formatDurationClock(res.elapsedSec)}\`\n` +
        `- Status : \`Dibatalkan saat menghubungkan\``
      )
    }

    if (res.forcedLeave) {
      return await m.reply(
        `*Sinyal Keluar Terkirim*\n\n` +
        `- ID Sesi : \`${res.callId}\`\n` +
        `- Status : \`Terminasi paksa dikirim ke grup\``
      )
    }

    return await m.reply(
      `*Berbincang Grup Dihentikan*\n\n` +
      `- ID Sesi : \`${res.callId}\`\n` +
      `- Durasi Aktif : \`${formatDurationClock(res.elapsedSec)}\`\n` +
      `- Track Terakhir : \`${res.lastTitle || '-'}\``
    )
  }

  // Subperintah: mute / unmute.
  if (firstToken === 'mute' || firstToken === 'unmute') {
    const targetMute = firstToken === 'mute'
    const res = await setGroupCallMute(m.chat, targetMute)
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }

    return await m.reply(
      `*Audio Panggilan Diperbarui*\n\n` +
      `- Status Audio : \`${res.muted ? 'Dibisukan' : 'Aktif'}\`\n` +
      `- ID Panggilan : \`${res.callId}\``
    )
  }

  // 2. VALIDATE — pisahkan mode eksplisit (`now`/`replace`/`add`/`queue`) vs tautan langsung.
  const isReplace = firstToken === 'now' || firstToken === 'replace'
  const isExplicitAdd = firstToken === 'add' || firstToken === 'queue'
  const rawUrlInput = isReplace || isExplicitAdd ? restText : cleanText

  if ((isReplace || isExplicitAdd) && !rawUrlInput) {
    return await m.reply(
      `*Tautan atau Judul Diperlukan*\n\n` +
      `Subperintah \`${firstToken}\` membutuhkan tautan YouTube atau kata kunci judul lagu.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} ${firstToken} <tautan|judul_lagu>\`\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command} ${firstToken} https://youtu.be/dQw4w9WgXcQ\`\n` +
      `- \`${usedPrefix}${command} ${firstToken} never gonna give you up\``
    )
  }

  const looksLikeUrl = /^(?:https?:\/\/|www\.|m\.|music\.|youtube\.com|youtu\.be)/i.test(rawUrlInput)
  const parsedYt = extractYouTubeVideoId(rawUrlInput)

  if (!parsedYt && looksLikeUrl) {
    return await m.reply(
      `*Tautan Tidak Valid*\n\n` +
      `Masukan \`${rawUrlInput}\` bukan tautan video YouTube yang valid.\n\n` +
      `*Format Didukung:*\n` +
      `- \`https://www.youtube.com/watch?v=...\`\n` +
      `- \`https://youtu.be/...\`\n` +
      `- \`https://music.youtube.com/watch?v=...\``
    )
  }

  // 3. WORK — resolusi audio YouTube (tautan atau pencarian judul) dan mulai/gabung/antrekan di VoIP call grup.
  const result = await playYouTubeInGroupCall(conn, {
    groupJid: m.chat,
    groupMetadata: m.groupMetadata,
    url: parsedYt ? parsedYt.canonicalUrl : '',
    query: parsedYt ? '' : rawUrlInput,
    requestedBy: m.pushName || m.senderNumber || '',
    requestedByJid: m.sender || '',
    requestedByAltJid: m.senderAlt || '',
    replaceCurrent: isReplace
  })

  if (!result.ok) {
    if (result.reason === 'busy_other_group') {
      return await m.reply(buildBusyOtherGroupReply(result, usedPrefix, command))
    }
    if (result.reason === 'busy_same_group') {
      return await m.reply(
        `*Permintaan Sebelumnya Masih Diproses*\n\n` +
        `Bot masih menyiapkan audio dan koneksi Berbincang Grup untuk grup ini. Tunggu beberapa saat sebelum mengirim perintah baru.`
      )
    }
    if (result.reason === 'no_remote_members') {
      return await m.reply(
        `*Tidak Ada Anggota Lain di Grup*\n\n` +
        `Bot membutuhkan minimal satu anggota lain di dalam grup untuk membuka sesi Berbincang Grup.`
      )
    }
    if (result.reason === 'duration_exceeded') {
      return await m.reply(
        `*Durasi Audio Melebihi Batas*\n\n` +
        `Durasi audio YouTube melebihi batas maksimal pemutaran panggilan grup.\n` +
        `- Durasi Audio : \`${formatDurationClock(result.durationSec)}\`\n` +
        `- Batas Maksimal : \`${formatDurationClock(result.maxDurationSec || MAX_DURATION_SEC)}\``
      )
    }
    if (result.reason === 'size_exceeded') {
      const maxMb = Math.round((result.maxBytes || MAX_AUDIO_BYTES) / (1024 * 1024))
      return await m.reply(
        `*Ukuran Audio Melebihi Batas*\n\n` +
        `Ukuran stream audio melebihi batas unduhan maksimal \`${maxMb}\` MB.`
      )
    }
    if (result.reason === 'live_not_supported') {
      return await m.reply(
        `*Siaran Langsung Tidak Didukung*\n\n` +
        `Siaran langsung (live stream) YouTube belum didukung untuk pemutaran panggilan suara.`
      )
    }
    if (result.reason === 'community_announce_not_supported') {
      return await m.reply(
        `*Grup Pengumuman Komunitas Tidak Didukung*\n\n` +
        `Saluran pengumuman komunitas tidak mendukung pembukaan Berbincang Grup.`
      )
    }
    if (result.reason === 'call_ended') {
      return await m.reply(
        `*Berbincang Grup Berakhir*\n\n` +
        `Sesi Berbincang Grup telah berakhir sebelum pemutaran audio dimulai.`
      )
    }
    if (result.reason === 'search_not_found') {
      return await m.reply(
        `*Lagu Tidak Ditemukan*\n\n` +
        `Tidak ditemukan hasil YouTube non-live yang sesuai untuk kata kunci \`${result.query || rawUrlInput}\`.`
      )
    }
    if (result.reason === 'offer_rejected') {
      return await m.reply(buildOfferRejectedReply(result, usedPrefix, command))
    }
    return await m.reply(
      `*Audio Tidak Tersedia*\n\n` +
      `${result.message || 'Audio YouTube tidak dapat diproses saat ini.'}`
    )
  }

  const { track } = result
  const durationLabel = track.durationSec > 0 ? formatDurationClock(track.durationSec) : 'Tidak diketahui'

  // 4. DELIVER — kirim informasi pemutaran panggilan grup.
  if (result.action === 'playing_in_standby') {
    return await m.reply(
      `*Memutar di Berbincang Grup*\n\n` +
      `Audio langsung diputar di ruang Berbincang Grup yang sedang standby tanpa menyambung ulang.\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- ID Sesi : \`${result.callId}\``
    )
  }

  if (result.action === 'queued') {
    return await m.reply(
      `*Ditambahkan ke Antrean Panggilan*\n\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- Posisi Antrean : \`#${result.position}\``
    )
  }

  if (result.action === 'replaced') {
    return await m.reply(
      `*Audio Panggilan Diganti*\n\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- ID Panggilan : \`${result.callId}\``
    )
  }

  if (result.action === 'joined') {
    return await m.reply(
      `*Berhasil Bergabung ke Berbincang Grup*\n\n` +
      `Grup ini sudah memiliki sesi Berbincang Grup aktif, sehingga bot langsung bergabung dan memutar audio ke stream.\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- ID Sesi : \`${result.callId}\`\n\n` +
      `Gunakan \`${usedPrefix}${command} skip\` untuk melewati lagu atau \`${usedPrefix}${command} stop\` untuk mengakhiri.`
    )
  }

  return await m.reply(
    `*Berbincang Grup Dimulai*\n\n` +
    `Bot telah membuka ruang Berbincang Grup (tarik panel bawah atau ketuk Gabung di bar obrolan). Audio akan otomatis diputar saat ada anggota yang bergabung.\n` +
    `- Judul : \`${track.title}\`\n` +
    `- Kanal : \`${track.author}\`\n` +
    `- Durasi : \`${durationLabel}\`\n` +
    `- Total Anggota : \`${result.participantCount}\` peserta\n` +
    `- ID Sesi : \`${result.callId}\`\n\n` +
    `Gunakan \`${usedPrefix}${command} skip\` untuk melewati lagu atau \`${usedPrefix}${command} stop\` untuk mengakhiri.`
  )
}

handler.help = [
  'playcall join',
  'playcall <tautan|judul_lagu>',
  'playcall now <tautan|judul_lagu>',
  'playcall skip',
  'playcall status',
  'playcall stop'
]
handler.tags = ['tools']
handler.command = ['playcall', 'pc']
handler.group = true

export default handler

# PRD — Marimo v3.0.0 (Execution-Ready Engineering Specification)

> **Status:** Locked & Audited Blueprint — Ready for Hydrogen Step-by-Step Execution  
> **Target Version:** `3.0.0` (upgrade dari `2.0.7`)  
> **Workspace:** `c:\Users\Administrator\Documents\Coding Project\NodeJS\habNoir`  
> **OS Targets:** Windows x64 (local dev) & Linux x64 (`/srv/botwa`, systemd)  
> **Runtime:** Node.js `20+` (ESM), `@rexxhayanasidev/elaina-baileys`, SQLite WAL (`better-sqlite3`), + Native Go VoIP Sidecar (`native/voip-core`)

---

## 0. Aturan Non-Negotiable (Wajib Dipatuhi Tanpa Pengecualian)

1. **DILARANG mengubah file apa pun di dalam `node_modules/`.**
2. **DILARANG menjalankan `git commit` atau `git push`** sebelum user meminta secara eksplisit.
3. **WAJIB mengikuti kontrak `.agents/skills/plugin-builder/SKILL.md` 100%** untuk setiap file di `plugins/**`:
   - Urutan wajib: `import` -> `const handler` (4 fase: **Guard -> Validate -> Work -> Deliver**) -> metadata (`help`, `tags`, `command`, flags) -> `export default handler`.
   - **NOL `try/catch`**, **NOL `.catch(() => {})`** di dalam plugin (error ditangani terpusat di `utils/errorHandler.js`).
   - **NOL pesan tunggu** (*"Sedang memproses..."*, *"Mohon tunggu..."*); reaksi `⌛ -> ✔️ / ✖️` otomatis dari `executePlugin`.
   - **NOL `m.react()` status** dan **NOL `console.log`/`console.error`** di plugin.
   - Seluruh output user **Bahasa Indonesia** yang netral, padat, profesional, konsisten memakai `*Bold*` dan `` `backtick` ``, **tanpa emoji di badan pesan**.
   - Downloader wajib default mengirim media HD (`{ hd: true }`) + audio `MP3` bila relevan, serta mendukung mode opsional (`mp3`, `mp4`).
4. **DILARANG menambah delay/rate-limit buatan pada pengiriman/edit pesan user:** `!spamedit 500 2` harus tetap berjalan pada kecepatan penuh tanpa hambatan.
5. **DILARANG menghapus `utils/voip/crypto.js` dan `utils/voip/signaling.js` di Fase 1!** Kedua file ini menjadi referensi KAT (*Known-Answer Test*) sampai `native/voip-core` (Go) di Fase 2 lulus 100% tes paritas bit-per-bit; penghapusan hanya boleh dilakukan di akhir Fase 2.
6. **Eksekusi 1 fase per giliran:** selesai -> jalankan SEMUA perintah verifikasi fase tersebut -> pastikan `exit code 0` -> laporkan hasil dan berhenti menunggu arahan fase berikutnya.

---

## 1. KPI & Target Rilis `v3.0.0`

| Metrik | Kondisi `v2.0.7` | Target `v3.0.0` |
|---|---|---|
| Overhead dispatch command teks (`handler.js`) | ~5–15 ms | `< 5 ms` (`O(1)` Map) |
| Throughput `!spamedit 500 2` | Lolos 500x jeda 2 ms | `100%` lolos tanpa regresi |
| Cold boot ke socket siap | ~2–4 detik | `< 1.5 detik` |
| RAM idle pasca-sync | ~180–350 MB (residu JSDOM) | `< 120 MB` (WebPO short-lived worker) |
| Offline sync `~9.000` stanza | ~115 detik | `< 45 detik` |
| Dependency mati di `package.json` | 4 (`@gradio/client`, `axios`, `ffmpeg`, `fluent-ffmpeg`) | `0` |
| VoIP `!playcall` grup besar (`> 100` anggota) | Rawan `412` | `100%` sukses tanpa `412` |
| VoIP `!playcall` join Voice Chat aktif | Rawan `411` bila offer terlewat | Langsung join tanpa `411` |
| VoIP `!playcall` `4` -> `32+` peserta | Putus / *"Menghubungkan"* di orang ke-4 | Stabil `32+` peserta, zero *"Menghubungkan"* |
| VoIP Time-to-Audio | ~8–15 detik | `< 3–5 detik` |
| Brat Canvas | `brat.js` (font OS) + `brat2.js` (`Impact`) + `bratg.js` | 1 plugin `!brat` (statis & `vid`), font Brat pasaran lokal |
| Plugin Baru & Dihapus | Ada `fakeXNXX.js`, `bratg.js`, `brat2.js` | Hapus 3 file tsb; tambah `!yt` (search+DL) & `!xnxx` (search+DL + `!nsfw on/off` per grup) |

---

## 2. FASE 1 — Core Cleanup, RAM Hygiene & Session Stability

### 2.1 Bersihkan Dependency Mati (`package.json`)
Hapus tepat 4 paket berikut dari `dependencies` di `package.json` (terkonfirmasi 0 import di seluruh repo):
- `"@gradio/client"`
- `"axios"`
- `"ffmpeg"`
- `"fluent-ffmpeg"`

Lalu jalankan `npm install` agar `package-lock.json` tersinkron. (JANGAN hapus `node-datachannel` di Fase 1 — masih dipakai VoIP lama hingga Fase 2 selesai.)

### 2.2 Migrasi SQLite & Cache Hydration (`utils/store.js` & `index.js`)

#### A. Skema Eksisting Tabel `chats` (`utils/store.js:156-168`)
```sql
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'private',
  name TEXT,
  muted INTEGER NOT NULL DEFAULT 0,
  mutedUntil INTEGER NOT NULL DEFAULT 0,
  muteReason TEXT,
  bypassRegister INTEGER NOT NULL DEFAULT 0,
  whitelisted INTEGER NOT NULL DEFAULT 0,
  commandCount INTEGER NOT NULL DEFAULT 0,
  lastActiveAt INTEGER,
  updatedAt INTEGER
);
```
**Tambahkan migrasi idempoten tepat setelah blok `CREATE TABLE` di `utils/store.js`:**
- Cek `db.prepare("PRAGMA table_info(chats)").all().some(c => c.name === 'nsfwEnabled')`.
- Jika belum ada: `db.exec("ALTER TABLE chats ADD COLUMN nsfwEnabled INTEGER NOT NULL DEFAULT 0")`.
- Tambahkan prepared statement & export di `utils/store.js`:
  - `isChatNsfwEnabled(chatJid)`:
    - Normalisasi `chatJid` via `normalizeJidSafe(chatJid)`.
    - Cek RAM cache `chatNsfwRamCache` (`Map<string, boolean>`), bila miss query `SELECT nsfwEnabled FROM chats WHERE jid = ?`, simpan di RAM cache, kembalikan `Boolean(row?.nsfwEnabled)`.
  - `setChatNsfw(chatJid, enabled)`:
    - Normalisasi `chatJid`.
    - `INSERT INTO chats (jid, type, nsfwEnabled, updatedAt) VALUES (?, ?, ?, ?) ON CONFLICT(jid) DO UPDATE SET nsfwEnabled = excluded.nsfwEnabled, updatedAt = excluded.updatedAt` (dengan `type = jid.endsWith('@g.us') ? 'group' : 'private'`, `nsfwEnabled = enabled ? 1 : 0`).
    - Perbarui `chatNsfwRamCache.set(normJid, Boolean(enabled))` dan kembalikan `Boolean(enabled)`.

#### B. Persistent `userDevicesCache` Hydration (`utils/store.js` + `index.js`)
**PERHATIAN — Kontrak Tepat Baileys (`messages-send.js:220-232, 303-312`):**
Baileys `getUSyncDevices()` menyimpan dan membaca dari `userDevicesCache` dengan:
- **Key:** `user` string (bagian sebelum `@`, contoh `'628138174768'` atau `'51759389126791'`).
- **Value:** Array of objects **`[{ user: string, server: 'lid' | 's.whatsapp.net', device: number }]`** — **BUKAN** array string `['0', '13']`! (Jika berisi string mentah, `jidEncode(d.user, d.server, d.device)` akan crash!)
- **Method wajib pada objek `userDevicesCache`:** `get(key)`, `set(key, val)`, `del(key)`, `flushAll()`.

Implementasikan helper `createHydratedUserDevicesCache()` di `utils/store.js`:
1. Buat LRU Map (maks `10_000` entri, TTL `6 jam`) yang menyediakan `get(k)`, `set(k, v)`, `del(k)`, `flushAll()`.
2. Saat inisialisasi, baca `SELECT id, value FROM signal_keys WHERE type = 'device-list'` (maks `5_000` baris terbaru) dan untuk setiap baris:
   - Parse `JSON.parse(row.value)` -> array nomor device (mis. `["0","51"]`).
   - Tentukan `server`: cek tabel `lid_mappings` apakah `row.id` cocok sebagai LID (`${row.id}@lid` ada di `lid_mappings.lid` -> `'lid'`, jika ada di `pn` -> `'s.whatsapp.net'`; fallback heuristik jika tidak ditemukan: lewati entri agar tidak salah server).
   - Simpan `[{ user: row.id, server, device: Number(dev) }]` ke cache!
3. Di `index.js` saat memanggil `makeWASocket({...})` (sekitar baris 537–565), tambahkan opsi:
   ```js
   userDevicesCache: store.userDevicesCache,
   ```

#### C. Pertahankan Proteksi Sesi yang Sudah Ada
- Jangan menghapus atau melemahkan `.marimo.pid.lock` (`acquireSingleInstanceLock`), parsing `streamDetail` (`conflict:device_removed`), atau guard non-empty `creds` pada `backupSessionSnapshot()`.

### 2.3 Fast Offline Sync (`utils/offlineSync.js` & `handler.js`)
Di `utils/offlineSync.js`:
- Ubah konstanta:
  - `OFFLINE_BATCH_SIZE_NORMAL = 100`
  - `OFFLINE_BATCH_SIZE_LARGE = 200` (pakai otomatis ketika `previewTotal > 1000`)
  - `BATCH_PACING_MS = 10` (dari `25`)
  - Kurangi log progres dari setiap `10` batch menjadi setiap `25` batch saat `previewTotal > 1000`.

### 2.4 Isolasi BotGuard WebPO Minter (`utils/workers/webpoMinter.js` & `utils/youtubeAudio.js`)
- Buat `utils/workers/webpoMinter.js`:
  - Memuat `JSDOM`, `BotGuardClient`, `WebPoMinter` (pindahkan logika `createWebPoMinter()` dari `utils/youtubeAudio.js:72-215`).
  - Menerima argumen optional `{ visitorData, identifier }` via IPC (`process.on('message', ...)` atau env) -> mint PO token -> kirim `{ ok: true, poToken, visitorData, mintedAt: Date.now() }` via `process.send(...)` -> `process.exit(0)`.
  - Jika error: kirim `{ ok: false, error: err.message }` -> `process.exit(1)`.
- Di `utils/youtubeAudio.js`:
  - Hapus import langsung `JSDOM`, `BotGuardClient`, `WebPoMinter` dari proses utama!
  - Ganti dengan `mintWebPoInWorker()` memakai `child_process.fork(new URL('./workers/webpoMinter.js', import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })` dengan hard timeout `20_000 ms` (`child.kill('SIGKILL')` saat timeout).
  - Cache hasil PO token + visitorData di RAM (TTL `6 jam`).

### 2.5 Verifikasi Wajib Fase 1 (Harus Exit 0 Sebelum Lanjut Fase 2)
```powershell
node --check index.js
node --check handler.js
node --check utils/store.js
node --check utils/offlineSync.js
node --check utils/youtubeAudio.js
node --check utils/workers/webpoMinter.js
```
Dan jalankan unit check (via `node --input-type=module`):
1. `store.setChatNsfw('120363000000000001@g.us', true)` -> `isChatNsfwEnabled(...) === true`, lalu set `false` -> `false`.
2. `store.userDevicesCache.get(...)` mengembalikan array objek `{ user, server, device }` valid (bukan string).
3. Impor `utils/youtubeAudio.js` -> pastikan `typeof globalThis.window === 'undefined'` dan `typeof globalThis.document === 'undefined'` di proses utama.
4. `verify_marimo.mjs` (`C:\Users\Administrator\.gemini\antigravity\brain\8165e4b6-8322-4164-a824-463f788db8fe\scratch\verify_marimo.mjs`) lulus `exit 0`.

---

## 3. FASE 2 — Native Go VoIP Sidecar (`voip-core`) & PlayCall `v3.0.0`

### 3.1 Prasyarat Toolchain Go
Host Windows saat ini belum memiliki `go` (`go : NOT_FOUND`).
Langkah pertama Fase 2:
- Cek `Get-Command go`. Jika belum ada, instal Go `1.23+` (`winget install --id GoLang.Go -e --accept-source-agreements --accept-package-agreements` atau minta user memasang dari `https://go.dev/dl/`), lalu verifikasi `go version`.
- Semua build **WAJIB** menggunakan `CGO_ENABLED=0` (nol dependensi compiler C/MSVC).

### 3.2 Arsitektur Transport WhatsApp Relay yang Benar (KRUSIAL — JANGAN SALAH LAYER!)
Berdasarkan hasil audit `baileys-voip/dist/relay/sdp.js`, `connection.js`, dan `utils/voip/crypto.js`:

WhatsApp Group Relay (`te2` IP:port, contoh `57.144.145.48:3478` / `57.144.1.50:3478`) **BUKAN** raw UDP STUN-only. Lapisan protokol persis dari bawah ke atas:

```text
Layer 4 (App Media & Control):  STUN Allocate (0x0003/0x0103) + WA Ping (0x0801/0x0802) + E2E-SRTP RTP (PT=120)
Layer 3 (DataChannel):          SCTP Association (max-message-size=1500), Stream ID 0, Unordered, MaxRetransmits=0
Layer 2 (Transport Crypto):     DTLS 1.2/1.3 Client (active) -> Server (passive)
                                Pinned Server SHA-256 Fingerprint:
                                F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68
Layer 1 (ICE-Lite UDP Race):    UDP IPv4/IPv6 dual-port race (kirim STUN Binding 0x0001 ke port 3480 & 3478 paralel!)
                                USERNAME = "<remoteUfrag>:<localUfrag>" (remoteUfrag = base64(authToken), 228..260+ chars!)
                                MESSAGE-INTEGRITY = HMAC-SHA1(icePwd) + FINGERPRINT (CRC32 ^ 0x5354554e)
                                Port pertama yang membalas 0x0101 mengunci 4-tuple UDP!
```

**Kenapa Go `pion` menuntaskan masalah orang ke-4 (SFU `195 B` token / `260-char ufrag`) 100%:**
- `libjuice` (`node-datachannel`) membatasi `ufrag <= 255 byte` dan tidak bisa melakukan *Make-Before-Break*.
- Go `pion/stun/v3` + `pion/dtls/v3` + `pion/sctp` tidak punya batas 255 byte pada `USERNAME`, mendukung dual-port race `3480`/`3478` secara native, dan mendukung 2 slot paralel (`primary` + `standby`) untuk perpindahan SFU dalam `< 5 ms`.

### 3.3 Spesifikasi Byte-Level Kripto & STUN WhatsApp (Harus Identik Bit-per-Bit dengan `utils/voip/crypto.js`)

Porting ke `native/voip-core/protocol/crypto.go` & `stun.go`:

1. **Participant ID Normalization (`formatParticipantId`):**
   - Pertahankan `<user>:<device>@lid`; bila `<user>@lid` (tanpa `:`), ubah menjadi `<user>:0@lid`.
2. **SSRC Derivation (`deriveWasmParticipantSsrc`):**
   - `HKDF-SHA256(secret=utf8(callId), salt=uint32LE(slotWord), info=utf8(formattedLid), outLen=4)` -> baca sebagai `uint32LE`.
   - `WASM_STREAM_SLOTS = [[0,0,0],[0,1,1],[0,2,4],[1,0,2],[1,1,3],[1,2,5],[2,0,7],[2,1,8],[2,2,6]]`
   - `audioSsrc = streamSsrcs[0]` (`slotWord=0`), `appDataSsrc` (`slotWord=6`), `hbhFecSsrcs` (`slotWord=7, 8`).
3. **E2E-SRTP Key Derivation (`deriveE2eSrtpKeys`):**
   - Input: `rawEpoch32` (32 byte), `participantLid`.
   - `master = HKDF-SHA256(secret=rawEpoch32[0:32], salt=zeros(32), info=utf8(formatParticipantId(participantLid)), outLen=46)`
   - `masterKey = master[0:16]`, `masterSalt = master[16:30]` (14 byte).
   - `aesCmKdf(masterKey, masterSalt, label, outLen)`:
     - `iv = zeros(16)`; copy `masterSalt[0:14]` ke `iv[0:14]`; `iv[7] ^= label`; encrypt `zeros(outLen)` dengan `AES-128-CTR(masterKey, iv)`.
   - `cipherKey = aesCmKdf(masterKey, masterSalt, 0x00, 16)`
   - `authKey = aesCmKdf(masterKey, masterSalt, 0x01, 20)`
   - `salt = aesCmKdf(masterKey, masterSalt, 0x02, 14)`
4. **E2E-SRTP Audio RTP Packet (`protectAudioRtpPacket`):**
   - Header **16 byte**:
     - `hdr[0] = 0x90` (`V=2, X=1`)
     - `hdr[1] = (marker ? 0x80 : 0x00) | (120 & 0x7f)` (`PT=120` Opus)
     - `hdr[2..3] = uint16BE(seq)`
     - `hdr[4..7] = uint32BE(timestamp)` (increment `320` untuk frame `20 ms` @16kHz atau `960` untuk frame `60 ms` @16kHz)
     - `hdr[8..11] = uint32BE(ssrc)`
     - `hdr[12..13] = 0xdebe` (WhatsApp RTP extension profile)
     - `hdr[14..15] = 0x0000` (extension length = 0)
   - IV 16 byte (`buildE2eRtpIv`):
     - `iv = zeros(16)`; copy `salt[0:14]` ke `iv[0:14]`.
     - XOR `uint32BE(ssrc)` ke `iv[4..7]`.
     - `pktIndex = (uint64(roc) << 16) | uint64(seq)`; XOR 48-bit big-endian `pktIndex` ke `iv[8..13]`.
   - `ciphertext = AES-128-CTR(cipherKey, iv, opusPayload)`.
   - `withoutTag = hdr || ciphertext`.
   - `tag = HMAC-SHA1(authKey, withoutTag || uint32BE(roc))[0:warpMiTagLen]` (default `warpMiTagLen = 4`).
   - Output packet: `withoutTag || tag`.
5. **STUN Allocate Inside DataChannel (`buildWasmGroupStunAllocateRequest`):**
   - Magic Cookie `0x2112a442`, MsgType `0x0003`, TxID 12 byte acak.
   - Urutan atribut TLV (masing-masing di-pad ke kelipatan 4 byte):
     1. `0x4000`: `relayToken` (raw bytes, panjang bebas `169 B` / `195 B` / dst)
     2. Jika `pids.length > 0`: `0x4025` (`createWasmGroupSenderSubscriptions` protobuf) & `0x4021` (`createWasmGroupReceiverSubscriptions` protobuf)
     3. `0x4024`: `createWasmStreamDescriptorsFromSsrcs` protobuf (sertakan `hbhFecSsrcs` jika `pids.length > 1`)
     4. Jika `pids.length > 0`: `0x805a` (`pbVarint(pids.length)`)
     5. `0x0016`: 8 byte (`0x00 0x01 || uint16BE(port ^ 0x2112) || (ipv4 ^ 0x2112a442)`)
     6. `0x0008` (`MESSAGE-INTEGRITY`): `HMAC-SHA1(rawIntegrityKey, pseudoHeader(bodyLen+24) || body)` (20 byte)
   - Respon sukses: MsgType `0x0103` atau `0x0101`. Error: `0x0113` dengan atribut `0x0009`.
   - Keepalive setiap `5 detik`: 20-byte WhatsApp Ping `0x0801` (header `0x0801, 0x0000, 0x2112a442, txId12`) -> balas `0x0802`.

### 3.4 Kontrak IPC Lintas OS (Windows x64 & Linux x64 — TANPA `fd 3`!)
**PERINGATAN WINDOWS:** Jangan pernah memakai POSIX `fd 3` karena tidak portabel di Go Windows!

Gunakan desain dual-channel yang **100% identik di Windows & Linux**:
1. **Control Channel (`stdin`/`stdout` JSON-Lines):**
   - Begitu `voip-core` start, ia membuka TCP listener di `127.0.0.1:0` (ephemeral local port, hanya menerima 1 koneksi lokal dengan auth token 16-byte) lalu langsung mencetak 1 baris ke `stdout`:
     ```json
     {"evt":"ready","audioPort":54321,"authToken":"<32-hex>"}
     ```
   - Perintah Node -> Go (via `stdin` JSON-line):
     - `{"cmd":"init_session","callId":"...","selfLid":"116055066296502:13@lid","epochKeyB64":"...","warpMiTagLen":4}`
     - `{"cmd":"connect_relay","slot":"primary","txId":1,"endpoints":[{"ip":"57.144.145.48","port":3478,"isIpv6":false,"tokenB64":"...","authTokenB64":"..."}],"keyB64":"...","selfPid":0,"participantPids":[0,1]}`
     - `{"cmd":"switch_relay_atomic","fromSlot":"primary","toSlot":"standby"}`
     - `{"cmd":"refresh_allocate","slot":"primary","participantPids":[0,1,2,3]}`
     - `{"cmd":"set_epoch_key","epochTxId":20,"keyB64":"..."}`
     - `{"cmd":"set_muted","muted":false}`
     - `{"cmd":"stop_session","reason":"hangup"}`
   - Event Go -> Node (via `stdout` JSON-line):
     - `{"evt":"relay_allocated","slot":"primary","txId":1,"ip":"57.144.145.48","port":3480,"rttMs":28}`
     - `{"evt":"relay_switched","txId":2,"ip":"57.144.1.50","port":3478}`
     - `{"evt":"relay_error","slot":"standby","txId":2,"code":401,"reason":"..."}`
     - `{"evt":"stats","packetsSent":1500,"packetsDropped":0,"activeRelay":"57.144.1.50:3478"}`
     - `{"evt":"closed","reason":"hangup"}`
2. **Binary Audio Channel (Loopback TCP `127.0.0.1:<audioPort>`):**
   - Handshake awal: Node kirim 16 byte raw `authToken`.
   - Setiap frame Opus: `[uint16BE durationMs (20 atau 60)][uint16BE payloadLen][raw Opus bytes]`.
   - `voip-core` menampung frame di ring buffer (`50` frame = `1 detik`), lalu goroutine pacer monotonic (`time.NewTicker(20ms)` / adaptif `durationMs`) mengenkripsi E2E-SRTP dan mengirim ke slot `primary` yang aktif secara lock-free/atomic!

### 3.5 Signaling Node.js (`utils/voip/signalingV3.js`, `sidecarClient.js`, `opusFeeder.js`, `voipPlayer.js`)
1. **Grup Besar (Anti-`412`):**
   - `<offer lightweight="1">` hanya membawa `<group_info>` berisi `selfUserJid`/`selfDeviceJid` (dengan `CAPABILITY_STANDARD_OPUS_OFFER`) + maksimal `1` target (peminta perintah) + `phash` v2 grup (`resolveGroupVoiceChatPhash`).
   - Tidak ada fanout 31 user `getUSyncDevices`/`assertSessions` sebelum `<offer>`.
   - Saat menunggu ACK `<offer>` di `ws`, abaikan premature `<receipt>` bertag sama sampai `<ack class="call" type="offer">` tiba.
2. **Join Voice Chat Eksisting (Anti-`411`):**
   - `utils/voiceChatObserver.js` mencatat semua `CB:call` (`offer`, `offer_notice`, `group_update`) DAN stub pesan sistem *Voice Chat dimulai* dari `messages.upsert` (`callLogMesssage` / `groupCall`).
   - Jika grup sudah punya Voice Chat tercatat -> langsung kirim `buildActiveGroupPreaccept()` lalu `buildActiveGroupAccept()` (dari `signaling.js:366-406`).
   - Jika `<offer>` tetap dibalas `411`, inspeksi node error/ACK untuk `call-id`/`call-creator` + tunggu `350 ms` cek observer, lalu otomatis fallback ke alur join aktif.
3. **Make-Before-Break SFU Migration (`4` -> `32+` Peserta):**
   - Setiap `<group_update>` diparse oleh `parseGroupInfoNode` & `parseRelayNode(node, lastRelay)`.
   - Jika relay endpoint/token/key berubah: kirim `connect_relay` pada slot `standby`! Slot `primary` tetap memutar audio tanpa terputus. Begitu `relay_allocated` tiba dari `standby`, kirim `switch_relay_atomic` (`< 5 ms`).
   - Jika `participantPids` bertambah tanpa ganti relay IP: kirim `refresh_allocate` pada slot `primary` agar SFU merutekan audio kita ke PID baru.
   - Jika `rekeyRequested === true` (`rekey="1"`): generate `epochKey = crypto.randomBytes(32)`, enkripsi `encodeCallKeyPayload(epochKey)` dengan Signal paralel ke seluruh perangkat berstatus `state === 'connected'` (`timeout 3s/perangkat`, skip perangkat gagal/mati tanpa membatalkan epoch!), kirim `<enc_rekey>` + panggil `set_epoch_key` ke `voip-core`.
   - Saat menerima `<enc_rekey>` masuk dari peer: dekripsi via `signalRepository.decryptMessage` -> `decodeCallKeyPayload` -> kirim `buildEncRekeyReceipt` (atau `buildEncRekeyRetryReceipt` jika gagal dekripsi).
4. **Build Script & Pembersihan Akhir Fase 2:**
   - Buat `scripts/build-voip.mjs` + tambahkan `"build:voip": "node scripts/build-voip.mjs"` di `package.json`.
   - Hasil build: `bin/marimo-voip-win-x64.exe` & `bin/marimo-voip-linux-x64` (`bin/` masuk `.gitignore`).
   - Setelah seluruh uji Fase 2 lulus, hapus `utils/voip/{customGroupCall,crypto,opusStream,signaling,resilientHost,stunProxy,pcmStream}.js` dan hapus `node-datachannel` dari `package.json` lalu `npm install`.

### 3.6 Verifikasi Wajib Fase 2
```powershell
cd native/voip-core; go test -v ./...; cd ../..
npm run build:voip
node scratch/verify_voip_v3.mjs
```
`verify_voip_v3.mjs` wajib membuktikan:
1. **KAT Bit-Exact Parity:** output `go` untuk `deriveWasmParticipantSsrc`, `deriveE2eSrtpKeys`, `protectAudioRtpPacket`, `buildWasmGroupStunAllocateRequest` (termasuk token `195 B` & `32` PIDs) identik byte-per-byte dengan `utils/voip/crypto.js` sebelum `crypto.js` dihapus.
2. **Make-Before-Break SFU Handover:** mock ICE+DTLS+SCTP relay #1 -> kirim frame Opus -> mock SFU relay #2 (`195 B` token) -> `switch_relay_atomic` -> frame terus mengalir ke relay #2 dengan `0` drop.
3. **32-Peer Partial Rekey:** `3` dead devices di-skip, `29` healthy devices menerima `<enc_rekey>`, epoch tetap aktif.
4. **Live Test:** grup besar tanpa `412`, join Voice Chat aktif tanpa `411`, `4+` orang join bersamaan tetap memutar musik lancar.

---

## 4. FASE 3 — Refactor Plugin, Penghapusan & Fitur Baru

### 4.1 Hapus Plugin Lama
Hapus permanen:
- `plugins/fun/fakeXNXX.js`
- `plugins/fun/bratg.js`
- `plugins/fun/brat2.js`

### 4.2 Unified Brat Canvas (`assets/fonts/` + `utils/bratRenderer.js` + `plugins/fun/brat.js`)
- **Asset Font Lokal (`assets/fonts/LiberationSansNarrow-Regular.ttf`):**
  - Unduh 1x saat implementasi dan simpan di `assets/fonts/LiberationSansNarrow-Regular.ttf` dari sumber resmi open-source:
    - Primary: `https://raw.githubusercontent.com/liberationfonts/liberation-fonts/main/src/LiberationSansNarrow-Regular.ttf` (atau fallback Google Fonts `https://raw.githubusercontent.com/google/fonts/main/ofl/archivonarrow/ArchivoNarrow%5Bwght%5D.ttf` / `LiberationSansNarrow` via jsDelivr `https://cdn.jsdelivr.net/gh/googlefonts/liberation-fonts@main/fonts/ttf/LiberationSansNarrow-Regular.ttf`).
  - Verifikasi file TTF valid (`> 30 KB`, magic bytes `00 01 00 00` atau `OTTO`).
- **Modul `utils/bratRenderer.js`:**
  - Export:
    - `renderBratStatic(text, { theme = 'white' })` -> `Promise<Buffer>` (PNG 512x512 -> `createSticker` WebP)
    - `renderBratAnimated(text, { theme = 'white' })` -> `Promise<Buffer>` (WebP animasi `< 500 KB` via `ffmpeg-static`)
  - Tema: `white` (`#ffffff`/`#000000`), `green` (`#8ace00`/`#000000`), `black` (`#000000`/`#ffffff`).
  - Tipografi Brat pasaran: font lokal `BratNarrow` + `ctx.scale(0.90, 1)` untuk proporsi *Arial Narrow* autentik, justify pada baris sebelum baris terakhir, `lineHeight = fontSize * 1.10`, soft blur `sharp(...).blur(1.35)`, cache emoji Apple lokal di `assets/cache/emoji-apple.json` (fallback graceful bila offline).
- **Plugin `plugins/fun/brat.js` (0 `try/catch`!):**
  - `handler.command = ['brat', 'bratvid', 'brat2']`
  - `handler.tags = ['fun']`
  - `handler.help = ['brat <teks>', 'brat vid <teks>', 'brat green <teks>']`
  - Parsing argumen:
    - Bila command `bratvid`/`brat2` ATAU token pertama `vid`/`anim`/`gif` -> mode animasi (`maxLen = 80`).
    - Token tema opsional (`white`/`putih`, `green`/`hijau`, `black`/`hitam`) -> terapkan tema, sisa teks jadi konten.
    - Guard kosong -> panduan lengkap; validasi panjang teks & teks sisa kosong -> pesan spesifik Bahasa Indonesia.

### 4.3 YouTube Search + Downloader Terpadu (`utils/youtubeService.js` + `plugins/downloader/youtube.js`)
- **Service `utils/youtubeService.js`:**
  - Export:
    - `extractYouTubeVideoId(input)` -> `{ videoId, canonicalUrl } | null`
    - `searchYouTube(query, { limit = 6 })` -> `Promise<Array<{ videoId, title, author, durationSec, durationText, viewsText, url, thumbnail, isLive }>>`
    - `resolveYouTubeDownload(urlOrId, { mode = 'both' })` -> `Promise<{ title, author, durationSec, url, videoBuffer?, audioBuffer?, videoMime?, audioTitle }>`
  - Batas ketat: tolak `isLive`, video maks `30 menit` (`1800s`) / `95 MB`, audio maks `60 menit` (`3600s`) / `60 MB`.
  - Integrasikan `searchYouTube()` juga ke `utils/voipPlayer.js` agar `!pc <judul lagu>` bisa langsung memutar hasil pencarian teratas!
- **Plugin `plugins/downloader/youtube.js` (0 `try/catch`!):**
  - `handler.command = ['yt', 'youtube', 'yts', 'ytmp3', 'ytmp4', 'play']`
  - `handler.tags = ['downloader']`
  - `handler.help = ['yt <tautan|kata_kunci>', 'yt mp3 <tautan>', 'yt mp4 <tautan>', 'yts <kata_kunci>', 'play <judul>']`
  - Alur:
    - `!yts <query>` / `!yt search <query>` / `!yt <bukan URL>` -> kirim 6 hasil pencarian bernomor.
    - `!play <query>` -> cari hasil non-live teratas (`<= 60 menit`), kirim audio `MP3` + detail singkat.
    - `!yt <url>` -> kirim video HD (`{ hd: true }`) + audio `MP3`.
    - `!yt mp3 <url>` / `!ytmp3 <url>` -> audio `MP3` saja.
    - `!yt mp4 <url>` / `!ytmp4 <url>` -> video HD (`{ hd: true }`) saja.

### 4.4 NSFW Toggle Per Grup (`plugins/tools/nsfw.js` + `plugins/owner/chatmanage.js` + `config.json`)
- Tambah di `config.json`:
  ```json
  "nsfw": {
    "enabled": true,
    "allowPrivate": true
  }
  ```
- Buat `plugins/tools/nsfw.js` (`handler.command = ['nsfw']`, `handler.tags = ['tools']`, `handler.group = true`, 0 `try/catch`):
  - Input kosong atau `status` -> tampilkan status NSFW grup saat ini (`Aktif`/`Nonaktif`) + panduan.
  - `on`/`aktif` atau `off`/`nonaktif` -> wajib `m.isAdmin || m.isOwner` (bila bukan, balas pesan penolakan Bahasa Indonesia yang jelas); simpan via `store.setChatNsfw(m.chat, true/false)`.
  - Argumen tak dikenal -> pesan validasi Bahasa Indonesia.
- Perbarui `plugins/owner/chatmanage.js`:
  - Tambah `'nsfw'` ke `VALID_SUBCMDS` dan `LIST_FILTERS` (`nsfw`).
  - Dukung `!chat nsfw [target|#no|here] <on|off>` dan tampilkan baris `- Mode NSFW : \`Aktif / Nonaktif\`` pada `!chat info`.

### 4.5 XNXX Search + Downloader (`utils/xnxxScraper.js` + `plugins/downloader/xnxx.js`)
- **Scraper `utils/xnxxScraper.js` (pure `fetch`, timeout `15s`, tanpa headless browser):**
  - Export:
    - `isXnxxUrl(input)` -> `boolean` (cek hostname berakhiran `xnxx.com`, `xnxx.tv`, `xnxx2.com`, `xnxx3.com`).
    - `searchXnxx(query, { limit = 8 })` -> `Promise<Array<{ title, url, duration, resolution, views }>>`
      - Fetch `https://www.xnxx.com/search/${encodeURIComponent(query)}` -> parse blok `<div id="video_..." ... class="thumb-block">` untuk href (`/video-...`), title, durasi, metadata.
    - `resolveXnxxVideo(url)` -> `Promise<{ title, url, thumb, highUrl, lowUrl, hlsUrl, duration }>`
      - Parse regex dari inline JS halaman:
        - `html5player\.setVideoTitle\('([^']+)'\)`
        - `html5player\.setVideoUrlHigh\('([^']+)'\)`
        - `html5player\.setVideoUrlLow\('([^']+)'\)`
        - `html5player\.setVideoHLS\('([^']+)'\)`
        - `html5player\.setThumbUrl169\('([^']+)'\)`
    - `downloadXnxxVideo(videoInfo, { maxBytes = 95 * 1024 * 1024 })` -> cek `HEAD Content-Length` pada `highUrl`, bila `> maxBytes` otomatis fallback ke `lowUrl`; bila tetap `> maxBytes` lempar Error Bahasa Indonesia; bila hanya `hlsUrl` remux ke MP4 via `ffmpeg-static`.
- **Plugin `plugins/downloader/xnxx.js` (0 `try/catch`!):**
  - `handler.command = ['xnxx', 'xnxxsearch', 'xnxxdl']`
  - `handler.tags = ['downloader']`
  - `handler.help = ['xnxx <kata_kunci>', 'xnxx <tautan>']`
  - **Guard Akses (dijalankan PERTAMA sebelum apapun):**
    1. Jika `config.nsfw?.enabled === false` -> balas fitur NSFW dinonaktifkan secara global.
    2. Jika `m.isGroup && !store.isChatNsfwEnabled(m.chat)` -> balas fitur NSFW nonaktif di grup ini dan arahkan Admin/Owner menjalankan `` `${usedPrefix}nsfw on` ``.
    3. Jika `m.isPrivate && config.nsfw?.allowPrivate === false && !m.isOwner` -> balas fitur NSFW di chat pribadi dibatasi.
  - **Alur:** kosong -> panduan; kata kunci / `xnxxsearch` -> 8 hasil pencarian bernomor; URL / `xnxxdl` -> unduh & kirim `{ video: buffer, hd: true, caption }` (mode opsional `mp3` hanya jika diminta eksplisit).

### 4.6 Verifikasi Wajib Fase 3
1. Pastikan `fakeXNXX.js`, `bratg.js`, `brat2.js` sudah terhapus.
2. Audit statis pada semua file baru/teredit di `plugins/`: pastikan **0** `try {`, **0** `.catch(() =>`, **0** `m.react(` status, **0** pesan tunggu.
3. `node --check` semua file baru & teredit (`exit 0`).
4. Jalankan `verify_plugins_v3.mjs`:
   - `renderBratStatic` & `renderBratAnimated` menghasilkan buffer PNG/WebP valid (`< 500 KB`) dengan font lokal `assets/fonts/LiberationSansNarrow-Regular.ttf`.
   - `youtubeService.extractYouTubeVideoId` + `searchYouTube` lulus.
   - `nsfw` guard memblokir `!xnxx` saat grup `OFF`, mengizinkan saat `ON`.
   - `xnxxScraper` parser lulus fixture HTML test (search + `setVideoUrlHigh`/`Low` + batas `95 MB`).

---

## 5. FASE 4 — Release `v3.0.0`, Regresi & Dokumentasi

1. Update versi ke `3.0.0` di:
   - `package.json` (`"version": "3.0.0"`)
   - `config.json` (`"botVersion": "3.0.0"`)
   - `CHANGELOG.md` (entri lengkap `## [3.0.0]`)
   - `README.md` (fitur v3.0.0, instruksi `npm run build:voip`, deploy Linux `/srv/botwa`)
2. Jalankan seluruh test suite akhir (`node --check`, `go test ./...`, `npm run build:voip`, `verify_marimo.mjs`, `verify_voip_v3.mjs`, `verify_plugins_v3.mjs`) -> semua `exit 0`.
3. Serahkan checklist live testing ke user (`!spamedit 500 2`, `!rvo`, `!brat` statis & `vid`, `!yt`/`!yts`/`!play`, `!nsfw on/off`, `!xnxx`, `!pc` grup besar / join aktif / 4+ peserta).

---

## 6. Playbook Prompt untuk Eksekusi dengan Hydrogen (Copy-Paste Per Fase)

- **Prompt Fase 1:**
  > Baca `docs/PRD_v3.0.0.md` Bagian 0 dan Bagian 2 (Fase 1). Kerjakan HANYA Fase 1 (cleanup `package.json`, migrasi `nsfwEnabled` & `userDevicesCache` hydration di `utils/store.js` + `index.js`, fast `offlineSync.js`, dan worker `utils/workers/webpoMinter.js`). Jalankan seluruh verifikasi Bagian 2.5 sampai exit 0 lalu laporkan hasilnya. Jangan lanjut ke Fase 2 dan jangan git commit/push.

- **Prompt Fase 2:**
  > Baca `docs/PRD_v3.0.0.md` Bagian 0 dan Bagian 3 (Fase 2). Pastikan Go 1.23+ terpasang, bangun `native/voip-core` (`CGO_ENABLED=0`) persis sesuai Bagian 3.2–3.4 (ICE+DTLS+SCTP DataChannel + STUN Allocate + E2E-SRTP/WARP + loopback TCP audio IPC), integrasikan `signalingV3.js` & `voipPlayer.js`, lalu loloskan seluruh verifikasi Bagian 3.6 termasuk KAT bit-exact sebelum membersihkan file VoIP legacy. Jangan git commit/push.

- **Prompt Fase 3:**
  > Baca `docs/PRD_v3.0.0.md` Bagian 0 dan Bagian 4 (Fase 3) serta `.agents/skills/plugin-builder/SKILL.md`. Kerjakan HANYA Fase 3: hapus `fakeXNXX.js`, `bratg.js`, `brat2.js`; implementasi Brat terpadu + font lokal, YouTube Search+DL (`youtube.js`), NSFW toggle per grup (`nsfw.js` + `chatmanage.js`), dan XNXX Search+DL (`xnxx.js`). Loloskan seluruh verifikasi Bagian 4.6. Jangan git commit/push.

- **Prompt Fase 4:**
  > Baca `docs/PRD_v3.0.0.md` Bagian 5 (Fase 4). Naikkan versi ke `3.0.0`, perbarui `CHANGELOG.md` dan `README.md`, jalankan seluruh suite regresi sampai exit 0, dan siapkan checklist uji live. Jangan git commit/push sebelum saya instruksikan.

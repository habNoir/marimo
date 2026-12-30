<div align="center">

```
┌─────────────────────────────────────────────────────────────┐
│  Marimo ── v3.0.0                                           │
│  WhatsApp Multi-Device Autonomous Engine                    │
│  Elaina-Baileys Socket + Native Go VoIP Sidecar (CGO=0)     │
└─────────────────────────────────────────────────────────────┘
```

<p align="center">
<img src="https://img.shields.io/badge/Node.js-%3E%3D20.6-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js Version" />
<img src="https://img.shields.io/badge/Go_Sidecar-%3E%3D1.23_(CGO%3D0)-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go Sidecar" />
<img src="https://img.shields.io/badge/Module-ESM-F7DF1E?style=flat-square&logo=javascript&logoColor=black" alt="ESM" />
<img src="https://img.shields.io/badge/Database-SQLite_(WAL)-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
<img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" />
</p>

</div>

## Overview

Marimo `v3.0.0` is a high-performance WhatsApp Multi-Device bot built on top of [`elaina-baileys`](https://github.com/rexxzyid/elaina-baileys) paired with a zero-CGO native Go VoIP sidecar (`native/voip-core`). It features non-blocking concurrent dispatch, hot reload, hardened SQLite WAL session and `userDevicesCache` persistence, isolated short-lived BotGuard WebPO workers (`utils/workers/webpoMinter.js`), Make-Before-Break Group Voice Chat streaming (`!playcall`), unified local Brat stickers (`!brat`), integrated YouTube search & HD MP4/MP3 downloading (`!yt`, `!yts`, `!play`), per-group NSFW governance (`!nsfw`), and pure-fetch XNXX search & downloading (`!xnxx`).

## Key Features

| Feature | Technical Description |
|---|---|
| Dual Connection Gateway | Supports 8-character pairing codes (auto-detecting Regular WhatsApp `desktop` vs WhatsApp Business `smb_android` companion profiles with minimal ESM hook, `utils/pairingGuard.js` stanza guard, and incomplete-pairing rollback) and Web QR code linking. |
| Hardened Session & Anti-Bad-MAC Guard (`utils/sessionGuard.js`) | Serializes SQLite `signal_keys` writes, revives array/base64 Buffers without corrupting sparse numeric maps, validates credential integrity before `saveCreds`, auto-recovers corrupt `session.db` from `.bak`, quarantines malformed Signal rows, and surgically heals repeated peer `Bad MAC` / group `SenderKey` failures without touching login credentials. |
| Role, Premium & Per-Command Access Control (`!cmdaccess`, `!prem`, `!role`) | O(1) RAM-cached `command_rules` SQLite engine supporting per-command `enable`/`disable`, `free`/`prem` tier assignment, minimum role (`user`, `premium`, `mod`, `admin`, `owner`), chat scope (`all`/`group`/`private`), and chat/user allowlists & denylists alongside timed/permanent Premium management. |
| Live Plugin Manager with Hot Reload (`!plugin`) | Owner commands (`list`, `get`, `add`, `del`, `reload`) with `node --check` temp-file syntax validation, atomic rollback on ESM errors, instant command-index refresh, and fs-watcher race suppression (`utils/pluginManager.js`). |
| Complete Group Management & Reaction Moderation (`!group`, `!kick`, `!add`, `!del`, `!edit`) | Full WhatsApp group controls (`open`/`close`, `lock`/`unlock`, `memberadd`, `approve`, `ephemeral`, `requests`/`approveall`/`rejectall`, `promote`/`demote`, `setname`/`setdesc`/`setpp`, `link`/`revoke`, `hidetag`/`tagall`) plus admin-only reaction-triggered delete (`🗑️`/`❌`) and kick (`👢`/`🚫`) via `!group reactmod on`. |
| Pure-Scrape No-API-Key Downloaders & Cross-Platform Slide Carousels | Zero-API-key HD media + automatic `MP3` downloaders for YouTube (`!yt`/`!yts`/`!play`), TikTok (`!tt`), Instagram 20-slide carousels (`!ig`), Twitter/X (`!x`/`!tw`), Facebook (`!fb`), Pinterest + CSRF Search (`!pin`), SoundCloud + Search (`!sc`), Threads (`!threads`), and NSFW-guarded XNXX (`!xnxx`), delivering multi-slide posts & searches via chunked `HSCROLL_CARDS` interactive slide carousels compatible with Regular WA, WA Business, iOS, and Web (`utils/mediaDelivery.js`). |
| Native Go VoIP Sidecar (`native/voip-core`) | Replaces `node-datachannel` with a standalone `CGO_ENABLED=0` Go binary (`bin/marimo-voip-{win-x64.exe,linux-x64}`) performing dual-port ICE-Lite UDP races (`3480`/`3478`, `USERNAME` > 255B), RFC 7983 DTLS/STUN demux, SHA-256 DTLS fingerprint pinning, SCTP Stream 0 transport, STUN Allocate + 5s WA Ping keepalives, E2E-SRTP/WARP encryption, Make-Before-Break `switch_relay_atomic`, and token-authenticated loopback TCP audio IPC. |
| Group Voice Chat Resilience (`!playcall` / `!pc`) | Anti-`412` lightweight single-target/`phash` offers (zero 31-user pre-offer fanout), anti-`411` `CB:call` + `messages.upsert` stub observation & fallback (`preaccept`/`accept`), 32-peer parallel `<enc_rekey>` with 3s per-device timeouts, and direct YouTube song-title search (`!pc <judul lagu>`). |
| Isolated RAM Hygiene & Fast Sync | Short-lived BotGuard/JSDOM worker (`utils/workers/webpoMinter.js`, `execArgv: []`), dead-dependency removal, `userDevicesCache` SQLite hydration, and tuned `offlineSync.js` batch draining (`100`–`200` stanzas per batch). |
| YouTube Search & Downloader (`!yt`, `!yts`, `!play`) | Pure-Node SABR + WebPO + Innertube pipeline supporting 6-item search (`!yts`), one-command `!play <judul>` (`MP3` <= 60m / 60 MB), and HD MP4 (`<= 30m / 95 MB`) + auto-`MP3` delivery with `mp3`/`mp4` mode flags. |
| Unified Local Brat Canvas (`!brat`) | Bundles local `assets/fonts/LiberationSansNarrow-Regular.ttf`, supports static & animated WebP (`< 500 KB` via `ffmpeg-static`) across `white`, `green`, and `black` themes with graceful local Apple emoji sprite fallback. |
| Per-Group NSFW Governance & XNXX (`!nsfw`, `!xnxx`) | SQLite-backed per-group toggle (`!nsfw on/off/status`, `!chat nsfw`), global `config.nsfw` switches, pure-`fetch` XNXX search (`8` results) and `95 MB`-capped video downloader with automatic HD->SD fallback or HLS FFmpeg remux. |
| Recode-Safe Auto-Updater & Hot Reload | GitHub version checker + `safe`/`merge`/`core` updates with `.marimo-backups/` rollback (`!update`) plus zero-disconnect `plugins/`/`handler.js`/`config.json` hot reload (`utils/hotreload.js`). |
| HD Media Downloaders, Stickers & Tools | TikTok (`!tt`), Instagram (`!ig`), adaptive zero-freeze WebP/audio stickers (`!s`, `!sa`), 7-type View-Once extractor (`!rvo`), BMKG `!gempa`, `!fotolive`, `!pushch`, `!spamedit`, and `!user`/`!chat`/`!blacklist` management. |

## Directory Structure

```text
marimo/
├── index.js                         # Main entrypoint, hot-reload supervisor & WhatsApp socket core
├── handler.js                       # O(1) command dispatcher, dedup, registration & permission guards
├── config.json                      # Bot metadata, owner numbers, nsfw policy, prefix & messages
├── package.json                     # ESM package metadata, dependencies & build:voip / start scripts
├── CHANGELOG.md                     # Full chronological release changelog
├── assets/
│   └── fonts/
│       └── LiberationSansNarrow-Regular.ttf # Bundled local Narrow font for unified !brat canvas
├── bin/                             # Compiled CGO_ENABLED=0 native Go VoIP sidecars (git-ignored)
│   ├── marimo-voip-win-x64.exe
│   └── marimo-voip-linux-x64
├── native/
│   └── voip-core/                   # Standalone Go VoIP sidecar (ICE, DTLS, SCTP, STUN, WARP SRTP, IPC)
│       ├── go.mod
│       ├── main.go
│       ├── protocol/                # crypto.go, stun.go & KAT unit tests
│       └── relay/                   # transport.go & dual-port race / fingerprint pin tests
├── scripts/
│   └── build-voip.mjs               # Cross-OS builder targeting windows/amd64 and linux/amd64
├── utils/
│   ├── voip/                        # V3 signalingV3.js, sidecarClient.js & opusFeeder.js
│   ├── workers/webpoMinter.js       # Isolated child-process BotGuard JSDOM WebPO token minter
│   ├── bratRenderer.js              # Local static & <500 KB animated WebP Brat sticker engine
│   ├── youtubeService.js            # YouTube search, URL parser & 30m/95MB + 60m/60MB downloader
│   ├── youtubeAudio.js              # Pure-Node SABR streamer & Worker WebPO client
│   ├── xnxxScraper.js               # Pure-fetch XNXX search & High->Low 95 MB video downloader
│   ├── voipPlayer.js                # Group Voice Chat queue controller & YouTube stream resolver
│   ├── voiceChatObserver.js         # Passive CB:call & messages.upsert Voice Chat hint observer
│   ├── accessManager.js             # PN<->LID identity, duration/target validation & access gate
│   ├── offlineSync.js               # Fast batched offline catch-up drainer & <status> ACK guard
│   ├── store.js                     # Tuned SQLite WAL store + role/premium/command_rules/reactMod/nsfw & userDevicesCache
│   ├── sessionGuard.js              # Hardened Signal key store, Buffer reviver, SQLite recovery & surgical Bad MAC healer
│   ├── pluginManager.js             # Syntax-checked live plugin CRUD & hot-reload controller
│   ├── groupHelper.js               # PN/LID group target resolution, safe add/kick/delete/edit key helpers
│   ├── mediaScrapers.js             # Zero-API-key pure scrapers for Twitter/X, Facebook, Pinterest, SoundCloud & Threads
│   ├── mediaDelivery.js             # Cross-platform HSCROLL_CARDS slide carousel, Album fallback & WebP->JPEG normalizer
│   ├── crmstore.js                  # SQLite protobuf store & secret decryption
│   ├── sticker.js                   # Adaptive complexity-probed WebP & EXIF engine
│   └── myfunction.js                # Core helpers, local RVO extractor, MP3/Opus/metadata probes
└── plugins/
    ├── downloader/                  # tiktok.js, instagram.js, youtube.js, twitter.js, facebook.js, pinterest.js, soundcloud.js, threads.js, xnxx.js
    ├── fun/                         # brat.js (static + animated)
    ├── general/                     # menu.js, stats.js
    ├── group/                       # groupmanage.js, kick.js, add.js, delete.js, edit.js
    ├── owner/                       # cmdaccess.js, rolemanage.js, pluginmanage.js, chatmanage.js, usermanage.js, blacklist suite, pushch.js, spamedit.js, calldebug.js, update.js, crm.js
    ├── tools/                       # nsfw.js, playcall.js, rvo.js, sticker.js, stickeraudio.js, livephoto.js, gempa.js, crm.js
    └── user/                        # register.js
```

## Prerequisites

- **Node.js**: `v20.6.0` or newer (Node.js `22`–`24` recommended)
- **Go (`1.23+`)**: required when compiling or rebuilding the native VoIP sidecar (`npm run build:voip`)
- **FFmpeg**: bundled automatically via `ffmpeg-static` (registered into `PATH` at startup)
- **Git**

## Installation & Native VoIP Build

**1. Clone the repository & install Node packages**

```bash
git clone https://github.com/habNoir/marimo.git
cd marimo
npm install
```

Core dependencies:

| Package | Purpose |
|---|---|
| [`@rexxhayanasidev/elaina-baileys`](https://github.com/rexxzyid/elaina-baileys) | WhatsApp Multi-Device socket engine (HD media, Audio Stickers, View-Once support) |
| `better-sqlite3` | Native SQLite WAL driver for auth, contacts, groups, NSFW flags, and `userDevicesCache` |
| `youtubei.js` / `googlevideo` / `bgutils-js` / `jsdom` | Pure-Node YouTube search, SABR media streaming, and isolated worker WebPO minting |
| `@napi-rs/canvas` & `sharp` | Local Canvas & image pipeline for unified `!brat` and sticker rendering |
| `node-webpmux` & `ffmpeg-static` | WebP EXIF containers, animated Brat WebP encoding, Opus, MP3, and MP4 muxing |
| `qrcode-terminal` & `pino` | Terminal QR code output and low-overhead Baileys logging |

**2. Build the Native Go VoIP Sidecar (`CGO_ENABLED=0`)**

```bash
npm run build:voip
```

This runs [scripts/build-voip.mjs](file:///c:/Users/Administrator/Documents/Coding%20Project/NodeJS/habNoir/scripts/build-voip.mjs) with `CGO_ENABLED=0` and outputs static binaries to `bin/`:
- Windows x64: `bin/marimo-voip-win-x64.exe`
- Linux x64: `bin/marimo-voip-linux-x64`

You can override the sidecar path at runtime via `VOIP_CORE_BIN=/path/to/marimo-voip`.

**3. Configure `config.json`**

```json
{
  "botName": "Marimo",
  "ownerName": "habNoir",
  "botVersion": "3.0.0",
  "deviceProfile": "auto",
  "ownerNumbers": ["628138174768"],
  "stickerData": { "packname": "Marimo", "author": "habNoir" },
  "channelID": "120363429995207955@newsletter",
  "callDebug": false,
  "defaultGroupBlacklist": true,
  "nsfw": {
    "enabled": true,
    "allowPrivate": true
  },
  "autoUpdate": {
    "enabled": true,
    "autoApply": false,
    "mode": "safe",
    "repo": "habNoir/marimo",
    "branch": "main",
    "checkIntervalHours": 6,
    "notifyOwner": true,
    "ignoreFiles": ["config.json"]
  },
  "prefix": {
    "multi": false,
    "single": "!",
    "list": ["!", ".", "/", "#", "?"]
  }
}
```

| Field | Description |
|---|---|
| `botVersion` | Version string shown in `!menu` and `!stats` (`3.0.0`) |
| `nsfw.enabled` | Global master switch for NSFW commands such as `!xnxx` |
| `nsfw.allowPrivate` | Permits `!xnxx` in private chats when `true` (groups always require `!nsfw on`) |
| `defaultGroupBlacklist` | Blocks groups by default until approved via `!unblacklist` or `!chat allow` |

## Running Locally & Deploying on Linux (`/srv/botwa`)

Start locally with:

```bash
npm start
```

### Linux Production Deployment (`/srv/botwa`, systemd)

1. Sync source code to `/srv/botwa` (with Node.js 20+ and Go 1.23+ installed):
   ```bash
   cd /srv/botwa
   npm ci --omit=dev
   npm run build:voip
   chmod +x bin/marimo-voip-linux-x64
   ```
   *(If cross-compiling from Windows via `npm run build:voip`, deploy `bin/marimo-voip-linux-x64` directly — no Go compiler or CGO/gcc runtime libraries are needed on the VPS.)*
2. Configure `/etc/systemd/system/marimo.service`:
   ```ini
   [Unit]
   Description=Marimo WhatsApp Bot v3.0.0
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=/srv/botwa
   ExecStart=/usr/bin/node /srv/botwa/index.js
   Restart=on-failure
   RestartSec=3
   Environment=NODE_ENV=production

   [Install]
   WantedBy=multi-user.target
   ```
3. Enable & start the service:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now marimo
   journalctl -u marimo -f
   ```

## Available Commands

| Command | Category | Description | Access |
|---|---|---|---|
| `menu` / `help` | general | Menu utama atau daftar perintah per kategori | All Users |
| `stats` / `botstats` / `status` / `ping` | general | Profil bot, latensi, RAM, CPU, dan ukuran SQLite | All Users |
| `yt` / `youtube` / `yts` / `ytmp3` / `ytmp4` / `play` | downloader | Pencarian YouTube, video HD (`30m`/`95 MB`), dan audio `MP3` (`60m`/`60 MB`) | Registered |
| `tt` / `tiktok` / `ttdl` | downloader | Unduh video/slideshow TikTok HD + audio `MP3` | Registered |
| `ig` / `igdl` / `instagram` / `igstory` | downloader | Unduh post/reel/carousel Instagram HD + audio `MP3` | Registered |
| `twitter` / `tw` / `x` / `xdl` | downloader | Unduh video HD, GIF, dan foto Twitter/X + `MP3` (tanpa API key) | Registered |
| `facebook` / `fb` / `fbdl` | downloader | Unduh video/Reels Facebook HD + `MP3` (tanpa API key) | Registered |
| `pinterest` / `pin` / `pindl` | downloader | Unduh pin foto/video HD atau cari gambar HD Pinterest (tanpa API key) | Registered |
| `soundcloud` / `sc` / `scdl` | downloader | Cari & unduh track SoundCloud langsung menjadi `MP3` (tanpa API key) | Registered |
| `threads` / `th` / `thdl` | downloader | Unduh foto, carousel, & video HD Threads + `MP3` (tanpa API key) | Registered |
| `xnxx` / `xnxxsearch` / `xnxxdl` | downloader | Pencarian 8 video & unduh MP4 XNXX (`<= 95 MB`) | Registered + NSFW Gate |
| `group` / `gc` / `grup` / `open` / `close` / `promote` / `demote` / `hidetag` / `tagall` / `reactmod` | group | Perizinan lengkap grup, link, permintaan gabung, & moderasi reaksi (`del`/`kick`) | Group (Admin/Owner) |
| `kick` / `remove` / `add` / `invite` | group | Keluarkan atau tambahkan anggota grup (dengan proteksi admin/owner & fallback link `403`) | Group (Admin + Bot Admin) |
| `del` / `delete` / `edit` | group | Hapus pesan terbalas atau edit pesan teks bot | Admin/Owner (Group) / Private |
| `brat` / `bratvid` / `brat2` | fun | Stiker Brat statis & animasi `< 500 KB` (`white`, `green`, `black`) | Registered |
| `nsfw` | tools | Cek status (`!nsfw`) atau ubah izin NSFW grup (`!nsfw on/off`) | Group (Admin/Owner) |
| `playcall` / `pc` | tools | Putar tautan atau judul lagu YouTube ke Berbincang Grup VoIP | Group (Registered) |
| `sticker` / `s` | tools | Ubah gambar atau video pendek menjadi stiker WebP | Registered |
| `stickeraudio` / `staudio` / `saudio` / `sa` | tools | Buat stiker audio WhatsApp bebas freeze | Registered |
| `readvo` / `rvo` / `viewonce` | tools | Ekstrak media sekali lihat (7 tipe View-Once) | Registered |
| `fotolive` / `livephoto` / `livepic` | tools | Konversi video menjadi WhatsApp Live Photo HD | Registered |
| `gempa` / `bmkg` / `infogempa` | tools | Info gempa terkini BMKG & notifikasi otomatis | Registered |
| `createrelay` / `relaymsg` | tools | Generator pesan interaktif relay WhatsApp | Registered |
| `register` / `reg` | user | Registrasi pengguna (`!register nama.umur`) | Private Chat |
| `cmdaccess` / `setcmd` / `cmd` | owner | Atur kebijakan per-perintah (`enable`/`disable`, `free`/`prem`, `role`, `scope`, `allowchat`/`denychat`, `allowuser`/`denyuser`) | Owner Only |
| `prem` / `premium` / `addprem` / `delprem` / `listprem` / `role` | owner | Kelola masa aktif Premium (durasi/permanen) & role pengguna (`user`/`mod`/`admin`) | Owner Only |
| `plugin` / `plugins` / `getplugin` / `addplugin` / `delplugin` / `reloadplugin` | owner | Tambah, baca, hapus, dan hot-reload plugin secara langsung dengan validasi sintaks | Owner Only |
| `chat` / `chatmanage` / `listchat` | owner | Manajemen chat & grup (`list`, `cari`, `info`, `allow`, `defaultbl`, `mute`, `bypass`, `nsfw`, `blacklist`, `sync`) | Owner Only |
| `user` / `usermanage` / `listuser` / `unreg` | owner | Manajemen pengguna terpadu PN/LID/`@username` | Owner Only |
| `blacklist` / `unblacklist` / `listblacklist` | owner | Manajemen blacklist user & grup beserta durasi | Owner Only |
| `pushch` / `sendch` / `chpush` | owner | Publikasi pesan/media ke Saluran WhatsApp | Owner Only |
| `spamedit` / `testedit` | owner | Stress-test kestabilan edit pesan beruntun | Owner Only |
| `calldebug` / `cdebug` / `callinfo` / `lastcall` | owner | Diagnostik & logging panggilan WhatsApp | Owner Only |
| `update` / `cekversi` / `version` / `autoupdate` | owner | Cek rilis GitHub & pembaruan recode-safe | Owner Only |
| `crm` / `crm2` / `insp` / `adn` / `relay` / `lastchat` / `fn` / `proto` | owner | CRM & Protobuf stanza debugger | Owner Only |

## Acknowledgements

- **Allah SWT**, for making the development of this project possible
- **My parents**, for their endless support and prayers
- **Elen**, for her constant love, support, and encouragement
- **AI**, for assisting with development and documentation
- **[elaina-baileys](https://github.com/rexxzyid/elaina-baileys)**, the library this project is built on
- **My friends**, for their support, ideas, and encouragement
- **Everyone else** who contributed, directly or indirectly, to this project

## License

This project is licensed under the **[MIT License](LICENSE)**.

<div align="center">

─────────────────────────────────────────────────────────────

*Developed by habNoir — built for speed and reliability.*

─────────────────────────────────────────────────────────────

</div>

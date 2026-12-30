/**
 * @file index.js
 * Application bootstrap, supervisor loop, and resilient WhatsApp socket runtime.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'

const HOT_RESTART_EXIT_CODE = 75
const INSTANCE_LOCK_PATH = path.resolve(process.cwd(), 'database', 'session', '.marimo.pid.lock')

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/**
 * Ensures only one top-level Marimo process uses database/session/session.db at a time.
 */
function acquireSingleInstanceLock() {
  if (process.env.__MARIMO_WORKER === '1') return () => {}

  fs.mkdirSync(path.dirname(INSTANCE_LOCK_PATH), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(INSTANCE_LOCK_PATH, 'wx')
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
          'utf8'
        )
      } finally {
        fs.closeSync(fd)
      }
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') return () => {}
      let existingPid = 0
      try {
        const raw = fs.readFileSync(INSTANCE_LOCK_PATH, 'utf8')
        existingPid = Number(JSON.parse(raw)?.pid || parseInt(raw, 10) || 0)
      } catch {}

      if (existingPid > 0 && existingPid !== process.pid && isProcessAlive(existingPid)) {
        console.error(
          `[!] Another Marimo instance is already running (PID ${existingPid}). Stop it before starting a second process to avoid WhatsApp session conflicts (401/440).`
        )
        process.exit(1)
      }

      try {
        fs.unlinkSync(INSTANCE_LOCK_PATH)
      } catch {}
    }
  }

  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      const raw = fs.readFileSync(INSTANCE_LOCK_PATH, 'utf8')
      const ownerPid = Number(JSON.parse(raw)?.pid || 0)
      if (!ownerPid || ownerPid === process.pid) {
        fs.unlinkSync(INSTANCE_LOCK_PATH)
      }
    } catch {}
  }
  process.once('exit', release)
  return release
}

/**
 * Supervises the worker process and restarts it cleanly on hot-restart exits.
 */
async function runSupervisor() {
  const releaseLock = acquireSingleInstanceLock()
  let child = null
  let shuttingDown = false

  const forwardSignal = (sig) => {
    shuttingDown = true
    if (child && !child.killed) {
      try {
        child.kill(sig)
      } catch {}
    }
  }

  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  try {
    while (!shuttingDown) {
      const startedAt = Date.now()
      const exitCode = await new Promise((resolve) => {
        child = spawn(process.execPath, process.argv.slice(1), {
          cwd: process.cwd(),
          stdio: 'inherit',
          env: { ...process.env, __MARIMO_WORKER: '1' }
        })
        child.on('exit', (code) => resolve(code ?? 0))
        child.on('error', () => resolve(1))
      })

      if (shuttingDown || exitCode !== HOT_RESTART_EXIT_CODE) {
        releaseLock()
        process.exit(exitCode)
      }

      const elapsed = Date.now() - startedAt
      const waitMs = elapsed < 3000 ? 2500 : 600
      await new Promise((r) => setTimeout(r, waitMs))
    }
  } finally {
    releaseLock()
  }
}

/**
 * Suppresses verbose libsignal session dump logs that clutter terminal output.
 */
const LIBSIGNAL_NOISE_PATTERNS = [
  'Closing session',
  'Opening session',
  'Removing old closed session',
  'Session already closed',
  'Session already open',
  'Closing open session in favor of incoming prekey bundle',
  'Decrypted message with closed session.',
  'Migrating session to:',
  'SessionEntry {'
]

const isLibsignalNoise = (args) => {
  for (const arg of args) {
    if (typeof arg === 'string' && LIBSIGNAL_NOISE_PATTERNS.some((p) => arg.includes(p))) {
      return true
    }
    if (arg && typeof arg === 'object' && arg.constructor?.name === 'SessionEntry') {
      return true
    }
  }
  return false
}

/**
 * Wraps global console methods to filter noisy libsignal session entries.
 */
function installConsoleNoiseFilter() {
  for (const method of ['log', 'info', 'warn', 'error']) {
    const original = console[method].bind(console)
    console[method] = (...args) => {
      if (isLibsignalNoise(args)) return
      original(...args)
    }
  }
}

/**
 * Prompts interactive CLI input and closes the readline interface immediately after use.
 */
async function promptInput(questionText) {
  const rl = readline.createInterface({ input, output })
  try {
    return await rl.question(questionText)
  } finally {
    rl.close()
  }
}

/**
 * Initializes hooks, persistent stores, plugins, watchdogs, and socket lifecycle.
 */
async function startWorker() {
  installConsoleNoiseFilter()

  const [
    companionPlatformMod,
    baileysMod,
    pinoMod,
    loggerMod,
    storeMod,
    crmstoreMod,
    errorHandlerMod,
    handlerMod,
    myfunctionMod,
    hotreloadMod,
    calldebugMod,
    voiceChatObserverMod,
    offlineSyncMod,
    pairingGuardMod,
    sessionGuardMod,
    pluginManagerMod,
    updaterMod,
    ffmpegPathMod
  ] = await Promise.all([
    import('./utils/companionPlatform.js'),
    import('@rexxhayanasidev/elaina-baileys'),
    import('pino'),
    import('./utils/logger.js'),
    import('./utils/store.js'),
    import('./utils/crmstore.js'),
    import('./utils/errorHandler.js'),
    import('./handler.js'),
    import('./utils/myfunction.js'),
    import('./utils/hotreload.js'),
    import('./utils/calldebug.js'),
    import('./utils/voiceChatObserver.js'),
    import('./utils/offlineSync.js'),
    import('./utils/pairingGuard.js'),
    import('./utils/sessionGuard.js'),
    import('./utils/pluginManager.js'),
    import('./utils/updater.js'),
    import('ffmpeg-static')
  ])

  const {
    installClientPayloadSpoof,
    isClientPayloadSpoofEnabled,
    getConfiguredDeviceProfile,
    getCompanionProfileConfig,
    saveCompanionHint
  } = companionPlatformMod

  const makeWASocket = baileysMod.default
  const { makeCacheableSignalKeyStore, DisconnectReason, jidNormalizedUser, proto } = baileysMod

  let activeSessionProfileId = 'desktop'
  installClientPayloadSpoof(proto, {
    getPreferredPlatform: () => activeSessionProfileId
  })
  const pino = pinoMod.default
  const logger = loggerMod.default
  const store = storeMod.default
  const crmstore = crmstoreMod.default
  const { initGlobalErrorTrap } = errorHandlerMod
  const {
    pruneViewOnceCache,
    detectViewOnce,
    cacheViewOnceMessage,
    isUnavailableViewOnceStub,
    recordUnavailableViewOnce,
    getViewOnceExtractor,
    invalidateConfigCache
  } = myfunctionMod
  const { startHotReloader, normalizePluginKey } = hotreloadMod
  const { bindCallDebugger } = calldebugMod
  const { bindVoiceChatObserver } = voiceChatObserverMod
  const { bindOfflineSyncGuard } = offlineSyncMod
  const { bindPairingCodeGuard, isAuthCredsComplete, isIncompletePairingCreds } = pairingGuardMod
  const { attachSessionHealthMonitor, wrapResilientSendMessage } = sessionGuardMod
  const { registerPluginManagerHooks } = pluginManagerMod
  const { registerUpdaterRuntimeHooks, runStartupVersionCheck, startUpdateWatcher } = updaterMod
  const ffmpegPath = ffmpegPathMod.default

  // Hot-swappable handler references updated live when handler.js reloads.
  let activeHandleMessages = handlerMod.handleMessages
  let activeHandleReactions = handlerMod.handleReactions
  let activeMarkSocketConnected = handlerMod.markSocketConnected
  let activeInvalidateCommandIndex = handlerMod.invalidateCommandIndex
  let activeInvalidateGroupCache = handlerMod.invalidateGroupCache

  if (ffmpegPath) {
    process.env.FFMPEG_PATH = ffmpegPath
    const ffmpegDir = path.dirname(ffmpegPath)
    if (!String(process.env.PATH || '').includes(ffmpegDir)) {
      process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`
    }
  }

  initGlobalErrorTrap()

  const PLUGINS_DIR = './plugins'
  const plugins = new Map()
  let activeSock = null
  let activeConnSeq = 0
  let reconnectTimer = null
  let reconnectAttempt = 0
  let credsSaveQueue = Promise.resolve()
  let credsSaveTimer = null
  let activeSaveCreds = null
  let isGracefulShutdown = false

  const cancelPendingCredsSave = () => {
    if (credsSaveTimer) {
      clearTimeout(credsSaveTimer)
      credsSaveTimer = null
    }
  }

  const flushCredsNow = async () => {
    if (credsSaveTimer) {
      clearTimeout(credsSaveTimer)
      credsSaveTimer = null
      if (typeof activeSaveCreds === 'function') {
        const fn = activeSaveCreds
        credsSaveQueue = credsSaveQueue
          .then(() => fn())
          .catch((err) => logger.warn(`Credential flush warning: ${err?.message || err}`))
      }
    }
    try {
      await credsSaveQueue
    } catch {}
  }

  const scheduleCredsSave = (saveCredsFn) => {
    activeSaveCreds = saveCredsFn
    if (credsSaveTimer) return
    credsSaveTimer = setTimeout(() => {
      credsSaveTimer = null
      const fn = activeSaveCreds
      if (typeof fn !== 'function') return
      credsSaveQueue = credsSaveQueue
        .then(() => fn())
        .catch((err) => logger.warn(`Credential flush warning: ${err?.message || err}`))
    }, 100)
    credsSaveTimer.unref?.()
  }
  let pairingCodeRequested = false
  let lastFrameAt = Date.now()
  let consecutive401 = 0
  let hasEverOpened = false
  let lastSnapshotAt = 0
  let stabilityTimer = null
  let gempaWatcherInterval = null
  let stopHotReloader = null
  let stopUpdateWatcher = null
  const backgroundIntervals = []

  /**
   * Recursively collects and concurrently mounts plugin modules under ./plugins.
   */
  function collectPluginFiles(dir = PLUGINS_DIR, acc = []) {
    if (!fs.existsSync(dir)) return acc
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        collectPluginFiles(fullPath, acc)
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        acc.push({ fullPath, name: entry.name })
      }
    }
    return acc
  }

  async function loadPlugins(dir = PLUGINS_DIR) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
      return
    }

    const pluginFiles = collectPluginFiles(dir)
    const stamp = Date.now()

    await Promise.all(
      pluginFiles.map(async ({ fullPath, name }) => {
        try {
          const mapKey = normalizePluginKey(fullPath)
          const fileUrl = pathToFileURL(path.resolve(fullPath)).href + `?update=${stamp}`
          const module = await import(fileUrl)
          plugins.set(mapKey, module)
          logger.info(`Mounted Plugin ➜ ${name}`)
        } catch (err) {
          logger.error(`Plugin Import Failure [${name}]`, err)
        }
      })
    )

    if (typeof activeInvalidateCommandIndex === 'function') {
      activeInvalidateCommandIndex()
    }
  }

  /**
   * Polls official BMKG earthquake feed and notifies subscribed chats on new events.
   */
  async function startGempaWatcher() {
    if (gempaWatcherInterval) return

    const checkGempa = async () => {
      try {
        const sock = activeSock
        if (!sock) return
        const subscribers = store.getGempaSubscribers()
        if (!subscribers || subscribers.length === 0) return

        const res = await fetch('https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json', {
          signal: AbortSignal.timeout(10000)
        })
        if (!res.ok) return
        const data = await res.json()
        const gempa = data?.Infogempa?.gempa
        if (!gempa) return

        const currentId = `${gempa.DateTime || gempa.Tanggal + '_' + gempa.Jam}`
        const lastId = store.getLastGempaState('latest_earthquake_id')

        if (!lastId) {
          store.setLastGempaState('latest_earthquake_id', currentId)
          return
        }

        if (currentId === lastId) return

        store.setLastGempaState('latest_earthquake_id', currentId)

        const shakemapUrl = `https://data.bmkg.go.id/DataMKG/TEWS/${gempa.Shakemap}`
        const imgRes = await fetch(shakemapUrl, { signal: AbortSignal.timeout(10000) })
        const imageBuffer = imgRes.ok ? Buffer.from(await imgRes.arrayBuffer()) : null

        const caption =
          `*Peringatan Gempa BMKG*\n\n` +
          `- Waktu : \`${gempa.Tanggal}, ${gempa.Jam}\`\n` +
          `- Magnitudo : \`${gempa.Magnitude} SR\`\n` +
          `- Kedalaman : \`${gempa.Kedalaman}\`\n` +
          `- Koordinat : \`${gempa.Coordinates}\` (${gempa.Lintang}, ${gempa.Bujur})\n` +
          `- Lokasi : ${gempa.Wilayah}\n` +
          `- Potensi : ${gempa.Potensi}\n` +
          `- Dirasakan : ${gempa.Dirasakan || 'Tidak tercatat'}\n\n` +
          `*Sumber:* BMKG Indonesia`

        for (const targetJid of subscribers) {
          try {
            if (imageBuffer) {
              await sock.sendMessage(targetJid, {
                image: imageBuffer,
                caption,
                ...(!targetJid.endsWith('@newsletter') ? { hd: true } : {})
              })
            } else {
              await sock.sendMessage(targetJid, { text: caption })
            }
          } catch {}
        }
      } catch {}
    }

    gempaWatcherInterval = setInterval(checkGempa, 60 * 1000)
    backgroundIntervals.push(gempaWatcherInterval)
    checkGempa().catch(() => {})
  }

  /**
   * Cleans up socket listeners, guards, timers, and transport to prevent overlapping instances.
   */
  function teardownSocket(sock) {
    if (stabilityTimer) {
      clearTimeout(stabilityTimer)
      stabilityTimer = null
    }
    if (!sock) return
    try {
      sock.__pairingGuardCleanup?.()
    } catch {}
    try {
      sock.__offlineSyncCleanup?.()
    } catch {}
    try {
      sock.__frameCleanup?.()
    } catch {}
    try {
      sock.__sessionHealthCleanup?.()
    } catch {}
    try {
      sock.ev.removeAllListeners()
    } catch {}
    try {
      sock.ws?.close()
    } catch {}
  }

  /**
   * Drains pending credential saves, stops watchers/timers, closes SQLite stores, and exits.
   */
  async function gracefulShutdown(exitCode = 0) {
    if (isGracefulShutdown) return
    isGracefulShutdown = true

    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (stopUpdateWatcher) {
      try {
        stopUpdateWatcher()
      } catch {}
    }
    if (stopHotReloader) {
      try {
        stopHotReloader()
      } catch {}
    }
    for (const id of backgroundIntervals) clearInterval(id)

    teardownSocket(activeSock)
    activeSock = null

    await flushCredsNow()

    // Allow server ~1s to release the session cleanly so immediate respawn avoids 440 conflict.
    await new Promise((r) => setTimeout(r, 1000))

    store.close()
    crmstore.close()
    process.exit(exitCode)
  }

  process.on('SIGINT', () => gracefulShutdown(0))
  process.on('SIGTERM', () => gracefulShutdown(0))

  /**
   * Creates a configured WhatsApp socket and binds lifecycle, caching, and reconnect handlers.
   */
  async function connectToWhatsApp(state, saveCreds, clearAuth, authMethod, phoneNumber, profileId = 'auto', autoToggleOnRetry = false, hardenedStore = null) {
    if (isGracefulShutdown) return null

    const connSeq = ++activeConnSeq
    if (activeSock) {
      teardownSocket(activeSock)
      activeSock = null
    }

    const activeProfile = getCompanionProfileConfig(profileId, state.creds)
    activeSessionProfileId = activeProfile.id
    if (state.creds && activeProfile.id !== 'web') {
      state.creds.companionProfile = activeProfile.id
    }
    logger.info(
      `Companion Profile ➜ ${activeProfile.label} | Android Login Spoof: ${isClientPayloadSpoofEnabled() ? 'ON' : 'OFF'}`
    )

    const pinoLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || (process.env.MARIMO_DEBUG === '1' ? 'debug' : 'silent') })
    const cacheableKeys = makeCacheableSignalKeyStore(state.keys, pinoLogger)

    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: cacheableKeys
      },
      logger: pinoLogger,
      browser: activeProfile.browser,
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: true,
      linkPreviewImageThumbnailWidth: 640,
      syncFullHistory: false,
      // Sync INITIAL_BOOTSTRAP only so LID/PN mappings hydrate without heavy full-history pulls.
      shouldSyncHistoryMessage: ({ syncType }) =>
        syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
      shouldIgnoreJid: (jid) => jid === 'status@broadcast',
      fireInitQueries: true,
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 60000,
      retryRequestDelayMs: 300,
      maxRetryQueueSize: 64,
      maxMsgRetryCount: 5,
      maxAckRetryCount: 3,
      enableAutoSessionRecreation: true,
      enableRecentMessageCache: true,
      msgRetryCounterCache: store.msgRetryCounterCache,
      userDevicesCache: store.userDevicesCache,

      getMessage: async (key) => await store.loadMessage(key.remoteJid, key.id),
      cachedGroupMetadata: async (jid) => store.getGroupMetadata(jid, { maxAgeMs: 5 * 60 * 1000 })
    })

    if (typeof sock.groupMetadata === 'function') {
      const rawGroupMetadata = sock.groupMetadata.bind(sock)
      sock.groupMetadata = async (jid) => {
        const data = await rawGroupMetadata(jid)
        if (data && jid) {
          store.saveGroupMetadata(jid, data)
        }
        return data
      }
    }

    if (typeof sock.sendMessage === 'function') {
      const rawSendMessage = sock.sendMessage.bind(sock)
      sock.sendMessage = wrapResilientSendMessage(sock, rawSendMessage, {
        authKeys: cacheableKeys,
        hardenedStore,
        store,
        userDevicesCache: store.userDevicesCache,
        logger
      })
    }

    const sessionHealth = attachSessionHealthMonitor(sock, {
      authKeys: cacheableKeys,
      hardenedStore,
      store,
      userDevicesCache: store.userDevicesCache,
      logger
    })
    sock.__sessionHealthCleanup = sessionHealth.cleanup

    activeSock = sock
    lastFrameAt = Date.now()

    const onFrame = () => {
      lastFrameAt = Date.now()
    }

    sock.ws?.on?.('frame', onFrame)
    sock.__frameCleanup = () => {
      try {
        sock.ws?.off?.('frame', onFrame)
      } catch {}
    }

    // Keep RAM and SQLite group caches coherent on real-time participant or subject updates.
    sock.ev.on('groups.update', (updates) => {
      for (const g of updates || []) {
        if (g?.id) activeInvalidateGroupCache?.(g.id)
      }
    })
    sock.ev.on('group-participants.update', ({ id }) => {
      if (id) activeInvalidateGroupCache?.(id)
    })

    sock.__offlineSyncCleanup = bindOfflineSyncGuard(sock).cleanup
    const pairingGuard = bindPairingCodeGuard(sock, {
      browser: activeProfile.browser,
      companionPlatform: activeProfile.companionPlatform,
      logger
    })
    let pairingFallbackTimer = null
    sock.__pairingGuardCleanup = () => {
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer)
        pairingFallbackTimer = null
      }
      pairingGuard.cleanup()
    }

    // Coalesce rapid pre-key/session updates and serialize writes on SQLite.
    sock.ev.on('creds.update', () => {
      scheduleCredsSave(saveCreds)
    })

    store.bind(sock.ev)
    crmstore.bind(sock)
    getViewOnceExtractor(sock)
    bindCallDebugger(sock)
    bindVoiceChatObserver(sock)

    let pairingIssuedThisSocket = false
    const triggerPairingCodeRequest = async () => {
      if (
        connSeq !== activeConnSeq ||
        isGracefulShutdown ||
        pairingIssuedThisSocket ||
        pairingCodeRequested ||
        isAuthCredsComplete(state.creds) ||
        authMethod !== '1' ||
        !phoneNumber
      ) {
        return
      }
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer)
        pairingFallbackTimer = null
      }
      pairingIssuedThisSocket = true
      pairingCodeRequested = true
      try {
        const code = await sock.requestPairingCode(phoneNumber)
        if (connSeq !== activeConnSeq || isGracefulShutdown) return
        logger.pairingCode(phoneNumber, code)
      } catch (err) {
        pairingIssuedThisSocket = false
        pairingCodeRequested = false
        if (connSeq === activeConnSeq && !isGracefulShutdown) {
          const msg = err?.message || String(err)
          const status = err?.output?.statusCode || 'ERR'
          logger.failed(`Failed to generate pairing code [${status}]: ${msg}`)
          if (/rate-overlimit/i.test(msg)) {
            logger.warn('Pairing rate-overlimit detected. Stopping to avoid extended WhatsApp cooldown (wait 15-30m before retrying).')
            await gracefulShutdown(1)
          }
        }
      }
    }

    // Fallback trigger if handshake opens without emitting an initial qr event.
    if (!isAuthCredsComplete(state.creds) && authMethod === '1' && phoneNumber) {
      pairingFallbackTimer = setTimeout(() => {
        pairingFallbackTimer = null
        if (sock.ws?.isOpen) {
          void triggerPairingCodeRequest()
        }
      }, 10000)
      pairingFallbackTimer.unref?.()
    }

    sock.ev.on('connection.update', async (update) => {
      if (connSeq !== activeConnSeq) return
      const { connection, lastDisconnect, qr, isNewLogin } = update

      if (isNewLogin) {
        await flushCredsNow()
      }

      if (qr && !isAuthCredsComplete(state.creds)) {
        if (authMethod === '1' && phoneNumber) {
          void triggerPairingCodeRequest()
        } else if (authMethod === '2') {
          const { default: qrcode } = await import('qrcode-terminal')
          logger.info('Scan visual QR matrix below:')
          console.log('')
          qrcode.generate(qr, { small: true })
          console.log('\n  Open WhatsApp ❯ Linked Devices ❯ Link a Device\n')
        }
      }

      if (connection === 'connecting') {
        logger.process('Initiating cryptographic handshake with WhatsApp server...')
      }

      if (connection === 'open') {
        hasEverOpened = true
        lastFrameAt = Date.now()
        if (stabilityTimer) clearTimeout(stabilityTimer)
        stabilityTimer = setTimeout(() => {
          stabilityTimer = null
          if (connSeq === activeConnSeq && activeSock === sock) {
            reconnectAttempt = 0
            consecutive401 = 0
          }
        }, 30 * 1000)
        stabilityTimer.unref?.()
        if (state.creds && !state.creds.companionProfile && activeProfile.id !== 'web') {
          state.creds.companionProfile = activeProfile.id
          scheduleCredsSave(saveCreds)
        }
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        if (typeof activeMarkSocketConnected === 'function') {
          activeMarkSocketConnected()
        }
        const botJid = jidNormalizedUser(sock.user.id)
        saveCompanionHint({
          platform: state.creds?.platform || null,
          companionProfile: activeProfile.id,
          phoneNumber: botJid.split('@')[0].split(':')[0]
        })
        logger.connected(botJid)
        logger.success(`habNoir Core ready with [${plugins.size}] mounted plugins (concurrent mode).`)
        store.pruneSessionKeys().catch(() => {})
        store.pruneProcessedMessages()
        if (Date.now() - lastSnapshotAt > 6 * 60 * 60 * 1000) {
          lastSnapshotAt = Date.now()
          void store.backupSessionSnapshot?.().catch(() => {})
        }
        startGempaWatcher()
        stopUpdateWatcher?.onSocketConnected?.()
      }

      if (connection === 'close') {
        if (isGracefulShutdown) return

        if (stabilityTimer) {
          clearTimeout(stabilityTimer)
          stabilityTimer = null
        }

        const err = lastDisconnect?.error
        const statusCode = err?.output?.statusCode
        const reason = err?.message || 'Unknown'
        const streamTag = err?.data?.tag || ''
        const streamSubReason = err?.data?.attrs?.type || err?.data?.attrs?.reason || ''
        const streamDetail =
          streamTag && streamSubReason
            ? `${streamTag}:${streamSubReason}`
            : streamTag || streamSubReason || ''
        const isLoggedOut = statusCode === DisconnectReason.loggedOut
        const isPreOpen516 = statusCode === 516 && !hasEverOpened
        const isPreOpenPairingTimeout =
          !hasEverOpened &&
          authMethod === '1' &&
          !isAuthCredsComplete(state.creds) &&
          (statusCode === DisconnectReason.timedOut || /QR refs attempts ended/i.test(String(reason)))
        const isRestartRequired = statusCode === DisconnectReason.restartRequired

        const scheduleReconnectAfterClose = (delayMs) => {
          if (reconnectTimer) return
          reconnectTimer = setTimeout(async () => {
            reconnectTimer = null
            if (isGracefulShutdown) return
            try {
              await flushCredsNow()
              let freshAuth = await store.getAuthState()
              if (!isRestartRequired && isIncompletePairingCreds(freshAuth.state.creds)) {
                await freshAuth.clearAuth()
                freshAuth = await store.getAuthState()
                pairingCodeRequested = false
              }
              await connectToWhatsApp(
                freshAuth.state,
                freshAuth.saveCreds,
                freshAuth.clearAuth,
                authMethod,
                phoneNumber,
                profileId,
                false,
                freshAuth.hardenedStore
              )
            } catch (reconnErr) {
              logger.error('Reconnect Failure', reconnErr)
            }
          }, delayMs)
        }

        if (isPreOpen516) {
          cancelPendingCredsSave()
          await credsSaveQueue.catch(() => {})
          try {
            if (clearAuth) await clearAuth()
          } catch {}
          teardownSocket(sock)
          if (activeSock === sock) activeSock = null
          pairingCodeRequested = false

          logger.failed(
            `Companion registration rejected by WhatsApp server [516] under ${profileId}. Database session cleared.`
          )
          await gracefulShutdown(0)
          return
        }

        if (isPreOpenPairingTimeout) {
          cancelPendingCredsSave()
          await credsSaveQueue.catch(() => {})
          try {
            if (clearAuth) await clearAuth()
          } catch {}
          teardownSocket(sock)
          if (activeSock === sock) activeSock = null
          pairingCodeRequested = false

          logger.warn('Pairing code expired or timed out [408]. Restart application to request a fresh code.')
          await gracefulShutdown(0)
          return
        }

        if (isLoggedOut) {
          consecutive401++
          const hardLogoutDetail = /device_removed|logged_out|deleted|unpaired/i.test(
            String(streamDetail || reason || '')
          )

          if (!hasEverOpened) {
            cancelPendingCredsSave()
            await credsSaveQueue.catch(() => {})
          }

          // Verify transient 401 drops twice on previously active sessions before purging credentials.
          if (!hardLogoutDetail && hasEverOpened && consecutive401 < 3) {
            const retrySec = consecutive401 === 1 ? 5 : 12
            logger.warn(
              `Transient 401 detected (${streamDetail || reason}). Verifying session with attempt #${consecutive401}/2 in ${retrySec}s before purging credentials...`
            )
            teardownSocket(sock)
            if (activeSock === sock) activeSock = null
            scheduleReconnectAfterClose(retrySec * 1000)
            return
          }

          logger.failed(
            `Session revoked or logged out from device [${statusCode || 'ERR'}]: ${streamDetail || reason}`
          )
          logger.info('Purging SQLite session credentials...')
          try {
            if (clearAuth) await clearAuth()
            logger.success(
              'Database session cleared (pre-disconnect backup preserved at database/session/session.db.bak if available). Restart application to pair again.'
            )
          } catch {
            logger.warn('Please clear the session table manually.')
          }
          await gracefulShutdown(0)
          return
        }

        // Prevent duplicate reconnect timers when multiple close events fire sequentially.
        if (reconnectTimer) return

        teardownSocket(sock)
        if (activeSock === sock) activeSock = null
        if (!isAuthCredsComplete(state.creds)) {
          pairingCodeRequested = false
        }

        reconnectAttempt++
        const isReplaced = statusCode === DisconnectReason.connectionReplaced
        const baseDelay = isRestartRequired
          ? 1200
          : isReplaced
            ? 15000
            : Math.min(2000 * Math.pow(1.8, Math.min(reconnectAttempt - 1, 5)), 30000)
        const jitter = Math.floor(Math.random() * 600)
        const delayMs = Math.round(baseDelay + jitter)

        if (isRestartRequired) {
          logger.info(`Handshake restart requested (${statusCode || 515}). Reconnecting cleanly...`)
        } else {
          const detailSuffix = streamDetail ? ` (${streamDetail})` : ''
          logger.warn(`Connection dropped [${statusCode || 'ERR'}] ➜ ${reason}${detailSuffix}`)
          logger.running(`Re-establishing socket in ${(delayMs / 1000).toFixed(1)}s (attempt #${reconnectAttempt})...`)
        }

        scheduleReconnectAfterClose(delayMs)
      }
    })

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (connSeq !== activeConnSeq || !Array.isArray(messages) || messages.length === 0) return

      if (type !== 'notify') {
        for (let i = 0; i < messages.length; i++) {
          const m = messages[i]
          if (isUnavailableViewOnceStub(m)) {
            recordUnavailableViewOnce(m)
          } else if (m?.message && detectViewOnce(m)) {
            cacheViewOnceMessage(sock, m).catch(() => {})
          }
        }
        return
      }

      // Dispatch incoming messages concurrently so heavy media commands never block fast text commands.
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]
        if (!m.message && !m.key?.isViewOnce) continue
        Promise.resolve(activeHandleMessages(sock, m, plugins)).catch((err) => {
          logger.error('Concurrent Message Handler Error', err)
        })
      }
    })

    sock.ev.on('messages.reaction', (reactions) => {
      if (connSeq !== activeConnSeq || !Array.isArray(reactions) || reactions.length === 0) return
      if (typeof activeHandleReactions !== 'function') return
      Promise.resolve(activeHandleReactions(sock, reactions)).catch((err) => {
        logger.error('Reaction Moderation Handler Error', err)
      })
    })

    return sock
  }

  logger.banner()

  logger.process('Mounting system plugins from ./plugins/**...')
  await loadPlugins()
  logger.success(`Plugin subsystem loaded. Total: ${plugins.size} plugins active.\n`)

  stopHotReloader = startHotReloader({
    plugins,
    onPluginsMutated: () => {
      if (typeof activeInvalidateCommandIndex === 'function') {
        activeInvalidateCommandIndex()
      }
    },
    onConfigReload: () => {
      invalidateConfigCache()
    },
    onHandlerReload: (freshMod) => {
      activeHandleMessages = freshMod.handleMessages
      activeHandleReactions = freshMod.handleReactions
      activeMarkSocketConnected = freshMod.markSocketConnected
      activeInvalidateCommandIndex = freshMod.invalidateCommandIndex
      activeInvalidateGroupCache = freshMod.invalidateGroupCache
      if (typeof activeMarkSocketConnected === 'function') {
        activeMarkSocketConnected()
      }
      if (typeof activeInvalidateCommandIndex === 'function') {
        activeInvalidateCommandIndex()
      }
    },
    onCoreRestart: async () => {
      await gracefulShutdown(HOT_RESTART_EXIT_CODE)
    }
  })

  registerUpdaterRuntimeHooks({
    setHotReloadSuspended: (flag) => stopHotReloader?.setSuspended?.(flag),
    requestCoreRestart: () => gracefulShutdown(HOT_RESTART_EXIT_CODE)
  })

  registerPluginManagerHooks({
    onPluginsMutated: () => {
      if (typeof activeInvalidateCommandIndex === 'function') {
        activeInvalidateCommandIndex()
      }
    }
  })

  let auth = await store.getAuthState()
  if (isIncompletePairingCreds(auth.state.creds)) {
    logger.warn('Detected incomplete half-paired session credentials in SQLite. Clearing stale auth state...')
    await auth.clearAuth()
    auth = await store.getAuthState()
  }
  const { state, saveCreds, clearAuth, hardenedStore } = auth
  await store.pruneSessionKeys().catch(() => {})

  let authMethod = null
  let phoneNumber = ''
  const configuredProfile = getConfiguredDeviceProfile()
  let selectedProfile = configuredProfile
  let autoToggleOnRetry = false

  const isAlreadyRegistered = isAuthCredsComplete(state.creds)
  let startupVersionCheck = null

  if (isAlreadyRegistered) {
    // Non-blocking startup version check for already-paired bots so socket connects immediately.
    void runStartupVersionCheck({ timeoutMs: 4000 })
      .then((res) => {
        if (res?.info) stopUpdateWatcher?.onSocketConnected?.()
      })
      .catch(() => {})
  } else {
    startupVersionCheck = await Promise.race([
      runStartupVersionCheck({ timeoutMs: 4000 }),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ checked: false, hasUpdate: false, restarting: false, info: null }), 4200)
        t.unref?.()
      })
    ])
    if (startupVersionCheck?.restarting || isGracefulShutdown) {
      return
    }
  }

  backgroundIntervals.push(
    setInterval(() => {
      pruneViewOnceCache()
      store.pruneExpiredAccessControls()
      store.pruneRamCaches()
    }, 15 * 60 * 1000)
  )
  backgroundIntervals.push(
    setInterval(() => {
      store.pruneSessionKeys().catch(() => {})
      store.pruneProcessedMessages()
      store.checkpointWal()
      crmstore.pruneOldRecords(7)
    }, 60 * 60 * 1000)
  )

  // Probe idle sockets periodically to recover half-open WebSockets that stop emitting frames.
  const watchdogId = setInterval(async () => {
    if (isGracefulShutdown || reconnectTimer || !activeSock?.user) return
    const sock = activeSock
    const wsClosed = sock.ws && sock.ws.isOpen === false
    const idleMs = Date.now() - lastFrameAt

    const triggerWatchdogReconnect = (delayMs, warnMsg) => {
      if (isGracefulShutdown || reconnectTimer) return
      logger.warn(warnMsg)
      teardownSocket(sock)
      if (activeSock === sock) activeSock = null
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = null
        if (isGracefulShutdown) return
        try {
          await flushCredsNow()
          const freshAuth = await store.getAuthState()
          await connectToWhatsApp(
            freshAuth.state,
            freshAuth.saveCreds,
            freshAuth.clearAuth,
            authMethod,
            phoneNumber,
            selectedProfile,
            autoToggleOnRetry,
            freshAuth.hardenedStore
          )
        } catch (err) {
          logger.error('Watchdog Reconnect Failure', err)
        }
      }, delayMs)
    }

    if (wsClosed) {
      triggerWatchdogReconnect(2000, 'Watchdog detected silently closed WebSocket. Reconnecting cleanly...')
      return
    }

    if (idleMs > 4 * 60 * 1000) {
      try {
        await Promise.race([
          sock.sendPresenceUpdate('available'),
          new Promise((_, rej) => setTimeout(() => rej(new Error('heartbeat timeout')), 10000))
        ])
        lastFrameAt = Date.now()
      } catch {
        triggerWatchdogReconnect(3000, 'Watchdog detected half-open/zombie socket (heartbeat timeout). Reconnecting...')
      }
    }
  }, 60 * 1000)
  watchdogId.unref?.()
  backgroundIntervals.push(watchdogId)

  if (!isAlreadyRegistered) {
    logger.info('Authentication credentials required.')
    console.log('  Select initialization protocol:\n')
    console.log('  [1] Pairing Code   ── 8-character pairing code (Regular & Business)')
    console.log('  [2] QR Code        ── Visual terminal QR matrix (Regular & Business)\n')

    while (!['1', '2'].includes(authMethod)) {
      authMethod = (await promptInput('❯ Select method [1/2]: ')).trim()
    }

    if (authMethod === '1') {
      console.log('\n  Format: International code without + or 0 (e.g. 628123456789)')
      while (true) {
        phoneNumber = (await promptInput('❯ Enter phone number: ')).replace(/[^0-9]/g, '')
        if (phoneNumber.startsWith('0')) {
          logger.failed('Invalid format. Do not use leading 0 (use country code like 62).')
          continue
        }
        if (phoneNumber.length < 6 || phoneNumber.length > 15) {
          logger.failed('Invalid length. Phone number must be between 6 and 15 digits.')
          continue
        }
        break
      }

      if (selectedProfile === 'auto') {
        selectedProfile = 'web'
        autoToggleOnRetry = false
        logger.info('Pairing Code Mode ➜ Chrome Desktop registration + Android login spoof')
      }

      logger.process('Negotiating pairing code allocation...\n')
    } else if (selectedProfile === 'auto') {
      selectedProfile = 'web'
      logger.info('QR Code Mode ➜ Web Browser registration + Android login spoof')
    }
  }

  stopUpdateWatcher = startUpdateWatcher({
    getSock: () => activeSock,
    skipInitialCheck: true,
    initialUpdateInfo: startupVersionCheck?.info || null
  })

  await connectToWhatsApp(
    state,
    saveCreds,
    clearAuth,
    authMethod,
    phoneNumber,
    selectedProfile,
    autoToggleOnRetry,
    hardenedStore
  )
}

if (process.env.__MARIMO_WORKER !== '1' && process.env.MARIMO_NO_SUPERVISOR !== '1') {
  runSupervisor().catch((err) => {
    console.error('Supervisor fatal error:', err)
    process.exit(1)
  })
} else {
  const releaseDirectLock = acquireSingleInstanceLock()
  startWorker()
    .catch((err) => {
      console.error('Fatal Initialization Exception:', err)
      releaseDirectLock()
      process.exit(1)
    })
}

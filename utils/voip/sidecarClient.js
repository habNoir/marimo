/**
 * @file utils/voip/sidecarClient.js
 * Node.js IPC client managing the native Go `voip-core` sidecar process (stdin/stdout JSON-lines).
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')

/**
 * Resolves the prebuilt CGO_ENABLED=0 native Go `voip-core` binary for the current host OS.
 */
export function resolveVoipCoreBinary() {
  if (process.env.VOIP_CORE_BIN && fs.existsSync(process.env.VOIP_CORE_BIN)) {
    return process.env.VOIP_CORE_BIN
  }
  const filename =
    process.platform === 'win32'
      ? 'marimo-voip-win-x64.exe'
      : 'marimo-voip-linux-x64'
  const binPath = path.join(REPO_ROOT, 'bin', filename)
  if (!fs.existsSync(binPath)) {
    throw new Error(`Native VoIP sidecar binary not found at ${binPath}. Run "npm run build:voip" first.`)
  }
  return binPath
}

/**
 * Wraps one running `marimo-voip` sidecar process and exposes typed control commands and events.
 */
export class VoipSidecarClient extends EventEmitter {
  constructor({ binaryPath = null, logger = null, extraEnv = null } = {}) {
    super()
    this.binaryPath = binaryPath || resolveVoipCoreBinary()
    this.logger = logger
    this.extraEnv = extraEnv || null
    this.proc = null
    this.rl = null
    this.readyInfo = null
    this.readyPromise = null
    this.closed = false
    this.packetsSent = 0
    this.audioFramesSent = 0
    this.packetsDropped = 0
    this.packetsReceived = 0
    this.underruns = 0
    this.activeRelay = ''
    this.activeTransport = ''
    this.stderrTail = []
  }

  async start(timeoutMs = 5000) {
    if (this.readyPromise) return await this.readyPromise

    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false
      const finish = (err, val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(val)
      }

      const timer = setTimeout(() => {
        this.kill()
        finish(new Error(`voip-core did not emit ready within ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      try {
        this.proc = spawn(this.binaryPath, [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          ...(this.extraEnv ? { env: { ...process.env, ...this.extraEnv } } : {})
        })
      } catch (err) {
        finish(err)
        return
      }

      this.proc.stdin?.on('error', () => {})
      this.proc.stderr?.on('data', (chunk) => {
        const line = chunk.toString('utf8').trim()
        if (!line) return
        this.stderrTail.push(line)
        if (this.stderrTail.length > 20) this.stderrTail.shift()
      })

      this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity })
      this.rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let msg
        try {
          msg = JSON.parse(trimmed)
        } catch {
          return
        }
        if (!msg || typeof msg !== 'object') return

        if (msg.evt === 'ready') {
          this.readyInfo = {
            audioPort: Number(msg.audioPort),
            authTokenHex: String(msg.authToken || ''),
            authTokenBytes: Buffer.from(String(msg.authToken || ''), 'hex')
          }
          this.emit('ready', this.readyInfo)
          finish(null, this.readyInfo)
          return
        }

        if (msg.evt === 'stats') {
          this.packetsSent = Number(msg.packetsSent || 0)
          if (msg.audioFramesSent !== undefined) {
            this.audioFramesSent = Number(msg.audioFramesSent || 0)
          }
          this.packetsDropped = Number(msg.packetsDropped || 0)
          this.packetsReceived = Number(msg.packetsReceived || 0)
          this.underruns = Number(msg.underruns || 0)
          this.activeRelay = String(msg.activeRelay || '')
          this.activeTransport = String(msg.activeTransport || '')
        }

        if (msg.evt) {
          this.emit(msg.evt, msg)
          this.emit('event', msg)
        }
      })

      this.proc.once('error', (err) => {
        finish(err)
        this.emit('error', err)
      })

      this.proc.once('exit', (code, signal) => {
        this.closed = true
        try {
          this.rl?.close()
        } catch {}
        if (!settled) {
          const detail = this.stderrTail.join(' | ')
          finish(new Error(`voip-core exited before ready (${code ?? signal})${detail ? `: ${detail}` : ''}`))
        }
        this.emit('exit', { code, signal })
      })
    })

    return await this.readyPromise
  }

  sendCommand(cmdObj) {
    if (this.closed || !this.proc?.stdin?.writable) return false
    try {
      this.proc.stdin.write(JSON.stringify(cmdObj) + '\n')
      return true
    } catch {
      return false
    }
  }

  initSession({ callId, selfLid, epochKeyB64 = '', warpMiTagLen = 4 }) {
    return this.sendCommand({
      cmd: 'init_session',
      callId,
      selfLid,
      epochKeyB64,
      warpMiTagLen
    })
  }

  connectRelay({
    slot = 'primary',
    txId = 1,
    endpoints = [],
    keyB64 = '',
    icePwd = '',
    selfPid = 0,
    participantPids = [],
    pinnedFingerprint = '',
    preferRawUdp = false
  }) {
    return this.sendCommand({
      cmd: 'connect_relay',
      slot,
      txId,
      endpoints: endpoints.map((ep) => ({
        ip: ep.ip,
        port: ep.port,
        isIpv6: Boolean(ep.isIpv6),
        relayName: ep.relayName || '',
        tokenB64: Buffer.isBuffer(ep.relayToken) ? ep.relayToken.toString('base64') : String(ep.tokenB64 || ''),
        authTokenB64: Buffer.isBuffer(ep.authToken)
          ? ep.authToken.toString('base64')
          : String(ep.authTokenB64 || '')
      })),
      keyB64,
      icePwd,
      selfPid: selfPid ?? 0,
      participantPids,
      ...(pinnedFingerprint ? { pinnedFingerprint } : {}),
      ...(preferRawUdp ? { preferRawUdp: true } : {})
    })
  }

  switchRelayAtomic({ fromSlot = 'primary', toSlot = 'standby' } = {}) {
    return this.sendCommand({
      cmd: 'switch_relay_atomic',
      fromSlot,
      toSlot
    })
  }

  refreshAllocate({ slot = 'primary', participantPids = [] } = {}) {
    return this.sendCommand({
      cmd: 'refresh_allocate',
      slot,
      participantPids
    })
  }

  reregisterRelay({ slot = 'primary', relayToken = null, keyB64 = '', participantPids = null } = {}) {
    return this.sendCommand({
      cmd: 'reregister_relay',
      slot,
      relayTokenB64: Buffer.isBuffer(relayToken)
        ? relayToken.toString('base64')
        : String(relayToken || ''),
      keyB64,
      ...(Array.isArray(participantPids) ? { participantPids } : {})
    })
  }

  setEpochKey({ epochTxId = 0, keyB64 }) {
    return this.sendCommand({
      cmd: 'set_epoch_key',
      epochTxId,
      keyB64
    })
  }

  setMuted(muted) {
    return this.sendCommand({
      cmd: 'set_muted',
      muted: Boolean(muted)
    })
  }

  clearAudio() {
    return this.sendCommand({ cmd: 'clear_audio' })
  }

  async stopSession(reason = 'hangup') {
    if (this.closed) return
    this.closed = true
    this.sendCommand({ cmd: 'stop_session', reason })
    await new Promise((resolve) => {
      if (!this.proc || this.proc.exitCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        this.kill()
        resolve()
      }, 1500)
      timer.unref?.()
      this.proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  kill() {
    this.closed = true
    try {
      this.rl?.close()
    } catch {}
    try {
      this.proc?.stdin?.end?.()
    } catch {}
    try {
      if (this.proc && this.proc.exitCode === null) {
        this.proc.kill('SIGKILL')
      }
    } catch {}
  }
}

export default {
  resolveVoipCoreBinary,
  VoipSidecarClient
}

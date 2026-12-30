/**
 * @file utils/voip/opusFeeder.js
 * Live FFmpeg Float32 PCM (with static WhatsApp voice-call Clarity EQ: de-mud + presence lift,
 * zero dynamic gain pumping) -> 48 kHz Fullband CELT-in-MLow (3x20 ms CBR 96 kbps, 24-bit depth
 * via `libmlow-wasm-fork`) and loopback TCP audio feeder for the native Go `voip-core` sidecar.
 */

import fs from 'node:fs'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Transform } from 'node:stream'
import ffmpegStatic from 'ffmpeg-static'
import * as mlowWasm from 'libmlow-wasm-fork'

export const OPUS_FRAME_MS = 60
export const MLOW_SAMPLE_RATE = 48_000
export const MLOW_SUBFRAME_MS = 20
export const MLOW_SUBFRAMES_PER_PACKET = 3
export const MLOW_SUBFRAME_SAMPLES = 960 // 20 ms @ 48 kHz
export const MLOW_FRAME_SAMPLES = MLOW_SUBFRAME_SAMPLES * MLOW_SUBFRAMES_PER_PACKET // 60 ms @ 48 kHz = 2880
export const PCM_BYTES_PER_SAMPLE = 4 // Float32LE (f32le) for 24-bit studio dynamic range in CELT/MLow
export const PCM_FRAME_BYTES = MLOW_FRAME_SAMPLES * PCM_BYTES_PER_SAMPLE
export const MAX_OGG_SCAN_BYTES = 2 * 1024 * 1024

const MAX_AHEAD_FRAMES = 90
const PAUSE_STDOUT_FRAMES = 250
const RESUME_STDOUT_FRAMES = 140

const MLOW_APPLICATION_AUDIO = 2049
const MLOW_APPLICATION_RESTRICTED_LOWDELAY = 2051
const MLOW_SIGNAL_MUSIC = 3002
const MLOW_BANDWIDTH_WIDEBAND = 1103
const MLOW_BANDWIDTH_SUPERWIDEBAND = 1104
const MLOW_BANDWIDTH_FULLBAND = 1105
const OPUS_SET_LSB_DEPTH_REQUEST = 4036

function resolveLinearGainTrim() {
  const raw = Number.parseFloat(String(process.env.VOIP_AUDIO_GAIN ?? '0.85'))
  if (!Number.isFinite(raw) || raw < 0.25 || raw > 1.0) return 0.85
  return Math.round(raw * 1000) / 1000
}

function buildAudioFilterChain(sampleRate, gainTrim) {
  const preset = String(process.env.VOIP_AUDIO_EQ || 'clarity').trim().toLowerCase()
  const resample = `aresample=${sampleRate}:filter_size=128:phase_shift=10:cutoff=0.985`
  if (preset === 'flat') {
    return `highpass=f=22,${resample},volume=${gainTrim}:precision=float,alimiter=limit=0.90:level=0:attack=5:release=50`
  }
  if (preset === 'bright') {
    // Stronger anti-muffle curve for extra-dark Android speakerphone AutoEQ / 16 kHz wideband ceiling.
    return `highpass=f=85:p=2,equalizer=f=250:t=q:w=1.1:g=-3.2,equalizer=f=3200:t=q:w=0.9:g=3.5,treble=g=5.5:f=5000:t=q:w=0.7,${resample},volume=${gainTrim}:precision=float,alimiter=limit=0.92:level=0:attack=5:release=50`
  }
  // Default 'clarity': static, zero-pumping mastering curve tailored for WhatsApp MODE_IN_COMMUNICATION:
  // - highpass 70 Hz trims wasted sub-bass that triggers WhatsApp RX AGC / CT_Leveler ducking
  // - -2.5 dB @ 260 Hz removes mono-summed boxiness/muddiness ("mendem")
  // - +2.8 dB @ 3.2 kHz + +4.0 dB treble shelf @ 5.2 kHz counteracts 16 kHz / AutoEQ / mlow_dec_cutoff muffling
  return `highpass=f=70:p=2,equalizer=f=260:t=q:w=1.1:g=-2.5,equalizer=f=3200:t=q:w=0.9:g=2.8,treble=g=4.0:f=5200:t=q:w=0.7,${resample},volume=${gainTrim}:precision=float,alimiter=limit=0.92:level=0:attack=5:release=50`
}

function resolveAudioProfile() {
  const mode = String(process.env.VOIP_AUDIO_MODE || 'celt48').trim().toLowerCase()
  const envBitrate = Number.parseInt(String(process.env.VOIP_AUDIO_BITRATE || ''), 10)
  const gainTrim = resolveLinearGainTrim()
  if (mode === 'smpl') {
    return {
      mode: 'smpl',
      sampleRate: 16_000,
      subframes: 1,
      subframeSamples: 960,
      useSmpl: true,
      application: MLOW_APPLICATION_AUDIO,
      bandwidth: MLOW_BANDWIDTH_WIDEBAND,
      bitrate: Number.isFinite(envBitrate) && envBitrate >= 12_000 && envBitrate <= 64_000 ? envBitrate : 32_000,
      vbr: true,
      gainTrim
    }
  }
  if (mode === 'celt16') {
    return {
      mode: 'celt16',
      sampleRate: 16_000,
      subframes: 3,
      subframeSamples: 320,
      useSmpl: false,
      application: MLOW_APPLICATION_RESTRICTED_LOWDELAY,
      bandwidth: MLOW_BANDWIDTH_WIDEBAND,
      bitrate: Number.isFinite(envBitrate) && envBitrate >= 16_000 && envBitrate <= 96_000 ? envBitrate : 64_000,
      vbr: false,
      gainTrim
    }
  }
  if (mode === 'celt24') {
    return {
      mode: 'celt24',
      sampleRate: 24_000,
      subframes: 3,
      subframeSamples: 480,
      useSmpl: false,
      application: MLOW_APPLICATION_RESTRICTED_LOWDELAY,
      bandwidth: MLOW_BANDWIDTH_SUPERWIDEBAND,
      bitrate: Number.isFinite(envBitrate) && envBitrate >= 24_000 && envBitrate <= 128_000 ? envBitrate : 96_000,
      vbr: false,
      gainTrim
    }
  }
  return {
    mode: 'celt48',
    sampleRate: 48_000,
    subframes: 3,
    subframeSamples: 960,
    useSmpl: false,
    application: MLOW_APPLICATION_RESTRICTED_LOWDELAY,
    bandwidth: MLOW_BANDWIDTH_FULLBAND,
    // 96 kbps CBR Float32 Fullband CELT = ~29.0 dB SNR @ 16 kHz / 27.6+ dB @ 48 kHz, 719 B/pkt (<60% MTU).
    bitrate: Number.isFinite(envBitrate) && envBitrate >= 24_000 && envBitrate <= 128_000 ? envBitrate : 96_000,
    vbr: false,
    gainTrim
  }
}

function encodeOpusFrameLen(len) {
  if (len < 252) return Buffer.from([len])
  const first = 252 + ((len - 252) & 3)
  const second = (len - first) >> 2
  return Buffer.from([first, second])
}

/**
 * Packs 3 x 20 ms single-frame RFC 6716 CELT packets (e.g. TOC 0xf8 or 0xb8) into one
 * RFC 6716 Code-3 60 ms packet (0xfb / 0xbb) so `voip-core` cleanly maps it into MLow CELT
 * escape (0xfd / 0xdd) with exact constant byte size and zero SMPL/Companion distortion.
 */
export function packCeltSubframesRfc6716(subframes) {
  if (!Array.isArray(subframes) || subframes.length === 0) {
    throw new Error('Cannot pack empty CELT subframes')
  }
  if (subframes.length === 1) {
    return Buffer.from(subframes[0])
  }
  const firstToc = subframes[0][0]
  const code3Toc = (firstToc & 0xfc) | 0x03
  const bodies = subframes.map((f) => f.subarray(1))
  const firstLen = bodies[0].length
  const allEqual = bodies.every((b) => b.length === firstLen)

  if (allEqual) {
    const totalLen = 2 + firstLen * bodies.length
    const out = Buffer.allocUnsafe(totalLen)
    out[0] = code3Toc
    out[1] = bodies.length & 0x3f // CBR, no padding
    let off = 2
    for (const b of bodies) {
      Buffer.from(b.buffer, b.byteOffset, b.byteLength).copy(out, off)
      off += b.length
    }
    return out
  }

  const parts = [Buffer.from([code3Toc, 0x80 | (bodies.length & 0x3f)])]
  for (let i = 0; i < bodies.length - 1; i++) {
    parts.push(encodeOpusFrameLen(bodies[i].length))
  }
  for (const b of bodies) {
    parts.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength))
  }
  return Buffer.concat(parts)
}

let mlowLoadPromise = null

function ensureMlowLoaded() {
  if (!mlowLoadPromise) {
    mlowLoadPromise = mlowWasm.loadLibopus().then(() => mlowWasm).catch((err) => {
      mlowLoadPromise = null
      throw err
    })
  }
  return mlowLoadPromise
}

function isLikelyHtmlOrJsonPayload(chunk) {
  if (!chunk || chunk.length < 4) return false
  const head = Buffer.from(chunk.subarray(0, Math.min(chunk.length, 64))).toString('utf8').trimStart().toLowerCase()
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{')
}

/**
 * Incremental RFC 3533 Ogg page parser extracting complete RFC 6716 Opus packets
 * while stripping the leading `OpusHead` and `OpusTags` headers.
 */
export class OggOpusPacketDemuxer {
  constructor(onPacket) {
    this.onPacket = onPacket
    this.buf = Buffer.alloc(0)
    this.packetParts = []
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk)

    if (this.buf.length > MAX_OGG_SCAN_BYTES) {
      const magicIdx = this.buf.indexOf('OggS')
      this.buf = magicIdx > 0 ? this.buf.subarray(magicIdx) : Buffer.alloc(0)
    }

    while (this.buf.length >= 27) {
      if (this.buf.toString('ascii', 0, 4) !== 'OggS') {
        const nextMagic = this.buf.indexOf('OggS', 1)
        if (nextMagic < 0) {
          this.buf = Buffer.alloc(0)
          return
        }
        this.buf = this.buf.subarray(nextMagic)
        if (this.buf.length < 27) return
      }

      const pageSegments = this.buf[26]
      const headerLen = 27 + pageSegments
      if (this.buf.length < headerLen) return

      let bodyLen = 0
      for (let i = 0; i < pageSegments; i++) {
        bodyLen += this.buf[27 + i]
      }
      const totalPageLen = headerLen + bodyLen
      if (this.buf.length < totalPageLen) return

      const headerType = this.buf[5]
      if ((headerType & 0x01) === 0 && this.packetParts.length > 0) {
        this.packetParts = []
      }

      let bodyOffset = headerLen
      for (let i = 0; i < pageSegments; i++) {
        const segLen = this.buf[27 + i]
        if (segLen > 0) {
          this.packetParts.push(this.buf.subarray(bodyOffset, bodyOffset + segLen))
          bodyOffset += segLen
        }
        if (segLen < 255) {
          const fullPacket =
            this.packetParts.length === 1
              ? Buffer.from(this.packetParts[0])
              : Buffer.concat(this.packetParts)
          this.packetParts = []

          if (fullPacket.length > 0) {
            const head8 = fullPacket.length >= 8 ? fullPacket.subarray(0, 8).toString('ascii') : ''
            if (head8 !== 'OpusHead' && head8 !== 'OpusTags') {
              this.onPacket(fullPacket)
            }
          }
        }
      }

      this.buf = this.buf.subarray(totalPageLen)
    }
  }
}

async function buildLiveOpusEmitter(
  inputSource,
  {
    maxBytes = 150 * 1024 * 1024,
    warmupFrames = 15,
    warmupTimeoutMs = 20_000,
    onAbort = null
  } = {}
) {
  const profile = resolveAudioProfile()
  const packetSamples = profile.subframeSamples * profile.subframes
  const packetPcmBytes = packetSamples * PCM_BYTES_PER_SAMPLE

  let mlowLib
  let mlowEncoder = null
  try {
    mlowLib = await ensureMlowLoaded()
    mlowEncoder = await mlowLib.createEncoder({
      channels: 1,
      sampleRate: profile.sampleRate,
      application: profile.application,
      frameSize: profile.subframeSamples,
      useSmpl: profile.useSmpl,
      dtx: false,
      fec: profile.useSmpl,
      packetLossPercent: profile.useSmpl ? 8 : 0,
      bitrate: profile.bitrate,
      maxBandwidth: profile.bandwidth,
      vbr: profile.vbr,
      vbrConstraint: true,
      complexity: 10,
      signal: MLOW_SIGNAL_MUSIC
    })
    try {
      mlowEncoder.encoderCtl?.(OPUS_SET_LSB_DEPTH_REQUEST, 24)
    } catch {}
  } catch (err) {
    try {
      mlowEncoder?.free?.()
    } catch {}
    return { ok: false, reason: err?.message || 'mlow_wasm_init_failed' }
  }

  const isFile = typeof inputSource === 'string'
  const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
  const audioFilter = buildAudioFilterChain(profile.sampleRate, profile.gainTrim)
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    ...(isFile ? [] : ['-probesize', '32768', '-analyzeduration', '500000']),
    '-i', isFile ? inputSource : 'pipe:0',
    '-vn',
    '-af', audioFilter,
    '-f', 'f32le',
    '-acodec', 'pcm_f32le',
    '-ar', String(profile.sampleRate),
    '-ac', '1',
    'pipe:1'
  ]

  const ffmpegProc = spawn(ffmpegBin, args, {
    stdio: [isFile ? 'ignore' : 'pipe', 'pipe', 'pipe']
  })

  const emitter = new EventEmitter()
  const frameQueue = []
  const pcmScratch = new Float32Array(profile.subframeSamples)
  const packetScratch = new Uint8Array(4000)
  let pcmRemainder = Buffer.alloc(0)
  let stdoutPaused = false
  let ended = false
  let cleanedUp = false
  let encoderFreed = false
  let receivedInputBytes = 0
  let sizeExceeded = false
  let warmupSettled = false
  let resolveWarmup
  let rejectWarmup

  const freeEncoderOnce = () => {
    if (encoderFreed) return
    encoderFreed = true
    try {
      mlowEncoder?.free?.()
    } catch {}
    mlowEncoder = null
  }

  const warmupPromise = new Promise((resolve, reject) => {
    resolveWarmup = resolve
    rejectWarmup = reject
  })

  const warmupTimer = setTimeout(() => {
    if (warmupSettled) return
    warmupSettled = true
    rejectWarmup(new Error('Opus live warmup timed out'))
  }, warmupTimeoutMs)
  warmupTimer.unref?.()

  const settleOk = () => {
    if (warmupSettled) return
    warmupSettled = true
    clearTimeout(warmupTimer)
    resolveWarmup({ ok: true })
  }

  const settleErr = (err) => {
    if (warmupSettled) return
    warmupSettled = true
    clearTimeout(warmupTimer)
    rejectWarmup(err instanceof Error ? err : new Error(String(err)))
  }

  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    clearTimeout(warmupTimer)
    freeEncoderOnce()
    pcmRemainder = Buffer.alloc(0)
    if (!isFile) {
      try {
        inputSource.destroy?.()
      } catch {}
    }
    if (typeof onAbort === 'function') {
      try {
        onAbort()
      } catch {}
    }
    try {
      ffmpegProc.stdin?.end?.()
    } catch {}
    try {
      if (ffmpegProc.exitCode === null) ffmpegProc.kill('SIGKILL')
    } catch {}
  }

  const encodePcmBlock = (buf, offset) => {
    if (cleanedUp || encoderFreed || !mlowEncoder) return
    const subLen = profile.subframeSamples
    const subCount = profile.subframes
    const encodeFloat = typeof mlowEncoder.encodeFloatInto === 'function'
    if (subCount === 1) {
      for (let i = 0; i < subLen; i++) {
        pcmScratch[i] = buf.readFloatLE(offset + i * PCM_BYTES_PER_SAMPLE)
      }
      const encodedLen = encodeFloat
        ? mlowEncoder.encodeFloatInto(pcmScratch, packetScratch)
        : mlowEncoder.encodeInto(Int16Array.from(pcmScratch, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))), packetScratch)
      if (encodedLen > 0) {
        const frame = Buffer.from(packetScratch.subarray(0, encodedLen))
        frameQueue.push(frame)
        emitter.emit('frame', frame)
        if (frameQueue.length >= warmupFrames) settleOk()
      }
      return
    }

    const subframes = []
    const subBytes = subLen * PCM_BYTES_PER_SAMPLE
    for (let s = 0; s < subCount; s++) {
      const subOff = offset + s * subBytes
      for (let i = 0; i < subLen; i++) {
        pcmScratch[i] = buf.readFloatLE(subOff + i * PCM_BYTES_PER_SAMPLE)
      }
      const encodedLen = encodeFloat
        ? mlowEncoder.encodeFloatInto(pcmScratch, packetScratch)
        : mlowEncoder.encodeInto(Int16Array.from(pcmScratch, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))), packetScratch)
      if (encodedLen <= 0) return
      subframes.push(Buffer.from(packetScratch.subarray(0, encodedLen)))
    }

    const frame = packCeltSubframesRfc6716(subframes)
    frameQueue.push(frame)
    emitter.emit('frame', frame)
    if (frameQueue.length >= warmupFrames) {
      settleOk()
    }
  }

  ffmpegProc.stdout.on('data', (chunk) => {
    if (cleanedUp || !chunk || chunk.length === 0) return
    const combined = pcmRemainder.length > 0 ? Buffer.concat([pcmRemainder, chunk]) : chunk
    let offset = 0
    while (offset + packetPcmBytes <= combined.length) {
      encodePcmBlock(combined, offset)
      offset += packetPcmBytes
    }
    pcmRemainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0)

    if (!stdoutPaused && frameQueue.length >= PAUSE_STDOUT_FRAMES) {
      stdoutPaused = true
      ffmpegProc.stdout.pause()
    }
  })

  const stderrChunks = []
  ffmpegProc.stderr?.on('data', (d) => {
    if (stderrChunks.length < 8) stderrChunks.push(d)
  })

  if (!isFile) {
    const sizeLimiter = new Transform({
      transform(chunk, _enc, cb) {
        if (receivedInputBytes === 0 && isLikelyHtmlOrJsonPayload(chunk)) {
          cb(new Error('Upstream returned HTML/JSON error page instead of media'))
          return
        }
        receivedInputBytes += chunk.length
        if (maxBytes > 0 && receivedInputBytes > maxBytes) {
          sizeExceeded = true
          cb(new Error('size_exceeded'))
          return
        }
        cb(null, chunk)
      }
    })

    ffmpegProc.stdin?.on('error', () => {})
    inputSource.on('error', (err) => {
      settleErr(sizeExceeded ? new Error('size_exceeded') : (err || new Error('Upstream audio stream failed')))
      try {
        ffmpegProc.stdin?.end?.()
      } catch {}
    })
    sizeLimiter.on('error', (err) => {
      settleErr(err)
      try {
        ffmpegProc.stdin?.end?.()
      } catch {}
    })

    inputSource.pipe(sizeLimiter).pipe(ffmpegProc.stdin)
  }

  ffmpegProc.once('error', (err) => {
    freeEncoderOnce()
    settleErr(err)
    ended = true
    emitter.emit('error', err)
  })

  ffmpegProc.once('close', (code, signal) => {
    if (!cleanedUp && code === 0 && pcmRemainder.length >= PCM_BYTES_PER_SAMPLE) {
      const padded = Buffer.alloc(packetPcmBytes, 0)
      pcmRemainder.copy(padded, 0, 0, Math.min(pcmRemainder.length, packetPcmBytes))
      encodePcmBlock(padded, 0)
    }
    pcmRemainder = Buffer.alloc(0)
    freeEncoderOnce()
    ended = true
    if (cleanedUp) {
      emitter.emit('end')
      return
    }
    if (code === 0) {
      if (frameQueue.length > 0) settleOk()
      else settleErr(new Error('Decoded Opus stream empty'))
      emitter.emit('end')
    } else {
      const detail = Buffer.concat(stderrChunks).toString('utf8').trim()
      const err = new Error(detail ? `FFmpeg PCM failed: ${detail}` : `FFmpeg exited (${code ?? signal})`)
      settleErr(err)
      emitter.emit('error', err)
    }
  })

  const handle = {
    popFrame() {
      const next = frameQueue.shift() || null
      if (stdoutPaused && !ended && !cleanedUp && frameQueue.length <= RESUME_STDOUT_FRAMES) {
        stdoutPaused = false
        try {
          ffmpegProc.stdout.resume()
        } catch {}
      }
      return next
    },
    get bufferedFrames() {
      return frameQueue.length
    },
    get ended() {
      return ended && frameQueue.length === 0
    },
    on(ev, fn) {
      emitter.on(ev, fn)
      return handle
    },
    off(ev, fn) {
      emitter.off(ev, fn)
      return handle
    },
    cleanup
  }

  return warmupPromise.then(
    () => ({ ok: true, streamHandle: handle }),
    (err) => {
      cleanup()
      return { ok: false, reason: err?.message || 'opus_transcode_failed' }
    }
  )
}

/**
 * Opens a live 60 ms Standard Opus frame emitter from an upstream Node Readable stream.
 */
export async function createLiveOpusFrameStream(upstreamStream, opts = {}) {
  if (!upstreamStream || typeof upstreamStream.pipe !== 'function') {
    throw new Error('Invalid upstream stream for Opus transcode')
  }
  return await buildLiveOpusEmitter(upstreamStream, opts)
}

/**
 * Opens a 60 ms Standard Opus frame emitter from a local audio file path.
 */
export async function createFileOpusFrameStream(filePath, opts = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('Audio file does not exist')
  }
  return await buildLiveOpusEmitter(filePath, { warmupFrames: 2, ...opts })
}

/**
 * Encodes one Opus frame into the loopback TCP binary wire format:
 * [uint16BE durationMs][uint16BE payloadLen][raw Opus bytes].
 */
export function encodeOpusTcpFrame(opusPayload, durationMs = OPUS_FRAME_MS) {
  const payloadBuf = Buffer.isBuffer(opusPayload) ? opusPayload : Buffer.from(opusPayload)
  const packet = Buffer.allocUnsafe(4 + payloadBuf.length)
  packet.writeUInt16BE(durationMs & 0xffff, 0)
  packet.writeUInt16BE(payloadBuf.length & 0xffff, 2)
  payloadBuf.copy(packet, 4)
  return packet
}

/**
 * Streams 60 ms Opus frames from `opusHandle` to the native Go sidecar over loopback TCP
 * with bounded lookahead so track skip/replace reacts within <400 ms and zero frames drop.
 */
export class OpusTcpFeeder extends EventEmitter {
  constructor({ audioPort, authTokenBytes, sidecar }) {
    super()
    this.audioPort = Number(audioPort)
    this.authTokenBytes = Buffer.isBuffer(authTokenBytes)
      ? authTokenBytes
      : Buffer.from(String(authTokenBytes || ''), 'hex')
    this.sidecar = sidecar
    this.socket = null
    this.closed = false
    this.currentHandle = null
    this.pumpTimer = null
    this.drainTimer = null
    this.trackBaseSent = 0
    this.trackFramesWritten = 0
    this.trackEndSignaled = false
    this.paused = false
    this.onStatsBound = () => this.pump()
    this.sidecar?.on?.('stats', this.onStatsBound)
  }

  async connect(timeoutMs = 4000) {
    if (this.socket && !this.socket.destroyed) return
    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }

      const timer = setTimeout(() => {
        try {
          sock.destroy()
        } catch {}
        finish(new Error('Audio TCP handshake timed out'))
      }, timeoutMs)
      timer.unref?.()

      const sock = net.createConnection({ host: '127.0.0.1', port: this.audioPort })
      sock.setNoDelay(true)
      sock.once('connect', () => {
        this.socket = sock
        sock.write(this.authTokenBytes, (err) => {
          finish(err || null)
        })
      })
      sock.once('error', (err) => finish(err))
      sock.on('drain', () => this.pump())
      sock.on('close', () => {
        if (!this.closed) {
          this.socket = null
        }
      })
    })
  }

  setPaused(flag) {
    this.paused = Boolean(flag)
    if (!this.paused) this.pump()
  }

  getSidecarConsumedFrames() {
    if (this.sidecar && typeof this.sidecar.audioFramesSent === 'number') {
      return this.sidecar.audioFramesSent
    }
    return Number(this.sidecar?.packetsSent || 0) + Number(this.sidecar?.packetsDropped || 0)
  }

  attachTrack(opusHandle) {
    this.stopTrack({ clearSidecarBuffer: true })
    if (this.closed || !opusHandle) return

    this.currentHandle = opusHandle
    this.trackBaseSent = this.getSidecarConsumedFrames()
    this.trackFramesWritten = 0
    this.trackEndSignaled = false

    const onFrame = () => this.pump()
    const onEnd = () => this.pump()
    opusHandle.on('frame', onFrame)
    opusHandle.on('end', onEnd)
    opusHandle.__detachFeeder = () => {
      opusHandle.off('frame', onFrame)
      opusHandle.off('end', onEnd)
    }

    this.pumpTimer = setInterval(() => this.pump(), 30)
    this.pumpTimer.unref?.()
    this.pump()
  }

  pump() {
    if (this.closed || this.paused || !this.currentHandle || !this.socket || this.socket.destroyed) {
      return
    }
    const handle = this.currentHandle

    while (!this.paused && !this.socket.writableNeedDrain) {
      const totalProcessed = this.getSidecarConsumedFrames()
      const inFlight = this.trackFramesWritten - Math.max(0, totalProcessed - this.trackBaseSent)
      if (inFlight >= MAX_AHEAD_FRAMES) break

      const frame = handle.popFrame()
      if (!frame) break

      this.trackFramesWritten += 1
      this.socket.write(encodeOpusTcpFrame(frame, OPUS_FRAME_MS))
    }

    if (handle.ended && !this.trackEndSignaled) {
      const totalProcessed = this.getSidecarConsumedFrames()
      const remaining = this.trackFramesWritten - Math.max(0, totalProcessed - this.trackBaseSent)
      if (remaining <= 0) {
        this.emitTrackEnded(handle)
      } else if (!this.drainTimer) {
        const snapshotProcessed = totalProcessed
        const waitMs = Math.min(Math.max(remaining * OPUS_FRAME_MS + 350, 250), MAX_AHEAD_FRAMES * OPUS_FRAME_MS + 2500)
        this.drainTimer = setTimeout(() => {
          this.drainTimer = null
          if (this.currentHandle !== handle || !handle.ended || this.trackEndSignaled) return
          const nowProcessed = this.getSidecarConsumedFrames()
          const nowRemaining = this.trackFramesWritten - Math.max(0, nowProcessed - this.trackBaseSent)
          if (nowRemaining <= 0 || nowProcessed === snapshotProcessed) {
            this.emitTrackEnded(handle)
          } else {
            this.pump()
          }
        }, waitMs)
        this.drainTimer.unref?.()
      }
    }
  }

  emitTrackEnded(handle) {
    if (this.trackEndSignaled || this.currentHandle !== handle) return
    this.trackEndSignaled = true
    this.stopTrack({ clearSidecarBuffer: false })
    this.emit('trackEnded')
  }

  stopTrack({ clearSidecarBuffer = true } = {}) {
    if (this.pumpTimer) {
      clearInterval(this.pumpTimer)
      this.pumpTimer = null
    }
    if (this.drainTimer) {
      clearTimeout(this.drainTimer)
      this.drainTimer = null
    }
    const prev = this.currentHandle
    this.currentHandle = null
    if (prev) {
      if (clearSidecarBuffer) {
        this.sidecar?.clearAudio?.()
      }
      try {
        prev.__detachFeeder?.()
      } catch {}
      try {
        prev.cleanup?.()
      } catch {}
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.sidecar?.off?.('stats', this.onStatsBound)
    this.stopTrack()
    try {
      this.socket?.destroy()
    } catch {}
    this.socket = null
  }
}

export default {
  OPUS_FRAME_MS,
  OggOpusPacketDemuxer,
  createLiveOpusFrameStream,
  createFileOpusFrameStream,
  encodeOpusTcpFrame,
  OpusTcpFeeder
}

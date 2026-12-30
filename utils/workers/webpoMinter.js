/**
 * @file utils/workers/webpoMinter.js
 * Short-lived isolated child process for BotGuard JSDOM execution and WebPO token minting.
 */

import { JSDOM } from 'jsdom'
import { BotGuardClient } from 'bgutils-js/botguard'
import { WebPoMinter } from 'bgutils-js/webpo'
import { getHeaders, buildURL, USER_AGENT, parseLooseJSON, u8ToBase64 } from 'bgutils-js/utils'

const WEBPO_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo'
const MIN_MINTER_TTL_MS = 300 * 1000
const FETCH_TIMEOUT_MS = 15 * 1000
const IPC_ARG_WAIT_MS = 150

function sendAndExit(payload, exitCode) {
  if (typeof process.send === 'function' && process.connected) {
    const fallbackTimer = setTimeout(() => process.exit(exitCode), 200)
    fallbackTimer.unref?.()
    try {
      process.send(payload, undefined, undefined, () => {
        clearTimeout(fallbackTimer)
        process.exit(exitCode)
      })
      return
    } catch {
      clearTimeout(fallbackTimer)
    }
  }
  process.exit(exitCode)
}

function readOptionalIpcPayload() {
  const fromEnv = {
    visitorData: process.env.WEBPO_VISITOR_DATA || null,
    identifier: process.env.WEBPO_IDENTIFIER || null
  }
  if (typeof process.send !== 'function' || !process.connected) {
    return Promise.resolve(fromEnv)
  }
  return new Promise((resolve) => {
    let done = false
    const finish = (msg) => {
      if (done) return
      done = true
      clearTimeout(timer)
      process.off('message', onMessage)
      resolve({
        visitorData: msg?.visitorData || fromEnv.visitorData || null,
        identifier: msg?.identifier || fromEnv.identifier || null
      })
    }
    const onMessage = (msg) => {
      if (msg && typeof msg === 'object') finish(msg)
    }
    const timer = setTimeout(() => finish(null), IPC_ARG_WAIT_MS)
    timer.unref?.()
    process.on('message', onMessage)
  })
}

async function mintWebPoToken({ visitorData: inputVisitorData = null, identifier = null } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
    url: 'https://www.youtube.com',
    referrer: 'https://www.youtube.com/',
    userAgent: USER_AGENT
  })

  try {
    const pageResponse = await fetch('https://www.youtube.com', {
      headers: {
        accept: '*/*',
        'accept-language': 'en-US,en;q=0.7',
        'user-agent': USER_AGENT
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!pageResponse.ok) {
      throw new Error(`Failed to fetch YouTube homepage (${pageResponse.status})`)
    }
    const pageHtml = await pageResponse.text()

    const ytConfig = pageHtml.match(/ytcfg\.set\(({.+?})\);/s)?.[1]
    if (!ytConfig) {
      throw new Error('Could not find ytcfg in YouTube HTML')
    }

    const parsedCfg = JSON.parse(ytConfig)
    dom.window.yt = { config_: parsedCfg }
    dom.window.HTMLCanvasElement.prototype.getContext = function (contextId) {
      if (contextId !== '2d') return null
      return {
        fillRect: () => {},
        clearRect: () => {},
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: () => {},
        createImageData: () => [],
        setTransform: () => {},
        drawImage: () => {},
        save: () => {},
        fillText: () => {},
        restore: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        closePath: () => {},
        stroke: () => {},
        translate: () => {},
        scale: () => {},
        rotate: () => {},
        arc: () => {},
        fill: () => {},
        measureText: () => ({ width: 0 }),
        transform: () => {},
        rect: () => {},
        clip: () => {}
      }
    }

    Object.assign(globalThis, {
      yt: dom.window.yt,
      window: dom.window,
      document: dom.window.document,
      location: dom.window.location,
      origin: dom.window.origin
    })

    Object.defineProperty(globalThis, 'navigator', {
      value: dom.window.navigator,
      configurable: true
    })

    const initialAttestationData = pageHtml.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/)
    if (!initialAttestationData?.[1]) {
      throw new Error('Could not find BotGuard attestation challenge in YouTube HTML')
    }

    const initialAttestationDataJson = parseLooseJSON(initialAttestationData[1])
    const challengeResponse = initialAttestationDataJson?.R
    if (!challengeResponse?.bgChallenge) {
      throw new Error('Could not parse BotGuard challenge payload')
    }

    const interpreterUrl = challengeResponse.bgChallenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue
    if (!interpreterUrl) {
      throw new Error('Missing BotGuard interpreter URL')
    }
    const fullInterpreterUrl = interpreterUrl.startsWith('http') ? interpreterUrl : `https:${interpreterUrl}`
    const bgScriptResponse = await fetch(fullInterpreterUrl, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!bgScriptResponse.ok) {
      throw new Error(`Failed to load BotGuard VM script (${bgScriptResponse.status})`)
    }
    const interpreterJavascript = await bgScriptResponse.text()
    if (!interpreterJavascript) {
      throw new Error('Empty BotGuard VM script')
    }
    new Function(interpreterJavascript)()

    const botGuardClient = await BotGuardClient.create({
      program: challengeResponse.bgChallenge.program,
      globalName: challengeResponse.bgChallenge.globalName,
      globalObject: globalThis
    })

    const webPoSignalOutput = []
    const botguardResponse = await botGuardClient.snapshot({ webPoSignalOutput })
    const integrityTokenResponse = await fetch(buildURL('GenerateIT', true), {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify([WEBPO_REQUEST_KEY, botguardResponse]),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!integrityTokenResponse.ok) {
      throw new Error(`GenerateIT failed (${integrityTokenResponse.status})`)
    }

    const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
      await integrityTokenResponse.json()

    const integrityTokenData = {
      integrityToken,
      estimatedTtlSecs,
      mintRefreshThreshold,
      websafeFallbackToken
    }

    const minter = await WebPoMinter.create(integrityTokenData, webPoSignalOutput)
    const resolvedVisitorData = parsedCfg?.VISITOR_DATA || inputVisitorData || null
    const contentBinding = String(identifier || resolvedVisitorData || 'youtube')
    const poBytes = await minter.mint(contentBinding)
    const poToken = u8ToBase64(poBytes, true)
    const poTokenBase64 = Buffer.from(poBytes).toString('base64')
    const ttlMs = Math.max(
      MIN_MINTER_TTL_MS,
      ((Number(estimatedTtlSecs) || 3600) - (Number(mintRefreshThreshold) || 300)) * 1000
    )

    return {
      poToken,
      poTokenBase64,
      visitorData: resolvedVisitorData,
      ttlMs,
      mintedAt: Date.now()
    }
  } finally {
    try {
      dom.window.close()
    } catch {}
  }
}

try {
  const args = await readOptionalIpcPayload()
  const result = await mintWebPoToken(args)
  sendAndExit({ ok: true, ...result }, 0)
} catch (err) {
  sendAndExit({ ok: false, error: err?.message || String(err) }, 1)
}

/**
 * @file scripts/build-voip.mjs
 * Cross-compiles the native Go VoIP sidecar (`native/voip-core`) with CGO_ENABLED=0
 * for Windows x64 (`bin/marimo-voip-win-x64.exe`) and Linux x64 (`bin/marimo-voip-linux-x64`).
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const goModuleDir = path.join(repoRoot, 'native', 'voip-core')
const binDir = path.join(repoRoot, 'bin')

function resolveGoBinary() {
  if (process.env.GO_BIN && fs.existsSync(process.env.GO_BIN)) {
    return process.env.GO_BIN
  }
  const candidates =
    process.platform === 'win32'
      ? ['go', 'C:\\Program Files\\Go\\bin\\go.exe', 'C:\\Go\\bin\\go.exe']
      : ['go', '/usr/local/go/bin/go']

  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'pipe', timeout: 5000 })
      return candidate
    } catch {}
  }
  throw new Error('Go 1.23+ toolchain not found. Install Go from https://go.dev/dl/ and retry.')
}

const goBin = resolveGoBinary()
fs.mkdirSync(binDir, { recursive: true })

const targets = [
  { goos: 'windows', goarch: 'amd64', outName: 'marimo-voip-win-x64.exe' },
  { goos: 'linux', goarch: 'amd64', outName: 'marimo-voip-linux-x64' }
]

for (const target of targets) {
  const outPath = path.join(binDir, target.outName)
  console.log(`[build:voip] Building ${target.goos}/${target.goarch} (CGO_ENABLED=0) -> ${path.relative(repoRoot, outPath)}`)
  execFileSync(
    goBin,
    ['build', '-trimpath', '-ldflags=-s -w', '-o', outPath, '.'],
    {
      cwd: goModuleDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        CGO_ENABLED: '0',
        GOOS: target.goos,
        GOARCH: target.goarch
      }
    }
  )
  if (target.goos === 'linux' && process.platform !== 'win32') {
    fs.chmodSync(outPath, 0o755)
  }
}

console.log('[build:voip] All VoIP sidecar binaries built cleanly.')

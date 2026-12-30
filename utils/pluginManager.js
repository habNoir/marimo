/**
 * @file utils/pluginManager.js
 * Safe live plugin CRUD (list, get, add/save, remove, reload) with syntax pre-check and hot-reload integration.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { normalizePluginKey, suppressPluginHotReload } from './hotreload.js'
import { invalidateCommandIndex } from '../handler.js'

const execFileAsync = promisify(execFile)
const PROTECTED_PLUGINS = new Set(['plugins/owner/pluginmanage.js'])

let runtimeMutateHook = () => {
  try {
    invalidateCommandIndex()
  } catch {}
}

/**
 * Registers the live command-index invalidator from index.js so plugin mutations take effect immediately.
 */
export function registerPluginManagerHooks({ onPluginsMutated } = {}) {
  if (typeof onPluginsMutated === 'function') {
    runtimeMutateHook = onPluginsMutated
  }
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/')
}

function isInsidePluginsDir(pluginsRoot, candidateAbs) {
  const rel = path.relative(pluginsRoot, candidateAbs)
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Runs `node --check` on a JavaScript file and returns structured syntax status.
 */
export async function checkPluginSyntaxFile(filePath) {
  try {
    await execFileAsync(process.execPath, ['--check', filePath], {
      windowsHide: true,
      timeout: 15000
    })
    return { ok: true }
  } catch (err) {
    const raw = (err?.stderr || err?.message || 'Syntax error').toString().trim()
    const clean = raw.split(/\r?\n/).slice(0, 6).join('\n')
    return { ok: false, error: clean }
  }
}

function extractCommandsFromModule(mod) {
  const fn = mod?.default || mod
  const raw = fn?.command || mod?.command
  if (!raw) return []
  const arr = Array.isArray(raw) ? raw : [raw]
  return arr.filter((c) => typeof c === 'string').map((c) => c.toLowerCase())
}

/**
 * Validates and normalizes a target relative plugin path (`<category>/<name>.js`).
 */
export function validateNewPluginPath(rawInput, rootDir = process.cwd()) {
  const pluginsRoot = path.resolve(rootDir, 'plugins')
  let clean = String(rawInput || '').trim().replace(/\\/g, '/')
  clean = clean.replace(/^\.?\//, '')
  if (clean.toLowerCase().startsWith('plugins/')) {
    clean = clean.slice('plugins/'.length)
  }
  if (!clean) {
    return { ok: false, error: 'Path plugin kosong. Gunakan format `kategori/nama.js`.' }
  }
  if (!clean.toLowerCase().endsWith('.js')) {
    clean = `${clean}.js`
  }

  const segments = clean.split('/').filter(Boolean)
  if (segments.length !== 2) {
    return {
      ok: false,
      error: 'Format path harus `kategori/nama.js` (contoh: `tools/halo.js`).'
    }
  }

  const [category, fileName] = segments
  if (!/^[a-z0-9_-]{1,32}$/i.test(category)) {
    return {
      ok: false,
      error: `Nama kategori \`${category}\` hanya boleh berisi huruf, angka, \`-\`, atau \`_\`.`
    }
  }
  if (!/^[a-z0-9_-]{1,64}\.js$/i.test(fileName)) {
    return {
      ok: false,
      error: `Nama file \`${fileName}\` tidak valid. Gunakan huruf, angka, \`-\`, atau \`_\` diakhiri \`.js\`.`
    }
  }

  const absPath = path.resolve(pluginsRoot, category.toLowerCase(), fileName)
  if (!isInsidePluginsDir(pluginsRoot, absPath)) {
    return { ok: false, error: 'Path plugin di luar direktori `plugins/` tidak diizinkan.' }
  }

  const relPath = toPosixRel(rootDir, absPath)
  return {
    ok: true,
    absPath,
    relPath,
    mapKey: normalizePluginKey(absPath),
    category: category.toLowerCase(),
    fileName
  }
}

/**
 * Resolves an existing plugin by path, filename, stem, or mounted command name.
 */
export function resolveExistingPlugin(query, plugins, rootDir = process.cwd()) {
  const pluginsRoot = path.resolve(rootDir, 'plugins')
  const clean = String(query || '').trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/^[!./#]+/, '')
  if (!clean) return { ok: false, code: 'empty' }

  const lower = clean.toLowerCase()
  const lowerWithJs = lower.endsWith('.js') ? lower : `${lower}.js`
  const lowerPrefixed = lowerWithJs.startsWith('plugins/') ? lowerWithJs : `plugins/${lowerWithJs}`

  // 1. Exact relative path or map key match.
  for (const [mapKey, mod] of plugins.entries()) {
    const absPath = path.resolve(rootDir, mapKey)
    const relPath = toPosixRel(rootDir, absPath)
    const relLower = relPath.toLowerCase()
    const baseLower = path.basename(absPath).toLowerCase()
    if (relLower === lowerPrefixed || relLower === lowerWithJs || relLower === lower) {
      return {
        ok: true,
        absPath,
        relPath,
        mapKey,
        category: relPath.split('/')[1] || '',
        fileName: path.basename(absPath),
        module: mod,
        commands: extractCommandsFromModule(mod)
      }
    }
    if (baseLower === lowerWithJs || baseLower === lower) {
      return {
        ok: true,
        absPath,
        relPath,
        mapKey,
        category: relPath.split('/')[1] || '',
        fileName: path.basename(absPath),
        module: mod,
        commands: extractCommandsFromModule(mod)
      }
    }
  }

  // 2. Match by mounted command alias.
  for (const [mapKey, mod] of plugins.entries()) {
    const cmds = extractCommandsFromModule(mod)
    if (cmds.includes(lower)) {
      const absPath = path.resolve(rootDir, mapKey)
      const relPath = toPosixRel(rootDir, absPath)
      return {
        ok: true,
        absPath,
        relPath,
        mapKey,
        category: relPath.split('/')[1] || '',
        fileName: path.basename(absPath),
        module: mod,
        commands: cmds
      }
    }
  }

  // 3. Fallback to unmounted file on disk inside plugins/.
  const diskCandidate = validateNewPluginPath(clean, rootDir)
  if (diskCandidate.ok && fs.existsSync(diskCandidate.absPath) && isInsidePluginsDir(pluginsRoot, diskCandidate.absPath)) {
    return {
      ok: true,
      absPath: diskCandidate.absPath,
      relPath: diskCandidate.relPath,
      mapKey: diskCandidate.mapKey,
      category: diskCandidate.category,
      fileName: diskCandidate.fileName,
      module: plugins.get(diskCandidate.mapKey) || null,
      commands: extractCommandsFromModule(plugins.get(diskCandidate.mapKey))
    }
  }

  return { ok: false, code: 'not_found', query: clean }
}

/**
 * Lists all mounted plugins with category, path, commands, and metadata flags.
 */
export function listMountedPlugins(plugins, { category = '', rootDir = process.cwd() } = {}) {
  const catFilter = String(category || '').trim().toLowerCase()
  const items = []

  for (const [mapKey, mod] of plugins.entries()) {
    const absPath = path.resolve(rootDir, mapKey)
    const relPath = toPosixRel(rootDir, absPath)
    const parts = relPath.split('/')
    const cat = (parts[1] || 'other').toLowerCase()
    if (catFilter && cat !== catFilter) continue

    const fn = mod?.default || mod
    const commands = extractCommandsFromModule(mod)
    let sizeBytes = 0
    try {
      sizeBytes = fs.existsSync(absPath) ? fs.statSync(absPath).size : 0
    } catch {}

    items.push({
      mapKey,
      absPath,
      relPath,
      category: cat,
      fileName: path.basename(absPath),
      commands,
      owner: Boolean(fn?.owner),
      premium: Boolean(fn?.premium),
      group: Boolean(fn?.group),
      privateOnly: Boolean(fn?.private),
      sizeBytes
    })
  }

  return items.sort((a, b) => a.relPath.localeCompare(b.relPath))
}

/**
 * Reads plugin source code safely from disk.
 */
export function readPluginSource(query, plugins, rootDir = process.cwd()) {
  const target = resolveExistingPlugin(query, plugins, rootDir)
  if (!target.ok) return target
  if (!fs.existsSync(target.absPath)) {
    return { ok: false, code: 'file_missing', relPath: target.relPath }
  }
  const source = fs.readFileSync(target.absPath, 'utf8')
  const buffer = Buffer.from(source, 'utf8')
  return {
    ok: true,
    ...target,
    source,
    buffer,
    sizeBytes: buffer.length,
    lineCount: source.split(/\r?\n/).length
  }
}

/**
 * Validates JS syntax in a temp file, writes the plugin atomically, and live-mounts it with hot reload.
 */
export async function saveAndMountPlugin(rawPath, rawCode, { plugins, onMutated = null, rootDir = process.cwd() } = {}) {
  const validated = validateNewPluginPath(rawPath, rootDir)
  if (!validated.ok) {
    return { ok: false, code: 'invalid_path', error: validated.error }
  }

  const codeStr = Buffer.isBuffer(rawCode) ? rawCode.toString('utf8') : String(rawCode || '')
  if (!codeStr.trim()) {
    return { ok: false, code: 'empty_code', error: 'Kode plugin tidak boleh kosong.' }
  }

  const tmpFile = path.join(os.tmpdir(), `marimo_plugin_check_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mjs`)
  fs.writeFileSync(tmpFile, codeStr, 'utf8')
  let syntax
  try {
    syntax = await checkPluginSyntaxFile(tmpFile)
  } finally {
    fs.rmSync(tmpFile, { force: true })
  }

  if (!syntax.ok) {
    return {
      ok: false,
      code: 'syntax_error',
      relPath: validated.relPath,
      error: syntax.error
    }
  }

  const existedBefore = fs.existsSync(validated.absPath)
  const previousContent = existedBefore ? fs.readFileSync(validated.absPath, 'utf8') : null

  suppressPluginHotReload(validated.absPath, 2500)
  fs.mkdirSync(path.dirname(validated.absPath), { recursive: true })
  fs.writeFileSync(validated.absPath, codeStr, 'utf8')

  try {
    const fileUrl = `${pathToFileURL(validated.absPath).href}?update=${Date.now()}`
    const freshMod = await import(fileUrl)
    const fn = freshMod?.default || freshMod
    if (typeof fn !== 'function') {
      throw new Error('Plugin wajib mengekspor fungsi default (`export default handler`).')
    }
    const commands = extractCommandsFromModule(freshMod)
    if (commands.length === 0 && !(fn.command instanceof RegExp)) {
      throw new Error('Plugin wajib mendefinisikan `handler.command`.')
    }

    plugins.set(validated.mapKey, freshMod)
    ;(onMutated || runtimeMutateHook)()

    return {
      ok: true,
      isNew: !existedBefore,
      relPath: validated.relPath,
      category: validated.category,
      fileName: validated.fileName,
      commands
    }
  } catch (err) {
    // Roll back disk file cleanly if ESM evaluation fails so live plugins remain healthy.
    suppressPluginHotReload(validated.absPath, 2500)
    if (existedBefore && previousContent !== null) {
      fs.writeFileSync(validated.absPath, previousContent, 'utf8')
    } else {
      fs.rmSync(validated.absPath, { force: true })
    }
    return {
      ok: false,
      code: 'import_error',
      relPath: validated.relPath,
      error: err?.message || String(err)
    }
  }
}

/**
 * Deletes a plugin file from disk and unmounts it immediately from RAM and the command index.
 */
export function removeAndUnmountPlugin(query, { plugins, onMutated = null, rootDir = process.cwd() } = {}) {
  const target = resolveExistingPlugin(query, plugins, rootDir)
  if (!target.ok) return target

  if (PROTECTED_PLUGINS.has(target.relPath.toLowerCase())) {
    return {
      ok: false,
      code: 'protected',
      relPath: target.relPath,
      error: 'Plugin manajer sistem tidak dapat dihapus dari chat.'
    }
  }

  suppressPluginHotReload(target.absPath, 2500)
  if (fs.existsSync(target.absPath)) {
    fs.rmSync(target.absPath, { force: true })
  }
  const wasMounted = plugins.delete(target.mapKey)
  ;(onMutated || runtimeMutateHook)()

  return {
    ok: true,
    relPath: target.relPath,
    commands: target.commands,
    wasMounted
  }
}

function collectAllPluginFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collectAllPluginFiles(full, acc)
    else if (entry.isFile() && entry.name.endsWith('.js')) acc.push(full)
  }
  return acc
}

/**
 * Reloads a single plugin or all plugins from disk with syntax validation and live index refresh.
 */
export async function reloadPluginsLive(query, { plugins, onMutated = null, rootDir = process.cwd() } = {}) {
  const clean = String(query || '').trim().toLowerCase()
  const pluginsRoot = path.resolve(rootDir, 'plugins')

  if (!clean || clean === 'all' || clean === 'semua') {
    const diskFiles = collectAllPluginFiles(pluginsRoot)
    const diskKeys = new Set()
    const reloaded = []
    const failed = []
    const stamp = Date.now()

    for (const absPath of diskFiles) {
      const mapKey = normalizePluginKey(absPath)
      const relPath = toPosixRel(rootDir, absPath)
      diskKeys.add(mapKey)

      const syntax = await checkPluginSyntaxFile(absPath)
      if (!syntax.ok) {
        failed.push({ relPath, error: syntax.error })
        continue
      }

      try {
        const freshMod = await import(`${pathToFileURL(absPath).href}?update=${stamp}`)
        plugins.set(mapKey, freshMod)
        reloaded.push(relPath)
      } catch (err) {
        failed.push({ relPath, error: err?.message || String(err) })
      }
    }

    // Unmount deleted plugin files that are no longer on disk.
    let removed = 0
    for (const key of [...plugins.keys()]) {
      if (!diskKeys.has(key)) {
        plugins.delete(key)
        removed++
      }
    }

    ;(onMutated || runtimeMutateHook)()
    return { ok: true, mode: 'all', reloaded, failed, removed, total: plugins.size }
  }

  const target = resolveExistingPlugin(clean, plugins, rootDir)
  if (!target.ok) return target
  if (!fs.existsSync(target.absPath)) {
    plugins.delete(target.mapKey)
    ;(onMutated || runtimeMutateHook)()
    return { ok: false, code: 'file_missing', relPath: target.relPath }
  }

  const syntax = await checkPluginSyntaxFile(target.absPath)
  if (!syntax.ok) {
    return { ok: false, code: 'syntax_error', relPath: target.relPath, error: syntax.error }
  }

  try {
    const freshMod = await import(`${pathToFileURL(target.absPath).href}?update=${Date.now()}`)
    plugins.set(target.mapKey, freshMod)
    ;(onMutated || runtimeMutateHook)()
    return {
      ok: true,
      mode: 'single',
      relPath: target.relPath,
      commands: extractCommandsFromModule(freshMod)
    }
  } catch (err) {
    return { ok: false, code: 'import_error', relPath: target.relPath, error: err?.message || String(err) }
  }
}

export default {
  registerPluginManagerHooks,
  checkPluginSyntaxFile,
  validateNewPluginPath,
  resolveExistingPlugin,
  listMountedPlugins,
  readPluginSource,
  saveAndMountPlugin,
  removeAndUnmountPlugin,
  reloadPluginsLive
}

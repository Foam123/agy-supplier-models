import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { appendToolRoundToProtocol, cancelSupplierAgent, clearFinishedAgentSessions, compactProtocolToolOutputs, continueSupplierAgent, defaultSessionsDir, getAnyWorkerSession, isRecoverableStreamDrop, listAllWorkerSessions, mergeSupplierAgentWorktree, pauseAndSummarizeSupplierAgent } from './agent.mjs'
import { createToolExecutor } from './agent_tools.mjs'
import { defaultHealthStore, loadHealthStore, recordFailure, recordSuccess } from './health.mjs'
import { defaultAgyConfigDir, defaultMcpBridge } from './mcp_bridge.mjs'
import { defaultHistoryDir, defaultUiStatePath, loadConversationHistory, loadUiState, saveConversationHistory, saveUiState } from './history_store.mjs'
import {
  defaultActiveBindingsPath,
  defaultActiveConversationPath,
  defaultActiveWorkspacePath,
  defaultHostConfigPath,
  defaultMixStore,
  DEFAULT_MAX_CHAT_TOOL_TURNS,
  UNLIMITED_CHAT_TOOL_TURNS,
  clampChatToolTurns,
  hostMixStorePath,
  loadActiveWorkspace,
  loadMixConfig,
  normalizeConversationId,
  pickMixConfigPatch,
  recordConversationWorkspace,
  resolveEffectivePermissions,
  resolveWorkspaceForConversation,
  saveActiveConversation,
  saveActiveWorkspace,
  saveHostMixConfig,
  saveMixConfig,
} from './mix_settings.mjs'
import { cleanImages, computeCompactionBudget, formatProtocolMessages, inferContextWindow, loadCatalog, publicCatalog, resolveModelRef, streamCompletion, streamTurnWithTools } from './provider.mjs'
import { parseSshRemoteUri, resolveSshRemoteContext, tryValidateSshHost } from './ssh_sync.mjs'
import { buildTeamworkBanner, buildTeamworkSystemPrompt, createTeamworkToolBundle, DEFAULT_PAUSE_SUMMARY_PROMPT, detectTeamworkConversation, resolveTeamModelRef } from './teamwork.mjs'

import { createLocale, defaultLocalConfigPath, normalizePreferredLocale, renderSupplierRuntime, runtimeSourceHash } from './i18n.mjs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

export function resolvePortFile({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
  readDir = readdirSync,
} = {}) {
  if (env.AGY_DEVTOOLS_PORT_FILE) return env.AGY_DEVTOOLS_PORT_FILE
  if (platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort')
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
  }
  const xdg = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity', 'DevToolsActivePort')
  if (exists(xdg)) return xdg
  const isWsl = Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || exists('/mnt/c/Users')
  if (isWsl && exists('/mnt/c/Users')) {
    try {
      const skip = new Set(['Public', 'Default', 'Default User', 'All Users', 'desktop.ini'])
      for (const entry of readDir('/mnt/c/Users')) {
        if (skip.has(entry)) continue
        const candidate = join('/mnt/c/Users', entry, 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort')
        if (exists(candidate)) return candidate
      }
    } catch {}
  }
  return xdg
}

const defaultPortFile = () => resolvePortFile()
const MAX_PROMPT = 200_000
const MAX_MESSAGES = 50
const DIRECT_READ_ONLY_TOOLS = new Set([
  'web_search', 'web_fetch', 'list_dir', 'find_files', 'search_files', 'read_file',
  'mcp_list_servers', 'mcp_list_tools', 'mcp_tool_schema',
])
const DIRECT_RETRY_BACKOFFS_MS = [2500, 6000]

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('Aborted'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    t.unref?.()
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason || new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function parseWorkspacePath(uriOrPath) {
  const raw = String(uriOrPath || '').trim()
  if (!raw) return ''
  let candidate = raw
  if (/^file:\/\//i.test(raw)) {
    try {
      const normalized = raw.replace(/^file:\/\/\/([a-zA-Z])%3A/i, 'file:///$1:')
      candidate = fileURLToPath(normalized)
    } catch { return '' }
  }
  try {
    return existsSync(candidate) && statSync(candidate).isDirectory() ? candidate : ''
  } catch { return '' }
}

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}
const SENSITIVE_IMAGE_PATH_RE = /(?:^|[\\/])\.(?:ssh|aws|gnupg|kube|npmrc|netrc)(?:[\\/]|$)|[\\/]plugin_data[\\/]agy-powertools[\\/]/i
const MAX_LOCAL_IMAGE_BYTES = 4 * 1024 * 1024

export function readLocalImageDataUrl(rawUri) {
  const raw = String(rawUri || '').trim()
  if (!raw) return ''
  let localPath = ''
  if (/^file:\/\//i.test(raw)) {
    try {
      const normalized = raw.replace(/^file:\/\/\/([a-zA-Z])%3A/i, 'file:///$1:')
      const u = new URL(normalized)
      u.hash = ''
      u.search = ''
      localPath = fileURLToPath(u)
    } catch { return '' }
  } else if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/')) {
    localPath = raw
  } else {
    return ''
  }
  if (!localPath || SENSITIVE_IMAGE_PATH_RE.test(localPath)) return ''
  const mime = IMAGE_EXT_MIME[extname(localPath).toLowerCase()]
  if (!mime) return ''
  try {
    const st = statSync(localPath)
    if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_IMAGE_BYTES) return ''
    const buf = readFileSync(localPath)
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return ''
  }
}

export function resolveMaxChatToolTurns({
  payloadMax,
  mixCfg,
  localConfigPath = defaultLocalConfigPath(),
  env = process.env,
} = {}) {
  const fromPayload = clampChatToolTurns(payloadMax)
  if (fromPayload) return fromPayload
  const fromMix = clampChatToolTurns(mixCfg?.maxChatToolTurns)
  if (fromMix) return fromMix
  try {
    const parsed = JSON.parse(readFileSync(localConfigPath, 'utf8'))
    const fromConfig = clampChatToolTurns(parsed?.maxChatToolTurns)
    if (fromConfig) return fromConfig
  } catch {}
  const fromEnv = clampChatToolTurns(env?.AGY_SUPPLIER_MAX_CHAT_TOOL_TURNS)
  if (fromEnv) return fromEnv
  return DEFAULT_MAX_CHAT_TOOL_TURNS
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const ANTIGRAVITY_HTTP_TITLE_RE = /(?:\bantigravity\b|\[(?:SSH|WSL):\s*[^\]\r\n]+\]|\((?:SSH|WSL):\s*[^)\r\n]+\))/i
const ANTIGRAVITY_HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|powertools|customizations|automations)(?:\/|$)/i
const EXTENSION_VIEW_QUERY_RE = /[?&]extension(?:View|Variant)=/i

export function targetPage(target) {
  if (!target || target.type !== 'page') return false
  if (String(target.parentId || '').trim()) return false
  try {
    const url = new URL(target.url)
    if (url.username || url.password) return false
    if (!LOOPBACK_HOSTS.has(url.hostname)) return false
    if (EXTENSION_VIEW_QUERY_RE.test(url.search)) return false
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:' && Number(url.port) > 0) {
      return ANTIGRAVITY_HTTP_TITLE_RE.test(String(target.title || '').trim())
        || ANTIGRAVITY_HUB_PATH_RE.test(url.pathname)
    }
    return false
  } catch { return false }
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const pending = new Map()
    const listeners = new Set()
    const closeListeners = new Set()
    let sequence = 0
    let opened = false
    const timer = setTimeout(() => { socket.close(); reject(new Error('CDP connect timeout')) }, 5000)
    socket.addEventListener('error', () => { clearTimeout(timer); if (!opened) reject(new Error('CDP unavailable')) }, { once: true })
    socket.addEventListener('message', event => {
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      const item = pending.get(msg.id)
      if (item) {
        clearTimeout(item.timer)
        pending.delete(msg.id)
        msg.error ? item.reject(new Error(msg.error.message || 'CDP error')) : item.resolve(msg.result)
        return
      }
      for (const listener of listeners) { try { listener(msg) } catch {} }
    })
    socket.addEventListener('close', () => {
      clearTimeout(timer)
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('CDP closed')) }
      pending.clear()
      for (const listener of closeListeners) { try { listener() } catch {} }
    })
    socket.addEventListener('open', () => {
      opened = true
      clearTimeout(timer)
      resolve({
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
        onClose(listener) { closeListeners.add(listener); return () => closeListeners.delete(listener) },
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP closed'))
          return new Promise((resolve, reject) => {
            const id = ++sequence
            const wait = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)) }, 30000)
            pending.set(id, { resolve, reject, timer: wait })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() { try { socket.close() } catch {} },
      })
    })
  })
}

function isToolsUnsupportedError(errText) {
  return /\b(?:400|422)\b[\s\S]*(?:tool|function|function_declarations|tool_choice)|not\s+support(?:ed)?[\s\S]*tool|unsupported[\s\S]*tool/i.test(String(errText || ''))
}

function isImagesUnsupportedError(errText) {
  return /\b(?:400|422)\b[\s\S]*(?:image|vision|multimodal|image_url|input_image|inlineData|content.*string)|not\s+support(?:ed)?[\s\S]*(?:image|vision|multimodal)|unsupported[\s\S]*(?:image|vision)/i.test(String(errText || ''))
}

export { compactProtocolToolOutputs }

function appendContinuation(protocol, messages, text) {
  const tail = String(text || '').trimEnd().slice(-140)
  const next = tail
    ? `The answer hit the output limit. Continue the answer from where it stopped without repeating it, and do NOT restart headings or earlier sections. Resume immediately after the exact ending anchor below (do not repeat the anchor):\n<<<\n${tail}\n>>>`
    : 'The answer hit the output limit. Continue the answer from where it stopped without repeating it.'
  if (protocol === 'gemini') {
    messages.push({ role: 'model', parts: [{ text }] }, { role: 'user', parts: [{ text: next }] })
  } else {
    messages.push({ role: 'assistant', content: text }, { role: 'user', content: next })
  }
}

function appendThinkingRecovery(protocol, messages) {
  const hint = 'Your previous attempt hit the max output token limit while thinking before producing an answer or tool call. Keep your reasoning brief (a few short sentences) and immediately call the next small tool or give the answer.'
  const last = messages[messages.length - 1]
  if (last?.role === 'user') {
    if (Array.isArray(last.parts)) last.parts.push({ text: `\n\n[Note] ${hint}` })
    else if (Array.isArray(last.content)) last.content.push({ type: 'text', text: `\n\n[Note] ${hint}` })
    else last.content = `${last.content || ''}\n\n[Note] ${hint}`.trim()
    return
  }
  if (protocol === 'gemini') {
    messages.push({ role: 'user', parts: [{ text: hint }] })
  } else {
    messages.push({ role: 'user', content: hint })
  }
}

const REVEAL_ONLY_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.msi', '.msp', '.scr', '.com', '.hta', '.cpl', '.lnk',
])

const BROWSER_HTML_EXTS = new Set(['.html', '.htm', '.xhtml', '.mhtml'])

export function resolveLocalLinkTarget(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    return null
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return { kind: 'web', url: parsed.href, openUrl: parsed.href, exists: true, revealOnly: false, isBrowser: true }
  }
  if (parsed.protocol !== 'file:') return null
  parsed.hash = ''
  parsed.search = ''
  let localPath = ''
  try {
    localPath = fileURLToPath(parsed)
  } catch {
    return null
  }
  if (!localPath || !existsSync(localPath)) {
    return { kind: 'file', path: localPath, exists: false, revealOnly: false, isBrowser: false }
  }
  const ext = extname(localPath).toLowerCase()
  const revealOnly = REVEAL_ONLY_EXTS.has(ext)
  const isBrowser = BROWSER_HTML_EXTS.has(ext)
  return { kind: 'file', path: localPath, openUrl: pathToFileURL(localPath).href, exists: true, revealOnly, isBrowser }
}

function cleanChildEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

const WIN_SHELL_OPEN_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  '$sh = New-Object -ComObject Shell.Application',
  '$target = $env:AGY_OPEN_TARGET',
  '$url = $env:AGY_OPEN_URL',
  "if ($env:AGY_OPEN_BROWSER -eq '1') {",
  "  $prog = ''",
  "  try { $prog = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.html\\UserChoice' -ErrorAction SilentlyContinue).ProgId } catch {}",
  "  if (-not $prog -or $prog -eq 'MSEdgeHTM') {",
  "    $edges = @(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' })",
  "    $onlyNoWin = ($edges.Count -gt 0) -and -not ($edges | Where-Object { $_.CommandLine -notmatch '--no-startup-window' })",
  '    if ($onlyNoWin) {',
  '      $chrome = @("$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe", "${env:ProgramFiles(x86)}\\Google\\Chrome\\Application\\chrome.exe", "$env:LOCALAPPDATA\\Google\\Chrome\\Application\\chrome.exe") | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1',
  '      if ($chrome) {',
  "        $sh.ShellExecute($chrome, $url, '', 'open', 1)",
  '        exit 0',
  '      }',
  '    }',
  '  }',
  '}',
  "$sh.ShellExecute($target, '', '', 'open', 1)",
].join('\n')

const WIN_SHELL_OPEN_ENCODED = Buffer.from(WIN_SHELL_OPEN_SCRIPT, 'utf16le').toString('base64')

export function openLocalLink(rawUrl, { platform = process.platform, spawnImpl = spawn, log = console.error, onError } = {}) {
  const target = resolveLocalLinkTarget(rawUrl)
  if (!target) return { ok: false, error: '仅支持打开本地 file:// 或 http(s):// 链接' }
  if (!target.exists) return { ok: false, error: `本地路径不存在：${target.path}` }
  const targetValue = target.kind === 'web' ? target.url : target.path
  const revealOnly = Boolean(target.revealOnly)
  try {
    let cmd = ''
    let args = []
    let opts = { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: cleanChildEnv() }
    if (platform === 'win32') {
      if (revealOnly) {
        cmd = 'explorer.exe'
        args = [`/select,${targetValue}`]
      } else {
        cmd = 'powershell.exe'
        args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN_SHELL_OPEN_ENCODED]
        opts = {
          detached: false,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
          env: cleanChildEnv({
            AGY_OPEN_TARGET: targetValue,
            AGY_OPEN_URL: target.openUrl || targetValue,
            AGY_OPEN_BROWSER: target.isBrowser ? '1' : '0',
          }),
        }
      }
    } else if (platform === 'darwin') {
      cmd = 'open'
      args = revealOnly ? ['-R', targetValue] : [targetValue]
    } else {
      cmd = 'xdg-open'
      args = [revealOnly ? dirname(targetValue) : targetValue]
    }
    const child = spawnImpl(cmd, args, opts)
    let errBuf = ''
    child?.stderr?.on?.('data', chunk => { if (errBuf.length < 2000) errBuf += String(chunk) })
    child?.stderr?.unref?.()
    child?.on?.('error', err => {
      const msg = err?.message || String(err)
      log?.('[agy-supplier] openLocalLink error:', msg)
      onError?.(msg)
    })
    child?.on?.('close', code => {
      const trimmedErr = errBuf.trim()
      if ((trimmedErr || (typeof code === 'number' && code !== 0)) && !revealOnly) {
        const msg = trimmedErr || `exit ${code}`
        log?.('[agy-supplier] openLocalLink exit error:', msg)
        if (platform === 'win32' && cmd === 'powershell.exe') {
          try {
            const fb = spawnImpl('explorer.exe', [targetValue], { detached: true, stdio: 'ignore', env: cleanChildEnv() })
            fb?.unref?.()
            return
          } catch {}
        }
        onError?.(msg)
      }
    })
    child?.unref?.()
    return target.kind === 'web'
      ? { ok: true, url: target.url, revealOnly: false }
      : { ok: true, path: target.path, revealOnly }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }
}

export function defaultMnemonDataDir() {
  return process.env.MNEMON_DATA_DIR || join(homedir(), '.mnemon')
}

function truncateMnemonText(text, maxChars) {
  const s = String(text || '').trim()
  if (!s || !maxChars || s.length <= maxChars) return s
  return `${s.slice(0, maxChars).trimEnd()}\n…（已截断，完整内容可按需读取）`
}

function readJsonSafeLocal(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function readTextSafeLocal(filePath) {
  try {
    if (!existsSync(filePath)) return ''
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

function scoreMnemonDocAffinity(doc, cwd) {
  if (!cwd) return 0
  const normCwd = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (!normCwd) return 0
  const baseName = normCwd.split('/').filter(Boolean).pop() || ''
  const sources = Array.isArray(doc?.sourcePaths) ? doc.sourcePaths : []
  let score = 0
  for (const sp of sources) {
    const normSp = String(sp || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (!normSp) continue
    if (normSp === normCwd || normSp.startsWith(`${normCwd}/`) || normCwd.startsWith(`${normSp}/`)) {
      score = Math.max(score, 10)
    } else if (baseName && baseName.length >= 3 && normSp.includes(`/${baseName}`)) {
      score = Math.max(score, 6)
    }
  }
  if (score < 5 && baseName && baseName.length >= 3) {
    const hay = `${doc?.title || ''} ${doc?.description || ''}`.toLowerCase()
    if (hay.includes(baseName)) score = Math.max(score, 5)
  }
  return score
}

function readWorkerRuntimeText(mnemonDataDir, target, fallbackFilename) {
  const memJson = readJsonSafeLocal(join(mnemonDataDir, 'runtime', 'memories.json'))
  if (Array.isArray(memJson?.entries) && memJson.entries.length > 0) {
    return memJson.entries
      .filter(e => e && e.target === target && e.audience !== 'main' && typeof e.content === 'string' && e.content.trim())
      .map(e => e.content.trim())
      .join('\n§\n')
  }
  return readTextSafeLocal(join(mnemonDataDir, 'runtime', fallbackFilename)).trim()
}

export function buildMnemonDirectContext({
  mnemonDataDir = defaultMnemonDataDir(),
  cwd = '',
  mcpServers = [],
  mode = 'read_only',
} = {}) {
  if (!mnemonDataDir || !existsSync(mnemonDataDir)) return ''
  const settings = readJsonSafeLocal(join(mnemonDataDir, 'agy-settings.json')) || {}
  const sources = settings.sources && typeof settings.sources === 'object' ? settings.sources : {}
  const enhancements = settings.enhancements && typeof settings.enhancements === 'object' ? settings.enhancements : {}
  const lightOpts = settings.lightContextOptions && typeof settings.lightContextOptions === 'object' ? settings.lightContextOptions : {}
  const scopedOpts = settings.scopedOptions && typeof settings.scopedOptions === 'object' ? settings.scopedOptions : {}

  const useRuntime = sources.runtime !== false
  const useDocs = sources.documents !== false
  const useGraph = sources.memorySpaces !== false
  const isLight = enhancements.lightContext === true
  const isScoped = enhancements.scoped === true
  const autoCapture = enhancements.autoCapture === true
  const requireConfirm = settings.writeConfirmation?.requireConfirm === true

  const userCap = isLight ? Math.max(400, Number(lightOpts.userMaxChars) || 1200) : 4000
  const memCap = isLight ? Math.max(800, Number(lightOpts.memoryMaxChars) || 3200) : 8000
  const docLimit = isLight ? Math.max(3, Number(lightOpts.maxDocsIndex) || 10) : 20
  const docDescCap = isLight ? 60 : 90

  const mnemonServer = (Array.isArray(mcpServers) ? mcpServers : []).find(
    s => s && (s.id === 'agy-mnemon_mnemon' || s.alias === 'mnemon')
  )
  const writableSet = new Set(Array.isArray(scopedOpts.writableSources) ? scopedOpts.writableSources : ['runtime', 'documents', 'memorySpaces'])
  const canWriteSource = src => Boolean(mnemonServer) && mode === 'workspace_write' && (!isScoped || writableSet.has(src))
  const canWriteGraph = useGraph && canWriteSource('memorySpaces')
  const canWriteDocs = useDocs && canWriteSource('documents')
  const canWriteRuntime = useRuntime && canWriteSource('runtime')
  const canWriteAny = canWriteGraph || canWriteDocs || canWriteRuntime

  const sections = []
  let hasContent = false

  if (useRuntime) {
    const userMd = readWorkerRuntimeText(mnemonDataDir, 'user', 'USER.md')
    const memoryMd = readWorkerRuntimeText(mnemonDataDir, 'memory', 'MEMORY.md')
    if (userMd) {
      hasContent = true
      sections.push(`## Layer 1A: 用户画像 (runtime/USER.md)\n${truncateMnemonText(userMd, userCap)}`)
    }
    if (memoryMd) {
      hasContent = true
      sections.push(`## Layer 1B: 工作记忆 (runtime/MEMORY.md)\n${truncateMnemonText(memoryMd, memCap)}`)
    }
  }

  if (useDocs) {
    const idx = readJsonSafeLocal(join(mnemonDataDir, 'documents', 'index.json'))
    const docs = Array.isArray(idx?.documents) ? idx.documents.filter(d => d && d.status === 'active') : []
    if (docs.length > 0) {
      const prioritizeWs = Boolean(cwd) && (!isScoped || scopedOpts.workspaceFirst !== false)
      const ranked = docs.map(doc => ({ doc, aff: prioritizeWs ? scoreMnemonDocAffinity(doc, cwd) : 0 }))
      ranked.sort((a, b) => b.aff - a.aff || String(b.doc.updatedAt || '').localeCompare(String(a.doc.updatedAt || '')))
      const hasWsHit = ranked.some(x => x.aff >= 5)
      const shown = ranked.slice(0, docLimit)
      let descBudget = hasWsHit ? 6 : 5
      const docLines = shown.map(({ doc, aff }) => {
        const allowDesc = descBudget > 0 && (!hasWsHit || aff >= 5)
        if (allowDesc) descBudget -= 1
        const desc = allowDesc
          ? String(doc.description || '').replace(/\s+/g, ' ').trim().slice(0, docDescCap)
          : ''
        return `- [${String(doc.id || '').slice(0, 8)}] ${doc.title || '(untitled)'}${desc ? ` — ${desc}` : ''}`
      })
      const hidden = docs.length - shown.length
      if (hidden > 0) {
        docLines.push(`（其余 ${hidden} 篇较早项目文档已折叠，可按需调用 mnemon_doc_search 检索）`)
      }
      hasContent = true
      sections.push(`## Layer 2: 活跃项目文档 (按需调用 mnemon_doc_read 读取全文)\n${docLines.join('\n')}`)
    }
  }

  if (mnemonServer) {
    hasContent = true
    const serverId = mnemonServer.id
    const readTools = [
      `\`mcp_call_tool({ server: "${serverId}", tool: "mnemon_recall", arguments: { query, limit: 10 } })\` / \`mnemon_search\` / \`mnemon_show\`（检索/查看知识图谱）`,
      `\`mnemon_doc_read({ id })\` / \`mnemon_doc_search({ query })\`（读取/检索项目文档）`,
      `\`mnemon_runtime_list({ target: "all" })\`（查看运行记忆条目）`,
    ]
    const writeTools = []
    if (canWriteGraph) {
      writeTools.push(`\`mnemon_remember({ content, category: "decision"|"insight"|"fact"|"preference"|"context", importance: 1..5, tags: [...], entities: [...] })\` 与 \`mnemon_link({ source_id, target_id, type: "causal"|"entity"|"semantic"|"supersedes"|"temporal" })\`（沉淀原子根因/决策/约束）`)
    }
    if (canWriteDocs) {
      writeTools.push(`\`mnemon_doc_save({ id?, title, description?, content, sourcePaths? })\`（保存或迭代超过 500 字的多段架构方案/审计报告/交接文档）`)
    }
    if (canWriteRuntime) {
      writeTools.push(`\`mnemon_runtime_save({ target: "user"|"memory", content, importance?: "critical"|"high"|"normal"|"low", audience?: "all"|"main", index? })\`（仅在先 \`mnemon_runtime_list\` 确认后，用于长期用户偏好或硬环境约束）`)
    }
    const layer3Lines = [
      `已通过外部 MCP 挂载 Mnemon（server="${serverId}"），调用任意 Mnemon 工具时必须经由 \`mcp_call_tool\` 传入 \`server: "${serverId}"\`、\`tool\` 与 \`arguments\`。`,
      `- 只读检索：${readTools.join('；')}。`,
    ]
    if (canWriteAny) {
      layer3Lines.push(`- 持久化写入：${writeTools.join('；')}。`)
    } else {
      layer3Lines.push('- 当前处于只读模式：仅可调用上述只读检索工具，禁止调用写入/删除记忆工具。')
    }
    sections.push(`## Layer 3: Mnemon 知识图谱与 MCP 读写规范\n${layer3Lines.join('\n')}`)

    if (canWriteAny && autoCapture) {
      const captureLines = [
        '在当前对话中，一旦完成具有跨会话复用价值的架构决策、疑难 Bug 根因定位、新项目关键参数确认、用户明确提出的长期偏好或本机环境约束，请在最终回复前先调用 `mnemon_search` 查重，再主动调用 `mnemon_remember`（原子结论建议 ≤350 字，tags 用小写；若替代旧结论补调 `mnemon_link`）或 `mnemon_doc_save` 予以沉淀。',
        '若仅为常规闲聊、一次性问答或普通小改动，则无需写入记忆。',
      ]
      if (requireConfirm) {
        captureLines.push('当前已开启写入确认：在调用任何记忆写入工具前，先简要告知用户拟写入的内容并征得同意。')
      }
      sections.push(`## 增强：主动记录已开启\n${captureLines.join('\n')}`)
    }

    sections.push(
      '## 紧凑记忆底栏（Compact Turn Memory Bar）\n'
      + '凡是本轮调用了任意 `mnemon_*` 读写工具，或明确依赖上述长期记忆回答用户，请在最终回复最末尾追加一行：\n'
      + '`🧠 Memory: read [<items>] | wrote [<items>]`\n'
      + '（空的一侧省略；本轮未使用记忆则不输出该行。）'
    )
  }

  if (!hasContent) return ''
  const modeLabel = canWriteAny ? (autoCapture ? '读写 + 主动记录' : '读写') : '只读'
  return `<agy-mnemon-context data-dir="${mnemonDataDir}" mode="${modeLabel}">\nMnemon 持久化记忆已注入直连内部工人（与 Antigravity 主对话共享同一套三层记忆库）。\n\n${sections.join('\n\n')}\n</agy-mnemon-context>`
}

function parseSkillFrontmatter(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '')
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return { name: '', description: '' }
  const lines = m[1].split(/\r?\n/)
  let name = ''
  let description = ''
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    const nm = ln.match(/^name:\s*(.+)$/)
    if (nm && !name) {
      name = nm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
    const dm = ln.match(/^description:\s*(.*)$/)
    if (dm && !description) {
      const val = dm[1].trim()
      if (val === '>' || val === '>-' || val === '|' || val === '|-') {
        const block = []
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
          i++
          block.push(lines[i].trim())
        }
        description = block.join(' ').trim()
      } else {
        description = val.replace(/^["']|["']$/g, '').trim()
      }
    }
  }
  return { name, description }
}

function collectSkillsFromDir(skillsDir, out, seen) {
  if (!skillsDir || !existsSync(skillsDir)) return
  let entries = []
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true }).filter(d => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return
  }
  for (const dir of entries) {
    const skillMd = join(skillsDir, dir.name, 'SKILL.md')
    if (!existsSync(skillMd)) continue
    const raw = readTextSafeLocal(skillMd)
    if (!raw) continue
    const fm = parseSkillFrontmatter(raw)
    const skillName = fm.name || dir.name
    const key = skillName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const desc = String(fm.description || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    out.push({ name: skillName, path: skillMd, description: desc })
  }
}

export function buildPluginsAndSkillsDirectContext({
  configDir = defaultAgyConfigDir(),
  homeDir = homedir(),
  mcpServers = [],
  allowExternalPaths = false,
} = {}) {
  const sections = []
  const hostCfg = configDir ? readJsonSafeLocal(join(configDir, 'config.json')) : null
  const pluginsCfg = hostCfg?.plugins && typeof hostCfg.plugins === 'object' ? hostCfg.plugins : {}
  const attached = Array.isArray(mcpServers) ? mcpServers : []

  // 1. Inject rules/*.md for attached external MCP plugins (parity with native <user_rules>).
  const attachedPlugins = [...new Set(
    attached
      .map(s => String(s?.pluginName || '').trim())
      .filter(p => p && p !== 'agy-mnemon' && p !== 'agy-supplier-models'),
  )]
  for (const pluginName of attachedPlugins) {
    const rulesDir = join(configDir, 'plugins', pluginName, 'rules')
    if (!existsSync(rulesDir)) continue
    let files = []
    try {
      files = readdirSync(rulesDir, { withFileTypes: true })
        .filter(f => f.isFile() && /\.md$/i.test(f.name))
        .map(f => f.name)
        .sort()
    } catch {}
    for (const fileName of files) {
      const text = readTextSafeLocal(join(rulesDir, fileName)).trim()
      if (!text) continue
      const clipped = text.length > 7000
        ? `${text.slice(0, 7000).trimEnd()}\n…（规则已截断，可用 read_file 读取完整文件：${join(rulesDir, fileName)}）`
        : text
      sections.push(`<plugin-rules plugin="${pluginName}" file="${fileName}">\n${clipped}\n</plugin-rules>`)
    }
  }

  // Bridge-specific note when CAD plugin is attached so the model stays accurate about UI parity.
  if (attached.some(s => s && (s.id === 'cad_cad' || s.pluginName === 'cad'))) {
    sections.push(
      '<cad-bridge-notes>\n'
      + '- `cad_cad` 工具输出若溢写到 `plugin_data/cad/sessions/*/tool_outputs/*.json` 或 `viewer_cache/*`，可直接用 `read_file` 只读查看完整内容。\n'
      + '- 通过 `mcp_bridge` 调用 `gemcad_viewer_open` / `gemcad_viewer_file` 仅更新共享 `viewer_cache`，无法自动弹出 Antigravity 原生侧边栏 MCP App 3D 视口（`gemcad_viewer_capture` 也会降级为离线线框图）；请诚实告知用户并同时输出可点击的本地模型/四视图 PNG `file:///` 链接。\n'
      + '</cad-bridge-notes>',
    )
  }

  // 2. Inject available skills catalog when read_file can access external skill docs (parity with native <skills>).
  if (allowExternalPaths && configDir) {
    const skills = []
    const seen = new Set()
    collectSkillsFromDir(join(configDir, 'skills'), skills, seen)
    if (homeDir) collectSkillsFromDir(join(homeDir, '.agents', 'skills'), skills, seen)
    const pluginsDir = join(configDir, 'plugins')
    if (existsSync(pluginsDir)) {
      let dirs = []
      try {
        dirs = readdirSync(pluginsDir, { withFileTypes: true }).filter(d => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
      } catch {}
      for (const dir of dirs) {
        const pluginName = dir.name
        if (pluginName === 'agy-supplier-models') continue
        if (pluginsCfg[pluginName]?.enabled === false) continue
        collectSkillsFromDir(join(pluginsDir, pluginName, 'skills'), skills, seen)
      }
    }
    if (skills.length > 0) {
      const shown = skills.slice(0, 60)
      const lines = shown.map(s => `- ${s.name} (${s.path})${s.description ? `: ${s.description}` : ''}`)
      if (skills.length > shown.length) {
        lines.push(`（其余 ${skills.length - shown.length} 项技能已折叠）`)
      }
      sections.push(
        '<available-skills>\n'
        + 'If a skill below matches the current task, read its `SKILL.md` with `read_file` before proceeding:\n'
        + `${lines.join('\n')}\n`
        + '</available-skills>',
      )
    }
  }

  return sections.join('\n\n')
}

function buildChatSystem(baseSystem, executor, { mnemonDataDir = defaultMnemonDataDir(), configDir = defaultAgyConfigDir() } = {}) {
  const parts = [baseSystem || 'You are a helpful assistant answering inside the Antigravity chat box through a custom supplier model.']
  if (executor.allowWeb) {
    parts.push('You have live internet access via `web_search` and `web_fetch`. Use them whenever the user asks for current events, online docs, URLs, or facts you need to verify.')
  }
  if (executor.hasWorkspace) {
    parts.push(`Current workspace root: ${executor.cwd}.`)
    parts.push(executor.mode === 'workspace_write'
      ? 'You have workspace file read/search/write/edit/delete and `run_command` tools available inside this workspace.'
      : 'You have read-only workspace inspection tools (`list_dir`, `find_files`, `search_files`, `read_file`) inside this workspace.')
  }
  if (executor.allowExternalPaths) {
    parts.push('Full host filesystem access (Turbo mode) is enabled: in addition to the current workspace, you may read/write/edit/delete files and list/search directories anywhere on this computer using absolute paths. Read-only access is also permitted for installed skill/rule docs (`SKILL.md`, `rules/*.md`) and non-sensitive plugin tool outputs (such as `plugin_data/cad/`). Sensitive credential stores (`~/.ssh/id_*`, `~/.aws/credentials`, `ai-providers.json`, `plugin_data/agy-powertools`, `plugin_data/agy-supplier-models`) and all writes under `~/.gemini/config` or `~/.gemini/antigravity/plugin_data` remain hard-blocked by security policy.')
  } else if (!executor.hasWorkspace) {
    parts.push('No workspace folder is currently bound, so local file/command tools are unavailable; tell the user to open a project folder in Antigravity or set a default workspace in the Supplier Models Console to enable local read/write tools.')
  }
  if (executor.hasLocalTools) {
    parts.push('When referencing local files, folders, or generated outputs on disk in your reply, provide clickable Markdown links using `file:///` (for example `[output.mp4](file:///C:/path/to/output.mp4)`), and do NOT wrap the Markdown link itself in backticks.')
  }
  if (Array.isArray(executor.mcpServers) && executor.mcpServers.length > 0) {
    const names = executor.mcpServers.map(s => `${s.alias} (${s.id})`).join(', ')
    parts.push(`Attached external MCP servers: ${names}. Use \`mcp_list_tools\`, \`mcp_tool_schema\`, and \`mcp_call_tool\` to discover and invoke their tools directly.`)
    if (executor.mode !== 'workspace_write') {
      parts.push('You are in read-only mode: only invoke non-mutating/inspection MCP tools.')
    }
  }
  const mnemonBlock = buildMnemonDirectContext({
    mnemonDataDir,
    cwd: executor.cwd || '',
    mcpServers: executor.mcpServers || [],
    mode: executor.mode || 'read_only',
  })
  if (mnemonBlock) {
    parts.push(mnemonBlock)
  }
  const pluginSkillsBlock = buildPluginsAndSkillsDirectContext({
    configDir,
    mcpServers: executor.mcpServers || [],
    allowExternalPaths: Boolean(executor.allowExternalPaths),
  })
  if (pluginSkillsBlock) {
    parts.push(pluginSkillsBlock)
  }
  parts.push('Never claim you cannot access the internet or files when these tools are provided—call the tools directly.')
  return parts.join('\n')
}

export function createSupplierInjector({
  getCatalog = loadCatalog,
  preferredLocale,
  log = console.error,
  flushIntervalMs = 45,
  pollIntervalMs = 3000,
  portFile = defaultPortFile(),
  mixStore = defaultMixStore(),
  activeWorkspaceStore = defaultActiveWorkspacePath(),
  activeConversationStore = defaultActiveConversationPath(),
  activeBindingsStore = activeConversationStore === defaultActiveConversationPath()
    ? defaultActiveBindingsPath()
    : join(dirname(activeConversationStore), 'active-bindings.json'),
  hostConfigPath = defaultHostConfigPath(),
  healthStore = defaultHealthStore(),
  historyDir = defaultHistoryDir(),
  uiStatePath = defaultUiStatePath(),
  sessionsDir = defaultSessionsDir(),
  mnemonDataDir = defaultMnemonDataDir(),
  idleTimeoutMs = 1_200_000,
  hardTimeoutMs = 14_400_000,
  auditLog,
} = {}) {
  const sockets = new Map()
  const catalogSignature = new Map()
  const mixSignature = new Map()
  const workerSessionsSignature = new Map()
  const workerDetailSignature = new Map()
  const runningDirectSignature = new Map()
  let stopped = false
  let busy = false
  let workerPollBusy = false
  let lastWorkerIdlePollAt = 0
  const pausingWorkers = new Set()
  let cdpState = 'unknown'
  let lastError = ''
  let lastRequest = null
  let installedPages = 0
  let catalogPushRevision = 0
  let activeWorkspace = loadActiveWorkspace(activeWorkspaceStore)
  let activeRemoteHost = ''
  let activeRemotePath = ''

  const isEntryFocused = async (entry) => {
    try {
      return Boolean(await evaluate(entry, 'typeof document === "undefined" ? false : Boolean(document.hasFocus?.())'))
    } catch {
      return false
    }
  }

  const recordEntryBinding = (entry, cid, cwd) => {
    const cleanCid = normalizeConversationId(cid)
    const cleanCwd = typeof cwd === 'string' ? cwd.trim() : ''
    if (!cleanCid || !cleanCwd) return
    try { recordConversationWorkspace({ conversationId: cleanCid, cwd: cleanCwd }, activeBindingsStore) } catch {}
  }

  const currentRemoteContext = () => {
    let title = ''
    for (const entry of sockets.values()) {
      if (entry.title) {
        const ctx = resolveSshRemoteContext({ title: entry.title })
        if (ctx.isRemoteWindow) { title = entry.title; break }
      }
    }
    const base = resolveSshRemoteContext({
      title,
      explicitHost: activeRemoteHost,
      explicitPath: activeRemotePath,
    })
    return {
      ...base,
      hostMixStore: base.remoteHost ? hostMixStorePath(base.remoteHost, mixStore) : '',
    }
  }

  const note = message => {
    const text = String(message || '')
    if (text && text !== lastError) { lastError = text; log?.(`[agy-supplier] ${text}`) }
  }
  const redactFull = message => {
    let text = String(message || '')
    for (const provider of getCatalog()) {
      const key = provider.apiKey
      if (!key || key.length < 4) continue
      text = text.split(key).join('[REDACTED]')
      const encoded = encodeURIComponent(key)
      if (encoded !== key) text = text.split(encoded).join('[REDACTED]')
    }
    return text
  }
  const redact = message => redactFull(message).slice(0, 1000)

  async function evaluate(entry, expression) {
    const result = await entry.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.text || result.exceptionDetails.exception?.description || 'evaluate failed')
    return result?.result?.value
  }

  function publicModels() {
    const cfg = loadMixConfig(mixStore)
    return publicCatalog(getCatalog(), cfg.contextWindows)
  }

  async function pushCatalog(entry, force = false) {
    const catalog = publicModels()
    const signature = JSON.stringify(catalog)
    if (!force && catalogSignature.get(entry.id) === signature && entry.lastCatalogRevision === catalogPushRevision) return
    await evaluate(entry, `globalThis.__agySupplier?.setCatalog(${JSON.stringify(catalog)}) ?? null`)
    catalogSignature.set(entry.id, signature)
    entry.lastCatalogRevision = catalogPushRevision
  }

  async function pushMixConfig(entry, force = false) {
    const cfg = loadMixConfig(mixStore)
    const hasLsApi = Boolean(String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim() && String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim())
    const signature = JSON.stringify([
      cfg.blindReviewMix,
      cfg.swarmMix,
      Boolean(cfg.teamworkMix),
      cfg.teamworkLead || '',
      cfg.teamworkPreferred || [],
      cfg.teamworkRoles || {},
      cfg.contextWindows || {},
      cfg.chatToolsMode,
      cfg.maxChatToolTurns || 0,
      cfg.defaultWorkspace || '',
      Boolean(cfg.hideMenuControls),
      Boolean(cfg.autoOpenWorkerDrawer),
      cfg.orchestratorExecutor || '',
      cfg.orchestratorExecutorReasoning || '',
      cfg.mcpServers || [],
      hasLsApi,
    ])
    if (!force && mixSignature.get(entry.id) === signature) return
    await evaluate(entry, `globalThis.__agySupplier?.setMixConfig?.(${JSON.stringify({ ...cfg, hasLsApi })}) ?? null`)
    mixSignature.set(entry.id, signature)
  }

  async function pushUiState(entry) {
    const uiState = loadUiState(uiStatePath)
    await evaluate(entry, `globalThis.__agySupplier?.hydrateUiState?.(${JSON.stringify(uiState)}) ?? null`).catch(() => {})
  }

  async function pushWorkerSessions(entry, force = false) {
    const list = listAllWorkerSessions({ limit: 16, sessionsDir })
    const signature = JSON.stringify(list)
    if (!force && workerSessionsSignature.get(entry.id) === signature) return list
    await evaluate(entry, `globalThis.__agySupplierHost?.workerSessions?.(${JSON.stringify(list)}) ?? null`).catch(() => {})
    workerSessionsSignature.set(entry.id, signature)
    return list
  }

  async function pushWorkerDetail(entry, force = false) {
    const sid = String(entry?.subscribedWorkerId || '').trim()
    if (!sid) return
    const detail = getAnyWorkerSession(sid, { sessionsDir, includeConversation: true, maxConversationItems: 120 })
    const signature = detail ? JSON.stringify([detail.status, detail.currentTurn, detail.updatedAt, detail.live, detail.metrics, detail.conversation?.length, detail.toolTrace?.length, detail.fileDiffs?.length, detail.lastAnswer?.length, detail.lastError, detail.worktree?.status, detail.advisorUses, detail.advisorRequest?.requestedAt]) : `missing:${sid}`
    if (!force && workerDetailSignature.get(entry.id) === signature) return
    await evaluate(entry, `globalThis.__agySupplierHost?.workerDetail?.(${JSON.stringify(detail)}, ${JSON.stringify(sid)}) ?? null`).catch(() => {})
    workerDetailSignature.set(entry.id, signature)
  }

  async function pollWorkerUpdates() {
    if (stopped || workerPollBusy || sockets.size === 0) return
    const injectedEntries = [...sockets.values()].filter(e => e.injected)
    if (!injectedEntries.length) return
    const hasSubscribers = injectedEntries.some(e => Boolean(e.subscribedWorkerId))
    const list = listAllWorkerSessions({ limit: 16, sessionsDir })
    const hasRunning = list.some(s => s.status === 'running')
    const now = Date.now()
    if (!hasRunning && !hasSubscribers && now - lastWorkerIdlePollAt < 2200) return
    lastWorkerIdlePollAt = now
    workerPollBusy = true
    try {
      const listSig = JSON.stringify(list)
      for (const entry of injectedEntries) {
        if (stopped || !entry.injected) continue
        if (workerSessionsSignature.get(entry.id) !== listSig) {
          await evaluate(entry, `globalThis.__agySupplierHost?.workerSessions?.(${JSON.stringify(list)}) ?? null`).catch(() => {})
          workerSessionsSignature.set(entry.id, listSig)
        }
        if (entry.subscribedWorkerId) {
          await pushWorkerDetail(entry, false)
        }
      }
    } finally {
      workerPollBusy = false
    }
  }

  const runtime = renderSupplierRuntime(preferredLocale)
  const expectedSetting = JSON.stringify(normalizePreferredLocale(preferredLocale))
  const expectedHash = JSON.stringify(runtimeSourceHash())
  const runtimeMarker = `globalThis.__agySupplier?.localeSetting === ${expectedSetting} && globalThis.__agySupplier?.runtimeHash === ${expectedHash} ? globalThis.__agySupplier.version : null`

  function listLiveDirectRequests() {
    const byConv = new Map()
    for (const sock of sockets.values()) {
      if (!sock?.requestMeta) continue
      for (const meta of sock.requestMeta.values()) {
        const cid = normalizeConversationId(meta?.convId)
        if (!cid) continue
        const startedAt = Number(meta?.startedAt) || 0
        const prev = byConv.get(cid)
        if (!prev) {
          byConv.set(cid, { id: cid, startedAt, label: String(meta?.label || ''), count: 1 })
        } else {
          prev.count++
          if (startedAt && (!prev.startedAt || startedAt < prev.startedAt)) prev.startedAt = startedAt
        }
      }
    }
    return [...byConv.values()]
  }

  async function broadcastRunningDirect(force = false, targetEntry = null) {
    const list = listLiveDirectRequests()
    const sig = JSON.stringify(list)
    const targets = targetEntry ? [targetEntry] : [...sockets.values()].filter(e => e.injected)
    for (const target of targets) {
      if (stopped) continue
      if (!force && runningDirectSignature.get(target.id) === sig) continue
      runningDirectSignature.set(target.id, sig)
      await evaluate(target, `globalThis.__agySupplierHost?.runningDirect?.(${sig}) ?? null`).catch(() => {})
    }
  }

  async function install(entry) {
    await entry.cdp.send('Runtime.enable', {}).catch(() => {})
    await entry.cdp.send('Runtime.addBinding', { name: '__agySupplierBridge' }).catch(() => {})
    const marker = await evaluate(entry, runtimeMarker).catch(() => null)
    if (marker !== VERSION) {
      await evaluate(entry, runtime)
    }
    await pushCatalog(entry, true)
    await pushMixConfig(entry, true)
    await pushUiState(entry)
    await pushWorkerSessions(entry, true)
    await broadcastRunningDirect(true, entry)
    entry.injected = true
    installedPages = [...sockets.values()].filter(x => x.injected).length
  }

  function cleanupEntry(id) {
    const entry = sockets.get(id)
    if (!entry) return
    const hadRequests = Boolean(entry.requestMeta?.size)
    entry.injected = false
    for (const controller of entry.aborts.values()) controller.abort(new Error('页面已关闭'))
    entry.aborts.clear()
    entry.requestMeta?.clear()
    try { entry.cdp.close() } catch {}
    sockets.delete(id)
    catalogSignature.delete(id)
    mixSignature.delete(id)
    workerSessionsSignature.delete(id)
    workerDetailSignature.delete(id)
    runningDirectSignature.delete(id)
    installedPages = [...sockets.values()].filter(x => x.injected).length
    if (hadRequests) void broadcastRunningDirect()
  }

  async function handleRequest(entry, payload) {
    if (!payload) return
    if (payload.type === 'setMixConfig') {
      const saved = saveMixConfig(pickMixConfigPatch(payload), mixStore)
      const rc = currentRemoteContext()
      if (rc.remoteHost) saveHostMixConfig(rc.remoteHost, saved, mixStore)
      for (const targetEntry of sockets.values()) {
        await pushMixConfig(targetEntry, true).catch(() => {})
      }
      return
    }
    if (payload.type === 'setWorkspace') {
      const remoteFromUri = parseSshRemoteUri(payload.workspaceUri || payload.cwd)
      const explicitHost = tryValidateSshHost(payload.remoteHost || remoteFromUri?.host || '')
      if (explicitHost) {
        activeRemoteHost = explicitHost
        activeRemotePath = String(payload.remotePath || remoteFromUri?.remotePath || '').trim()
      } else if (payload.isRemote === false) {
        activeRemoteHost = ''
        activeRemotePath = ''
      }
      const resolved = parseWorkspacePath(payload.cwd)
      const convFromPayload = normalizeConversationId(
        payload.conversationId
        || entry.lastConvId
        || String(entry.url || '').match(/\/c\/([a-zA-Z0-9_-]+)/)?.[1]
        || '',
      )
      if (resolved) {
        entry.lastWorkspace = resolved
        if (convFromPayload) {
          entry.lastConvId = convFromPayload
          recordEntryBinding(entry, convFromPayload, resolved)
        }
        const shouldUpdateGlobal = payload.focused === true
          || (payload.focused !== false && (sockets.size <= 1 || await isEntryFocused(entry)))
        if (shouldUpdateGlobal) {
          activeWorkspace = resolved
          saveActiveWorkspace(activeWorkspace, activeWorkspaceStore)
        }
      } else if (payload.clear === true) {
        entry.lastWorkspace = ''
        const shouldClearGlobal = payload.focused === true
          || (payload.focused !== false && (sockets.size <= 1 || await isEntryFocused(entry)))
        if (shouldClearGlobal) {
          activeWorkspace = ''
          saveActiveWorkspace('', activeWorkspaceStore)
        }
      }
      return
    }
    if (payload.type === 'saveHistory') {
      saveConversationHistory(payload.conversationId, payload.turns, historyDir)
      return
    }
    if (payload.type === 'loadHistory') {
      const cid = String(payload.conversationId || '').slice(0, 120)
      const cleanCid = normalizeConversationId(cid)
      if (cleanCid) {
        entry.lastConvId = cleanCid
        if (entry.lastWorkspace) recordEntryBinding(entry, cleanCid, entry.lastWorkspace)
        const shouldSaveActive = payload.focused === true
          || (payload.focused !== false && (sockets.size <= 1 || await isEntryFocused(entry)))
        if (shouldSaveActive) {
          try { saveActiveConversation(cleanCid, activeConversationStore) } catch {}
        }
      }
      const turns = loadConversationHistory(cid, historyDir)
      const ui = loadUiState(uiStatePath)
      await evaluate(entry, `globalThis.__agySupplierHost?.hydrateHistory?.(${JSON.stringify(cid)}, ${JSON.stringify(turns)}, ${JSON.stringify(ui.selections?.[cid] || '')}) ?? null`).catch(() => {})
      return
    }
    if (payload.type === 'saveUiState') {
      saveUiState(payload, uiStatePath)
      return
    }
    if (payload.type === 'setActiveConversation') {
      const cid = normalizeConversationId(payload.conversationId)
      if (cid) {
        entry.lastConvId = cid
        if (entry.lastWorkspace) recordEntryBinding(entry, cid, entry.lastWorkspace)
        saveActiveConversation(cid, activeConversationStore)
      }
      return
    }
    if (payload.type === 'loadWorkerSessions') {
      await pushWorkerSessions(entry, true)
      return
    }
    if (payload.type === 'subscribeWorkerDetail') {
      entry.subscribedWorkerId = String(payload.sessionId || '').trim().slice(0, 80)
      workerDetailSignature.delete(entry.id)
      if (entry.subscribedWorkerId) {
        await pushWorkerDetail(entry, true)
      }
      return
    }
    if (payload.type === 'cancelWorker') {
      const sid = String(payload.sessionId || '').trim().slice(0, 80)
      if (!sid) return
      try {
        await cancelSupplierAgent(sid, { sessionsDir })
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('已发送中止指令给内部工人')}, false)`).catch(() => {})
      } catch (err) {
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('中止失败：' + (err?.message || err))}, true)`).catch(() => {})
      }
      await pushWorkerSessions(entry, true)
      if (entry.subscribedWorkerId === sid) await pushWorkerDetail(entry, true)
      return
    }
    if (payload.type === 'pauseAndSummarizeWorker') {
      const sid = String(payload.sessionId || '').trim().slice(0, 80)
      if (!sid || pausingWorkers.has(sid)) return
      pausingWorkers.add(sid)
      const prompt = String(payload.prompt || '').trim().slice(0, 4000) || DEFAULT_PAUSE_SUMMARY_PROMPT
      void (async () => {
        try {
          await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('已请求暂停工具循环，正在生成阶段性总结…')}, false)`).catch(() => {})
          const res = await pauseAndSummarizeSupplierAgent(sid, {
            prompt,
            async: false,
            timeoutMs: 180_000,
            providers: getCatalog(),
            sessionsDir,
            healthStore,
            auditLog,
          })
          if (res.status === 'not_found') {
            await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('未找到该内部工人会话')}, true)`).catch(() => {})
            return
          }
          if (res.pending) {
            await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify(res.message || '暂停请求已投递，等待当前步骤确认')}, false)`).catch(() => {})
          } else if (res.ok) {
            await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('阶段性总结已生成，可查看结果或继续追问')}, false)`).catch(() => {})
          } else {
            await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('阶段性总结未完整生成（状态：' + (res.status || 'incomplete') + '），上下文已保留')}, true)`).catch(() => {})
          }
        } catch (err) {
          const msg = redact(err?.message || err)
          await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('暂停并总结失败：' + msg)}, true)`).catch(() => {})
        } finally {
          pausingWorkers.delete(sid)
          for (const targetEntry of sockets.values()) {
            if (!targetEntry.injected) continue
            void pushWorkerSessions(targetEntry, true).catch(() => {})
            if (targetEntry.subscribedWorkerId === sid) void pushWorkerDetail(targetEntry, true).catch(() => {})
          }
        }
      })()
      return
    }
    if (payload.type === 'mergeWorkerWorktree' || payload.type === 'discardWorkerWorktree') {
      const sid = String(payload.sessionId || '').trim().slice(0, 80)
      if (!sid) return
      const isDiscard = payload.type === 'discardWorkerWorktree'
      try {
        const res = await mergeSupplierAgentWorktree(sid, isDiscard
          ? { discard: true, sessionsDir }
          : { dryRun: Boolean(payload.dryRun), cleanup: payload.cleanup !== false, sessionsDir })
        const msg = isDiscard
          ? '已丢弃隔离工作树'
          : (res.ok ? '已合入主工作区并清理工作树' : (res.error || '合入冲突'))
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify(msg)}, ${JSON.stringify(!res.ok)})`).catch(() => {})
      } catch (err) {
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify((isDiscard ? '丢弃失败：' : '合入失败：') + (err?.message || err))}, true)`).catch(() => {})
      }
      await pushWorkerSessions(entry, true)
      if (entry.subscribedWorkerId === sid) await pushWorkerDetail(entry, true)
      return
    }
    if (payload.type === 'previewWorkerWorktree') {
      const sid = String(payload.sessionId || '').trim().slice(0, 80)
      if (!sid) return
      try {
        const res = await mergeSupplierAgentWorktree(sid, { dryRun: true, sessionsDir })
        await evaluate(entry, `globalThis.__agySupplierHost?.workerPatchPreview?.(${JSON.stringify(sid)}, ${JSON.stringify(res)}) ?? null`).catch(() => {})
      } catch (err) {
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('预检失败：' + (err?.message || err))}, true)`).catch(() => {})
      }
      return
    }
    if (payload.type === 'clearFinishedWorkers') {
      const cid = normalizeConversationId(payload.conversationId || '')
      try {
        const res = clearFinishedAgentSessions({ conversationId: cid, sessionsDir })
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('已清理 ' + (res.removed || 0) + ' 条已结束记录')}, false)`).catch(() => {})
      } catch (err) {
        await evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('清理失败：' + (err?.message || err))}, true)`).catch(() => {})
      }
      for (const targetEntry of sockets.values()) {
        if (!targetEntry.injected) continue
        await pushWorkerSessions(targetEntry, true).catch(() => {})
        if (targetEntry.subscribedWorkerId) await pushWorkerDetail(targetEntry, true).catch(() => {})
      }
      return
    }
    if (payload.type === 'continueWorker') {
      const sid = String(payload.sessionId || '').trim().slice(0, 80)
      const prompt = String(payload.prompt || '').trim().slice(0, 20_000)
      if (!sid || !prompt) return
      void continueSupplierAgent({
        sessionId: sid,
        prompt,
        providers: getCatalog(),
        sessionsDir,
        healthStore,
        auditLog,
      }).catch(err => {
        const msg = redact(err?.message || err)
        void evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify('追问执行失败：' + msg)}, true)`).catch(() => {})
      }).finally(() => {
        for (const targetEntry of sockets.values()) {
          if (!targetEntry.injected) continue
          void pushWorkerSessions(targetEntry, true).catch(() => {})
          if (targetEntry.subscribedWorkerId === sid) void pushWorkerDetail(targetEntry, true).catch(() => {})
        }
      })
      return
    }
    if (payload.type === 'createConversation') {
      const reqId = String(payload.requestId || '').slice(0, 80)
      const projectId = String(payload.projectId || '').trim().slice(0, 120)
      const title = String(payload.title || '').trim().slice(0, 80)
      const reply = resObj => evaluate(
        entry,
        `globalThis.__agySupplierHost?.bridgeResult?.(${JSON.stringify(reqId)}, ${JSON.stringify(resObj)}) ? 1 : 0`,
      ).catch(() => {})
      const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim()
      const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim()
      if (!reqId || !lsAddr || !csrf) {
        await reply({ ok: false, reason: !lsAddr || !csrf ? 'no_ls_env' : 'missing_request_id' })
        return
      }
      try {
        const body = {
          ...(projectId ? { projectId } : {}),
          ...(title ? { title } : {}),
        }
        const resp = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        })
        if (!resp.ok) {
          await reply({ ok: false, reason: `http_${resp.status}` })
          return
        }
        const data = await resp.json()
        const createdId = String(data?.conversation?.id || data?.id || '').trim()
        if (!createdId) {
          await reply({ ok: false, reason: 'missing_id' })
          return
        }
        await reply({
          ok: true,
          id: createdId,
          projectId: String(data?.conversation?.metadata?.projectId || projectId),
        })
      } catch (err) {
        await reply({ ok: false, reason: redact(err?.message || err) })
      }
      return
    }
    if (payload.type === 'openLocalLink') {
      const notifyErr = msg => {
        void evaluate(entry, `globalThis.__agySupplierHost?.notify?.(${JSON.stringify(msg || '打开链接失败')}, true)`).catch(() => {})
      }
      const res = openLocalLink(payload.url, {
        log,
        onError: msg => notifyErr(`打开链接失败：${msg}`),
      })
      if (!res.ok) {
        log?.('[agy-supplier] openLocalLink failed:', res.error)
        notifyErr(res.error)
      } else {
        log?.('[agy-supplier] openLocalLink:', res.url || res.path)
      }
      return
    }
    if (payload.type === 'abortConversation') {
      const targetCid = normalizeConversationId(payload.conversationId)
      if (!targetCid) return
      for (const sock of sockets.values()) {
        if (!sock?.requestMeta) continue
        for (const [reqId, meta] of sock.requestMeta.entries()) {
          if (normalizeConversationId(meta?.convId) === targetCid) {
            const ctrl = sock.aborts?.get(reqId)
            if (ctrl) ctrl.abort(new Error('用户停止生成'))
          }
        }
      }
      return
    }
    const id = String(payload.requestId || '').slice(0, 80)
    if (!id) return
    if (payload.type === 'abort') {
      const controller = entry.aborts.get(id)
      if (controller) controller.abort(new Error('用户停止生成'))
      return
    }
    if (payload.type !== 'complete') return
    const convId = String(payload.conversationId || '').slice(0, 120)
    const ref = String(payload.ref || '')
    const rawTopImages = [
      ...(Array.isArray(payload.images) ? payload.images : []),
      ...(Array.isArray(payload.imageUris) ? payload.imageUris.slice(0, 4).map(readLocalImageDataUrl).filter(Boolean) : []),
    ]
    const topImages = cleanImages(rawTopImages)
    const messages = Array.isArray(payload.messages) ? payload.messages.slice(-MAX_MESSAGES).map(m => {
      const imgs = cleanImages(m?.images)
      return {
        role: m?.role === 'assistant' ? 'assistant' : 'user',
        content: String(m?.content || '').slice(0, MAX_PROMPT),
        ...(imgs.length ? { images: imgs } : {}),
      }
    }).filter(m => m.content || m.images?.length) : []
    if (topImages.length) {
      if (messages.length) {
        const last = messages[messages.length - 1]
        if (last.role === 'user' && !last.images?.length) last.images = topImages
      } else {
        messages.push({ role: 'user', content: '', images: topImages })
      }
    }
    const hasImages = messages.some(m => m.images?.length)
    const textOnlyMessages = () => messages
      .map(m => ({ role: m.role, content: m.content || (m.images?.length ? '[Image attached]' : '') }))
      .filter(m => m.content)
    if (!messages.length) {
      await evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, "空消息", ${JSON.stringify(convId)})`).catch(() => {})
      return
    }
    if (entry.aborts.has(id)) return

    const controller = new AbortController()
    let finished = false
    const IDLE_TIMEOUT_MS = Math.max(50, Math.floor(Number(idleTimeoutMs) || 1_200_000)) // 20 min without activity
    const HARD_TIMEOUT_MS = Math.max(IDLE_TIMEOUT_MS, Math.floor(Number(hardTimeoutMs) || 14_400_000)) // 4h absolute ceiling for long multi-turn runs
    let idleTimeout = null
    const touchActivityTimeout = () => {
      if (idleTimeout) clearTimeout(idleTimeout)
      if (finished || controller.signal.aborted) return
      idleTimeout = setTimeout(() => controller.abort(new Error('供应商调用空闲超时（20 分钟无进展）')), IDLE_TIMEOUT_MS)
      idleTimeout.unref?.()
    }
    touchActivityTimeout()
    const hardTimeout = setTimeout(() => controller.abort(new Error('供应商调用达到单轮最长上限（4 小时）')), HARD_TIMEOUT_MS)
    hardTimeout.unref?.()
    const reqLocale = createLocale(payload.locale || preferredLocale)
    const noticeText = msg => reqLocale.diagnostic(msg)
    const fmtElapsed = ms => {
      const sec = Math.max(1, Math.round(Number(ms || 0) / 1000))
      return sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`
    }
    let connected = false
    let keepaliveSeen = false
    let hasToolStream = false
    const sendWaitStatus = () => {
      if (finished || controller.signal.aborted || answer || reasoningFull || hasToolStream) return
      const elapsed = fmtElapsed(Date.now() - reqState.startedAt)
      const raw = keepaliveSeen
        ? `已连接上游，等待首字（中转站保活中 · 已等待 ${elapsed}）`
        : (connected ? `已连接上游，等待模型输出首字… (${elapsed})` : '')
      const statusText = raw ? noticeText(raw) : ''
      void evaluate(entry, `globalThis.__agySupplierHost?.heartbeat?.(${JSON.stringify(id)}, ${JSON.stringify(convId)}, ${JSON.stringify(statusText)}) ? 1 : 0`).catch(() => {})
    }
    const onConnected = () => {
      if (connected) return
      connected = true
      sendWaitStatus()
    }
    const onKeepalive = () => {
      connected = true
      keepaliveSeen = true
      sendWaitStatus()
    }
    const heartbeatTimer = setInterval(() => {
      if (finished || controller.signal.aborted) return
      if (!answer && !reasoningFull && !hasToolStream && (connected || Date.now() - reqState.startedAt >= 12_000)) {
        sendWaitStatus()
      } else {
        void evaluate(entry, `globalThis.__agySupplierHost?.heartbeat?.(${JSON.stringify(id)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
      }
    }, 10_000)
    heartbeatTimer.unref?.()
    const startedAt = Date.now()
    entry.aborts.set(id, controller)
    entry.requestMeta.set(id, { convId, startedAt, label: ref })
    void broadcastRunningDirect()

    const reqState = {
      id,
      ref,
      reasoning: String(payload.reasoning || ''),
      reasoningChars: 0,
      startedAt,
      status: 'running',
    }
    lastRequest = { ...reqState }

    let answer = ''
    let reasoningFull = ''
    let pendingDelta = ''
    let pendingReasoning = ''
    let flushTimer = null
    let flushChain = Promise.resolve()
    let sumInputTokens = 0
    let sumOutputTokens = 0
    let sumCachedTokens = 0
    let sumReasoningTokens = 0
    let lastInputTokens = 0
    let lastOutputTokens = 0
    let lastCachedTokens = 0
    let lastReasoningTokens = 0
    let totalGenMs = 0
    let totalModelMs = 0
    let totalToolMs = 0
    let lastTtftMs = 0
    let modelSteps = 0
    let hasUsage = false
    let knownCacheInputTokens = 0
    let turnCallStartAt = 0
    let turnFirstTokenAt = 0
    let lastModelCallMs = 0
    let resolvedProviderForMetrics = null

    const beginModelCall = () => {
      touchActivityTimeout()
      turnCallStartAt = Date.now()
      turnFirstTokenAt = 0
      modelSteps += 1
    }
    const markFirstToken = () => {
      if (turnCallStartAt && !turnFirstTokenAt) {
        turnFirstTokenAt = Date.now()
        lastTtftMs = Math.max(1, turnFirstTokenAt - turnCallStartAt)
      }
    }
    const endModelCall = () => {
      if (turnCallStartAt) {
        const now = Date.now()
        lastModelCallMs = Math.max(1, now - turnCallStartAt)
        totalModelMs += lastModelCallMs
        const base = turnFirstTokenAt || turnCallStartAt
        totalGenMs += Math.max(1, now - base)
        turnCallStartAt = 0
        turnFirstTokenAt = 0
      }
    }
    const recordUsage = u => {
      if (!u || typeof u !== 'object') return
      touchActivityTimeout()
      hasUsage = true
      const inp = Number(u.inputTokens) || 0
      const out = Number(u.outputTokens) || 0
      const cached = Number(u.cachedTokens) || 0
      const reas = Number(u.reasoningTokens) || 0
      sumInputTokens += inp
      sumOutputTokens += out
      sumCachedTokens += cached
      sumReasoningTokens += reas
      if (!u.cacheUnknown) knownCacheInputTokens += inp
      if (inp > 0) {
        lastInputTokens = inp
        lastCachedTokens = cached
      }
      if (out > 0) {
        lastOutputTokens = out
        lastReasoningTokens = reas
      }
      emitLiveMetrics(true)
    }
    const buildMetrics = () => {
      if (!hasUsage) return null
      const mixForMetrics = loadMixConfig(mixStore)
      const modelName = resolvedProviderForMetrics?.model || effectiveRef.split('::').slice(1).join('::')
      const contextWindow = inferContextWindow(
        resolvedProviderForMetrics,
        modelName,
        mixForMetrics.contextWindows,
      )
      const contextTokens = lastInputTokens + lastOutputTokens
      const contextPct = contextWindow > 0 && contextTokens > 0
        ? Math.round((contextTokens / contextWindow) * 1000) / 10
        : 0
      const cacheHitPct = knownCacheInputTokens > 0
        ? Math.min(100, Math.round((sumCachedTokens / knownCacheInputTokens) * 1000) / 10)
        : null
      const now = Date.now()
      const liveTurnMs = turnCallStartAt ? Math.max(1, now - (turnFirstTokenAt || turnCallStartAt)) : 0
      const liveModelMs = turnCallStartAt ? Math.max(1, now - turnCallStartAt) : 0
      const effectiveGenMs = Math.max(1, totalGenMs + liveTurnMs)
      const effectiveModelMs = Math.max(1, totalModelMs + liveModelMs)
      const elapsedSec = Math.max(0.05, effectiveGenMs / 1000)
      const tokPerSec = sumOutputTokens > 0
        ? Math.round((sumOutputTokens / elapsedSec) * 10) / 10
        : 0
      return {
        model: modelName || '',
        inputTokens: sumInputTokens,
        outputTokens: sumOutputTokens,
        cachedTokens: sumCachedTokens,
        reasoningTokens: sumReasoningTokens,
        lastInputTokens,
        lastOutputTokens,
        lastCachedTokens,
        lastReasoningTokens,
        knownCacheInputTokens,
        contextTokens,
        contextWindow,
        contextPct,
        cacheHitPct,
        tokPerSec,
        genMs: effectiveGenMs,
        modelMs: effectiveModelMs,
        toolMs: Math.max(0, totalToolMs),
        ttftMs: Math.max(0, lastTtftMs),
        steps: Math.max(0, modelSteps),
      }
    }
    let lastMetricsPushAt = 0
    const emitLiveMetrics = (force = false) => {
      if (finished || controller.signal.aborted) return
      const now = Date.now()
      if (!force && now - lastMetricsPushAt < 300) return
      const m = buildMetrics()
      if (!m) return
      lastMetricsPushAt = now
      void evaluate(entry, `globalThis.__agySupplierHost?.metrics?.(${JSON.stringify(id)}, ${JSON.stringify(convId)}, ${JSON.stringify(m)}) ? 1 : 0`).catch(() => {})
    }

    const flushChunks = () => {
      flushTimer = null
      const d = pendingDelta
      const r = pendingReasoning
      pendingDelta = ''
      pendingReasoning = ''
      if (!d && !r) return
      flushChain = flushChain.then(async () => {
        if (finished || controller.signal.aborted) return
        if (r) {
          await evaluate(entry, `globalThis.__agySupplierHost?.reasoning(${JSON.stringify(id)}, ${JSON.stringify(r)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        }
        if (d && !finished && !controller.signal.aborted) {
          await evaluate(entry, `globalThis.__agySupplierHost?.delta(${JSON.stringify(id)}, ${JSON.stringify(d)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        }
      })
    }

    const scheduleFlush = () => {
      if (flushTimer || finished) return
      flushTimer = setTimeout(flushChunks, flushIntervalMs)
    }

    const pushDelta = delta => {
      if (!delta) return
      touchActivityTimeout()
      markFirstToken()
      answer += delta
      pendingDelta += delta
      scheduleFlush()
    }
    const pushReasoning = delta => {
      if (!delta) return
      touchActivityTimeout()
      markFirstToken()
      reasoningFull += delta
      reqState.reasoningChars = reasoningFull.length
      pendingReasoning += delta
      scheduleFlush()
    }

    const emitToolEvent = async ev => {
      touchActivityTimeout()
      flushChunks()
      await flushChain.catch(() => {})
      await evaluate(entry, `globalThis.__agySupplierHost?.toolEvent?.(${JSON.stringify(id)}, ${JSON.stringify(ev)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
    }

    let effectiveRef = ref
    let teamBundle = null
    let prefixNotices = ''
    let trailingNotices = ''
    const progressNotes = []
    let finalTurnText = ''
    try {
      const providers = getCatalog()
      const mixCfg = loadMixConfig(mixStore)
      const healthData = loadHealthStore(healthStore)
      const toolsMode = String(payload.toolsMode || mixCfg.chatToolsMode || 'web_readonly')
      const baseSystem = String(payload.system || '').slice(0, 4000)
      const teamworkCtx = detectTeamworkConversation(messages, providers, healthData)
      if (teamworkCtx.active) {
        if (teamworkCtx.parsed?.leadRef) {
          effectiveRef = teamworkCtx.parsed.leadRef
        } else if (mixCfg.teamworkLead) {
          const resolvedLead = resolveTeamModelRef(mixCfg.teamworkLead, providers, { healthData })
          if (resolvedLead.ok) effectiveRef = resolvedLead.ref
        }
        if (teamworkCtx.isTriggerTurn) {
          const banner = buildTeamworkBanner({
            parsed: teamworkCtx.parsed,
            leadRef: effectiveRef,
            mixCfg,
            toolsMode,
          })
          const bannerMd = `> ${banner}\n\n`
          prefixNotices += bannerMd
          pushDelta(bannerMd)
          if (teamworkCtx.parsed?.warnings?.length) {
            const warnMd = `> ⚠️ ${teamworkCtx.parsed.warnings.join('；')}\n\n`
            prefixNotices += warnMd
            pushDelta(warnMd)
          }
        }
      }

      if (toolsMode === 'off' && !teamworkCtx.active) {
        try {
          resolvedProviderForMetrics = resolveModelRef(effectiveRef, providers)
        } catch {}
        try {
          beginModelCall()
          await streamCompletion({
            ref: effectiveRef,
            messages,
            system: baseSystem,
            reasoning: String(payload.reasoning || '').slice(0, 16),
            signal: controller.signal,
            providers,
            onDelta: pushDelta,
            onReasoning: pushReasoning,
            onUsage: recordUsage,
            onConnected,
            onKeepalive,
          })
          endModelCall()
        } catch (err) {
          endModelCall()
          if (hasImages && !answer && isImagesUnsupportedError(err?.message || err)) {
            pushDelta(`> ${noticeText('当前模型不支持图片输入，已自动回退为纯文本回答。')}\n\n`)
            beginModelCall()
            await streamCompletion({
              ref: effectiveRef,
              messages: textOnlyMessages(),
              system: baseSystem,
              reasoning: String(payload.reasoning || '').slice(0, 16),
              signal: controller.signal,
              providers,
              onDelta: pushDelta,
              onReasoning: pushReasoning,
              onUsage: recordUsage,
              onConnected,
              onKeepalive,
            })
            endModelCall()
          } else {
            throw err
          }
        }
      } else {
        const localDefaultWs = (() => {
          try { return String(JSON.parse(readFileSync(defaultLocalConfigPath(), 'utf8'))?.defaultWorkspace || '') }
          catch { return '' }
        })()
        const fromPayloadCwd = parseWorkspacePath(payload.cwd)
        if (fromPayloadCwd) {
          entry.lastWorkspace = fromPayloadCwd
          recordEntryBinding(entry, convId, fromPayloadCwd)
          if (sockets.size <= 1 || await isEntryFocused(entry)) {
            activeWorkspace = fromPayloadCwd
            saveActiveWorkspace(activeWorkspace, activeWorkspaceStore)
          }
        }
        const boundWs = convId ? parseWorkspacePath(resolveWorkspaceForConversation(convId, activeBindingsStore)) : ''
        const cwd = fromPayloadCwd
          || parseWorkspacePath(entry.lastWorkspace)
          || boundWs
          || parseWorkspacePath(activeWorkspace)
          || parseWorkspacePath(mixCfg.defaultWorkspace)
          || parseWorkspacePath(localDefaultWs)
          || ''
        const perms = resolveEffectivePermissions(mixCfg, { hostConfigPath })
        let executor = null
        try {
          executor = createToolExecutor({
            cwd,
            mode: toolsMode === 'full' ? 'workspace_write' : 'read_only',
            allowCommands: toolsMode === 'full',
            allowWeb: true,
            allowExternalPaths: perms.allowExternalPaths,
            mcpServers: perms.mcpServers,
            redact: redactFull,
            auditLog,
          })
        } catch {
          executor = createToolExecutor({
            cwd: '',
            mode: 'read_only',
            allowCommands: false,
            allowWeb: true,
            allowExternalPaths: false,
            mcpServers: perms.mcpServers,
            redact: redactFull,
            auditLog,
          })
        }

        if (toolsMode === 'full' && !executor.hasWorkspace && !executor.allowExternalPaths) {
          const wsWarn = `> ${noticeText('未检测到已打开的工作目录，本次仅启用联网工具；请先打开项目文件夹或在右侧控制台设置工作目录。')}\n\n`
          prefixNotices += wsWarn
          pushDelta(wsWarn)
        }

        const provider = resolveModelRef(effectiveRef, providers)
        resolvedProviderForMetrics = provider
        teamBundle = teamworkCtx.active
          ? createTeamworkToolBundle({
            cwd: executor.cwd || cwd,
            toolsMode,
            perms,
            providers,
            healthStore,
            sessionsDir,
            auditLog,
            conversationId: convId,
            mixCfg,
            parsed: teamworkCtx.parsed,
            signal: controller.signal,
            onActivity: touchActivityTimeout,
            onWorkerChange: () => { void pushWorkerSessions(entry, true).catch(() => {}) },
          })
          : null
        const activeTools = teamBundle ? [...executor.definitions, ...teamBundle.definitions] : executor.definitions
        let protocolMessages = formatProtocolMessages(messages, provider.protocol)
        let imagesStripped = false
        const baseChatSystem = buildChatSystem(baseSystem, executor, { mnemonDataDir })
        const systemPrompt = teamBundle
          ? `${baseChatSystem}\n\n${buildTeamworkSystemPrompt({
            parsed: teamworkCtx.parsed,
            isTriggerTurn: teamworkCtx.isTriggerTurn,
            leadRef: effectiveRef,
            providers,
            healthData,
            mixCfg,
            toolsMode,
            hasWorkspace: executor.hasWorkspace,
            cwd: executor.cwd || cwd,
            conversationId: convId,
            sessionsDir,
            mcpServers: executor.mcpServers,
          })}`
          : baseChatSystem
        let retryEmpty = false
        let canRetryEmpty = true
        let needsAnswer = false
        let lengthRetries = 0
        let thinkingLengthRetries = 0
        let streamDropRetries = 0
        let continuing = false
        let effectiveReasoning = String(payload.reasoning || '').slice(0, 16)
        let lastToolSig = ''
        let repeatToolCount = 0
        let loopStoppedNotice = ''

        let lastToolProgressAt = 0
        const maxChatToolTurns = resolveMaxChatToolTurns({ payloadMax: payload.maxToolTurns, mixCfg })
        const isUnlimited = maxChatToolTurns === UNLIMITED_CHAT_TOOL_TURNS
        const chatCtxWin = inferContextWindow(provider, provider.model, mixCfg.contextWindows)
        const chatCompactBudget = computeCompactionBudget(chatCtxWin)
        for (let turn = 1; isUnlimited || turn <= maxChatToolTurns; turn++) {
          if (turn > 1) compactProtocolToolOutputs(provider.protocol, protocolMessages, chatCompactBudget)
          let sepAdded = false
          let turnEmitted = false
          let turnText = ''
          const wasContinuing = continuing
          const separateFromPreviousTurn = answer.length > 0 && !continuing
          continuing = false
          const onTurnDelta = d => {
            if (d) {
              turnEmitted = true
              turnText += d
            }
            if (separateFromPreviousTurn && !sepAdded && d) {
              sepAdded = true
              pushDelta('\n\n')
            }
            pushDelta(d)
          }
          const onTurnReasoning = d => {
            if (d) turnEmitted = true
            pushReasoning(d)
          }
          const onToolDelta = info => {
            if (finished || controller.signal.aborted || !info?.name || !(info.argsChars > 0)) return
            turnEmitted = true
            touchActivityTimeout()
            hasToolStream = true
            const now = Date.now()
            if (now - lastToolProgressAt < 700) return
            lastToolProgressAt = now
            const statusText = noticeText(`正在生成参数 (${info.argsChars} 字)`)
            void evaluate(entry, `globalThis.__agySupplierHost?.heartbeat?.(${JSON.stringify(id)}, ${JSON.stringify(convId)}, ${JSON.stringify(`${info.name} · ${statusText}`)}) ? 1 : 0`).catch(() => {})
          }

          let res
          try {
            beginModelCall()
            res = await streamTurnWithTools({
              ref: provider,
              messages: protocolMessages,
              system: retryEmpty
                ? `${systemPrompt}\n\nThe previous stream ended without a response or tool call. Continue from the conversation above.`
                : systemPrompt,
              reasoning: effectiveReasoning,
              tools: activeTools,
              signal: controller.signal,
              providers,
              onDelta: onTurnDelta,
              onReasoning: onTurnReasoning,
              onUsage: recordUsage,
              onToolDelta,
              onConnected,
              onKeepalive,
            })
            endModelCall()
          } catch (err) {
            endModelCall()
            if (turn === 1 && !answer && hasImages && !imagesStripped && isImagesUnsupportedError(err?.message || err)) {
              imagesStripped = true
              protocolMessages = formatProtocolMessages(textOnlyMessages(), provider.protocol)
              const imgNote = `> ${noticeText('当前模型不支持图片输入，已自动回退为纯文本回答。')}\n\n`
              prefixNotices += imgNote
              pushDelta(imgNote)
              turn -= 1
              continue
            }
            if (turn === 1 && !answer && isToolsUnsupportedError(err?.message || err)) {
              const fallbackMsgs = imagesStripped ? textOnlyMessages() : messages
              beginModelCall()
              await streamCompletion({
                ref: effectiveRef,
                messages: fallbackMsgs,
                system: baseSystem,
                reasoning: effectiveReasoning,
                signal: controller.signal,
                providers,
                onDelta: pushDelta,
                onReasoning: pushReasoning,
                onUsage: recordUsage,
              })
              endModelCall()
              break
            }
            if (!turnEmitted && !controller.signal.aborted && streamDropRetries < DIRECT_RETRY_BACKOFFS_MS.length && isRecoverableStreamDrop(err?.message || err)) {
              const delayMs = DIRECT_RETRY_BACKOFFS_MS[streamDropRetries++]
              const retryNote = noticeText(`遇到网络瞬断，${Math.round(delayMs / 1000)}s 后自动重试 (${streamDropRetries}/${DIRECT_RETRY_BACKOFFS_MS.length})…`)
              void evaluate(entry, `globalThis.__agySupplierHost?.heartbeat?.(${JSON.stringify(id)}, ${JSON.stringify(convId)}, ${JSON.stringify(retryNote)}) ? 1 : 0`).catch(() => {})
              await sleepAbortable(delayMs, controller.signal)
              turn -= 1
              continue
            }
            throw err
          }

          controller.signal.throwIfAborted()
          const canContinueTurn = isUnlimited || turn < maxChatToolTurns
          if (['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens'].includes(res.finishReason)) {
            // A truncated call can contain partial arguments; never execute it.
            if (res.text?.trim() && !res.toolCalls?.length && lengthRetries < 4 && canContinueTurn) {
              lengthRetries++
              continuing = true
              retryEmpty = false
              finalTurnText = wasContinuing ? `${finalTurnText}${turnText}` : turnText
              appendContinuation(provider.protocol, protocolMessages, res.text)
              continue
            }
            if (!res.text?.trim() && !res.toolCalls?.length && thinkingLengthRetries < 1 && canContinueTurn) {
              thinkingLengthRetries++
              continuing = !separateFromPreviousTurn && answer.length > 0
              retryEmpty = false
              if (['high', 'xhigh', 'max'].includes(effectiveReasoning)) effectiveReasoning = 'low'
              appendThinkingRecovery(provider.protocol, protocolMessages)
              continue
            }
            if (answer.trim() && !res.toolCalls?.length) {
              if (turnText.trim()) finalTurnText = wasContinuing ? `${finalTurnText}${turnText}` : turnText
              const lenNote = `\n\n> ${noticeText('响应已达到长度限制，可回复「继续」接着输出。')}`
              trailingNotices += lenNote
              pushDelta(lenNote)
              needsAnswer = false
              break
            }
            throw new Error('响应已达到长度限制，请继续提问或缩小请求范围。')
          }
          if (!res.toolCalls?.length) {
            if (res.text?.trim()) {
              finalTurnText = wasContinuing ? `${finalTurnText}${turnText}` : turnText
              needsAnswer = false
              break
            }
            if (canRetryEmpty && canContinueTurn) {
              retryEmpty = true
              continuing = !separateFromPreviousTurn && answer.length > 0
              canRetryEmpty = false
              continue
            }
            if (!answer.trim()) {
              throw new Error('供应商结束了响应流，但未返回回答或工具调用。')
            }
            const emptyNote = `\n\n> ${noticeText('供应商在后续轮次未返回回答，请重试或更换模型。')}`
            trailingNotices += emptyNote
            pushDelta(emptyNote)
            needsAnswer = false
            break
          }
          if (turnText.trim()) {
            progressNotes.push({ turn, text: turnText.trim() })
          }
          finalTurnText = ''
          retryEmpty = false
          needsAnswer = true

          const runOneDirectTool = async tc => {
            controller.signal.throwIfAborted()
            const evId = `${turn}_${tc.id || tc.name}`
            await emitToolEvent({ id: evId, name: tc.name, args: tc.arguments, status: 'running' })
            const isMalformedRaw = tc.arguments && typeof tc.arguments === 'object' && '_raw' in tc.arguments && Object.keys(tc.arguments).length === 1
            if (isMalformedRaw) {
              const output = `Error: invalid or truncated JSON arguments for tool "${tc.name}". Please retry with valid JSON.`
              await emitToolEvent({ id: evId, name: tc.name, args: tc.arguments, status: 'error', summary: '参数JSON无效' })
              return { id: tc.id, name: tc.name, ok: false, output }
            }
            const toolT0 = Date.now()
            const result = teamBundle && String(tc.name || '').startsWith('team_')
              ? await teamBundle.execute(tc.name, tc.arguments)
              : await executor.execute(tc.name, tc.arguments)
            totalToolMs += Math.max(0, Date.now() - toolT0)
            controller.signal.throwIfAborted()
            await emitToolEvent({ id: evId, name: tc.name, args: tc.arguments, status: result.ok ? 'ok' : 'error', summary: result.summary })
            return { id: tc.id, name: tc.name, ok: result.ok, output: result.output }
          }
          const canParallelDirectReadOnly = res.toolCalls.length > 1
            && res.toolCalls.every(tc => DIRECT_READ_ONLY_TOOLS.has(tc.name))
          const toolResults = canParallelDirectReadOnly
            ? await Promise.all(res.toolCalls.map(runOneDirectTool))
            : []
          if (!canParallelDirectReadOnly) {
            for (const tc of res.toolCalls) {
              toolResults.push(await runOneDirectTool(tc))
            }
          }
          const sig = JSON.stringify(toolResults.map((r, i) => [r.name, res.toolCalls[i]?.arguments || {}, r.ok, String(r.output || '').slice(0, 300)]))
          if (sig === lastToolSig) repeatToolCount++
          else { lastToolSig = sig; repeatToolCount = 1 }
          appendToolRoundToProtocol(provider.protocol, protocolMessages, res, toolResults)
          if (repeatToolCount >= 6) {
            loopStoppedNotice = '检测到连续重复工具调用，已停止继续空转。'
            break
          }
        }
        if (needsAnswer) {
          controller.signal.throwIfAborted()
          compactProtocolToolOutputs(provider.protocol, protocolMessages, chatCompactBudget)
          let wrapSepAdded = false
          let wrapText = ''
          const needWrapSep = answer.length > 0
          try {
            beginModelCall()
            await streamTurnWithTools({
              ref: provider,
              messages: protocolMessages,
              system: `${systemPrompt}\n\n[Tool call round limit (${isUnlimited ? 'repeat-guard' : maxChatToolTurns}) reached for this turn. Do NOT call any more tools. Summarize your findings and completed work clearly, and briefly list what remains if the user asks to continue.]`,
              reasoning: effectiveReasoning,
              tools: [],
              signal: controller.signal,
              providers,
              onDelta: d => {
                if (d) wrapText += d
                if (needWrapSep && !wrapSepAdded && d) {
                  wrapSepAdded = true
                  pushDelta('\n\n')
                }
                pushDelta(d)
              },
              onReasoning: pushReasoning,
              onUsage: recordUsage,
              onConnected,
              onKeepalive,
            })
            endModelCall()
          } catch (wrapErr) {
            endModelCall()
            if (controller.signal.aborted) throw wrapErr
          }
          if (wrapText.trim()) finalTurnText = wrapText
          const notice = loopStoppedNotice || `已达到本轮工具调用上限（${maxChatToolTurns} 轮），可回复「继续」接着执行。`
          if (!answer.trim()) throw new Error(notice)
          const limitNote = `\n\n> ${noticeText(notice)}`
          trailingNotices += limitNote
          pushDelta(limitNote)
        }
      }

      controller.signal.throwIfAborted()
      if (teamBundle?.reconcileRunningWorkersOnTurnEnd) {
        const { cancelledWritable = [], keptReadOnly = [] } = await teamBundle.reconcileRunningWorkersOnTurnEnd().catch(() => ({ cancelledWritable: [], keptReadOnly: [] }))
        if (cancelledWritable.length) {
          const orphanNote = `\n\n> ⚠️ ${noticeText(`检测到 ${cancelledWritable.length} 个未收束的写权限后台子代理仍在运行，已自动中止以防后台继续改动工作区。`)}`
          trailingNotices += orphanNote
          pushDelta(orphanNote)
        }
        if (keptReadOnly.length) {
          const labels = keptReadOnly.map(w => (w.role ? `${w.role} (${w.sessionId})` : w.sessionId)).join('、')
          const bgNote = `\n\n> ℹ️ ${noticeText(`后台仍有 ${keptReadOnly.length} 个只读子代理继续运行（${labels}），不会改动工作区；可随时追问进展或在抽屉点「暂停并总结」。`)}`
          trailingNotices += bgNote
          pushDelta(bgNote)
        }
      } else if (teamBundle?.cancelRunningWorkers) {
        const leftover = await teamBundle.cancelRunningWorkers().catch(() => [])
        if (leftover.length) {
          const orphanNote = `\n\n> ⚠️ ${noticeText(`检测到 ${leftover.length} 个未收束的后台子代理仍在运行，已自动中止以防后台继续改动工作区。`)}`
          trailingNotices += orphanNote
          pushDelta(orphanNote)
        }
      }
      if (!answer.trim()) throw new Error('供应商未返回回答。')
      finished = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      pendingDelta = ''
      pendingReasoning = ''
      await flushChain.catch(() => {})
      let finalAnswer = answer
      let finalReasoning = reasoningFull
      if (
        progressNotes.length >= 4
        && finalTurnText.trim().length >= 100
        && progressNotes.every(n => n.text.length <= 800)
      ) {
        const notesBlock = [
          `[执行过程记录（共 ${progressNotes.length} 步中间进度，已自动归档以保持最终回复整洁）]`,
          ...progressNotes.map(n => `· [第 ${n.turn} 轮] ${n.text.replace(/\s+/g, ' ')}`),
        ].join('\n')
        finalReasoning = finalReasoning
          ? `${finalReasoning}\n\n${notesBlock}`
          : notesBlock
        finalAnswer = `${prefixNotices}${finalTurnText.trim()}${trailingNotices}`
      }
      recordSuccess(effectiveRef, lastModelCallMs || Math.min(120_000, Date.now() - reqState.startedAt), healthStore)
      const metrics = buildMetrics()
      await evaluate(entry, `globalThis.__agySupplierHost?.complete(${JSON.stringify(id)}, ${JSON.stringify(finalAnswer)}, ${JSON.stringify(convId)}, ${JSON.stringify(finalReasoning)}, ${JSON.stringify(metrics)}) ? 1 : 0`).catch(() => {})
      lastRequest = { ...reqState, ref: effectiveRef, ms: Date.now() - reqState.startedAt, status: 'ok', chars: finalAnswer.length, ...(metrics ? { metrics } : {}) }
    } catch (error) {
      finished = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      pendingDelta = ''
      pendingReasoning = ''
      await flushChain.catch(() => {})
      let cancelledWorkers = []
      if (teamBundle?.cancelRunningWorkers) {
        cancelledWorkers = await teamBundle.cancelRunningWorkers().catch(() => [])
      }
      const reasonMsg = controller.signal.reason?.message || ''
      const userStopped = controller.signal.aborted && reasonMsg === '用户停止生成'
      if (userStopped) {
        if (cancelledWorkers.length) {
          const stopNote = `\n\n> ⏹ ${noticeText(`已随主对话停止一并中止 ${cancelledWorkers.length} 个运行中的内部工人（${cancelledWorkers.join(', ')}）。`)}`
          answer += stopNote
          await evaluate(entry, `globalThis.__agySupplierHost?.delta(${JSON.stringify(id)}, ${JSON.stringify(stopNote)}, ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
        }
        const metrics = buildMetrics()
        await evaluate(entry, `globalThis.__agySupplierHost?.stopped(${JSON.stringify(id)}, ${JSON.stringify(convId)}, ${JSON.stringify(metrics)}) ? 1 : 0`).catch(() => {})
        lastRequest = { ...reqState, ref: effectiveRef, ms: Date.now() - reqState.startedAt, status: 'stopped', chars: answer.length }
      } else {
        const rawErr = error?.name === 'AbortError' ? (reasonMsg || error.message || '请求已取消或超时') : (error?.message || error)
        const message = redact(rawErr)
        recordFailure(effectiveRef, message, healthStore)
        const errMetrics = buildMetrics()
        await evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, ${JSON.stringify(message)}, ${JSON.stringify(convId)}, ${JSON.stringify(errMetrics)}) ? 1 : 0`).catch(() => {})
        lastRequest = { ...reqState, ref: effectiveRef, ms: Date.now() - reqState.startedAt, status: 'error', error: message, ...(errMetrics ? { metrics: errMetrics } : {}) }
      }
    } finally {
      if (idleTimeout) clearTimeout(idleTimeout)
      clearTimeout(hardTimeout)
      clearInterval(heartbeatTimer)
      entry.aborts.delete(id)
      entry.requestMeta.delete(id)
      void broadcastRunningDirect()
    }
  }

  async function connect(target) {
    const cdp = await connectCdp(target.webSocketDebuggerUrl)
    const entry = {
      id: target.id,
      title: target.title || '',
      url: target.url || '',
      cdp,
      injected: false,
      aborts: new Map(),
      requestMeta: new Map(),
      lastCatalogRevision: -1,
      subscribedWorkerId: '',
      lastConvId: '',
      lastWorkspace: '',
    }
    entry.cdp.onEvent(message => {
      if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== '__agySupplierBridge') return
      let payload
      try { payload = JSON.parse(message.params.payload || '') } catch { return }
      void handleRequest(entry, payload)
    })
    entry.cdp.onClose(() => {
      if (sockets.get(target.id) === entry) cleanupEntry(target.id)
    })
    sockets.set(target.id, entry)
    const urlConvMatch = String(target.url || '').match(/\/c\/([a-zA-Z0-9_-]+)/)
    if (urlConvMatch?.[1]) {
      entry.lastConvId = normalizeConversationId(urlConvMatch[1])
      if (sockets.size <= 1) {
        try { saveActiveConversation(urlConvMatch[1], activeConversationStore) } catch {}
      }
    }
    await install(entry)
    return entry
  }

  async function pages() {
    let port
    try {
      port = readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim()
    } catch {
      cdpState = 'missing'
      note(`DevToolsActivePort 不存在：${portFile}`)
      return []
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const list = await response.json()
      cdpState = 'ok'
      return list.filter(targetPage).filter(t => t.webSocketDebuggerUrl)
    } catch (error) {
      cdpState = 'unreachable'
      note(`CDP 页面列表读取失败：${error?.message || error}`)
      return []
    }
  }

  async function tick() {
    if (stopped || busy) return
    busy = true
    try {
      const list = await pages()
      const ids = new Set(list.map(t => t.id))
      for (const id of [...sockets.keys()]) {
        if (!ids.has(id)) cleanupEntry(id)
      }
      let hadError = false
      for (const target of list) {
        if (stopped) break
        try {
          let entry = sockets.get(target.id)
          if (!entry) {
            entry = await connect(target)
            continue
          }
          entry.title = target.title || entry.title
          entry.url = target.url || entry.url
          const tickConvMatch = String(entry.url || '').match(/\/c\/([a-zA-Z0-9_-]+)/)
          if (tickConvMatch?.[1]) {
            const tickCid = normalizeConversationId(tickConvMatch[1])
            entry.lastConvId = tickCid
            if (tickCid && entry.lastWorkspace) recordEntryBinding(entry, tickCid, entry.lastWorkspace)
            if (tickCid && (list.length <= 1 || await isEntryFocused(entry))) {
              try { saveActiveConversation(tickCid, activeConversationStore) } catch {}
            }
          }
          const marker = await evaluate(entry, runtimeMarker).catch(() => null)
          if (marker !== VERSION) {
            entry.injected = false
            catalogSignature.delete(entry.id)
            mixSignature.delete(entry.id)
            entry.lastCatalogRevision = -1
            await install(entry)
          } else {
            await pushCatalog(entry)
            await pushMixConfig(entry)
          }
        } catch (error) {
          hadError = true
          cleanupEntry(target.id)
          note(redact(error))
        }
      }
      if (!hadError && list.length > 0) lastError = ''
      installedPages = [...sockets.values()].filter(x => x.injected).length
    } finally {
      busy = false
    }
  }

  const timer = setInterval(() => void tick(), pollIntervalMs)
  timer.unref?.()
  const workerPollTimer = setInterval(() => void pollWorkerUpdates(), 450)
  workerPollTimer.unref?.()
  void tick()

  return {
    setCatalog() { catalogPushRevision++; void tick() },
    activeRequests() {
      let count = 0
      for (const entry of sockets.values()) count += entry.aborts.size
      return count
    },
    setWorkspace(dir, remote = null) {
      activeWorkspace = String(dir || '').trim()
      if (!activeWorkspace) {
        for (const entry of sockets.values()) entry.lastWorkspace = ''
      }
      saveActiveWorkspace(activeWorkspace, activeWorkspaceStore)
      if (remote && typeof remote === 'object') {
        const h = tryValidateSshHost(remote.host || '')
        if (h) {
          activeRemoteHost = h
          activeRemotePath = String(remote.remotePath || '').trim()
        } else if (remote.clear === true) {
          activeRemoteHost = ''
          activeRemotePath = ''
        }
      }
      return activeWorkspace
    },
    remoteContext() {
      return currentRemoteContext()
    },
    syncMixConfig() {
      for (const entry of sockets.values()) {
        void pushMixConfig(entry, true).catch(() => {})
      }
    },
    stop() {
      stopped = true
      clearInterval(timer)
      clearInterval(workerPollTimer)
      for (const entry of [...sockets.values()]) {
        for (const [id, controller] of entry.aborts.entries()) {
          const convId = entry.requestMeta.get(id)?.convId || ''
          void evaluate(entry, `globalThis.__agySupplierHost?.error(${JSON.stringify(id)}, "插件服务已重启或停止，请重试", ${JSON.stringify(convId)}) ? 1 : 0`).catch(() => {})
          controller.abort(new Error('插件服务已重启或停止，请重试'))
        }
        entry.aborts.clear()
        entry.requestMeta.clear()
        setTimeout(() => { try { entry.cdp.close() } catch {} }, 40).unref?.()
      }
      sockets.clear()
      catalogSignature.clear()
      mixSignature.clear()
      workerSessionsSignature.clear()
      workerDetailSignature.clear()
      installedPages = 0
      defaultMcpBridge.closeAll()
    },
    status() {
      const pub = publicCatalog(getCatalog())
      const mix = loadMixConfig(mixStore)
      const effectivePermissions = resolveEffectivePermissions(mix, { hostConfigPath })
      const remoteContext = currentRemoteContext()
      return {
        version: VERSION,
        cdpState,
        installedPages,
        activeWorkspace: activeWorkspace || mix.defaultWorkspace || '',
        remoteContext,
        pages: [...sockets.values()].map(entry => ({ id: entry.id, title: entry.title, injected: entry.injected })),
        models: pub.reduce((count, p) => count + p.models.length, 0),
        providers: pub.map(p => ({ id: p.id, name: p.name, protocol: p.protocol, models: p.models.length })),
        mixConfig: mix,
        hostPermissions: effectivePermissions.host,
        effectivePermissions,
        lastRequest,
        lastError,
        portFile,
      }
    },
  }
}

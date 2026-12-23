import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const DEFAULT_PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_INIT_TIMEOUT_MS = 30_000
const DEFAULT_CALL_TIMEOUT_MS = 120_000
const MAX_CALL_TIMEOUT_MS = 900_000
const MIN_CALL_TIMEOUT_MS = 5_000
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
const MAX_MCP_OUTPUT_CHARS = 64 * 1024

// Hard block self and external-agent recursion by default.
const BLOCKED_PLUGINS = new Set(['agy-supplier-models'])
const BLOCKED_SERVER_IDS = new Set([
  'agy-supplier-models_supplier_models',
  'supplier_models',
  'agy-powertools_external',
])

export function defaultAgyConfigDir() {
  return process.env.AGY_CONFIG_DIR || path.join(homedir(), '.gemini', 'config')
}

export function defaultPluginDataRoot() {
  return process.env.AGY_PLUGIN_DATA_ROOT || path.join(homedir(), '.gemini', 'antigravity', 'plugin_data')
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function expandVars(value, vars) {
  return String(value ?? '').replace(/\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g, (_, key) => vars[key] ?? '')
}

function cleanServerEntry({ id, alias, source, pluginName, raw, pluginRoot = '', pluginData = '' }) {
  if (!raw || typeof raw !== 'object') return null
  const vars = { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData }
  const command = expandVars(raw.command || '', vars).trim()
  if (!command) return null
  const args = Array.isArray(raw.args) ? raw.args.map(a => expandVars(a, vars)) : []
  const env = {}
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    for (const [k, v] of Object.entries(raw.env)) {
      if (v !== undefined && v !== null) env[k] = expandVars(v, vars)
    }
  }
  const explicitCwd = raw.cwd ? expandVars(raw.cwd, vars).trim() : ''
  let cwd = explicitCwd
  if (!cwd) {
    if (path.isAbsolute(command) && existsSync(command)) {
      try {
        cwd = statSync(command).isFile() ? path.dirname(command) : pluginRoot
      } catch {
        cwd = pluginRoot
      }
    } else if (pluginRoot && existsSync(pluginRoot)) {
      cwd = pluginRoot
    }
  }
  return {
    id,
    alias,
    source,
    pluginName: pluginName || '',
    command,
    args,
    env,
    cwd: cwd || '',
  }
}

export function discoverMcpServers({
  configDir = defaultAgyConfigDir(),
  pluginDataRoot = defaultPluginDataRoot(),
  includeDisabled = false,
} = {}) {
  const hostCfg = readJsonSafe(path.join(configDir, 'config.json'))
  const pluginsCfg = hostCfg?.plugins && typeof hostCfg.plugins === 'object' ? hostCfg.plugins : {}
  const found = []
  const seenIds = new Set()

  const pushEntry = entry => {
    if (!entry) return
    if (BLOCKED_SERVER_IDS.has(entry.id) || BLOCKED_SERVER_IDS.has(entry.alias)) return
    if (seenIds.has(entry.id)) return
    seenIds.add(entry.id)
    found.push(entry)
  }

  // 1. Scan installed plugins/*/mcp_config.json
  const pluginsDir = path.join(configDir, 'plugins')
  if (existsSync(pluginsDir)) {
    let dirs = []
    try {
      dirs = readdirSync(pluginsDir, { withFileTypes: true }).filter(d => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
    } catch {}
    for (const dir of dirs) {
      const pluginName = dir.name
      if (BLOCKED_PLUGINS.has(pluginName)) continue
      const pluginState = pluginsCfg[pluginName]
      const enabled = pluginState?.enabled !== false
      if (!includeDisabled && !enabled) continue
      const pluginRoot = path.join(pluginsDir, pluginName)
      const mcpFile = path.join(pluginRoot, 'mcp_config.json')
      if (!existsSync(mcpFile)) continue
      const parsed = readJsonSafe(mcpFile)
      const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}
      const pluginData = path.join(pluginDataRoot, pluginName)
      for (const [serverKey, raw] of Object.entries(servers)) {
        const id = `${pluginName}_${serverKey}`
        pushEntry(cleanServerEntry({
          id,
          alias: serverKey,
          source: 'plugin',
          pluginName,
          raw,
          pluginRoot,
          pluginData,
        }))
      }
    }
  }

  // 2. Scan global ~/.gemini/config/mcp_config.json
  const globalMcpFile = path.join(configDir, 'mcp_config.json')
  if (existsSync(globalMcpFile)) {
    const parsed = readJsonSafe(globalMcpFile)
    const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}
    for (const [serverKey, raw] of Object.entries(servers)) {
      pushEntry(cleanServerEntry({
        id: serverKey,
        alias: serverKey,
        source: 'global',
        pluginName: '',
        raw,
      }))
    }
  }

  // Disambiguate aliases if duplicates exist.
  const aliasCounts = new Map()
  for (const s of found) {
    aliasCounts.set(s.alias, (aliasCounts.get(s.alias) || 0) + 1)
  }
  for (const s of found) {
    if ((aliasCounts.get(s.alias) || 0) > 1) {
      s.alias = s.id
    }
  }
  return found
}

export function publicMcpCatalog(servers = discoverMcpServers()) {
  return servers.map(s => ({
    id: s.id,
    alias: s.alias,
    source: s.source,
    pluginName: s.pluginName,
  }))
}

export function resolveMcpServerList(requested, available = discoverMcpServers()) {
  if (!Array.isArray(requested) || !requested.length) return []
  const cleaned = requested.map(s => String(s || '').trim()).filter(Boolean)
  if (!cleaned.length) return []
  if (cleaned.includes('*') || cleaned.includes('all')) {
    return [...available]
  }
  const byKey = new Map()
  for (const s of available) {
    byKey.set(s.id.toLowerCase(), s)
    if (s.alias) byKey.set(s.alias.toLowerCase(), s)
    if (s.pluginName && !byKey.has(s.pluginName.toLowerCase())) {
      byKey.set(s.pluginName.toLowerCase(), s)
    }
  }
  const out = []
  const seen = new Set()
  for (const raw of cleaned) {
    const hit = byKey.get(raw.toLowerCase())
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id)
      out.push(hit)
    }
  }
  return out
}

function clampMs(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function buildChildEnv(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function formatMcpContent(result) {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const parts = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      } else if (block.type === 'resource' && block.resource) {
        const txt = block.resource.text || block.resource.uri || ''
        if (txt) parts.push(txt)
      } else if (block.type === 'image') {
        parts.push(`[image: ${block.mimeType || 'unknown'}, ${String(block.data || '').length} base64 chars]`)
      } else {
        parts.push(JSON.stringify(block))
      }
    }
  }
  if (!parts.length && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  }
  if (!parts.length) {
    parts.push(JSON.stringify(result, null, 2))
  }
  let text = parts.join('\n\n')
  if (text.length > MAX_MCP_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_MCP_OUTPUT_CHARS)}\n... [truncated MCP output; original length: ${text.length} chars]`
  }
  return text
}

function quoteWinCmdArg(arg) {
  const s = String(arg ?? '')
  if (!s) return '""'
  if (!/[\s"&|<>^()!%]/.test(s)) return s
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}

export function buildSpawnSpec(command, args = [], { platform = process.platform, comspec = process.env.COMSPEC || 'cmd.exe' } = {}) {
  const safeArgs = Array.isArray(args) ? args.map(a => String(a ?? '')) : []
  const needsWinCmd = platform === 'win32' && (
    /\.(?:cmd|bat)$/i.test(command)
    || (!path.isAbsolute(command) && /^(?:npx|npm|pnpm|yarn|uvx)$/i.test(command))
  )
  if (!needsWinCmd) {
    return { command, args: safeArgs, extraOpts: { shell: false } }
  }
  const cmdLine = [quoteWinCmdArg(command), ...safeArgs.map(quoteWinCmdArg)].join(' ')
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    extraOpts: { shell: false, windowsVerbatimArguments: true },
  }
}

class StdioMcpConnection {
  constructor(server, { idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS } = {}) {
    this.server = server
    this.idleTimeoutMs = idleTimeoutMs
    this.proc = null
    this.nextId = 1
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.stderrTail = ''
    this.readyPromise = null
    this.toolsCache = null
    this.serverInfo = null
    this.idleTimer = null
    this.closed = false
  }

  touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setTimeout(() => {
        if (this.pending.size === 0) this.close()
        else this.touch()
      }, this.idleTimeoutMs)
      this.idleTimer.unref?.()
    }
  }

  isAlive() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && !this.closed)
  }

  async ensureConnected() {
    if (this.readyPromise && this.isAlive()) {
      await this.readyPromise
      this.touch()
      return
    }
    this.close()
    this.closed = false
    this.readyPromise = this._connect()
    try {
      await this.readyPromise
      this.touch()
    } catch (err) {
      this.close()
      throw err
    }
  }

  async _connect() {
    const s = this.server
    const spawnOpts = {
      cwd: (s.cwd && existsSync(s.cwd)) ? s.cwd : undefined,
      env: buildChildEnv(s.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }
    const spec = buildSpawnSpec(s.command, s.args)
    const proc = spawn(spec.command, spec.args, { ...spawnOpts, ...spec.extraOpts })
    this.proc = proc
    this.buffer = Buffer.alloc(0)
    this.stderrTail = ''
    this.toolsCache = null

    proc.stderr.on('data', chunk => {
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-2500)
    })

    proc.stdout.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      this._drain()
    })

    const onExit = errMsg => {
      if (this.proc !== proc) return
      const tail = this.stderrTail.trim()
      const fullErr = new Error(tail ? `${errMsg}\nstderr: ${tail}` : errMsg)
      for (const item of this.pending.values()) {
        clearTimeout(item.timer)
        item.reject(fullErr)
      }
      this.pending.clear()
      this.proc = null
      this.readyPromise = null
      this.toolsCache = null
    }

    proc.on('error', err => onExit(`MCP server "${s.id}" failed to start: ${err?.message || err}`))
    proc.on('close', (code, signal) => onExit(`MCP server "${s.id}" exited (code=${code}, signal=${signal || 'none'})`))

    const initResult = await this._request('initialize', {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'agy-supplier-models-bridge', version: '1.0.0' },
    }, DEFAULT_INIT_TIMEOUT_MS)
    this.serverInfo = initResult?.serverInfo || null
    this._notify('notifications/initialized', {})
  }

  _drain() {
    while (this.buffer.length > 0) {
      let start = 0
      while (start < this.buffer.length && (this.buffer[start] === 0x0d || this.buffer[start] === 0x0a)) start++
      if (start > 0) this.buffer = this.buffer.subarray(start)
      if (!this.buffer.length) break

      // Content-Length framing support
      if (this.buffer.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sepIdx = this.buffer.indexOf('\r\n\r\n')
        const lfSepIdx = sepIdx === -1 ? this.buffer.indexOf('\n\n') : -1
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx
        const sepLen = sepIdx !== -1 ? 4 : 2
        if (headerEnd === -1) return
        const header = this.buffer.subarray(0, headerEnd).toString('ascii')
        const m = header.match(/content-length:\s*(\d+)/i)
        if (!m) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen)
          continue
        }
        const len = Number(m[1])
        const total = headerEnd + sepLen + len
        if (this.buffer.length < total) return
        const body = this.buffer.subarray(headerEnd + sepLen, total).toString('utf8')
        this.buffer = this.buffer.subarray(total)
        this._handleMessageText(body)
        continue
      }

      // Newline-delimited JSON-RPC (standard MCP stdio)
      const nlIdx = this.buffer.indexOf(0x0a)
      if (nlIdx === -1) return
      const line = this.buffer.subarray(0, nlIdx).toString('utf8').trim()
      this.buffer = this.buffer.subarray(nlIdx + 1)
      if (!line) continue
      this._handleMessageText(line)
    }
  }

  _handleMessageText(text) {
    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.id === undefined || msg.id === null) return
    const item = this.pending.get(msg.id)
    if (!item) return
    clearTimeout(item.timer)
    this.pending.delete(msg.id)
    if (msg.error) {
      const code = msg.error.code !== undefined ? ` (${msg.error.code})` : ''
      item.reject(new Error(`MCP JSON-RPC error${code}: ${msg.error.message || JSON.stringify(msg.error)}`))
    } else {
      item.resolve(msg.result)
    }
  }

  _send(payload) {
    if (!this.proc?.stdin?.writable) {
      throw new Error(`MCP server "${this.server.id}" stdin is not writable`)
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
  }

  _notify(method, params) {
    const payload = { jsonrpc: '2.0', method }
    if (params !== undefined) payload.params = params
    this._send(payload)
  }

  _request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request "${method}" on "${this.server.id}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        const payload = { jsonrpc: '2.0', id, method }
        if (params !== undefined) payload.params = params
        this._send(payload)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async listTools({ forceRefresh = false } = {}) {
    await this.ensureConnected()
    if (!forceRefresh && Array.isArray(this.toolsCache)) {
      return this.toolsCache
    }
    const all = []
    let cursor = undefined
    for (let page = 0; page < 20; page++) {
      const res = await this._request('tools/list', cursor ? { cursor } : {}, DEFAULT_INIT_TIMEOUT_MS)
      if (Array.isArray(res?.tools)) all.push(...res.tools)
      if (!res?.nextCursor) break
      cursor = res.nextCursor
    }
    this.toolsCache = all
    this.touch()
    return all
  }

  async callTool(name, args = {}, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    await this.ensureConnected()
    const ms = clampMs(timeoutMs, MIN_CALL_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, DEFAULT_CALL_TIMEOUT_MS)
    const res = await this._request('tools/call', { name, arguments: args && typeof args === 'object' ? args : {} }, ms)
    this.touch()
    return res
  }

  close() {
    this.closed = true
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(new Error(`MCP server "${this.server.id}" connection closed`))
    }
    this.pending.clear()
    const proc = this.proc
    this.proc = null
    this.readyPromise = null
    this.toolsCache = null
    if (proc) {
      try { proc.stdin?.end?.() } catch {}
      try { proc.kill() } catch {}
    }
  }
}

export function createMcpBridge({
  discover = () => discoverMcpServers(),
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
} = {}) {
  const pool = new Map()

  function resolveServer(serverRef, allowedServers) {
    const list = Array.isArray(allowedServers) ? allowedServers : discover()
    const q = String(serverRef || '').trim().toLowerCase()
    if (!q) {
      if (list.length === 1) return list[0]
      throw new Error(`请指定 server 名称，当前可用：${list.map(s => `${s.alias} (${s.id})`).join(', ') || '无'}`)
    }
    const hit = list.find(s =>
      s.id.toLowerCase() === q
      || (s.alias && s.alias.toLowerCase() === q)
      || (s.pluginName && s.pluginName.toLowerCase() === q),
    )
    if (!hit) {
      throw new Error(`MCP 服务 "${serverRef}" 未授权或不存在。当前允许的服务：${list.map(s => `${s.alias} (${s.id})`).join(', ') || '无'}`)
    }
    return hit
  }

  function getConnection(server) {
    const existing = pool.get(server.id)
    if (existing && existing.server.command === server.command && JSON.stringify(existing.server.args) === JSON.stringify(server.args)) {
      return existing
    }
    if (existing) existing.close()
    const conn = new StdioMcpConnection(server, { idleTimeoutMs })
    pool.set(server.id, conn)
    return conn
  }

  async function listServers(allowedServers) {
    const list = Array.isArray(allowedServers) ? allowedServers : discover()
    return list.map(s => {
      const conn = pool.get(s.id)
      return {
        id: s.id,
        alias: s.alias,
        source: s.source,
        connected: Boolean(conn?.isAlive()),
        cachedToolCount: Array.isArray(conn?.toolsCache) ? conn.toolsCache.length : null,
        serverInfo: conn?.serverInfo || null,
      }
    })
  }

  async function listTools({ server, query = '', limit = 50, allowedServers }) {
    const target = resolveServer(server, allowedServers)
    const conn = getConnection(target)
    const tools = await conn.listTools()
    const keywords = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    const filtered = keywords.length
      ? tools.filter(t => {
        const hay = `${t.name || ''} ${t.description || ''}`.toLowerCase()
        return keywords.every(k => hay.includes(k))
      })
      : tools
    const maxItems = clampMs(limit, 1, 200, 50)
    const items = filtered.slice(0, maxItems).map(t => ({
      name: t.name,
      description: String(t.description || '').split(/\r?\n/)[0].slice(0, 180),
    }))
    return {
      server: target.id,
      alias: target.alias,
      totalTools: tools.length,
      matchedTools: filtered.length,
      tools: items,
    }
  }

  async function getToolSchemas({ server, tool = '', tools = [], allowedServers }) {
    const target = resolveServer(server, allowedServers)
    const conn = getConnection(target)
    const allTools = await conn.listTools()
    const wanted = [
      ...(tool ? [String(tool).trim()] : []),
      ...(Array.isArray(tools) ? tools.map(x => String(x || '').trim()) : []),
    ].filter(Boolean).slice(0, 10)
    if (!wanted.length) {
      throw new Error('请至少指定一个工具名（tool 或 tools）')
    }
    const byName = new Map(allTools.map(t => [String(t.name || '').toLowerCase(), t]))
    const schemas = []
    const missing = []
    for (const name of wanted) {
      const hit = byName.get(name.toLowerCase())
      if (hit) {
        schemas.push({
          name: hit.name,
          description: hit.description || '',
          inputSchema: hit.inputSchema || { type: 'object', properties: {} },
        })
      } else {
        missing.push(name)
      }
    }
    return { server: target.id, alias: target.alias, schemas, missing }
  }

  async function callTool({ server, tool, arguments: toolArgs = {}, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, allowedServers }) {
    const target = resolveServer(server, allowedServers)
    const toolName = String(tool || '').trim()
    if (!toolName) throw new Error('tool 名称不能为空')
    const conn = getConnection(target)
    const res = await conn.callTool(toolName, toolArgs, { timeoutMs })
    const text = formatMcpContent(res)
    const isError = Boolean(res?.isError)
    return {
      server: target.id,
      alias: target.alias,
      tool: toolName,
      ok: !isError,
      text,
    }
  }

  function closeAll() {
    for (const conn of pool.values()) {
      try { conn.close() } catch {}
    }
    pool.clear()
  }

  return {
    discover,
    resolveServer,
    listServers,
    listTools,
    getToolSchemas,
    callTool,
    closeAll,
  }
}

export const defaultMcpBridge = createMcpBridge()

function cleanupOnExit() {
  defaultMcpBridge.closeAll()
}
process.once('exit', cleanupOnExit)
process.once('beforeExit', cleanupOnExit)

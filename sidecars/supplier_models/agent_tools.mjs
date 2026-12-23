import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { defaultMcpBridge, discoverMcpServers, resolveMcpServerList } from './mcp_bridge.mjs'
import { webFetch, webSearch } from './web_tools.mjs'

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.agy-supplier-worktrees',
])
const MAX_READ_BYTES = 48 * 1024
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_WALK_ENTRIES = 10_000
const MAX_CMD_BYTES = 48 * 1024
const MAX_DIFF_PREVIEW_CHARS = 1200
const ALWAYS_SENSITIVE_PATH_RE = /(?:^|[\\/])(?:\.ssh[\\/]id_[^\\/]*|\.aws[\\/]credentials|ai-providers\.json|\.gemini[\\/]antigravity[\\/](?:sidecar_data|lib|browser_sandbox)(?:[\\/]|$)|\.gemini[\\/]antigravity[\\/]plugin_data[\\/](?:agy-powertools|agy-supplier-models)(?:[\\/]|$))/i
const SENSITIVE_WRITE_PATH_RE = /(?:^|[\\/])\.gemini[\\/](?:antigravity[\\/]plugin_data|config)(?:[\\/]|$)/i
const READABLE_CONFIG_DOC_RE = /(?:^|[\\/])\.gemini[\\/]config[\\/](?:skills[\\/]|plugins[\\/][^\\/]+[\\/](?:skills|rules)[\\/])/i
const CREDENTIAL_SEGMENT_RE = /(?:^|[\\/._-])(?:secrets?|tokens?|credentials?|oauth|cookies?|keychain|passwords?|api[-_]?keys?|auth\.json|ai-providers\.json)(?:$|[\\/._-])/i

export function isSensitivePath(canonicalPath, { access = 'write' } = {}) {
  const p = String(canonicalPath || '')
  if (!p) return false
  if (ALWAYS_SENSITIVE_PATH_RE.test(p)) return true
  if (!SENSITIVE_WRITE_PATH_RE.test(p)) return false
  if (access !== 'read') return true
  if (READABLE_CONFIG_DOC_RE.test(p)) return false
  if (CREDENTIAL_SEGMENT_RE.test(p)) return true
  if (/(?:^|[\\/])\.gemini[\\/]antigravity[\\/]plugin_data[\\/][^\\/]+(?:[\\/]|$)/i.test(p)) {
    return false
  }
  return true
}

const DANGEROUS_COMMAND_PATTERNS = [
  { re: /\brm\s+-[a-z]*r[a-z]*f\s+(?:\/|~|\.\.|[a-z]:\\)/i, reason: '禁止递归强制删除根目录、上级目录或盘符路径' },
  { re: /\bRemove-Item\b[^\n]*-Recurse[^\n]*(?:\.\.|[a-z]:\\)/i, reason: '禁止递归删除工作区外路径' },
  { re: /\b(?:del|erase)\b[^\n&|;]*\/s\b/i, reason: '禁止递归批量删除命令 (del /s)' },
  { re: /\b(?:del|erase)\b[^\n&|;]*(?:\.\.(?:[\\/]|$)|(?:^|[\s"'=])[a-z]:\\(?:\*\.\*|\*|\s|"|$)|(?:^|[\s"'=])\\(?:\*\.\*|\*(?:\s|"|$)))/i, reason: '禁止使用 del/erase 删除盘符根目录或上级目录' },
  { re: /\b(?:rd|rmdir)\s+\/s/i, reason: '禁止递归目录删除命令' },
  { re: /\b(?:format\s+[a-z]:|mkfs\.)/i, reason: '禁止磁盘格式化命令' },
  { re: /\bgit\s+push\s+(?:--force|-f)\b/i, reason: '禁止 git 强推 (push --force)' },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: '禁止 git reset --hard 破坏工作区' },
  { re: /\bgit\s+clean\s+-[a-z]*f[a-z]*d/i, reason: '禁止 git clean 强制清扫未跟踪文件' },
  { re: /\s-(?:e|ec|en|enc|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i, reason: '禁止执行 Base64 编码的 PowerShell 命令' },
  { re: /ai-providers\.json|\.gemini[\\/](?:antigravity[\\/](?:plugin_data[\\/](?:agy-powertools|agy-supplier-models)|sidecar_data|lib|browser_sandbox)|config[\\/])|\.ssh[\\/]id_|\.aws[\\/]credentials|ANTIGRAVITY_CSRF_TOKEN/i, reason: '禁止访问敏感凭据或 Antigravity 内部配置路径（硬性安全边界，请勿尝试绕过，直接告知用户即可）' },
]

export function normalizeToolArgs(rawArgs) {
  let cur = rawArgs
  for (let depth = 0; depth < 2; depth++) {
    if (typeof cur === 'string') {
      const trimmed = cur.trim()
      if (!trimmed.startsWith('{')) break
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cur = parsed
          continue
        }
      } catch {
        break
      }
      break
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) break
    const keys = Object.keys(cur)
    if (keys.length === 1 && (keys[0] === 'input' || keys[0] === 'arguments' || keys[0] === 'args' || keys[0] === 'parameters')) {
      const inner = cur[keys[0]]
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        cur = inner
        continue
      }
      if (typeof inner === 'string') {
        const trimmed = inner.trim()
        if (trimmed.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmed)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              cur = parsed
              continue
            }
          } catch {
            break
          }
        }
      }
    }
    break
  }
  return cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {}
}

export function checkCommandPolicy(command) {
  const cmd = String(command || '').trim()
  if (!cmd) return { allowed: false, reason: '空命令' }
  for (const rule of DANGEROUS_COMMAND_PATTERNS) {
    if (rule.re.test(cmd)) return { allowed: false, reason: rule.reason }
  }
  return { allowed: true }
}

export function buildSafeEnv(baseEnv = process.env) {
  const clean = {}
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (/(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE_KEY|COOKIE|BEARER)/i.test(k)) continue
    if (v !== undefined) clean[k] = v
  }
  return clean
}

export function defaultAuditLog() {
  return process.env.AGY_SUPPLIER_AUDIT_LOG
    || path.join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'command-audit.jsonl')
}

const MAX_AUDIT_LOG_BYTES = 2 * 1024 * 1024
const KEEP_AUDIT_LOG_LINES = 1000
let auditWriteCount = 0

export function rotateAuditLogIfNeeded(auditLog = defaultAuditLog(), {
  maxBytes = MAX_AUDIT_LOG_BYTES,
  keepLines = KEEP_AUDIT_LOG_LINES,
} = {}) {
  try {
    if (!existsSync(auditLog)) return false
    const st = statSync(auditLog)
    if (st.size <= maxBytes) return false
    const lines = readFileSync(auditLog, 'utf8').split(/\r?\n/).filter(Boolean)
    const trimmed = `${lines.slice(-keepLines).join('\n')}\n`
    const tmp = `${auditLog}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(tmp, trimmed, 'utf8')
      renameSync(tmp, auditLog)
    } catch {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(auditLog, trimmed, 'utf8')
    }
    return true
  } catch {
    return false
  }
}

function appendCommandAudit(entry, auditLog = defaultAuditLog()) {
  try {
    mkdirSync(path.dirname(auditLog), { recursive: true })
    appendFileSync(auditLog, `${JSON.stringify(entry)}\n`, 'utf8')
    auditWriteCount++
    if (auditWriteCount % 50 === 0) {
      rotateAuditLogIfNeeded(auditLog)
    }
  } catch {}
}

export function resolveSafePath(rootDir, targetPath = '.', { allowExternalPaths = false, access = 'write' } = {}) {
  const raw = String(targetPath || '.').trim() || '.'
  if (!allowExternalPaths) {
    if (!rootDir) throw new Error('cwd 不能为空')
    const rootReal = realpathSync(String(rootDir))
    if (!statSync(rootReal).isDirectory()) throw new Error(`cwd 不是目录：${rootDir}`)

    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw)

    const tail = []
    let cur = resolved
    while (!existsSync(cur)) {
      const parent = path.dirname(cur)
      if (parent === cur) break
      tail.unshift(path.basename(cur))
      cur = parent
    }
    const baseReal = existsSync(cur) ? realpathSync(cur) : cur
    const canonical = tail.length ? path.join(baseReal, ...tail) : baseReal

    const rel = path.relative(rootReal, canonical)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`路径越界：禁止访问工作区之外的路径 (${raw})`)
    }
    return {
      absPath: canonical,
      relPath: rel ? rel.replace(/\\/g, '/') : '.',
    }
  }

  let rootReal = ''
  if (rootDir && existsSync(String(rootDir)) && statSync(String(rootDir)).isDirectory()) {
    rootReal = realpathSync(String(rootDir))
  }
  const baseDir = rootReal || homedir()
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw)

  const tail = []
  let cur = resolved
  while (!existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    tail.unshift(path.basename(cur))
    cur = parent
  }
  const baseReal = existsSync(cur) ? realpathSync(cur) : cur
  const canonical = tail.length ? path.join(baseReal, ...tail) : baseReal

  if (isSensitivePath(canonical, { access })) {
    throw new Error('安全策略拦截：禁止读写敏感凭据或 Antigravity 内部配置路径（硬性安全边界，请勿通过其他工具或命令绕过，直接告知用户无法访问该内部路径即可）')
  }

  const rel = rootReal ? path.relative(rootReal, canonical) : ''
  const insideWorkspace = Boolean(rootReal) && !rel.startsWith('..') && !path.isAbsolute(rel)
  return {
    absPath: canonical,
    relPath: insideWorkspace ? (rel ? rel.replace(/\\/g, '/') : '.') : canonical.replace(/\\/g, '/'),
  }
}

export function getToolDefinitions({ mode = 'read_only', allowCommands = false, allowWeb = true, hasWorkspace = true, allowExternalPaths = false, mcpServers = [] } = {}) {
  const defs = []
  const hasLocalTools = hasWorkspace || allowExternalPaths
  const scopeNote = allowExternalPaths ? ' (workspace-relative or any absolute path on host)' : ' inside the workspace'
  const attachedMcp = Array.isArray(mcpServers) ? mcpServers : []

  if (allowWeb) {
    defs.push(
      {
        name: 'web_search',
        description: 'Search the public internet for current documentation, news, errors, or references.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query keywords.' },
            maxResults: { type: 'integer', description: 'Number of results (1-10, default 6).' },
          },
          required: ['query'],
        },
      },
      {
        name: 'web_fetch',
        description: 'Fetch and extract readable text from a public http/https webpage or JSON endpoint.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public http:// or https:// URL to fetch.' },
            maxChars: { type: 'integer', description: 'Max characters to return (500-40000, default 16000).' },
          },
          required: ['url'],
        },
      },
    )
  }

  if (hasLocalTools) {
    defs.push(
      {
        name: 'list_dir',
        description: `List files and subdirectories${scopeNote}.`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `Directory path${scopeNote} (default ".").` },
            maxDepth: { type: 'integer', description: 'Max recursion depth (1-5, default 2).' },
            maxEntries: { type: 'integer', description: 'Max entries to return (1-500, default 200).' },
          },
        },
      },
      {
        name: 'find_files',
        description: `Find files${scopeNote} by filename substring or glob pattern (e.g. "*.mjs", "config").`,
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Filename glob (with * / ?) or case-insensitive substring.' },
            path: { type: 'string', description: `Directory path${scopeNote} (default ".").` },
            maxResults: { type: 'integer', description: 'Max paths to return (1-200, default 60).' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'search_files',
        description: `Search text or regex matches across files${scopeNote}.`,
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search string or regex pattern.' },
            path: { type: 'string', description: `Directory or file path${scopeNote} (default ".").` },
            isRegex: { type: 'boolean', description: 'Interpret query as RegExp (default false).' },
            maxResults: { type: 'integer', description: 'Max matched lines (1-200, default 50).' },
          },
          required: ['query'],
        },
      },
      {
        name: 'read_file',
        description: `Read line-numbered UTF-8 file contents${scopeNote}.`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: `File path${scopeNote}.` },
            startLine: { type: 'integer', description: '1-based start line (default 1).' },
            endLine: { type: 'integer', description: '1-based inclusive end line (default startLine + 399).' },
          },
          required: ['path'],
        },
      },
    )

    if (mode === 'workspace_write') {
      defs.push(
        {
          name: 'write_file',
          description: `Create or overwrite a UTF-8 file${scopeNote}.`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: `File path${scopeNote}.` },
              content: { type: 'string', description: 'Full file content to write.' },
            },
            required: ['path', 'content'],
          },
        },
        {
          name: 'edit_file',
          description: `Replace an exact target string in an existing file${scopeNote}.`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: `File path${scopeNote}.` },
              target: { type: 'string', description: 'Exact existing text to replace.' },
              replacement: { type: 'string', description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace all occurrences (default false).' },
            },
            required: ['path', 'target', 'replacement'],
          },
        },
        {
          name: 'delete_file',
          description: `Delete an existing file${scopeNote}.`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: `File path${scopeNote}.` },
            },
            required: ['path'],
          },
        },
      )
      if (allowCommands) {
        defs.push({
          name: 'run_command',
          description: process.platform === 'win32'
            ? 'Run a Windows command in the workspace root. Use cmd.exe syntax or PowerShell cmdlets.'
            : 'Run a POSIX /bin/sh command in the workspace root.',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'Shell command to execute.' },
              timeoutMs: { type: 'integer', description: 'Timeout in ms (5000-120000, default 30000).' },
            },
            required: ['command'],
          },
        })
      }
    }
  }

  if (attachedMcp.length > 0) {
    const serverHint = attachedMcp.map(s => (typeof s === 'string' ? s : `${s.alias} (${s.id})`)).join(', ')
    defs.push(
      {
        name: 'mcp_list_servers',
        description: `List attached external MCP servers and connection status. Currently attached: ${serverHint}.`,
        parameters: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'mcp_list_tools',
        description: `Discover tools on an attached MCP server (${serverHint}). Filter by space-separated keywords before calling mcp_tool_schema.`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: `MCP server name or alias (e.g. "${attachedMcp[0]?.alias || attachedMcp[0]}").` },
            query: { type: 'string', description: 'Optional space-separated keywords to filter tool names/descriptions.' },
            limit: { type: 'integer', description: 'Max tools to return (1-200, default 50).' },
          },
          required: ['server'],
        },
      },
      {
        name: 'mcp_tool_schema',
        description: 'Inspect the exact JSON inputSchema for 1-10 MCP tools on an attached server before invoking mcp_call_tool.',
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'MCP server name or alias.' },
            tool: { type: 'string', description: 'Single tool name to inspect.' },
            tools: { type: 'array', items: { type: 'string' }, description: 'Optional list of up to 10 tool names to inspect at once.' },
          },
          required: ['server'],
        },
      },
      {
        name: 'mcp_call_tool',
        description: `Invoke a tool on an attached MCP server (${serverHint}). Supports long-running operations like LabVIEW VI generation/testing.`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'MCP server name or alias.' },
            tool: { type: 'string', description: 'Exact MCP tool name.' },
            arguments: { type: 'object', description: 'JSON object of arguments matching the tool inputSchema.' },
            timeoutMs: { type: 'integer', description: 'Optional timeout in ms (5000-900000, default 120000).' },
          },
          required: ['server', 'tool'],
        },
      },
    )
  }
  return defs
}

function clamp(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function globToRegex(pattern) {
  const raw = String(pattern || '').trim()
  if (!raw) return null
  if (!/[*?]/.test(raw)) return null
  const escaped = raw.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

export function decodeShellOutput(raw, { platform = process.platform } = {}) {
  if (!raw) return ''
  if (typeof raw === 'string') return raw
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  if (!buf.length) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    if (platform === 'win32') {
      try {
        return new TextDecoder('gb18030').decode(buf)
      } catch {}
    }
    return buf.toString('utf8')
  }
}

function execShell(command, cwd, timeout, env) {
  return new Promise(resolve => {
    const childEnv = env && !env.PYTHONIOENCODING ? { ...env, PYTHONIOENCODING: 'utf-8' } : env
    if (process.platform !== 'win32') {
      execFile('/bin/sh', ['-c', command], { cwd, timeout, maxBuffer: 1024 * 1024, env: childEnv }, (error, stdout, stderr) => {
        const code = error
          ? (typeof error.code === 'number' ? error.code : (error.killed ? 'TIMEOUT' : 1))
          : 0
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), killed: Boolean(error?.killed) })
      })
      return
    }
    const needsPowerShell = /\b(?:Get|Set|New|Remove|Test|Select|Out|ForEach|Where|ConvertTo|ConvertFrom|Invoke|Start|Stop)-[A-Za-z]+|\$env:|\$PSVersionTable|\|\s*Out-String/i.test(command)
    const file = needsPowerShell ? 'powershell.exe' : (process.env.COMSPEC || 'cmd.exe')
    const args = needsPowerShell
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : ['/d', '/s', '/c', `"${command}"`]
    execFile(file, args, {
      cwd,
      timeout,
      maxBuffer: 1024 * 1024,
      encoding: 'buffer',
      windowsHide: true,
      windowsVerbatimArguments: !needsPowerShell,
      env: childEnv,
    }, (error, stdout, stderr) => {
      const code = error
        ? (typeof error.code === 'number' ? error.code : (error.killed ? 'TIMEOUT' : 1))
        : 0
      resolve({
        code,
        stdout: decodeShellOutput(stdout),
        stderr: decodeShellOutput(stderr),
        killed: Boolean(error?.killed),
      })
    })
  })
}

function buildCompactDiff(beforeText, afterText) {
  const before = beforeText === null ? [] : String(beforeText).split(/\r?\n/)
  const after = afterText === null ? [] : String(afterText).split(/\r?\n/)
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (
    suffix < (before.length - prefix)
    && suffix < (after.length - prefix)
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix++
  const removed = before.slice(prefix, before.length - suffix)
  const added = after.slice(prefix, after.length - suffix)
  const lines = [
    ...removed.slice(0, 12).map(l => `- ${l}`),
    ...(removed.length > 12 ? [`- ... (${removed.length - 12} more lines)`] : []),
    ...added.slice(0, 12).map(l => `+ ${l}`),
    ...(added.length > 12 ? [`+ ... (${added.length - 12} more lines)`] : []),
  ]
  return {
    addedLines: added.length,
    removedLines: removed.length,
    preview: lines.join('\n').slice(0, MAX_DIFF_PREVIEW_CHARS),
  }
}

export function createToolExecutor({
  cwd = '',
  mode = 'read_only',
  allowCommands = false,
  allowWeb = true,
  allowExternalPaths = false,
  mcpServers = [],
  mcpBridge = defaultMcpBridge,
  redact = s => s,
  auditLog = defaultAuditLog(),
  fetchFn,
} = {}) {
  const hasWorkspace = Boolean(String(cwd || '').trim())
  const extPaths = Boolean(allowExternalPaths)
  const rootReal = hasWorkspace ? resolveSafePath(cwd, '.').absPath : (extPaths ? homedir() : '')
  const hasLocalTools = hasWorkspace || extPaths
  const normalizedMode = mode === 'workspace_write' ? 'workspace_write' : 'read_only'
  const canCmd = hasLocalTools && normalizedMode === 'workspace_write' && Boolean(allowCommands)
  const canWeb = allowWeb !== false
  const availableMcp = typeof mcpBridge?.discover === 'function' ? mcpBridge.discover() : discoverMcpServers()
  const resolvedMcpServers = resolveMcpServerList(mcpServers, availableMcp)
  const definitions = getToolDefinitions({
    mode: normalizedMode,
    allowCommands: canCmd,
    allowWeb: canWeb,
    hasWorkspace,
    allowExternalPaths: extPaths,
    mcpServers: resolvedMcpServers,
  })
  const filesModified = new Set()
  const originalSnapshots = new Map()
  const pathOpts = { allowExternalPaths: extPaths }
  let ranCommand = false

  const captureSnapshot = (absPath, relPath) => {
    if (originalSnapshots.has(relPath)) return
    originalSnapshots.set(relPath, existsSync(absPath) ? readFileSync(absPath, 'utf8') : null)
  }

  async function execute(name, rawArgs = {}) {
    const args = normalizeToolArgs(rawArgs)
    try {
      if (name === 'web_search') {
        if (!canWeb) return { ok: false, output: 'Permission denied: 联网工具已禁用。', summary: '权限拒绝' }
        const res = await webSearch({ query: args.query, maxResults: args.maxResults, fetchFn })
        const lines = res.results.map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n\n')
        return {
          ok: true,
          output: `Search results via ${res.source} for "${res.query}":\n\n${lines}`,
          summary: `${res.results.length} 条结果 (${res.source})`,
        }
      }

      if (name === 'web_fetch') {
        if (!canWeb) return { ok: false, output: 'Permission denied: 联网工具已禁用。', summary: '权限拒绝' }
        const res = await webFetch({ url: args.url, maxChars: args.maxChars, fetchFn })
        return {
          ok: true,
          output: `Fetched ${res.url} (${res.status}, ${res.contentType || 'unknown'}):\n\n${res.text}`,
          summary: `${res.status} (${res.text.length}字)`,
        }
      }

      if (name === 'mcp_list_servers') {
        if (!resolvedMcpServers.length) return { ok: false, output: 'Permission denied: 未启用任何外部 MCP 服务。', summary: '未启用 MCP' }
        const list = await mcpBridge.listServers(resolvedMcpServers)
        return {
          ok: true,
          output: JSON.stringify(list, null, 2),
          summary: `${list.length} 个 MCP 服务`,
        }
      }

      if (name === 'mcp_list_tools') {
        if (!resolvedMcpServers.length) return { ok: false, output: 'Permission denied: 未启用任何外部 MCP 服务。', summary: '未启用 MCP' }
        const res = await mcpBridge.listTools({
          server: args.server,
          query: args.query,
          limit: args.limit,
          allowedServers: resolvedMcpServers,
        })
        const lines = res.tools.map(t => `- ${t.name}: ${t.description}`).join('\n')
        const header = `MCP ${res.alias} (${res.server}) — matched ${res.matchedTools}/${res.totalTools} tools (showing ${res.tools.length}):`
        return {
          ok: true,
          output: `${header}\n${lines || '(no tools matched)'}`,
          summary: `${res.alias} ${res.matchedTools}/${res.totalTools}工具`,
        }
      }

      if (name === 'mcp_tool_schema') {
        if (!resolvedMcpServers.length) return { ok: false, output: 'Permission denied: 未启用任何外部 MCP 服务。', summary: '未启用 MCP' }
        const res = await mcpBridge.getToolSchemas({
          server: args.server,
          tool: args.tool,
          tools: args.tools,
          allowedServers: resolvedMcpServers,
        })
        return {
          ok: true,
          output: JSON.stringify(res, null, 2),
          summary: `${res.alias} ${res.schemas.length}个Schema`,
        }
      }

      if (name === 'mcp_call_tool') {
        if (!resolvedMcpServers.length) return { ok: false, output: 'Permission denied: 未启用任何外部 MCP 服务。', summary: '未启用 MCP' }
        const res = await mcpBridge.callTool({
          server: args.server,
          tool: args.tool,
          arguments: args.arguments,
          timeoutMs: args.timeoutMs,
          allowedServers: resolvedMcpServers,
        })
        return {
          ok: res.ok,
          output: redact(res.text),
          summary: `${res.alias}.${res.tool} (${res.ok ? 'ok' : 'err'})`,
        }
      }

      if (!hasLocalTools) {
        return { ok: false, output: `Tool unavailable (${name}): 当前未关联本地工作区，仅可使用联网工具 (web_search / web_fetch)。`, summary: '无工作区' }
      }

      if (name === 'list_dir') {
        const { absPath, relPath } = resolveSafePath(rootReal, args.path || '.', { ...pathOpts, access: 'read' })
        const maxDepth = clamp(args.maxDepth, 1, 5, 2)
        const maxEntries = clamp(args.maxEntries, 1, 500, 200)
        const lines = []
        const walk = (dir, prefix, depth) => {
          if (lines.length >= maxEntries) return
          let entries = []
          try {
            entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
          } catch {
            if (depth === 1) throw new Error(`无法读取目录：${relPath}`)
            return
          }
          for (const ent of entries) {
            if (lines.length >= maxEntries) break
            const isExplicitTarget = prefix === '' && ent.name === path.basename(absPath)
            if (ent.isDirectory() && SKIP_DIRS.has(ent.name) && !isExplicitTarget) continue
            const rel = prefix ? `${prefix}/${ent.name}` : ent.name
            lines.push(ent.isDirectory() ? `${rel}/` : rel)
            if (ent.isDirectory() && depth < maxDepth) {
              walk(path.join(dir, ent.name), rel, depth + 1)
            }
          }
        }
        walk(absPath, '', 1)
        const header = `Directory ${relPath} (${lines.length} entries):`
        return { ok: true, output: `${header}\n${lines.join('\n')}`, summary: `${relPath} (${lines.length}项)` }
      }

      if (name === 'find_files') {
        const pattern = String(args.pattern || '').trim()
        if (!pattern) return { ok: false, output: 'Error: pattern 不能为空', summary: '空模式' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path || '.', { ...pathOpts, access: 'read' })
        const maxResults = clamp(args.maxResults, 1, 200, 60)
        const globRe = globToRegex(pattern)
        const lower = pattern.toLowerCase()
        const hits = []
        let visited = 0
        let scanLimited = false
        const walk = (dir, prefix) => {
          if (hits.length >= maxResults || scanLimited) return
          let entries = []
          try {
            entries = readdirSync(dir, { withFileTypes: true })
          } catch {
            return
          }
          for (const ent of entries) {
            if (hits.length >= maxResults || scanLimited) break
            if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue
            if (++visited > MAX_WALK_ENTRIES) { scanLimited = true; break }
            const childRel = prefix === '.' ? ent.name : `${prefix}/${ent.name}`
            if (ent.isDirectory()) {
              walk(path.join(dir, ent.name), childRel)
            } else if (ent.isFile()) {
              const matched = globRe
                ? (globRe.test(ent.name) || globRe.test(childRel))
                : childRel.toLowerCase().includes(lower)
              if (matched) hits.push(childRel)
            }
          }
        }
        walk(absPath, relPath)
        const baseOut = hits.length ? hits.join('\n') : `No files matched "${pattern}".`
        return {
          ok: true,
          output: scanLimited ? `${baseOut}\n... [scan limit reached: ${MAX_WALK_ENTRIES} entries]` : baseOut,
          summary: `${hits.length} 个文件`,
        }
      }

      if (name === 'search_files') {
        const query = String(args.query || '')
        if (!query) return { ok: false, output: 'Error: query 不能为空', summary: '空查询' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path || '.', { ...pathOpts, access: 'read' })
        const maxResults = clamp(args.maxResults, 1, 200, 50)
        const regex = args.isRegex ? new RegExp(query) : null
        const matches = []
        let visited = 0
        let scanLimited = false
        const scanFile = (fileAbs, fileRel) => {
          if (matches.length >= maxResults) return
          let st
          let buf
          try {
            st = statSync(fileAbs)
            if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return
            buf = readFileSync(fileAbs)
          } catch {
            return
          }
          if (buf.includes(0)) return
          const lines = buf.toString('utf8').split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            const hit = regex ? regex.test(line) : line.includes(query)
            if (hit) {
              matches.push(`${fileRel}:${i + 1}: ${line.slice(0, 300)}`)
              if (matches.length >= maxResults) break
            }
          }
        }
        const walk = (dir, prefix) => {
          if (matches.length >= maxResults || scanLimited) return
          let st
          try {
            st = statSync(dir)
          } catch {
            return
          }
          if (st.isFile()) {
            scanFile(dir, relPath)
            return
          }
          let entries = []
          try {
            entries = readdirSync(dir, { withFileTypes: true })
          } catch {
            return
          }
          for (const ent of entries) {
            if (matches.length >= maxResults || scanLimited) break
            if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue
            if (++visited > MAX_WALK_ENTRIES) { scanLimited = true; break }
            const childAbs = path.join(dir, ent.name)
            const childRel = prefix === '.' ? ent.name : `${prefix}/${ent.name}`
            if (ent.isDirectory()) walk(childAbs, childRel)
            else if (ent.isFile()) scanFile(childAbs, childRel)
          }
        }
        walk(absPath, relPath)
        const baseOut = matches.length ? matches.join('\n') : 'No matches found.'
        return {
          ok: true,
          output: scanLimited ? `${baseOut}\n... [scan limit reached: ${MAX_WALK_ENTRIES} entries]` : baseOut,
          summary: `${matches.length} 处匹配`,
        }
      }

      if (name === 'read_file') {
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path, { ...pathOpts, access: 'read' })
        if (!existsSync(absPath)) {
          return { ok: false, output: `File not found: ${relPath}. Use find_files or list_dir to locate the right path.`, summary: '文件不存在' }
        }
        const st = statSync(absPath)
        if (!st.isFile()) return { ok: false, output: `Error: ${relPath} 是目录而非文件，请改用 list_dir`, summary: '非文件' }
        if (st.size > MAX_READ_FILE_BYTES) {
          return {
            ok: false,
            output: `Error: 文件过大 (${Math.round(st.size / 1024 / 1024 * 10) / 10} MB > 5 MB)，请使用命令查看局部内容或先过滤。`,
            summary: '文件过大',
          }
        }
        const lines = readFileSync(absPath, 'utf8').split(/\r?\n/)
        const start = clamp(args.startLine, 1, Math.max(1, lines.length), 1)
        const end = clamp(args.endLine, start, lines.length, Math.min(lines.length, start + 399))
        let out = ''
        for (let i = start; i <= end; i++) {
          const line = `${i}: ${lines[i - 1]}\n`
          if (out.length + line.length > MAX_READ_BYTES) {
            out += `... [truncated at ${MAX_READ_BYTES} bytes, read up to line ${i - 1}]\n`
            break
          }
          out += line
        }
        return { ok: true, output: `File ${relPath} (lines ${start}-${end} of ${lines.length}):\n${out}`, summary: `${relPath} L${start}-${end}` }
      }

      if (name === 'write_file') {
        if (normalizedMode !== 'workspace_write') {
          return { ok: false, output: 'Permission denied: 当前处于 read_only 模式，禁止写入文件。', summary: '权限拒绝' }
        }
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path, pathOpts)
        captureSnapshot(absPath, relPath)
        const content = String(args.content ?? '')
        mkdirSync(path.dirname(absPath), { recursive: true })
        writeFileSync(absPath, content, 'utf8')
        filesModified.add(relPath)
        return { ok: true, output: `Wrote ${relPath} (${Buffer.byteLength(content, 'utf8')} bytes).`, summary: `写入 ${relPath}` }
      }

      if (name === 'edit_file') {
        if (normalizedMode !== 'workspace_write') {
          return { ok: false, output: 'Permission denied: 当前处于 read_only 模式，禁止编辑文件。', summary: '权限拒绝' }
        }
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path, pathOpts)
        const target = String(args.target ?? '')
        const replacement = String(args.replacement ?? '')
        if (!target) return { ok: false, output: 'Error: target 不能为空', summary: '空目标' }
        if (!existsSync(absPath)) {
          return { ok: false, output: `File not found: ${relPath}.`, summary: '文件不存在' }
        }
        captureSnapshot(absPath, relPath)
        const raw = readFileSync(absPath, 'utf8')
        const count = raw.split(target).length - 1
        if (count === 0) return { ok: false, output: `Error: target 未在 ${relPath} 中找到`, summary: '未找到目标' }
        if (count > 1 && !args.replaceAll) {
          return { ok: false, output: `Error: target 在 ${relPath} 中出现 ${count} 次，请提供更精确上下文或传 replaceAll: true`, summary: `匹配过多(${count})` }
        }
        const updated = args.replaceAll ? raw.split(target).join(replacement) : raw.replace(target, () => replacement)
        writeFileSync(absPath, updated, 'utf8')
        filesModified.add(relPath)
        return { ok: true, output: `Edited ${relPath} (${args.replaceAll ? count : 1} replacement).`, summary: `编辑 ${relPath}` }
      }

      if (name === 'delete_file') {
        if (normalizedMode !== 'workspace_write') {
          return { ok: false, output: 'Permission denied: 当前处于 read_only 模式，禁止删除文件。', summary: '权限拒绝' }
        }
        if (!args.path) return { ok: false, output: 'Error: path 不能为空', summary: '缺少路径' }
        const { absPath, relPath } = resolveSafePath(rootReal, args.path, pathOpts)
        if (!existsSync(absPath) || !statSync(absPath).isFile()) {
          return { ok: false, output: `Error: 文件不存在或不是文件: ${relPath}`, summary: '未找到文件' }
        }
        const isTransientArtifact = /(?:^|[/\\])__pycache__(?:[/\\]|$)|\.py[co]$/i.test(relPath)
        if (ranCommand && isTransientArtifact && !originalSnapshots.has(relPath)) {
          unlinkSync(absPath)
          return { ok: true, output: `Deleted ${relPath}.`, summary: `删除 ${relPath}` }
        }
        captureSnapshot(absPath, relPath)
        unlinkSync(absPath)
        filesModified.add(relPath)
        return { ok: true, output: `Deleted ${relPath}.`, summary: `删除 ${relPath}` }
      }

      if (name === 'run_command') {
        if (!canCmd) {
          return { ok: false, output: 'Permission denied: 未启用 allowCommands 或处于 read_only 模式，禁止执行命令。', summary: '权限拒绝' }
        }
        const command = String(args.command ?? args.cmd ?? '').trim()
        if (!command) {
          return { ok: false, output: 'Error: command 不能为空（请直接传 {"command": "..."}，勿再包一层 input 字段）。', summary: '参数错误(空命令)' }
        }
        const policy = checkCommandPolicy(command)
        if (!policy.allowed) {
          appendCommandAudit({ at: new Date().toISOString(), cwd: rootReal, command: redact(command), allowed: false, reason: policy.reason }, auditLog)
          return { ok: false, output: `Command blocked by safety policy: ${policy.reason}`, summary: '安全策略拦截' }
        }
        ranCommand = true
        const timeout = clamp(args.timeoutMs, 5000, 120_000, 30_000)
        const startedAt = Date.now()
        const res = await execShell(command, rootReal, timeout, buildSafeEnv())
        appendCommandAudit({ at: new Date().toISOString(), cwd: rootReal, command: redact(command), allowed: true, exitCode: res.code, ms: Date.now() - startedAt }, auditLog)
        const combinedRaw = redact([
          `exitCode: ${res.code}${res.killed ? ' (timed out)' : ''}`,
          res.stdout ? `stdout:\n${res.stdout}` : '',
          res.stderr ? `stderr:\n${res.stderr}` : '',
        ].filter(Boolean).join('\n\n'))
        const combined = combinedRaw.length > MAX_CMD_BYTES
          ? `${combinedRaw.slice(0, MAX_CMD_BYTES)}\n... [truncated command output at ${MAX_CMD_BYTES} chars; original length: ${combinedRaw.length} chars]`
          : combinedRaw
        return { ok: res.code === 0, output: combined, summary: `exit=${res.code}` }
      }

      const availableTools = definitions.map(d => d.name).join(', ')
      return {
        ok: false,
        output: `Unknown tool: ${name}. Do NOT call undeclared tools (you cannot spawn sub-agents). Available tools: ${availableTools}`,
        summary: '未知工具',
      }
    } catch (error) {
      return { ok: false, output: redact(`Tool error (${name}): ${error?.message || error}`), summary: '执行失败' }
    }
  }

  function getModifiedFiles() {
    return [...filesModified].filter(relPath => {
      if (/(?:^|[/\\])__pycache__(?:[/\\]|$)|\.py[co]$/i.test(relPath)) {
        const before = originalSnapshots.has(relPath) ? originalSnapshots.get(relPath) : null
        try {
          const { absPath } = resolveSafePath(rootReal, relPath, pathOpts)
          if (before === null && !existsSync(absPath)) return false
        } catch {}
      }
      return true
    })
  }

  function getFileDiffs() {
    const out = []
    for (const relPath of getModifiedFiles().slice(0, 10)) {
      const before = originalSnapshots.has(relPath) ? originalSnapshots.get(relPath) : null
      let after = null
      let deleted = false
      try {
        const { absPath } = resolveSafePath(rootReal, relPath, pathOpts)
        if (existsSync(absPath)) after = readFileSync(absPath, 'utf8')
        else deleted = true
      } catch {
        continue
      }
      const diff = buildCompactDiff(before, after)
      out.push({
        path: relPath,
        action: deleted ? 'deleted' : (before === null ? 'created' : 'modified'),
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        preview: diff.preview,
      })
    }
    return out
  }

  return {
    cwd: rootReal,
    hasWorkspace,
    hasLocalTools,
    allowExternalPaths: extPaths,
    mode: normalizedMode,
    allowCommands: canCmd,
    allowWeb: canWeb,
    mcpServers: resolvedMcpServers.map(s => ({ id: s.id, alias: s.alias, pluginName: s.pluginName || '' })),
    definitions,
    execute,
    getModifiedFiles,
    getFileDiffs,
  }
}

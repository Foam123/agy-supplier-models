import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createToolExecutor } from './agent_tools.mjs'
import { defaultHealthStore, isCoolingDown, pickFallbackModel, recordFailure, recordSuccess } from './health.mjs'
import { loadActiveWorkspace, loadMixConfig, resolveEffectivePermissions } from './mix_settings.mjs'
import { loadCatalog, redactText, resolveModelRef, streamTurnWithTools } from './provider.mjs'
import { applyWorktreeChanges, createIsolatedWorktree, removeIsolatedWorktree } from './worktree.mjs'

const MAX_SESSIONS = 30
const sessions = new Map()
const runningTasks = new Map()
const sessionSummaryCache = new Map()
const READ_ONLY_TOOLS = new Set([
  'web_search', 'web_fetch', 'list_dir', 'find_files', 'search_files', 'read_file',
  'mcp_list_servers', 'mcp_list_tools', 'mcp_tool_schema',
])

export function compactProtocolToolOutputs(protocol, protocolMessages, { maxTotalChars = 100_000, keepRecent = 6, maxStaleChars = 600 } = {}) {
  if (!Array.isArray(protocolMessages) || !protocolMessages.length) return 0
  if (JSON.stringify(protocolMessages).length <= maxTotalChars) return 0
  const slots = []
  for (let i = 0; i < protocolMessages.length; i++) {
    const msg = protocolMessages[i]
    if (!msg) continue
    if (protocol === 'openai' && msg.role === 'tool' && typeof msg.content === 'string') {
      slots.push({ kind: 'openai', msg })
    } else if (protocol === 'openai-responses' && msg.type === 'function_call_output' && typeof msg.output === 'string') {
      slots.push({ kind: 'responses', msg })
    } else if (protocol === 'anthropic' && msg.role === 'user' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool_result' && typeof block.content === 'string') slots.push({ kind: 'anthropic', block })
      }
    } else if (protocol === 'gemini' && msg.role === 'user' && Array.isArray(msg.parts)) {
      for (const part of msg.parts) {
        if (part?.functionResponse?.response && typeof part.functionResponse.response.output === 'string') {
          slots.push({ kind: 'gemini', part })
        }
      }
    }
  }
  const cutoff = Math.max(0, slots.length - keepRecent)
  let compacted = 0
  for (let i = 0; i < cutoff; i++) {
    const s = slots[i]
    const trim = txt => {
      if (txt.length <= maxStaleChars) return txt
      compacted++
      const marker = `\n[Earlier tool output truncated; original length: ${txt.length} characters]`
      return marker.length >= maxStaleChars ? marker.slice(0, maxStaleChars)
        : txt.slice(0, maxStaleChars - marker.length) + marker
    }
    if (s.kind === 'openai') s.msg.content = trim(s.msg.content)
    else if (s.kind === 'responses') s.msg.output = trim(s.msg.output)
    else if (s.kind === 'anthropic') s.block.content = trim(s.block.content)
    else if (s.kind === 'gemini') s.part.functionResponse.response.output = trim(s.part.functionResponse.response.output)
  }
  return compacted
}

export function defaultSessionsDir() {
  return process.env.AGY_SUPPLIER_SESSIONS_DIR
    || path.join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'sessions')
}

export function clearMemorySessionsForTest() {
  sessions.clear()
  runningTasks.clear()
  sessionSummaryCache.clear()
}

function sessionFilePath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.json`)
}

function mergedFilesModified(session) {
  return [...new Set([...(session.persistedFilesModified || []), ...session.executor.getModifiedFiles()])]
}

function mergedFileDiffs(session) {
  const map = new Map()
  for (const d of session.persistedFileDiffs || []) map.set(d.path, d)
  for (const d of session.executor.getFileDiffs()) map.set(d.path, d)
  return [...map.values()].slice(0, 10)
}

function persistSession(session, sessionsDir = defaultSessionsDir()) {
  const file = sessionFilePath(sessionsDir, session.id)
  if (!file) return
  try {
    mkdirSync(sessionsDir, { recursive: true })
    const data = {
      id: session.id,
      ref: session.ref,
      role: session.role || '',
      fallbackFrom: session.fallbackFrom || '',
      protocol: session.protocol,
      cwd: session.cwd,
      mode: session.mode,
      allowCommands: session.allowCommands,
      allowWeb: session.allowWeb,
      allowExternalPaths: Boolean(session.allowExternalPaths),
      mcpServers: Array.isArray(session.mcpServers) ? session.mcpServers : [],
      reasoning: session.reasoning,
      system: session.system,
      protocolMessages: session.protocolMessages,
      toolTrace: session.toolTrace,
      filesModified: mergedFilesModified(session),
      fileDiffs: mergedFileDiffs(session),
      status: session.status,
      currentTurn: session.currentTurn || 0,
      maxTurns: session.maxTurns || 30,
      lastTool: session.lastTool || '',
      worktree: session.worktree || null,
      lastAnswer: session.lastAnswer,
      lastError: session.lastError,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
    const payload = JSON.stringify(data, null, 2)
    try {
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(file, payload, 'utf8')
    }
    const entries = readdirSync(sessionsDir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = path.join(sessionsDir, f)
        try { return { full, mtime: statSync(full).mtimeMs } } catch { return { full, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of entries.slice(MAX_SESSIONS)) {
      try { unlinkSync(stale.full) } catch {}
    }
  } catch {}
}

function loadRawPersistedSession(sessionId, sessionsDir = defaultSessionsDir()) {
  const file = sessionFilePath(sessionsDir, sessionId)
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

function hydrateSession(sessionId, { sessionsDir = defaultSessionsDir(), providers = loadCatalog(), auditLog } = {}) {
  const id = String(sessionId || '').trim()
  if (sessions.has(id)) return sessions.get(id)
  const raw = loadRawPersistedSession(id, sessionsDir)
  if (!raw) return null
  const provider = resolveModelRef(raw.ref, providers)
  const executor = createToolExecutor({
    cwd: raw.cwd || '',
    mode: raw.mode,
    allowCommands: raw.allowCommands,
    allowWeb: raw.allowWeb !== false,
    allowExternalPaths: Boolean(raw.allowExternalPaths),
    mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : [],
    redact: s => redactText(s, providers),
    auditLog,
  })
  const session = {
    id: raw.id || id,
    ref: raw.ref,
    role: String(raw.role || ''),
    fallbackFrom: String(raw.fallbackFrom || ''),
    protocol: provider.protocol,
    provider,
    cwd: executor.cwd,
    mode: executor.mode,
    allowCommands: executor.allowCommands,
    allowWeb: executor.allowWeb,
    allowExternalPaths: executor.allowExternalPaths,
    mcpServers: executor.mcpServers.map(s => s.id),
    reasoning: String(raw.reasoning || ''),
    system: String(raw.system || ''),
    executor,
    protocolMessages: Array.isArray(raw.protocolMessages) ? raw.protocolMessages : [],
    toolTrace: Array.isArray(raw.toolTrace) ? raw.toolTrace : [],
    persistedFilesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
    persistedFileDiffs: Array.isArray(raw.fileDiffs) ? raw.fileDiffs : [],
    status: raw.status || 'completed',
    currentTurn: Number(raw.currentTurn) || 0,
    maxTurns: Number(raw.maxTurns) || 30,
    lastTool: String(raw.lastTool || ''),
    worktree: raw.worktree && typeof raw.worktree === 'object' ? raw.worktree : null,
    lastAnswer: String(raw.lastAnswer || ''),
    lastError: String(raw.lastError || ''),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  }
  storeSession(session)
  return session
}

function buildDefaultSystem({ cwd, hasWorkspace, mode, allowCommands, allowWeb, allowExternalPaths = false, mcpServers = [], role = '', isolated = false }) {
  const lines = []
  if (role) {
    lines.push(`Assigned role: ${role}.`)
  }
  if (hasWorkspace) {
    lines.push(`You are a specialized third-party subagent collaborating with Antigravity inside workspace: ${cwd}.`)
    if (isolated) {
      lines.push('You are operating inside an isolated git worktree dedicated to your task; your file edits will be reviewed and merged by the orchestrator.')
    }
    if (mode === 'workspace_write') {
      lines.push(allowCommands
        ? 'You may read, find/search, write/edit/delete workspace files, and run commands inside the workspace.'
        : 'You may read, find/search, and write/edit/delete workspace files, but command execution is disabled.')
    } else {
      lines.push('You are in READ-ONLY workspace mode: only inspect files/directories; do not claim to have modified files.')
    }
  } else {
    lines.push('You are a specialized third-party subagent collaborating with Antigravity (no local workspace attached).')
  }
  if (allowExternalPaths) {
    lines.push('Full host filesystem access (Turbo mode) is enabled: you may access files and directories anywhere on this computer using absolute paths (sensitive credential paths remain protected).')
  }
  if (allowWeb) {
    lines.push('You have internet access via `web_search` and `web_fetch` tools—use them proactively when asked for online information, docs, or URLs.')
  }
  if (Array.isArray(mcpServers) && mcpServers.length > 0) {
    const names = mcpServers.map(s => (typeof s === 'string' ? s : `${s.alias} (${s.id})`)).join(', ')
    lines.push(`Attached external MCP servers: ${names}. Use \`mcp_list_tools\` to search tools, \`mcp_tool_schema\` to read exact JSON schemas, and \`mcp_call_tool\` to invoke them directly.`)
    if (mode !== 'workspace_write') {
      lines.push('Because you are in READ-ONLY mode, only call non-mutating/inspection MCP tools (e.g. status, describe, read, convert/export to text, error_list) and do NOT invoke write/generate/mutate MCP tools.')
    }
  }
  lines.push('Use the provided tools directly instead of guessing. Never fabricate file paths, webpage contents, or command output.')
  lines.push('When finished, respond concisely with concrete findings, changes made, and verification evidence.')
  return lines.join('\n')
}

export function appendUserMessageToProtocol(protocol, protocolMessages, text) {
  if (protocol === 'gemini') {
    protocolMessages.push({ role: 'user', parts: [{ text }] })
  } else {
    protocolMessages.push({ role: 'user', content: text })
  }
}

function appendAssistantFinal(session, res) {
  const text = res.text || ''
  if (session.protocol === 'gemini') {
    session.protocolMessages.push({ role: 'model', parts: res.rawParts?.length ? res.rawParts : [{ text }] })
  } else if (session.protocol === 'anthropic') {
    session.protocolMessages.push({ role: 'assistant', content: res.rawContent?.length ? res.rawContent : text })
  } else if (session.protocol === 'openai-responses') {
    if (res.rawOutput?.length) session.protocolMessages.push(...res.rawOutput)
    else session.protocolMessages.push({ role: 'assistant', content: text })
  } else {
    session.protocolMessages.push({ role: 'assistant', content: text })
  }
}

export function appendToolRoundToProtocol(protocol, protocolMessages, res, toolResults) {
  if (protocol === 'openai') {
    const toolCallsPayload = res.rawAssistant?.tool_calls?.length
      ? res.rawAssistant.tool_calls
      : res.toolCalls.map(tc => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
      }))
    protocolMessages.push({
      role: 'assistant',
      content: res.rawAssistant?.content ?? (res.text || null),
      tool_calls: toolCallsPayload,
    })
    for (const tr of toolResults) {
      protocolMessages.push({ role: 'tool', tool_call_id: tr.id, content: tr.output })
    }
    return
  }
  if (protocol === 'openai-responses') {
    if (res.rawOutput?.length) {
      protocolMessages.push(...res.rawOutput)
    } else {
      for (const tc of res.toolCalls) {
        protocolMessages.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments || {}),
        })
      }
    }
    for (const tr of toolResults) {
      protocolMessages.push({ type: 'function_call_output', call_id: tr.id, output: tr.output })
    }
    return
  }
  if (protocol === 'anthropic') {
    const blocks = res.rawContent?.length
      ? res.rawContent
      : res.toolCalls.map(tc => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} }))
    protocolMessages.push({ role: 'assistant', content: blocks })
    protocolMessages.push({
      role: 'user',
      content: toolResults.map(tr => ({
        type: 'tool_result',
        tool_use_id: tr.id,
        content: tr.output,
        ...(tr.ok ? {} : { is_error: true }),
      })),
    })
    return
  }
  const modelParts = res.rawParts?.length
    ? res.rawParts
    : res.toolCalls.map(tc => ({ functionCall: { name: tc.name, args: tc.arguments || {} } }))
  protocolMessages.push({ role: 'model', parts: modelParts })
  protocolMessages.push({
    role: 'user',
    parts: toolResults.map(tr => ({
      functionResponse: {
        name: tr.name,
        response: { ok: tr.ok, output: tr.output },
      },
    })),
  })
}

async function executeLoop(session, {
  maxTurns = 30,
  timeoutMs = 300_000,
  providers,
  onProgress,
  includeReasoning = false,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  controller: externalController,
} = {}) {
  const startedAt = Date.now()
  const turnLimit = Math.max(1, Math.min(100, Math.floor(Number(maxTurns) || 30)))
  const deadlineMs = Math.max(5000, Math.min(3_600_000, Math.floor(Number(timeoutMs) || 300_000)))
  const controller = externalController || new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`子 Agent 运行超时（${Math.round(deadlineMs / 1000)} 秒）`)), deadlineMs)
  const reasoningParts = []
  let turnsUsed = 0
  let lastText = ''

  session.status = 'running'
  session.maxTurns = turnLimit
  session.currentTurn = 0
  session.updatedAt = Date.now()
  persistSession(session, sessionsDir)

  const runToolCall = async (tc, turn) => {
    const isMalformedRaw = tc.arguments && typeof tc.arguments === 'object' && '_raw' in tc.arguments && Object.keys(tc.arguments).length === 1
    if (isMalformedRaw) {
      const output = `Error: invalid or truncated JSON arguments for tool "${tc.name}". Please retry with valid JSON.`
      return {
        entry: { turn, tool: tc.name, args: tc.arguments, ok: false, ms: 0, summary: '参数JSON无效' },
        toolResult: { id: tc.id, name: tc.name, ok: false, output },
      }
    }
    const t0 = Date.now()
    const result = await session.executor.execute(tc.name, tc.arguments)
    return {
      entry: {
        turn,
        tool: tc.name,
        args: tc.arguments,
        ok: result.ok,
        ms: Date.now() - t0,
        summary: result.summary,
      },
      toolResult: { id: tc.id, name: tc.name, ok: result.ok, output: result.output },
    }
  }

  try {
    for (let turn = 1; turn <= turnLimit; turn++) {
      turnsUsed = turn
      session.currentTurn = turn
      session.updatedAt = Date.now()
      persistSession(session, sessionsDir)
      if (turn > 1) compactProtocolToolOutputs(session.protocol, session.protocolMessages)
      onProgress?.({ progress: turn, total: turnLimit, message: `第 ${turn}/${turnLimit} 轮：请求 ${session.ref}` })
      const turnStart = Date.now()
      const res = await streamTurnWithTools({
        ref: session.provider,
        messages: session.protocolMessages,
        system: session.system,
        reasoning: session.reasoning,
        tools: session.executor.definitions,
        signal: controller.signal,
        idleTimeoutMs: Math.min(120_000, deadlineMs),
        providers,
      })
      recordSuccess(session.ref, Date.now() - turnStart, healthStore)
      if (res.reasoning) reasoningParts.push(res.reasoning)
      if (res.text) lastText = res.text

      if (['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens'].includes(res.finishReason) && res.toolCalls.length > 0) {
        throw new Error('供应商达到长度限制，未完成工具调用，已中止以防写入残缺内容。')
      }

      if (!res.toolCalls.length) {
        appendAssistantFinal(session, res)
        session.status = 'completed'
        session.lastAnswer = res.text
        session.updatedAt = Date.now()
        persistSession(session, sessionsDir)
        const fullReasoning = reasoningParts.join('\n\n')
        return {
          sessionId: session.id,
          ...(session.role ? { role: session.role } : {}),
          ref: session.ref,
          ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
          status: 'completed',
          answer: res.text,
          ...(includeReasoning ? { reasoning: fullReasoning } : {}),
          reasoningChars: fullReasoning.length,
          turns: turnsUsed,
          filesModified: mergedFilesModified(session),
          fileDiffs: mergedFileDiffs(session),
          toolTrace: session.toolTrace,
          ...(session.worktree ? { isolated: true, worktreePath: session.worktree.worktreePath, worktreeStatus: session.worktree.status } : {}),
          ms: Date.now() - startedAt,
        }
      }

      const canParallelReadOnly = res.toolCalls.length > 1 && res.toolCalls.every(tc => READ_ONLY_TOOLS.has(tc.name))
      const outcomes = canParallelReadOnly
        ? await Promise.all(res.toolCalls.map(tc => runToolCall(tc, turn)))
        : []
      if (!canParallelReadOnly) {
        for (const tc of res.toolCalls) {
          outcomes.push(await runToolCall(tc, turn))
        }
      }

      const toolResults = []
      for (let i = 0; i < res.toolCalls.length; i++) {
        const tc = res.toolCalls[i]
        const { entry, toolResult } = outcomes[i]
        session.lastTool = tc.name
        session.toolTrace.push(entry)
        toolResults.push(toolResult)
        onProgress?.({ progress: turn, total: turnLimit, message: `第 ${turn}/${turnLimit} 轮：完成 ${tc.name} (${entry.summary})` })
      }
      appendToolRoundToProtocol(session.protocol, session.protocolMessages, res, toolResults)
      session.updatedAt = Date.now()
      persistSession(session, sessionsDir)
    }

    session.status = 'max_turns'
    session.lastAnswer = lastText
    session.updatedAt = Date.now()
    persistSession(session, sessionsDir)
    const fullReasoning = reasoningParts.join('\n\n')
    return {
      sessionId: session.id,
      ...(session.role ? { role: session.role } : {}),
      ref: session.ref,
      ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
      status: 'max_turns',
      answer: lastText || `已达到最大工具轮次上限 (${turnLimit})，请基于 toolTrace 继续追问或缩小任务范围。`,
      ...(includeReasoning ? { reasoning: fullReasoning } : {}),
      reasoningChars: fullReasoning.length,
      turns: turnsUsed,
      filesModified: mergedFilesModified(session),
      fileDiffs: mergedFileDiffs(session),
      toolTrace: session.toolTrace,
      ...(session.worktree ? { isolated: true, worktreePath: session.worktree.worktreePath, worktreeStatus: session.worktree.status } : {}),
      ms: Date.now() - startedAt,
    }
  } catch (error) {
    const reasonText = String(controller.signal.reason?.message || error?.message || error || '')
    const isCancelled = controller.signal.aborted && reasonText.includes('取消')
    session.status = isCancelled ? 'cancelled' : 'error'
    session.lastError = redactText(reasonText, providers)
    session.updatedAt = Date.now()
    if (!isCancelled) {
      recordFailure(session.ref, session.lastError, healthStore)
    }
    persistSession(session, sessionsDir)
    if (isCancelled) {
      return {
        sessionId: session.id,
        ...(session.role ? { role: session.role } : {}),
        ref: session.ref,
        status: 'cancelled',
        answer: lastText || '',
        turns: turnsUsed,
        filesModified: mergedFilesModified(session),
        fileDiffs: mergedFileDiffs(session),
        toolTrace: session.toolTrace,
        ms: Date.now() - startedAt,
      }
    }
    throw new Error(session.lastError)
  } finally {
    clearTimeout(timer)
    runningTasks.delete(session.id)
  }
}

function storeSession(session) {
  sessions.set(session.id, session)
  while (sessions.size > MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value
    if (oldestKey) sessions.delete(oldestKey)
  }
}

export async function createAgentSession({
  ref,
  task,
  role = '',
  cwd,
  mode = 'read_only',
  allowCommands = false,
  allowWeb = true,
  allowExternalPaths,
  mcpServers,
  mcpBridge,
  isolateWorktree = false,
  autoFallback = false,
  reasoning = '',
  system = '',
  maxTurns = 30,
  sessionId,
  providers = loadCatalog(),
  healthStore = defaultHealthStore(),
  worktreesDir,
  auditLog,
}) {
  const prompt = String(task || '').trim()
  if (!prompt) throw new Error('task 不能为空')
  let provider = resolveModelRef(ref, providers)
  let resolvedRef = `${provider.id}::${provider.model}`
  let fallbackFrom = ''
  if (autoFallback && isCoolingDown(resolvedRef, healthStore).cooling) {
    const fb = pickFallbackModel(resolvedRef, providers, { storePath: healthStore })
    if (fb) {
      fallbackFrom = resolvedRef
      provider = fb
      resolvedRef = fb.ref
    }
  }

  const mixCfg = loadMixConfig()
  const perms = resolveEffectivePermissions(mixCfg)
  const id = String(sessionId || '').trim() || `sa_${randomUUID().slice(0, 8)}`
  const cleanRole = String(role || '').trim().slice(0, 60)
  const requestedCwd = cwd === undefined
    ? (loadActiveWorkspace() || mixCfg.defaultWorkspace || '')
    : String(cwd || '').trim()
  const effectiveExtPaths = isolateWorktree
    ? false
    : (typeof allowExternalPaths === 'boolean' ? allowExternalPaths : perms.allowExternalPaths)
  let effectiveCwd = requestedCwd
  let worktree = null
  if (isolateWorktree) {
    if (!requestedCwd) throw new Error('开启 isolateWorktree 时必须提供 cwd 工作区路径（或先打开项目/设置默认工作目录）')
    worktree = await createIsolatedWorktree({ cwd: requestedCwd, sessionId: id, worktreesDir })
    effectiveCwd = worktree.effectiveCwd
  }

  const effectiveMcpServers = mcpServers === undefined
    ? (Array.isArray(perms.mcpServers) ? perms.mcpServers : [])
    : (Array.isArray(mcpServers) ? mcpServers : [])

  let executor
  try {
    executor = createToolExecutor({
      cwd: effectiveCwd,
      mode,
      allowCommands,
      allowWeb,
      allowExternalPaths: effectiveExtPaths,
      mcpServers: effectiveMcpServers,
      ...(mcpBridge ? { mcpBridge } : {}),
      redact: s => redactText(s, providers),
      auditLog,
    })
  } catch (err) {
    if (worktree) await removeIsolatedWorktree(worktree).catch(() => {})
    throw err
  }

  const turnLimit = Math.max(1, Math.min(100, Math.floor(Number(maxTurns) || 30)))
  const explicitReasoning = String(reasoning || '').trim()
  const effectiveReasoning = explicitReasoning
    || ((perms.executorReasoning && (!perms.executor || resolvedRef === perms.executor || fallbackFrom === perms.executor))
      ? perms.executorReasoning
      : '')
  const session = {
    id,
    ref: resolvedRef,
    role: cleanRole,
    fallbackFrom,
    protocol: provider.protocol,
    provider,
    cwd: executor.cwd,
    mode: executor.mode,
    allowCommands: executor.allowCommands,
    allowWeb: executor.allowWeb,
    allowExternalPaths: executor.allowExternalPaths,
    mcpServers: executor.mcpServers.map(s => s.id),
    reasoning: effectiveReasoning,
    system: String(system || '').trim() || buildDefaultSystem({ ...executor, role: cleanRole, isolated: Boolean(worktree) }),
    executor,
    protocolMessages: [],
    toolTrace: [],
    persistedFilesModified: [],
    persistedFileDiffs: [],
    status: 'created',
    currentTurn: 0,
    maxTurns: turnLimit,
    lastTool: '',
    worktree,
    lastAnswer: '',
    lastError: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  storeSession(session)
  appendUserMessageToProtocol(session.protocol, session.protocolMessages, prompt)
  return session
}

export async function runSupplierAgent({
  ref,
  task,
  role = '',
  cwd,
  mode = 'read_only',
  allowCommands = false,
  allowWeb = true,
  allowExternalPaths,
  mcpServers,
  mcpBridge,
  isolateWorktree = false,
  autoFallback = false,
  reasoning = '',
  system = '',
  maxTurns = 30,
  timeoutMs = 300_000,
  includeReasoning = false,
  sessionId,
  providers = loadCatalog(),
  onProgress,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  worktreesDir,
  auditLog,
}) {
  const session = await createAgentSession({
    ref,
    task,
    role,
    cwd,
    mode,
    allowCommands,
    allowWeb,
    allowExternalPaths,
    mcpServers,
    mcpBridge,
    isolateWorktree,
    autoFallback,
    reasoning,
    system,
    maxTurns,
    sessionId,
    providers,
    healthStore,
    worktreesDir,
    auditLog,
  })
  return executeLoop(session, { maxTurns, timeoutMs, providers, onProgress, includeReasoning, healthStore, sessionsDir })
}

export async function startSupplierAgent({
  ref,
  task,
  role = '',
  cwd,
  mode = 'read_only',
  allowCommands = false,
  allowWeb = true,
  allowExternalPaths,
  mcpServers,
  mcpBridge,
  isolateWorktree = false,
  autoFallback = true,
  reasoning = '',
  system = '',
  maxTurns = 30,
  timeoutMs = 300_000,
  includeReasoning = false,
  sessionId,
  providers = loadCatalog(),
  onProgress,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  worktreesDir,
  auditLog,
}) {
  const session = await createAgentSession({
    ref,
    task,
    role,
    cwd,
    mode,
    allowCommands,
    allowWeb,
    allowExternalPaths,
    mcpServers,
    mcpBridge,
    isolateWorktree,
    autoFallback,
    reasoning,
    system,
    maxTurns,
    sessionId,
    providers,
    healthStore,
    worktreesDir,
    auditLog,
  })
  const controller = new AbortController()
  session.status = 'running'
  session.updatedAt = Date.now()
  persistSession(session, sessionsDir)

  const promise = executeLoop(session, {
    maxTurns,
    timeoutMs,
    providers,
    onProgress,
    includeReasoning,
    healthStore,
    sessionsDir,
    controller,
  }).catch(() => null)
  runningTasks.set(session.id, { promise, controller, startedAt: Date.now() })

  return {
    sessionId: session.id,
    ...(session.role ? { role: session.role } : {}),
    ref: session.ref,
    ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
    status: 'running',
    cwd: session.cwd,
    mode: session.mode,
    allowExternalPaths: session.allowExternalPaths,
    ...(session.mcpServers?.length ? { mcpServers: session.mcpServers } : {}),
    isolated: Boolean(session.worktree),
    ...(session.worktree ? {
      worktreePath: session.worktree.worktreePath,
      baseCommit: session.worktree.baseCommit,
      hasDirtyMain: Boolean(session.worktree.hasDirtyMain),
    } : {}),
  }
}

export async function waitSupplierAgents({
  sessionIds,
  waitAll = true,
  timeoutMs = 300_000,
  sessionsDir = defaultSessionsDir(),
} = {}) {
  const ids = Array.isArray(sessionIds)
    ? [...new Set(sessionIds.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 12)
    : []
  if (!ids.length) throw new Error('sessionIds 不能为空')

  const waitMs = Math.max(1000, Math.min(3_600_000, Math.floor(Number(timeoutMs) || 300_000)))
  const activePromises = ids.map(id => runningTasks.get(id)?.promise).filter(Boolean)
  const hasFinishedEarly = !waitAll && ids.some(id => !runningTasks.has(id))

  if (activePromises.length && !hasFinishedEarly) {
    let sleepTimer = null
    const sleep = new Promise(resolve => {
      sleepTimer = setTimeout(resolve, waitMs)
      sleepTimer.unref?.()
    })
    try {
      if (waitAll) {
        await Promise.race([Promise.allSettled(activePromises), sleep])
      } else {
        await Promise.race([...activePromises, sleep])
      }
    } finally {
      if (sleepTimer) clearTimeout(sleepTimer)
    }
  }

  const results = ids.map(id => {
    const s = getAgentSession(id, { sessionsDir })
    if (!s) return { sessionId: id, status: 'not_found' }
    return {
      sessionId: s.sessionId,
      ...(s.role ? { role: s.role } : {}),
      ref: s.ref,
      status: s.status,
      answer: s.lastAnswer,
      turnsCompleted: s.turnsCompleted,
      currentTurn: s.currentTurn,
      maxTurns: s.maxTurns,
      filesModified: s.filesModified,
      fileDiffs: s.fileDiffs,
      ...(s.lastError ? { lastError: s.lastError } : {}),
      isolated: Boolean(s.worktree),
      ...(s.worktree ? { worktreeStatus: s.worktree.status || '', worktreePath: s.worktree.worktreePath || '' } : {}),
    }
  })

  const stillRunningIds = results.filter(r => r.status === 'running').map(r => r.sessionId)
  return {
    completedAll: stillRunningIds.length === 0,
    timedOut: stillRunningIds.length > 0 && waitAll,
    stillRunningIds,
    results,
  }
}

export async function cancelSupplierAgent(sessionId, {
  cleanupWorktree = false,
  sessionsDir = defaultSessionsDir(),
} = {}) {
  const id = String(sessionId || '').trim()
  if (!id) throw new Error('sessionId 不能为空')
  const task = runningTasks.get(id)
  if (task) {
    task.controller.abort(new Error('编排主控取消了子任务'))
    let timer = null
    await Promise.race([
      task.promise,
      new Promise(resolve => { timer = setTimeout(resolve, 2000); timer.unref?.() }),
    ])
    if (timer) clearTimeout(timer)
  }

  const mem = sessions.get(id)
  const raw = !mem ? loadRawPersistedSession(id, sessionsDir) : null
  const target = mem || raw
  if (!target) {
    return { sessionId: id, ok: true, status: 'not_found', worktreeCleaned: false }
  }

  let worktreeCleaned = false
  if (cleanupWorktree && target.worktree?.worktreePath) {
    await removeIsolatedWorktree(target.worktree)
    target.worktree.status = 'discarded'
    target.updatedAt = Date.now()
    worktreeCleaned = true
  }
  if (mem) {
    persistSession(mem, sessionsDir)
  } else if (raw) {
    const file = sessionFilePath(sessionsDir, id)
    if (file) writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8')
  }
  return {
    sessionId: id,
    ok: true,
    status: target.status,
    worktreeCleaned,
  }
}

export async function mergeSupplierAgentWorktree(sessionId, {
  dryRun = false,
  cleanup = true,
  discard = false,
  sessionsDir = defaultSessionsDir(),
} = {}) {
  const id = String(sessionId || '').trim()
  if (!id) throw new Error('sessionId 不能为空')
  if (runningTasks.has(id)) {
    throw new Error('子 Agent 仍在运行中，请先等待完成或取消后再合并/丢弃')
  }

  const mem = sessions.get(id)
  const raw = loadRawPersistedSession(id, sessionsDir)
  const wt = mem?.worktree || raw?.worktree
  if (!mem && !raw) throw new Error(`subagent session not found: ${id}`)
  if (!wt?.worktreePath || !wt?.repoRoot) {
    throw new Error(`会话 ${id} 未开启隔离工作树（isolateWorktree），无需合并`)
  }

  const updateWorktreeState = nextStatus => {
    if (mem) {
      if (!mem.worktree) mem.worktree = { ...wt }
      mem.worktree.status = nextStatus
      mem.updatedAt = Date.now()
      persistSession(mem, sessionsDir)
    }
    if (raw) {
      if (!raw.worktree) raw.worktree = { ...wt }
      raw.worktree.status = nextStatus
      raw.updatedAt = Date.now()
      const file = sessionFilePath(sessionsDir, id)
      if (file) writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8')
    }
  }

  if (discard) {
    await removeIsolatedWorktree({ repoRoot: wt.repoRoot, worktreePath: wt.worktreePath })
    updateWorktreeState('discarded')
    return { sessionId: id, ok: true, discarded: true, cleaned: true, worktreeStatus: 'discarded' }
  }

  const res = await applyWorktreeChanges({
    repoRoot: wt.repoRoot,
    worktreePath: wt.worktreePath,
    baseCommit: wt.baseCommit,
    dryRun,
    cleanup,
  })
  const nextStatus = dryRun
    ? (res.ok ? 'checked' : 'conflict')
    : (res.ok ? (res.cleaned ? 'merged_cleaned' : 'merged') : 'conflict')
  updateWorktreeState(nextStatus)
  return { sessionId: id, ...res, worktreeStatus: nextStatus }
}

export async function continueSupplierAgent({
  sessionId,
  prompt,
  maxTurns = 30,
  timeoutMs = 300_000,
  includeReasoning = false,
  providers = loadCatalog(),
  onProgress,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  auditLog,
}) {
  const session = hydrateSession(sessionId, { sessionsDir, providers, auditLog })
  if (!session) throw new Error(`subagent session not found: ${sessionId}`)
  const text = String(prompt || '').trim()
  if (!text) throw new Error('prompt 不能为空')
  appendUserMessageToProtocol(session.protocol, session.protocolMessages, text)
  return executeLoop(session, { maxTurns, timeoutMs, providers, onProgress, includeReasoning, healthStore, sessionsDir })
}

export function getAgentSession(sessionId, { sessionsDir = defaultSessionsDir() } = {}) {
  const id = String(sessionId || '').trim()
  const mem = sessions.get(id)
  if (mem) {
    return {
      sessionId: mem.id,
      ref: mem.ref,
      role: mem.role || '',
      fallbackFrom: mem.fallbackFrom || '',
      protocol: mem.protocol,
      cwd: mem.cwd,
      mode: mem.mode,
      allowCommands: mem.allowCommands,
      allowWeb: mem.allowWeb,
      mcpServers: Array.isArray(mem.mcpServers) ? mem.mcpServers : [],
      status: mem.status,
      currentTurn: mem.currentTurn || 0,
      maxTurns: mem.maxTurns || 30,
      lastTool: mem.lastTool || '',
      turnsCompleted: mem.toolTrace.length,
      filesModified: mergedFilesModified(mem),
      fileDiffs: mergedFileDiffs(mem),
      toolTrace: mem.toolTrace,
      worktree: mem.worktree || null,
      lastAnswer: mem.lastAnswer,
      lastError: mem.lastError,
      createdAt: mem.createdAt,
      updatedAt: mem.updatedAt,
    }
  }
  const raw = loadRawPersistedSession(id, sessionsDir)
  if (!raw) return null
  return {
    sessionId: raw.id,
    ref: raw.ref,
    role: String(raw.role || ''),
    fallbackFrom: String(raw.fallbackFrom || ''),
    protocol: raw.protocol,
    cwd: raw.cwd,
    mode: raw.mode,
    allowCommands: Boolean(raw.allowCommands),
    allowWeb: raw.allowWeb !== false,
    mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : [],
    status: raw.status,
    currentTurn: Number(raw.currentTurn) || 0,
    maxTurns: Number(raw.maxTurns) || 30,
    lastTool: String(raw.lastTool || ''),
    turnsCompleted: Array.isArray(raw.toolTrace) ? raw.toolTrace.length : 0,
    filesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
    fileDiffs: Array.isArray(raw.fileDiffs) ? raw.fileDiffs : [],
    toolTrace: Array.isArray(raw.toolTrace) ? raw.toolTrace : [],
    worktree: raw.worktree || null,
    lastAnswer: String(raw.lastAnswer || ''),
    lastError: String(raw.lastError || ''),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

export function listAgentSessions({ limit = 20, sessionsDir = defaultSessionsDir() } = {}) {
  const map = new Map()
  const activeFiles = new Set()
  if (existsSync(sessionsDir)) {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue
      const full = path.join(sessionsDir, f)
      activeFiles.add(full)
      try {
        const st = statSync(full)
        const cached = sessionSummaryCache.get(full)
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          map.set(cached.summary.sessionId, cached.summary)
          continue
        }
        const raw = JSON.parse(readFileSync(full, 'utf8'))
        if (raw?.id) {
          const summary = {
            sessionId: raw.id,
            ref: raw.ref,
            role: String(raw.role || ''),
            cwd: raw.cwd,
            mode: raw.mode,
            status: raw.status,
            currentTurn: Number(raw.currentTurn) || 0,
            maxTurns: Number(raw.maxTurns) || 30,
            lastTool: String(raw.lastTool || ''),
            isolated: Boolean(raw.worktree),
            worktreeStatus: String(raw.worktree?.status || ''),
            toolCalls: Array.isArray(raw.toolTrace) ? raw.toolTrace.length : 0,
            filesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
            updatedAt: Number(raw.updatedAt) || 0,
          }
          sessionSummaryCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, summary })
          map.set(raw.id, summary)
        }
      } catch {}
    }
  }
  const dirPrefix = sessionsDir.endsWith(path.sep) ? sessionsDir : `${sessionsDir}${path.sep}`
  for (const key of sessionSummaryCache.keys()) {
    if (key.startsWith(dirPrefix) && !activeFiles.has(key)) {
      sessionSummaryCache.delete(key)
    }
  }
  for (const s of sessions.values()) {
    map.set(s.id, {
      sessionId: s.id,
      ref: s.ref,
      role: s.role || '',
      cwd: s.cwd,
      mode: s.mode,
      status: s.status,
      currentTurn: s.currentTurn || 0,
      maxTurns: s.maxTurns || 30,
      lastTool: s.lastTool || '',
      isolated: Boolean(s.worktree),
      worktreeStatus: String(s.worktree?.status || ''),
      toolCalls: s.toolTrace.length,
      filesModified: mergedFilesModified(s),
      updatedAt: s.updatedAt,
    })
  }
  return [...map.values()]
    .sort((a, b) => {
      const aRun = a.status === 'running' ? 1 : 0
      const bRun = b.status === 'running' ? 1 : 0
      if (aRun !== bRun) return bRun - aRun
      return (b.updatedAt || 0) - (a.updatedAt || 0)
    })
    .slice(0, Math.max(1, limit))
}

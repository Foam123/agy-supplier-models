import { isTestRun, pluginDataPath } from './data_paths.mjs'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getEffectiveHealthEntry, loadHealthStore } from './health.mjs'
import { loadCatalog, publicCatalog } from './provider.mjs'

export function defaultExecutorRulePath() {
  return process.env.AGY_SUPPLIER_RULE_FILE
    || (isTestRun() ? pluginDataPath('rules', 'AGENTS.md') : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'rules', 'AGENTS.md'))
}

export function buildExecutorRuleMarkdown(mixCfg) {
  const ref = String(mixCfg?.orchestratorExecutor || '').trim()
  if (!ref) return ''
  const effort = EXECUTOR_REASONING_EFFORTS.has(String(mixCfg?.orchestratorExecutorReasoning || '').trim())
    ? String(mixCfg.orchestratorExecutorReasoning).trim()
    : ''
  const effortNote = effort ? `（思考强度：\`${effort}\`）` : ''
  const reasoningArg = effort ? `, reasoning: "${effort}"` : ''
  return [
    '# 外接执行模型自动委派规则（agy-supplier-models）',
    '',
    `用户已在左下角模型面板「外接执行」中指定默认第三方执行模型：\`${ref}\`${effortNote}。`,
    '',
    '执行规范：',
    `1. 对于需要扫描目录、阅读多个文件、检索代码、编写/修改代码或运行命令的任务，由你负责规划拆解与最终审核，并**主动优先**通过 MCP 服务 \`agy-supplier-models_supplier_models\` 的 \`supplier_agent_run\`（或多个独立子任务并发用 \`supplier_agent_start\` + \`supplier_agent_wait\` + \`supplier_agent_merge\`）将具体执行委派给 \`ref: "${ref}"\`（只读查看/调研传 \`mode: "read_only"\`，修改代码传 \`mode: "workspace_write"\`，需执行命令传 \`allowCommands: true\`，不传 \`cwd\` 默认跟随当前工作区${reasoningArg}）。`,
    '2. 简单事实问答、纯文字对话或单步闲聊可直接回答，无需强行委派。',
    '3. 若该模型冷却或调用失败，可先调 `supplier_list_models` 换用其他健康模型或回退原生工具，并在回复中简要说明。',
    '4. 防套娃：若当前环境无 `agy-supplier-models_supplier_models` MCP 工具或本身已处于受委派子任务，请直接完成本职工作。',
    '',
  ].join('\n')
}

export function syncExecutorRuleFile(mixCfg, rulePath = defaultExecutorRulePath()) {
  const content = buildExecutorRuleMarkdown(mixCfg)
  if (!content) {
    try { if (existsSync(rulePath)) unlinkSync(rulePath) } catch {}
    return { active: false, path: rulePath }
  }
  try {
    if (existsSync(rulePath) && readFileSync(rulePath, 'utf8') === content) {
      return { active: true, path: rulePath }
    }
  } catch {}
  mkdirSync(dirname(rulePath), { recursive: true })
  const tmp = `${rulePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, rulePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(rulePath, content, 'utf8')
  }
  return { active: true, path: rulePath }
}

export function defaultMixStore() {
  return process.env.AGY_SUPPLIER_MIX_STORE
    || pluginDataPath('mix-settings.json')
}

export function hostMixStorePath(host, baseMixStore = defaultMixStore()) {
  const clean = String(host || '').trim()
  if (!clean || clean.startsWith('-') || clean.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/.test(clean)) {
    return ''
  }
  return join(dirname(baseMixStore), 'hosts', clean, 'mix-settings.json')
}

export function loadHostMixConfig(host, baseMixStore = defaultMixStore()) {
  const storePath = hostMixStorePath(host, baseMixStore)
  if (!storePath || !existsSync(storePath)) return null
  return loadMixConfig(storePath)
}

export function saveHostMixConfig(host, patch = {}, baseMixStore = defaultMixStore()) {
  const storePath = hostMixStorePath(host, baseMixStore)
  if (!storePath) return null
  return saveMixConfig(patch, storePath, { skipRuleSync: true })
}

export function defaultHostConfigPath() {
  return process.env.AGY_HOST_CONFIG_PATH
    || join(homedir(), '.gemini', 'config', 'config.json')
}

export function defaultActiveWorkspacePath() {
  return process.env.AGY_SUPPLIER_ACTIVE_WORKSPACE_STORE
    || pluginDataPath('active-workspace.json')
}

export function defaultActiveConversationPath() {
  return process.env.AGY_SUPPLIER_ACTIVE_CONVERSATION_STORE
    || pluginDataPath('active-conversation.json')
}

export function defaultActiveBindingsPath() {
  return process.env.AGY_SUPPLIER_ACTIVE_BINDINGS_STORE
    || join(dirname(defaultActiveConversationPath()), 'active-bindings.json')
}

const MAX_ACTIVE_BINDINGS = 40

function normalizeWorkspaceKey(raw) {
  let clean = String(raw || '').trim()
  if (!clean) return ''
  if (/^file:\/\//i.test(clean)) {
    try {
      clean = decodeURIComponent(clean.replace(/^file:\/\/\/?/i, ''))
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(clean)) clean = clean.slice(1)
    } catch {}
  }
  clean = clean.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? clean.toLowerCase() : clean
}

function readActiveBindings(storePath = defaultActiveBindingsPath()) {
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'))
    return {
      byConversation: parsed?.byConversation && typeof parsed.byConversation === 'object' && !Array.isArray(parsed.byConversation)
        ? parsed.byConversation
        : {},
      byWorkspace: parsed?.byWorkspace && typeof parsed.byWorkspace === 'object' && !Array.isArray(parsed.byWorkspace)
        ? parsed.byWorkspace
        : {},
    }
  } catch {
    return { byConversation: {}, byWorkspace: {} }
  }
}

function pruneBindingsMap(mapObj, limit = MAX_ACTIVE_BINDINGS) {
  const entries = Object.entries(mapObj)
    .filter(([, v]) => v && typeof v === 'object')
    .sort((a, b) => (Date.parse(b[1]?.updatedAt || '') || 0) - (Date.parse(a[1]?.updatedAt || '') || 0))
    .slice(0, limit)
  return Object.fromEntries(entries)
}

export function recordConversationWorkspace({ conversationId, cwd } = {}, storePath = defaultActiveBindingsPath()) {
  const cid = normalizeConversationId(conversationId)
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : ''
  const wsKey = normalizeWorkspaceKey(cleanCwd)
  if (!cid || !wsKey) return false
  const data = readActiveBindings(storePath)
  const prevConv = data.byConversation[cid]
  const prevWs = data.byWorkspace[wsKey]
  const nowIso = new Date().toISOString()
  if (prevConv?.cwd === cleanCwd && prevWs?.conversationId === cid) {
    const prevTs = Math.min(Date.parse(prevConv?.updatedAt || '') || 0, Date.parse(prevWs?.updatedAt || '') || 0)
    if (prevTs > 0 && Date.now() - prevTs < 30_000) return false
  }
  data.byConversation[cid] = { cwd: cleanCwd, updatedAt: nowIso }
  data.byWorkspace[wsKey] = { conversationId: cid, cwd: cleanCwd, updatedAt: nowIso }
  const payload = JSON.stringify({
    byConversation: pruneBindingsMap(data.byConversation),
    byWorkspace: pruneBindingsMap(data.byWorkspace),
  }, null, 2)
  const dir = dirname(storePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, storePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(storePath, payload, 'utf8')
  }
  return true
}

export function resolveConversationForWorkspace(cwd, storePath = defaultActiveBindingsPath(), { maxAgeMs = 24 * 60 * 60_000 } = {}) {
  const wsKey = normalizeWorkspaceKey(cwd)
  if (!wsKey) return ''
  const entry = readActiveBindings(storePath).byWorkspace[wsKey]
  const cid = normalizeConversationId(entry?.conversationId)
  if (!cid) return ''
  if (maxAgeMs > 0 && entry?.updatedAt) {
    const ts = Date.parse(entry.updatedAt)
    if (Number.isFinite(ts) && Date.now() - ts > maxAgeMs) return ''
  }
  return cid
}

export function resolveWorkspaceForConversation(conversationId, storePath = defaultActiveBindingsPath(), { maxAgeMs = 24 * 60 * 60_000 } = {}) {
  const cid = normalizeConversationId(conversationId)
  if (!cid) return ''
  const entry = readActiveBindings(storePath).byConversation[cid]
  const cwd = typeof entry?.cwd === 'string' ? entry.cwd.trim() : ''
  if (!cwd) return ''
  if (maxAgeMs > 0 && entry?.updatedAt) {
    const ts = Date.parse(entry.updatedAt)
    if (Number.isFinite(ts) && Date.now() - ts > maxAgeMs) return ''
  }
  return cwd
}

// A conversation counts as "active" if the PreInvocation hook / injector touched its binding recently.
export const IMPLICIT_CONVERSATION_ACTIVE_WINDOW_MS = 15 * 60_000

export function listRecentConversations({
  bindingsPath = defaultActiveBindingsPath(),
  activeConversationPath = defaultActiveConversationPath(),
  windowMs = IMPLICIT_CONVERSATION_ACTIVE_WINDOW_MS,
  now = Date.now(),
} = {}) {
  const out = new Map()
  const fresh = ts => windowMs <= 0 || (ts > 0 && now - ts <= windowMs)
  for (const [rawId, v] of Object.entries(readActiveBindings(bindingsPath).byConversation)) {
    const id = normalizeConversationId(rawId)
    const ts = Date.parse(v?.updatedAt || '') || 0
    if (!id || !fresh(ts)) continue
    const cwd = typeof v?.cwd === 'string' ? v.cwd.trim() : ''
    out.set(id, { conversationId: id, cwd, wsKey: normalizeWorkspaceKey(cwd), updatedAt: ts })
  }
  try {
    const raw = JSON.parse(readFileSync(activeConversationPath, 'utf8'))
    const id = normalizeConversationId(raw?.conversationId)
    const ts = Date.parse(raw?.updatedAt || '') || 0
    if (id && fresh(ts) && !out.has(id)) out.set(id, { conversationId: id, cwd: '', wsKey: '', updatedAt: ts })
  } catch {}
  return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

// Resolve the owning conversation when the caller did not pass conversationId.
// Never guesses when several conversations are active at once (in the same workspace, or globally
// when no cwd is known): returns { conversationId: '', ambiguous: true, candidates } instead.
export function resolveImplicitConversation({
  cwd = '',
  bindingsPath = defaultActiveBindingsPath(),
  activeConversationPath = defaultActiveConversationPath(),
  windowMs = IMPLICIT_CONVERSATION_ACTIVE_WINDOW_MS,
  now = Date.now(),
} = {}) {
  const recent = listRecentConversations({ bindingsPath, activeConversationPath, windowMs, now })
  const wsKey = normalizeWorkspaceKey(cwd)
  if (wsKey) {
    const same = recent.filter(r => r.wsKey === wsKey)
    if (same.length === 1) {
      return { conversationId: same[0].conversationId, ambiguous: false, source: 'workspace', candidates: [same[0].conversationId] }
    }
    if (same.length > 1) {
      return { conversationId: '', ambiguous: true, source: 'workspace', candidates: same.map(r => r.conversationId) }
    }
    const bound = resolveConversationForWorkspace(cwd, bindingsPath)
    if (bound) return { conversationId: bound, ambiguous: false, source: 'workspace-binding', candidates: [bound] }
  }
  if (recent.length > 1) {
    return { conversationId: '', ambiguous: true, source: 'global', candidates: recent.map(r => r.conversationId) }
  }
  const single = recent[0]?.conversationId || loadActiveConversation(activeConversationPath)
  return { conversationId: single, ambiguous: false, source: 'global', candidates: single ? [single] : [] }
}

export function readHostPermissions(configPath = defaultHostConfigPath()) {
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))
    const us = raw?.userSettings && typeof raw.userSettings === 'object' ? raw.userSettings : {}
    const permissionPreset = String(us.permissionPreset || '')
    const nonWorkspaceFileAccessPolicy = String(us.nonWorkspaceFileAccessPolicy || '')
    const isTurbo = permissionPreset === 'AGENT_PERMISSION_PRESET_TURBO'
    const allowExternalPaths = isTurbo || nonWorkspaceFileAccessPolicy === 'AGENT_SETTING_POLICY_ALLOW'
    return { permissionPreset, nonWorkspaceFileAccessPolicy, isTurbo, allowExternalPaths }
  } catch {
    return { permissionPreset: '', nonWorkspaceFileAccessPolicy: '', isTurbo: false, allowExternalPaths: false }
  }
}

export function loadActiveWorkspace(storePath = defaultActiveWorkspacePath()) {
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'))
    return typeof parsed?.cwd === 'string' ? parsed.cwd.trim() : ''
  } catch {
    return ''
  }
}

export function saveActiveWorkspace(cwd, storePath = defaultActiveWorkspacePath()) {
  const clean = typeof cwd === 'string' ? cwd.trim() : ''
  if (loadActiveWorkspace(storePath) === clean) return clean
  const dir = dirname(storePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify({ cwd: clean, updatedAt: new Date().toISOString() }, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, storePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(storePath, payload, 'utf8')
  }
  return clean
}

const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/

export function normalizeConversationId(raw) {
  const clean = String(raw || '').trim()
  return VALID_CONVERSATION_ID_RE.test(clean) ? clean : ''
}

export function loadActiveConversation(storePath = defaultActiveConversationPath(), { maxAgeMs = 30 * 60_000 } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'))
    const cid = normalizeConversationId(parsed?.conversationId)
    if (!cid) return ''
    if (maxAgeMs > 0 && parsed?.updatedAt) {
      const ts = Date.parse(parsed.updatedAt)
      if (Number.isFinite(ts) && Date.now() - ts > maxAgeMs) return ''
    }
    return cid
  } catch {
    return ''
  }
}

export function saveActiveConversation(conversationId, storePath = defaultActiveConversationPath()) {
  const clean = normalizeConversationId(conversationId)
  if (!clean) return ''
  const dir = dirname(storePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify({ conversationId: clean, updatedAt: new Date().toISOString() }, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, storePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(storePath, payload, 'utf8')
  }
  return clean
}

const CHAT_TOOLS_MODES = new Set(['off', 'web_readonly', 'full'])
export const EXECUTOR_REASONING_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
export const DEFAULT_MAX_CHAT_TOOL_TURNS = 30
export const MAX_CHAT_TOOL_TURNS_CEILING = 100
export const UNLIMITED_CHAT_TOOL_TURNS = -1

export function normalizeExecutorReasoning(raw) {
  const clean = String(raw || '').trim()
  return EXECUTOR_REASONING_EFFORTS.has(clean) ? clean : ''
}

export function pickMixConfigPatch(data) {
  if (!data || typeof data !== 'object') return {}
  return {
    ...(typeof data.blindReviewMix === 'boolean' ? { blindReviewMix: data.blindReviewMix } : {}),
    ...(typeof data.swarmMix === 'boolean' ? { swarmMix: data.swarmMix } : {}),
    ...(typeof data.teamworkMix === 'boolean' ? { teamworkMix: data.teamworkMix } : {}),
    ...(typeof data.teamworkLead === 'string' ? { teamworkLead: data.teamworkLead } : {}),
    ...(Array.isArray(data.teamworkPreferred) ? { teamworkPreferred: data.teamworkPreferred } : {}),
    ...(data.teamworkRoles && typeof data.teamworkRoles === 'object' && !Array.isArray(data.teamworkRoles) ? { teamworkRoles: data.teamworkRoles } : {}),
    ...(typeof data.advisorEnabled === 'boolean' ? { advisorEnabled: data.advisorEnabled } : {}),
    ...(typeof data.advisorRef === 'string' ? { advisorRef: data.advisorRef } : {}),
    ...(typeof data.advisorReasoning === 'string' ? { advisorReasoning: data.advisorReasoning } : {}),
    ...(data.advisorMaxUses !== undefined ? { advisorMaxUses: data.advisorMaxUses } : {}),
    ...(typeof data.advisorFallbackPolicy === 'string' ? { advisorFallbackPolicy: data.advisorFallbackPolicy } : {}),
    ...(Array.isArray(data.advisorFallbackAllowlist) ? { advisorFallbackAllowlist: data.advisorFallbackAllowlist } : {}),
    ...(typeof data.enableAskMain === 'boolean' ? { enableAskMain: data.enableAskMain } : {}),
    ...(data.contextWindows && typeof data.contextWindows === 'object' && !Array.isArray(data.contextWindows) ? { contextWindows: data.contextWindows } : {}),
    ...(data.chatToolsMode ? { chatToolsMode: String(data.chatToolsMode) } : {}),
    ...(data.maxChatToolTurns !== undefined ? { maxChatToolTurns: data.maxChatToolTurns } : {}),
    ...(typeof data.defaultWorkspace === 'string' ? { defaultWorkspace: data.defaultWorkspace } : {}),
    ...(typeof data.followHostPermissions === 'boolean' ? { followHostPermissions: data.followHostPermissions } : {}),
    ...(typeof data.allowExternalPaths === 'boolean' ? { allowExternalPaths: data.allowExternalPaths } : {}),
    ...(typeof data.orchestratorWorktree === 'boolean' ? { orchestratorWorktree: data.orchestratorWorktree } : {}),
    ...(typeof data.orchestratorPlanner === 'string' ? { orchestratorPlanner: data.orchestratorPlanner } : {}),
    ...(typeof data.orchestratorExecutor === 'string' ? { orchestratorExecutor: data.orchestratorExecutor } : {}),
    ...(typeof data.orchestratorExecutorReasoning === 'string' ? { orchestratorExecutorReasoning: data.orchestratorExecutorReasoning } : {}),
    ...(Array.isArray(data.blindReviewPreferred) ? { blindReviewPreferred: data.blindReviewPreferred } : {}),
    ...(Array.isArray(data.swarmPreferred) ? { swarmPreferred: data.swarmPreferred } : {}),
    ...(Array.isArray(data.excludeFromAutoMix) ? { excludeFromAutoMix: data.excludeFromAutoMix } : {}),
    ...(Array.isArray(data.mcpServers) ? { mcpServers: data.mcpServers } : {}),
    ...(typeof data.hideMenuControls === 'boolean' ? { hideMenuControls: data.hideMenuControls } : {}),
    ...(typeof data.autoOpenWorkerDrawer === 'boolean' ? { autoOpenWorkerDrawer: data.autoOpenWorkerDrawer } : {}),
  }
}

export function clampChatToolTurns(raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  if (raw === -1 || raw === '-1' || String(raw).trim().toLowerCase() === 'unlimited') return UNLIMITED_CHAT_TOOL_TURNS
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return 0
  return Math.max(1, Math.min(MAX_CHAT_TOOL_TURNS_CEILING, Math.floor(n)))
}

export function clampAdvisorMaxUses(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isFinite(n)) return undefined
  return Math.max(0, Math.min(10, Math.floor(n)))
}

function cleanRefList(raw) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map(s => String(s || '').trim()).filter(Boolean))]
}

function cleanRoleMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const role = String(k || '').trim().slice(0, 40)
    const ref = String(v || '').trim().slice(0, 160)
    if (role && ref) out[role] = ref
    if (Object.keys(out).length >= 16) break
  }
  return out
}

function cleanContextWindowMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().slice(0, 160)
    const n = Number(v)
    if (key && Number.isFinite(n) && n >= 4096) {
      out[key] = Math.min(4_000_000, Math.floor(n))
    }
    if (Object.keys(out).length >= 64) break
  }
  return out
}

export function normalizeMixConfig(raw) {
  const mode = String(raw?.chatToolsMode || '').trim()
  const blindReviewPreferred = cleanRefList(raw?.blindReviewPreferred)
  const swarmPreferred = cleanRefList(raw?.swarmPreferred)
  const teamworkPreferred = cleanRefList(raw?.teamworkPreferred)
  const teamworkRoles = cleanRoleMap(raw?.teamworkRoles)
  const contextWindows = cleanContextWindowMap(raw?.contextWindows)
  const teamworkLead = typeof raw?.teamworkLead === 'string' ? raw.teamworkLead.trim().slice(0, 160) : ''
  const advisorRef = typeof raw?.advisorRef === 'string' ? raw.advisorRef.trim().slice(0, 160) : ''
  const advisorReasoning = normalizeExecutorReasoning(raw?.advisorReasoning)
  const advisorMaxUses = clampAdvisorMaxUses(raw?.advisorMaxUses)
  const advisorFallbackPolicy = ['strict', 'same_provider', 'allowlist', 'auto'].includes(String(raw?.advisorFallbackPolicy || '').trim().toLowerCase())
    ? String(raw?.advisorFallbackPolicy).trim().toLowerCase()
    : ''
  const advisorFallbackAllowlist = cleanRefList(raw?.advisorFallbackAllowlist)
  const excludeFromAutoMix = cleanRefList(raw?.excludeFromAutoMix)
  const mcpServers = cleanRefList(raw?.mcpServers)
  const maxChatToolTurns = clampChatToolTurns(raw?.maxChatToolTurns)
  const defaultWorkspace = typeof raw?.defaultWorkspace === 'string' ? raw.defaultWorkspace.trim() : ''
  const orchestratorPlanner = typeof raw?.orchestratorPlanner === 'string' ? raw.orchestratorPlanner.trim() : ''
  const orchestratorExecutor = typeof raw?.orchestratorExecutor === 'string' ? raw.orchestratorExecutor.trim() : ''
  const orchestratorExecutorReasoning = normalizeExecutorReasoning(raw?.orchestratorExecutorReasoning)
  return {
    blindReviewMix: Boolean(raw?.blindReviewMix),
    swarmMix: Boolean(raw?.swarmMix),
    ...(raw?.teamworkMix ? { teamworkMix: true } : {}),
    chatToolsMode: CHAT_TOOLS_MODES.has(mode) ? mode : 'web_readonly',
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
    ...(typeof raw?.followHostPermissions === 'boolean' ? { followHostPermissions: raw.followHostPermissions } : {}),
    ...(typeof raw?.allowExternalPaths === 'boolean' ? { allowExternalPaths: raw.allowExternalPaths } : {}),
    ...(typeof raw?.orchestratorWorktree === 'boolean' ? { orchestratorWorktree: raw.orchestratorWorktree } : {}),
    ...(orchestratorPlanner ? { orchestratorPlanner } : {}),
    ...(orchestratorExecutor ? { orchestratorExecutor } : {}),
    ...(orchestratorExecutorReasoning ? { orchestratorExecutorReasoning } : {}),
    ...(teamworkLead ? { teamworkLead } : {}),
    ...(teamworkPreferred.length ? { teamworkPreferred } : {}),
    ...(Object.keys(teamworkRoles).length ? { teamworkRoles } : {}),
    ...(typeof raw?.advisorEnabled === 'boolean' ? { advisorEnabled: raw.advisorEnabled } : {}),
    ...(advisorRef ? { advisorRef } : {}),
    ...(advisorReasoning ? { advisorReasoning } : {}),
    ...(advisorMaxUses !== undefined ? { advisorMaxUses } : {}),
    ...(advisorFallbackPolicy ? { advisorFallbackPolicy } : {}),
    ...(advisorFallbackAllowlist.length ? { advisorFallbackAllowlist } : {}),
    ...(typeof raw?.enableAskMain === 'boolean' ? { enableAskMain: raw.enableAskMain } : {}),
    ...(Object.keys(contextWindows).length ? { contextWindows } : {}),
    ...(maxChatToolTurns ? { maxChatToolTurns } : {}),
    ...(defaultWorkspace ? { defaultWorkspace } : {}),
    ...(blindReviewPreferred.length ? { blindReviewPreferred } : {}),
    ...(swarmPreferred.length ? { swarmPreferred } : {}),
    ...(excludeFromAutoMix.length ? { excludeFromAutoMix } : {}),
    ...(mcpServers.length ? { mcpServers } : {}),
    ...(typeof raw?.hideMenuControls === 'boolean' ? { hideMenuControls: raw.hideMenuControls } : {}),
    ...(typeof raw?.autoOpenWorkerDrawer === 'boolean' ? { autoOpenWorkerDrawer: raw.autoOpenWorkerDrawer } : {}),
  }
}

export function resolveEffectivePermissions(mixCfg, { hostConfigPath = defaultHostConfigPath() } = {}) {
  const host = readHostPermissions(hostConfigPath)
  const followHostPermissions = mixCfg?.followHostPermissions !== false
  const allowExternalPaths = Boolean(mixCfg?.allowExternalPaths) || (followHostPermissions && host.allowExternalPaths)
  const isolateWorktree = mixCfg?.orchestratorWorktree !== false
  const planner = typeof mixCfg?.orchestratorPlanner === 'string' ? mixCfg.orchestratorPlanner.trim() : ''
  const executor = typeof mixCfg?.orchestratorExecutor === 'string' ? mixCfg.orchestratorExecutor.trim() : ''
  const executorReasoning = normalizeExecutorReasoning(mixCfg?.orchestratorExecutorReasoning)
  const mcpServers = cleanRefList(mixCfg?.mcpServers)
  return { host, followHostPermissions, allowExternalPaths, isolateWorktree, planner, executor, executorReasoning, mcpServers }
}

export function loadMixConfig(storePath = defaultMixStore()) {
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'))
    return normalizeMixConfig(parsed)
  } catch {
    return normalizeMixConfig(null)
  }
}

export function saveMixConfig(patch = {}, storePath = defaultMixStore(), { rulePath, skipRuleSync = false } = {}) {
  const prev = loadMixConfig(storePath)
  const next = normalizeMixConfig({
    ...prev,
    ...(typeof patch === 'object' && patch ? patch : {}),
    updatedAt: new Date().toISOString(),
  })
  const dir = dirname(storePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(next, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, storePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(storePath, payload, 'utf8')
  }
  if (!skipRuleSync && (rulePath || storePath === defaultMixStore())) {
    try { syncExecutorRuleFile(next, rulePath || defaultExecutorRulePath()) } catch {}
  }
  return next
}

export function pruneOrphanMixSettings(catalog = [], storePath = defaultMixStore()) {
  const activeProviderIds = new Set(
    (Array.isArray(catalog) ? catalog : [])
      .map(p => String(p?.id || '').trim())
      .filter(Boolean),
  )
  if (!activeProviderIds.size || !existsSync(storePath)) return { removed: 0 }
  const cur = loadMixConfig(storePath)
  const isOrphanRef = ref => {
    const s = String(ref || '')
    const sep = s.indexOf('::')
    return sep > 0 && !activeProviderIds.has(s.slice(0, sep))
  }
  const patch = {}
  let removed = 0

  if (cur.contextWindows && typeof cur.contextWindows === 'object') {
    const nextCw = {}
    let cwRemoved = 0
    for (const [k, v] of Object.entries(cur.contextWindows)) {
      if (isOrphanRef(k)) { cwRemoved++; continue }
      nextCw[k] = v
    }
    if (cwRemoved > 0) { patch.contextWindows = nextCw; removed += cwRemoved }
  }

  for (const listKey of ['blindReviewPreferred', 'swarmPreferred', 'teamworkPreferred', 'excludeFromAutoMix']) {
    const arr = Array.isArray(cur[listKey]) ? cur[listKey] : null
    if (!arr) continue
    const nextArr = arr.filter(r => !isOrphanRef(r))
    if (nextArr.length !== arr.length) {
      patch[listKey] = nextArr
      removed += arr.length - nextArr.length
    }
  }

  if (cur.teamworkRoles && typeof cur.teamworkRoles === 'object') {
    const nextRoles = {}
    let roleRemoved = 0
    for (const [role, ref] of Object.entries(cur.teamworkRoles)) {
      if (isOrphanRef(ref)) { roleRemoved++; continue }
      nextRoles[role] = ref
    }
    if (roleRemoved > 0) { patch.teamworkRoles = nextRoles; removed += roleRemoved }
  }

  for (const strKey of ['teamworkLead', 'orchestratorPlanner', 'orchestratorExecutor', 'advisorRef']) {
    if (cur[strKey] && isOrphanRef(cur[strKey])) {
      patch[strKey] = ''
      removed++
    }
  }

  if (removed > 0) {
    saveMixConfig(patch, storePath, { skipRuleSync: !('orchestratorExecutor' in patch) })
  }
  return { removed }
}

export function buildMixPolicyMessage(mixConfig, catalog = loadCatalog(), healthData = loadHealthStore()) {
  const cfg = normalizeMixConfig(mixConfig)
  if (!cfg.blindReviewMix && !cfg.swarmMix && !cfg.teamworkMix) return ''

  const now = Date.now()
  const pub = publicCatalog(catalog)
  const allRefs = new Set(pub.flatMap(p => p.models.map(m => m.ref)))
  const excludedSet = new Set((cfg.excludeFromAutoMix || []).filter(r => allRefs.has(r)))
  const autoPub = pub
    .map(p => ({ ...p, models: p.models.filter(m => !excludedSet.has(m.ref)) }))
    .filter(p => p.models.length > 0)
  const manualOnlyRefs = (cfg.excludeFromAutoMix || []).filter(r => allRefs.has(r))

  const formatModel = m => {
    const h = healthData?.[m.ref]
    const eff = getEffectiveHealthEntry(m.ref, healthData, { now })
    if (eff.cooling) {
      const desc = eff.humanRemaining || `约${Math.max(1, Math.ceil(eff.remainingMs / 60_000))}分钟后恢复`
      return `${m.model} (${m.ref}) [冷却中，${desc}，优先避开]`
    }
    if (h?.ewmaMs > 0) {
      return `${m.model} (${m.ref}) [~${Math.round(h.ewmaMs / 100) / 10}s]`
    }
    return `${m.model} (${m.ref})`
  }
  const modelLines = autoPub.length
    ? autoPub.map(p => `- ${p.name} [${p.protocol}]: ${p.models.map(formatModel).join(', ')}`).join('\n')
    : '- 当前未检测到可自动调度的第三方模型（可先用 supplier_list_models 复查）。'

  const validBlind = (cfg.blindReviewPreferred || []).filter(r => allRefs.has(r) && !excludedSet.has(r))
  const validSwarm = (cfg.swarmPreferred || []).filter(r => allRefs.has(r) && !excludedSet.has(r))
  const validTeamwork = (cfg.teamworkPreferred || []).filter(r => allRefs.has(r) && !excludedSet.has(r))
  const validTeamworkRoles = Object.entries(cfg.teamworkRoles || {}).filter(([, r]) => allRefs.has(r))

  const lines = [
    '[供应商混合协作策略已开启 — 主力模型自主调度指令]',
    `当前开关状态：多模型并发盲评混合第三方=${cfg.blindReviewMix ? '开启' : '关闭'}；蜂群模式混合启用第三方=${cfg.swarmMix ? '开启' : '关闭'}；团队协作(/teamwork)混合第三方=${cfg.teamworkMix ? '开启' : '关闭'}。`,
    '调度权全权交给当前主力模型自行判断，无需向用户逐一询问具体模型或分工。',
    '',
    '可用第三方供应商模型清单：',
    modelLines,
    ...(manualOnlyRefs.length ? [`仅手动点名可用（已移出自动调度）：${manualOnlyRefs.join(', ')}`] : []),
    '',
    '自主协作规则：',
  ]

  let ruleNum = 1
  if (cfg.blindReviewMix) {
    lines.push(
      `${ruleNum++}. 【并发盲评混合启用】面对复杂架构设计、Code Review、疑难排障、多方案权衡、高风险改动或对比评审类请求时，请主动从中挑选 2–3 个互补的第三方模型，调用 \`supplier_parallel\` 并发盲评（或 \`supplier_ask\` 专项对照），交叉去重后由你做最终裁决并落盘。简单事实问答或单行机械操作无需强行触发。`,
    )
    if (validBlind.length) {
      lines.push(
        `  - 【盲评首选优先级】优先按顺序选用健康未冷却模型：${validBlind.map((r, i) => `${i + 1}) ${r}`).join(' → ')}（遇冷却/故障顺延，数量不足再从其余可用池补位）。`,
      )
    }
  }
  if (cfg.swarmMix) {
    lines.push(
      `${ruleNum++}. 【蜂群模式混合启用】执行 /swarm（蜂群）、多智能体并行开发或 run_workflow 编排时，请主动采用「Gemini 原生智能体 + 第三方模型」混合编排：根据子任务性质自主将适合的模型分派给 \`supplier_agent_run\`（只读审计用 mode="read_only"，独立编码与单测用 mode="workspace_write" 并按需开启 allowCommands=true，严格避免与原生工人并发编辑同一批文件）或用 \`supplier_parallel\` 做阶段交叉验收，无需用户手动指定模型分工。`,
    )
    if (validSwarm.length) {
      lines.push(
        `  - 【蜂群首选优先级】优先按顺序分派健康未冷却模型：${validSwarm.map((r, i) => `${i + 1}) ${r}`).join(' → ')}（遇冷却/故障顺延，按子任务复杂度按需补位）。`,
      )
    }
  }
  if (cfg.teamworkMix) {
    lines.push(
      `${ruleNum++}. 【团队协作(/teamwork)混合启用】当用户调用 /teamwork 或发起多智能体团队任务且希望纳入第三方内部工人（或当场通过 \`[lead=...]\` / \`[workers=...]\` / \`[team=角色:模型,...]\` / 自然语言指认了具体模型分工）时，请由你亲自担任 Team Lead（勿盲目交由封闭黑盒内置子智能体导致无法指认模型），按「简短访谈确认范围与模型分工（带 \`[skip-interview]\` 则跳过）→ 同轮并发 \`supplier_agent_start\`（写任务开 \`isolateWorktree: true\`，可与原生 \`invoke_subagent\` 混合）→ \`supplier_agent_wait\` / \`supplier_agent_continue\` → 可选 \`supplier_parallel\` 交叉审查 → \`supplier_agent_merge\` 先 dryRun 预检后合入 → 最终验证」推进。用户当场指认的模型/角色拥有最高优先级。`,
    )
    if (validTeamworkRoles.length) {
      lines.push(
        `  - 【团队默认角色指认】${validTeamworkRoles.map(([role, r]) => `${role} → ${r}`).join('；')}（用户当场指认优先覆盖）。`,
      )
    }
    if (validTeamwork.length) {
      lines.push(
        `  - 【团队工人优先序】优先按顺序分派健康未冷却模型：${validTeamwork.map((r, i) => `${i + 1}) ${r}`).join(' → ')}（遇冷却/故障顺延）。`,
      )
    }
    if (cfg.teamworkLead && allRefs.has(cfg.teamworkLead)) {
      lines.push(`  - 【直连默认团队总管】${cfg.teamworkLead}（聊天框直连 /teamwork 时默认使用，可被 \`[lead=...]\` 覆盖）。`)
    }
  }
  const roleAdvRef = cfg.teamworkRoles?.['顾问'] || cfg.teamworkRoles?.advisor || cfg.teamworkRoles?.Advisor || ''
  const effAdvRef = cfg.advisorEnabled === false ? '' : (cfg.advisorRef || roleAdvRef)
  const effAdvSrc = cfg.advisorEnabled === false ? '已关闭' : (cfg.advisorRef ? '独立覆盖' : (roleAdvRef ? '继承「顾问」角色' : '未配置'))
  const effAdvUses = Number.isFinite(Number(cfg.advisorMaxUses)) ? Number(cfg.advisorMaxUses) : 3
  const effAdvPolicy = ['strict', 'same_provider', 'allowlist', 'auto'].includes(String(cfg.advisorFallbackPolicy || ''))
    ? cfg.advisorFallbackPolicy
    : 'strict（继承/默认）'
  const advAllowText = Array.isArray(cfg.advisorFallbackAllowlist) && cfg.advisorFallbackAllowlist.length
    ? `，有序降级白名单=${cfg.advisorFallbackAllowlist.join(' → ')}`
    : ''
  lines.push(`工人内置顾问（ask_advisor）：${effAdvRef && effAdvUses > 0 ? `${effAdvRef}（来源：${effAdvSrc}，上限 ${effAdvUses} 次，思考=${cfg.advisorReasoning || 'high'}，顾问降级策略=${effAdvPolicy}${advAllowText}）` : `未启用（${effAdvSrc}）`}。派发复杂/写代码工人时默认省略 \`advisorRef\` 以继承用户配置，无明确理由切勿批量传 \`"none"\`。`)
  lines.push('MCP 调用护栏：调用 `supplier_*` 工具必须通过 `call_mcp_tool`（ServerName=`"agy-supplier-models_supplier_models"`）；多文件审查/开发请用 `supplier_agent_start` 并省略 `timeoutMs` 与 `maxTurns`（默认 30 分钟+180s 活跃滑动超时+软收尾，切勿传 180000 短超时）；纯代码只读审计或无需外部 MCP 时务必显式传 `mcpServers: []` 以减轻上下文负担；同一时间最多运行 1 个 `codex/*` 重型工人（同额度组超出并发会自动进入 `queued` 排队），显式指定模型传 `autoFallback: false` 时绝不静默切换；`supplier_agent_wait` 默认采用 `detail="compact"` 轻量回包（运行中不重复传 `fileDiffs`，已完成/求助返回完整交付，排障按需调 `supplier_agent_status` 或 `detail="full"`），且默认启用 `wakeOnAdvisor: true` 遇 `waiting_advisor` 立即唤醒；若返回 `incompleteIds` / `status: "incomplete"` 表示收尾报告缺失或含原始标记（已保留完整上下文与工作树），请调 `supplier_agent_continue({ disableTools: true })` 补交报告；运行中需纠偏、加需求或提醒停止调研收尾，请优先调 `supplier_agent_message`（`priority="high"` 或 `"wrap_up"`）无需取消；若 `timedOut=true` 仅代表 150s 分片心跳、不代表卡死——健康推进请继续 wait；仅长期停滞（`idleSec≥120s`）或明显跑偏时再调 `supplier_agent_cancel({ requestSummary: true, async: true })`；批量续跑多个工人务必传 `supplier_agent_continue({ ..., async: true })` 后统一 wait。')
  lines.push('防套娃约束：若当前你本身已处于单轮受委派子任务或无 MCP 工具的精简环境，请直接完成本职工作，勿做无意义递归调用。')
  return lines.join('\n')
}

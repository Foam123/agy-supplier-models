import {
  cancelSupplierAgent,
  continueSupplierAgent,
  defaultLiveAsksDir,
  defaultSessionsDir,
  getAgentSession,
  isAgentFallbackEligible,
  listAgentSessions,
  mergeSupplierAgentWorktree,
  pauseAndSummarizeSupplierAgent,
  saveLiveAskRecord,
  sendSupplierAgentMessage,
  startSupplierAgent,
  summarizeWorkerDiagnostics,
  waitSupplierAgents,
} from './agent.mjs'
import { normalizeToolArgs } from './agent_tools.mjs'
import { defaultHealthStore, getEffectiveHealthEntry, loadHealthStore, pickFallbackModel, recordFailure, recordSuccess } from './health.mjs'
import { inferContextWindow, loadCatalog, publicCatalog, redactText, resolveModelRef, streamCompletion } from './provider.mjs'

const TEAMWORK_CMD_RE = /^\/?teamwork(?:\s|$|\[)/i
const TEAMWORK_EXIT_RE = /^\/?(?:teamwork-exit|exit-teamwork|teamwork\s+(?:off|exit|stop))(?:\s|$)/i
const ALLOWED_REASONING = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])

const WELL_KNOWN_WORKER_NUMBERS = [
  ['deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek'],
  ['minimax-m4', 'm4'],
  ['minimax-m3.1-flash', 'minimax-m3', 'm3.1'],
]

function flattenPublicModels(providers = []) {
  const pub = publicCatalog(providers)
  const list = []
  for (const p of pub) {
    for (const m of (p.models || [])) {
      list.push({
        ref: m.ref,
        model: m.model,
        providerId: p.id,
        providerName: p.name,
        protocol: p.protocol,
        reasoningEfforts: Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : [],
      })
    }
  }
  return list
}

function isCooling(ref, healthData, now = Date.now()) {
  const h = healthData?.[ref]
  return Boolean(h && h.cooldownUntil > now)
}

function sortByHealth(items, healthData, now = Date.now()) {
  return [...items].sort((a, b) => {
    const ca = isCooling(a.ref, healthData, now) ? 1 : 0
    const cb = isCooling(b.ref, healthData, now) ? 1 : 0
    if (ca !== cb) return ca - cb
    const ea = healthData?.[a.ref]?.ewmaMs || 999999
    const eb = healthData?.[b.ref]?.ewmaMs || 999999
    return ea - eb
  })
}

export function resolveTeamModelRef(query, providers = loadCatalog(), { healthData = null, excludeRefs = null } = {}) {
  const raw = String(query || '').trim().replace(/^["'`]+|["'`]+$/g, '')
  if (!raw) return { ok: false, ref: '', error: '模型名称不能为空', candidates: [] }

  // 1. Exact or provider.mjs canonical resolution
  try {
    const resolved = resolveModelRef(raw, providers)
    const ref = `${resolved.id}::${resolved.model}`
    return { ok: true, ref, model: resolved.model, provider: resolved.name || resolved.id }
  } catch {}

  const all = flattenPublicModels(providers)
  if (!all.length) return { ok: false, ref: '', error: '当前没有可用的第三方供应商模型', candidates: [] }
  const health = healthData || {}
  const now = Date.now()
  const pool = excludeRefs?.size ? all.filter(m => !excludeRefs.has(m.ref)) : all
  const searchPool = pool.length ? pool : all

  const lower = raw.toLowerCase()

  // 2. Worker shorthand: 内部工人1 / 工人1 / worker1 / #1
  const workerNumMatch = /^(?:内部工人|工人|worker|w|#)\s*([1-9]\d*)$/i.exec(raw)
  if (workerNumMatch) {
    const idx = Number(workerNumMatch[1]) - 1
    const hints = WELL_KNOWN_WORKER_NUMBERS[idx]
    if (hints) {
      for (const hint of hints) {
        const hit = sortByHealth(
          searchPool.filter(m => m.model.toLowerCase().includes(hint) || m.ref.toLowerCase().includes(hint)),
          health,
          now,
        )[0]
        if (hit) return { ok: true, ref: hit.ref, model: hit.model, provider: hit.providerName }
      }
    }
    const ordered = sortByHealth(searchPool, health, now)
    if (ordered[idx]) {
      return { ok: true, ref: ordered[idx].ref, model: ordered[idx].model, provider: ordered[idx].providerName }
    }
  }

  // 3. Exact tail match (e.g. "deepseek-v4-flash" matches "group/deepseek-v4-flash")
  const exactTail = searchPool.filter(m => {
    const ml = m.model.toLowerCase()
    const tail = ml.includes('/') ? ml.split('/').pop() : ml
    return ml === lower || tail === lower || m.ref.toLowerCase() === lower
  })
  if (exactTail.length === 1) {
    const m = exactTail[0]
    return { ok: true, ref: m.ref, model: m.model, provider: m.providerName }
  }
  if (exactTail.length > 1) {
    const best = sortByHealth(exactTail, health, now)[0]
    return { ok: true, ref: best.ref, model: best.model, provider: best.providerName }
  }

  // 4. Case-insensitive normalized token/substring match (ignore spaces, underscores, hyphens)
  const norm = s => String(s || '').toLowerCase().replace(/[\s_-]+/g, '')
  const normQuery = norm(raw)
  const subMatches = searchPool.filter(m => {
    const hay1 = m.model.toLowerCase()
    const hay2 = `${m.providerName} ${m.model}`.toLowerCase()
    return hay1.includes(lower) || hay2.includes(lower) || norm(m.model).includes(normQuery)
  })
  if (subMatches.length === 1) {
    const m = subMatches[0]
    return { ok: true, ref: m.ref, model: m.model, provider: m.providerName }
  }
  if (subMatches.length > 1) {
    // Prefer healthy non-cooling exact suffix match or shortest model name match
    const healthy = subMatches.filter(m => !isCooling(m.ref, health, now))
    const narrowed = healthy.length === 1 ? healthy : subMatches
    if (narrowed.length === 1) {
      const m = narrowed[0]
      return { ok: true, ref: m.ref, model: m.model, provider: m.providerName }
    }
    const suffixMatches = narrowed.filter(m => m.model.toLowerCase().endsWith(lower) || norm(m.model).endsWith(normQuery))
    if (suffixMatches.length === 1) {
      const m = suffixMatches[0]
      return { ok: true, ref: m.ref, model: m.model, provider: m.providerName }
    }
    return {
      ok: false,
      ref: '',
      error: `模型 "${raw}" 匹配到多个候选：${narrowed.map(m => m.ref).join(', ')}`,
      candidates: narrowed.map(m => m.ref),
    }
  }

  return {
    ok: false,
    ref: '',
    error: `未找到模型 "${raw}"，可用模型：${searchPool.map(m => m.model).join(', ')}`,
    candidates: searchPool.map(m => m.ref),
  }
}

function splitList(str) {
  return String(str || '')
    .split(/[,;，；、]+/)
    .map(s => s.trim())
    .filter(Boolean)
}

export function parseTeamworkPrompt(text, providers = [], healthData = null) {
  const rawPrompt = String(text || '')
  const trimmed = rawPrompt.trim()
  if (!TEAMWORK_CMD_RE.test(trimmed)) {
    return {
      isTeamwork: false,
      skipInterview: false,
      leadQuery: '',
      leadRef: '',
      leadResolutionError: '',
      workerQueries: [],
      workerRefs: [],
      roleAssignments: [],
      defaultReasoning: '',
      task: trimmed,
      rawPrompt,
      warnings: [],
    }
  }

  let rest = trimmed.replace(/^\/?teamwork\b/i, '').trim()
  let skipInterview = false
  let leadQuery = ''
  const workerQueries = []
  const rawRolePairs = []
  let defaultReasoning = ''
  const warnings = []

  // Consume leading bracket parameters: [skip-interview] [lead=...] [workers=...] [team=role:model,...] [reasoning=...]
  while (rest.startsWith('[')) {
    const closeIdx = rest.indexOf(']')
    if (closeIdx <= 1) break
    const token = rest.slice(1, closeIdx).trim()
    rest = rest.slice(closeIdx + 1).trim()
    if (!token) continue

    const lower = token.toLowerCase()
    if (lower === 'skip-interview' || lower === 'skip' || lower === 'no-interview' || token === '直接执行' || token === '跳过访谈') {
      skipInterview = true
      continue
    }

    const eqIdx = token.search(/[=：:]/)
    if (eqIdx > 0) {
      const key = token.slice(0, eqIdx).trim().toLowerCase()
      const val = token.slice(eqIdx + 1).trim()
      if (!val) continue
      if (key === 'lead' || key === '总管' || key === '主控' || key === '队长') {
        leadQuery = val
        continue
      }
      if (key === 'workers' || key === 'models' || key === 'worker' || key === '工人' || key === '成员') {
        workerQueries.push(...splitList(val))
        continue
      }
      if (key === 'team' || key === 'roles' || key === 'role' || key === '分工' || key === '指认') {
        for (const item of splitList(val)) {
          const sep = item.search(/[:：=]/)
          if (sep > 0) {
            const role = item.slice(0, sep).trim()
            const modelQ = item.slice(sep + 1).trim()
            if (role && modelQ) rawRolePairs.push({ role, query: modelQ })
          } else {
            workerQueries.push(item)
          }
        }
        continue
      }
      if (key === 'reasoning' || key === 'effort' || key === '思考') {
        if (ALLOWED_REASONING.has(val.toLowerCase())) {
          defaultReasoning = val.toLowerCase()
        } else {
          warnings.push(`不支持的思考等级 "${val}"，已忽略`)
        }
        continue
      }
      // Generic `[角色:模型]` or `[角色=模型]` shorthand!
      rawRolePairs.push({ role: token.slice(0, eqIdx).trim(), query: val })
      continue
    }
    warnings.push(`未识别的参数 [${token}]，已忽略`)
  }

  let leadRef = ''
  let leadResolutionError = ''
  if (leadQuery && providers.length) {
    const res = resolveTeamModelRef(leadQuery, providers, { healthData })
    if (res.ok) {
      leadRef = res.ref
      if (/^gm-task::/i.test(leadRef)) {
        warnings.push('Gemini-Task 是单窗口串行桌面端，且不支持 team_* 编排工具，不适合作为 Lead；建议仅作工人（workers=）。')
      }
    }
    else {
      leadResolutionError = res.error
      warnings.push(`Lead 模型指定失败：${res.error}`)
    }
  }

  const workerRefs = []
  for (const wq of workerQueries) {
    if (!providers.length) continue
    const res = resolveTeamModelRef(wq, providers, { healthData })
    if (res.ok) {
      if (!workerRefs.includes(res.ref)) workerRefs.push(res.ref)
    } else {
      warnings.push(`工人模型指定失败 (${wq})：${res.error}`)
    }
  }

  const roleAssignments = rawRolePairs.map(pair => {
    if (!providers.length) return { role: pair.role, query: pair.query, ref: '' }
    const res = resolveTeamModelRef(pair.query, providers, { healthData })
    if (res.ok) return { role: pair.role, query: pair.query, ref: res.ref }
    warnings.push(`角色 "${pair.role}" 指认模型 "${pair.query}" 失败：${res.error}`)
    return { role: pair.role, query: pair.query, ref: '', error: res.error }
  })

  return {
    isTeamwork: true,
    skipInterview,
    leadQuery,
    leadRef,
    leadResolutionError,
    workerQueries,
    workerRefs,
    roleAssignments,
    defaultReasoning,
    task: rest,
    rawPrompt,
    warnings,
  }
}

export function detectTeamworkConversation(messages = [], providers = [], healthData = null) {
  const list = Array.isArray(messages) ? messages : []
  const userMessages = list.filter(m => m?.role === 'user')
  if (!userMessages.length) return { active: false, isTriggerTurn: false, parsed: null }

  const latestText = String(userMessages[userMessages.length - 1]?.content || '').trim()
  if (TEAMWORK_EXIT_RE.test(latestText)) {
    return { active: false, isTriggerTurn: false, exited: true, parsed: null }
  }

  const latestParsed = parseTeamworkPrompt(latestText, providers, healthData)
  if (latestParsed.isTeamwork) {
    return { active: true, isTriggerTurn: true, parsed: latestParsed }
  }

  // Scan backward to see if this conversation is already in an active /teamwork session
  for (let i = userMessages.length - 2; i >= 0; i--) {
    const content = String(userMessages[i]?.content || '').trim()
    if (TEAMWORK_EXIT_RE.test(content)) break
    if (TEAMWORK_CMD_RE.test(content)) {
      const priorParsed = parseTeamworkPrompt(content, providers, healthData)
      return { active: true, isTriggerTurn: false, parsed: priorParsed, followUpText: latestText }
    }
  }
  return { active: false, isTriggerTurn: false, parsed: null }
}

function shortModelName(ref) {
  const s = String(ref || '').trim()
  if (!s) return ''
  const afterProv = s.includes('::') ? s.split('::').slice(1).join('::') : s
  return afterProv.includes('/') ? afterProv.split('/').pop() : afterProv
}

export function buildTeamworkBanner({
  parsed = null,
  leadRef = '',
  mixCfg = {},
  toolsMode = 'web_readonly',
} = {}) {
  const mergedRoles = {}
  if (mixCfg?.teamworkRoles && typeof mixCfg.teamworkRoles === 'object') {
    for (const [k, v] of Object.entries(mixCfg.teamworkRoles)) {
      if (k && v) mergedRoles[k] = v
    }
  }
  for (const a of (parsed?.roleAssignments || [])) {
    if (a?.role && a?.ref) mergedRoles[a.role] = a.ref
  }
  const roleEntries = Object.entries(mergedRoles)
  const roleText = roleEntries.length
    ? roleEntries.map(([r, ref]) => `${r}→${shortModelName(ref)}`).join(' · ')
    : (parsed?.workerRefs?.length
      ? `工人池: ${parsed.workerRefs.map(shortModelName).join(' / ')}`
      : '自动分配（支持控制台预设或 [team=角色:模型]）')
  const permText = toolsMode === 'full' ? '联网读写' : '只读编排'
  const skipTag = parsed?.skipInterview ? ' · 跳过访谈' : ''
  return `团队模式${skipTag}｜总管: ${shortModelName(leadRef) || '当前模型'}｜指认: ${roleText}｜权限: ${permText}`
}

export const DEFAULT_PAUSE_SUMMARY_PROMPT = '主控要求你先暂停工具调用并做阶段性总结。请仅基于目前已经获取的全部工具输出与排查证据，直接输出结构化总结：1) 已确认的核心发现与证据（含文件路径/行号）；2) 尚未核实或待继续确认的事项；3) 建议下一步方向。不要再调用任何工具。'

function fmtCompactTokens(n) {
  const v = Number(n) || 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 100_000) return `${Math.round(v / 1000)}k`
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`
  return String(v)
}

export function listConversationWorkers({
  conversationId = '',
  sessionsDir = defaultSessionsDir(),
  includeAll = false,
  sessionId = '',
  limit = 16,
  detailed = false,
} = {}) {
  const cid = String(conversationId || '').trim()
  const targetSid = String(sessionId || '').trim()
  const maxItems = Math.max(1, Math.min(50, Math.floor(Number(limit) || 16)))
  const now = Date.now()
  let rows = []
  if (targetSid) {
    const single = getAgentSession(targetSid, { sessionsDir })
    if (single) rows = [single]
  } else {
    const all = listAgentSessions({ limit: 50, sessionsDir })
    const filtered = (!includeAll && cid)
      ? all.filter(w => w.parentConversationId === cid)
      : all
    rows = filtered.slice(0, maxItems)
  }
  return rows.map(w => {
    const full = detailed || targetSid ? (w.toolTrace ? w : getAgentSession(w.sessionId, { sessionsDir })) : null
    const src = full || w
    const elapsedSec = src.createdAt ? Math.max(0, Math.round((now - Number(src.createdAt)) / 1000)) : 0
    const idleSec = src.updatedAt ? Math.max(0, Math.round((now - Number(src.updatedAt)) / 1000)) : 0
    const diag = full ? summarizeWorkerDiagnostics(full, { recentLimit: targetSid ? 10 : 5 }) : null
    const thinkingStr = full?.status === 'running' && typeof full?.live?.thinking === 'string' ? full.live.thinking : ''
    const liveTextStr = full?.status === 'running' && typeof full?.live?.text === 'string' ? full.live.text : ''
    const answerStr = typeof full?.lastAnswer === 'string' ? full.lastAnswer.trim() : ''
    const ctxPct = Number(src.metrics?.contextPct) || 0
    return {
      sessionId: src.sessionId,
      role: src.role || '',
      ref: src.ref || '',
      model: shortModelName(src.ref),
      status: src.status || 'unknown',
      mode: src.mode || 'read_only',
      currentTurn: Number(src.currentTurn) || 0,
      maxTurns: src.maxTurns === -1 ? -1 : (Number(src.maxTurns) || 30),
      toolCalls: diag ? diag.toolCalls : (Number(src.toolCalls) || 0),
      ...(src.lastTool ? { lastTool: src.lastTool } : {}),
      ...(w.livePhase ? { livePhase: w.livePhase } : {}),
      elapsedSec,
      idleSec,
      ...(ctxPct ? { contextPct: ctxPct } : {}),
      ...(src.parentConversationId ? { parentConversationId: src.parentConversationId } : {}),
      ...(src.isolated || src.worktree ? { isolated: true, worktreeStatus: src.worktreeStatus || src.worktree?.status || '' } : {}),
      ...(src.advisorRef ? { advisorRef: src.advisorRef, advisorUses: Number(src.advisorUses) || 0, advisorMaxUses: Number(src.advisorMaxUses) || 3 } : {}),
      ...(src.status === 'waiting_advisor' && src.advisorRequest ? { advisorRequest: src.advisorRequest } : {}),
      filesModifiedCount: Array.isArray(src.filesModified) ? src.filesModified.length : 0,
      ...(diag?.metricsSummary ? { metricsSummary: diag.metricsSummary } : {}),
      ...(diag?.toolBreakdown ? { toolBreakdown: diag.toolBreakdown } : {}),
      ...(diag?.recentTools?.length ? { recentTools: diag.recentTools } : {}),
      ...(diag?.signals?.length ? { signals: diag.signals } : {}),
      ...(thinkingStr ? { thinkingChars: thinkingStr.length, recentThinking: thinkingStr.slice(-(targetSid ? 800 : 350)) } : {}),
      ...(liveTextStr ? { recentText: liveTextStr.slice(-(targetSid ? 600 : 250)) } : {}),
      ...(answerStr ? { lastAnswerPreview: answerStr.slice(0, targetSid ? 800 : 240) } : {}),
      ...(full?.lastError ? { lastError: full.lastError } : {}),
    }
  })
}

export function buildTeamworkSystemPrompt({
  parsed,
  isTriggerTurn = true,
  leadRef = '',
  providers = [],
  healthData = {},
  mixCfg = {},
  toolsMode = 'web_readonly',
  hasWorkspace = false,
  cwd = '',
  conversationId = '',
  sessionsDir = defaultSessionsDir(),
  existingWorkers = null,
  mcpServers = null,
} = {}) {
  const now = Date.now()
  const models = flattenPublicModels(providers)
  const modelLines = models.length
    ? models.map(m => {
      const h = healthData?.[m.ref]
      const eff = getEffectiveHealthEntry(m.ref, healthData, { now })
      const status = eff.cooling
        ? `[冷却中 ${eff.humanRemaining || `~${Math.max(1, Math.ceil(eff.remainingMs / 60_000))}m`}]`
        : (h?.ewmaMs > 0 ? `[~${Math.round(h.ewmaMs / 100) / 10}s]` : '[可用]')
      const efforts = m.reasoningEfforts.length ? ` | reasoning: ${m.reasoningEfforts.join('/')}` : ''
      return `- ${m.providerName} / ${m.model}  (ref: \`${m.ref}\`) ${status}${efforts}`
    }).join('\n')
    : '- （当前未检测到可用模型，请先调用 `team_list_models` 检查）'

  const assignedLines = []
  if (parsed?.leadRef) assignedLines.push(`- 团队总管 (Lead): \`${parsed.leadRef}\``)
  else if (leadRef) assignedLines.push(`- 团队总管 (Lead): \`${leadRef}\``)
  if (parsed?.workerRefs?.length) {
    assignedLines.push(`- 用户本次指定工人池: ${parsed.workerRefs.map(r => `\`${r}\``).join(', ')}`)
  }
  if (parsed?.roleAssignments?.length) {
    for (const a of parsed.roleAssignments) {
      assignedLines.push(a.ref
        ? `- 用户本次指认角色「${a.role}」 → \`${a.ref}\``
        : `- 用户本次指认角色「${a.role}」 → "${a.query}" (未精确匹配，请澄清或择近替代)`)
    }
  }
  const savedRoles = mixCfg?.teamworkRoles && typeof mixCfg.teamworkRoles === 'object' ? Object.entries(mixCfg.teamworkRoles) : []
  if (savedRoles.length) {
    assignedLines.push(`- 控制台预设角色指认: ${savedRoles.map(([role, ref]) => `${role} → \`${ref}\``).join('；')}`)
  }
  if (Array.isArray(mixCfg?.teamworkPreferred) && mixCfg.teamworkPreferred.length) {
    assignedLines.push(`- 控制台预设工人优先序: ${mixCfg.teamworkPreferred.map(r => `\`${r}\``).join(' → ')}`)
  }

  const writeAllowed = toolsMode === 'full'
  const permNote = writeAllowed
    ? `当前直连权限为「联网读写」：可为编码/修改子工人启用 \`mode: "workspace_write"\`、\`allowCommands: true\` 及 \`isolateWorktree: true\`（隔离 git worktree）。`
    : `当前直连权限为「${toolsMode === 'off' ? '仅聊天（已为 /teamwork 临时开放只读编排）' : '联网只读'}」：子工人仅允许 \`mode: "read_only"\`（适合调研、设计、审计与盲评）。若需要子工人直接修改代码或运行命令，请提醒用户将直连操作权限切为「联网读写」。`

  const interviewRule = parsed?.skipInterview
    ? '用户指定了 `[skip-interview]`：跳过需求访谈，直接拆解子任务、明确每个工人的模型与文件边界，并同轮并发调用 `team_spawn_worker` 开工！'
    : (isTriggerTurn
      ? '访谈与启动节奏：若用户需求为空，先礼貌询问目标；若需求宽泛或存在关键架构/范围/模型分工歧义，先用 1 轮极简访谈（2–4 个关键问题 + 拟定的角色与模型分工表）请用户确认或微调指认；若需求已经非常具体清晰，可直接给出分工简表并并发派单。'
      : '当前处于 `/teamwork` 多轮跟进中：根据用户最新回复（回答访谈、调整模型指认、确认开工或要求返工）直接采取下一步团队行动，不要重复做无意义的开场访谈。')

  const convWorkers = Array.isArray(existingWorkers)
    ? existingWorkers
    : (conversationId ? listConversationWorkers({ conversationId, sessionsDir, includeAll: false, limit: 12, detailed: true }) : [])
  const workerStateLines = convWorkers.map(w => {
    const turnStr = `T${w.currentTurn}/${w.maxTurns === -1 ? '∞' : w.maxTurns}`
    const phasePart = w.livePhase ? ` · ${w.livePhase}` : (w.lastTool ? ` · 上次 ${w.lastTool}` : '')
    const toolPart = w.toolCalls ? ` · tools:${w.toolCalls}` : ''
    const ctxPart = w.contextPct ? ` · ctx:${w.contextPct}%` : ''
    const tokIn = Number(w.metricsSummary?.inputTokens) || 0
    const tokOut = Number(w.metricsSummary?.outputTokens) || 0
    const tokPart = (tokIn > 0 || tokOut > 0) ? ` · tok:${fmtCompactTokens(tokIn)}入/${fmtCompactTokens(tokOut)}出` : ''
    const advPart = w.status === 'waiting_advisor' && w.advisorRequest?.question
      ? (w.advisorRequest.urgency === 'delegate'
        ? ` · 📋申请拆分: ${String(w.advisorRequest.question).slice(0, 60)}`
        : ` · ❗求助: ${String(w.advisorRequest.question).slice(0, 60)}`)
      : (w.advisorUses > 0 ? ` · 顾问:${w.advisorUses}/${w.advisorMaxUses || 3}` : '')
    const wtPart = w.isolated ? ` · worktree:${w.worktreeStatus || 'active'}` : ''
    return `- \`${w.sessionId}\` | 角色: ${w.role || '未命名'} | 模型: ${w.model || w.ref} | 状态: ${w.status} (${turnStr}${phasePart}${toolPart}${ctxPart}${tokPart}${advPart}, 运行 ${w.elapsedSec}s / 空闲 ${w.idleSec}s${wtPart})`
  })

  const mountedMcps = Array.isArray(mcpServers)
    ? mcpServers
    : (Array.isArray(mixCfg?.mcpServers) ? mixCfg.mcpServers : [])
  const jevEntry = mountedMcps.find(s => {
    const label = typeof s === 'string' ? s : `${s?.id || ''} ${s?.alias || ''}`
    return /(?:^|[\s_-])jev(?:$|[\s_-])/i.test(label)
  })
  const jevServerLabel = jevEntry
    ? (typeof jevEntry === 'string' ? jevEntry : (jevEntry.alias || jevEntry.id || 'jev'))
    : ''
  const jevRoutingLines = jevServerLabel
    ? [
      `## Jev 智能选模与定档（已挂载 \`${jevServerLabel}\` MCP）`,
      '- 在调用 `team_spawn_worker` / `team_parallel_review` 派单前，若用户未同时指定具体模型与思考等级，请先通过 `mcp_call_tool` 调用 `jev_decide`（首次可先用 `mcp_tool_schema` 查看参数）从「可用内部工人模型清单」的健康候选模型及各自支持的 `reasoning` 档位中评估最优组合：',
      '  - 用户未指定模型与档位：由 `jev_decide` 同时选择最优「模型 + 思考等级」（自动跳过冷却中、移出自动调度或标为「一般不用」的模型）；',
      '  - 用户已指认模型/角色但未指定思考等级：严格锁定用户指认的模型，仅用 `jev_decide` 从该模型支持的 `reasoning` 列表中选最优思考等级；',
      '  - 简单单句问答、或用户已同时指明模型与档位时，可直接派单无需调 `jev_decide`。',
      '- 选定后直接传 `ref` 与 `reasoning` 给 `team_spawn_worker`，并在阶段/最终汇总中简要对照 Jev 推荐与实际执行配置。',
      '- **切勿把 `jev` 传入工人的 `mcpServers`**（工人默认 `mcpServers: []`，只执行任务不负责选模）。',
      '',
    ]
    : []

  return [
    '# 内部工人团队编排模式（/teamwork Team Lead）',
    '你正在作为 **Team Lead（团队总管）** 协调多个第三方内部工人并发协作完成任务。',
    '',
    '## 可用内部工人模型清单',
    modelLines,
    '',
    ...(assignedLines.length ? ['## 当前指认与默认配置', ...assignedLines, ''] : []),
    ...(workerStateLines.length ? ['## 当前会话已有内部工人（可直接复用下列真实 sessionId）', ...workerStateLines, ''] : []),
    '## 自由指认最高优先原则',
    '- **无论用户在 `[lead=...]` / `[workers=...]` / `[team=角色:模型]` 还是自然语言正文中指认了任何模型或角色映射（例如“让 MiniMax M4 写后端，DeepSeek 写单测，M3.1 做审查”或“全部用内部工人1”），你都必须严格按用户指认传对应的 `ref` 给 `team_spawn_worker` / `team_parallel_review`，优先于控制台预设。**',
    '- 若用户要求更换某角色的模型，直接在新一轮派单中切换即可。',
    '',
    ...jevRoutingLines,
    '## 团队协作工具与工作流',
    '1. `team_list_models`：实时查询模型健康度、冷却状态、思考等级与预设角色映射。',
    '2. `team_list_workers`：实时查看当前会话（或指定 `sessionId`）内部工人的详细体检状态：真实 `sa_*` `sessionId`、轮次、工具分布（`toolBreakdown`）、最近工具（`recentTools`）、上下文占比（`metricsSummary`）、正在思考的内容尾段（`recentThinking`）以及客观异常信号（`signals`）。**跨轮跟进、评估子代理进展、决定继续等或让它总结停下前，先调 `team_list_workers` 看清现状；严禁把角色名称当作 `sessionId` 传入其他工具。**',
    '3. `team_spawn_worker`：异步拉起一个内部工人（可同轮并发多次调用！）。请给每个工人起清晰的 `role`（如 `"Frontend Worker"`、`"API Worker"`、`"Code Reviewer"`），并在 `task` 中明确其负责的文件范围与验收标准，避免多工人同时修改同一批文件。**默认省略 `maxTurns` 以尊重用户在供应商模型控制台设置的轮次策略（复杂审查/开发跑很多轮属正常现象，不要擅自设过紧硬上限）**。工人默认不挂载外部 MCP（`mcpServers: []`）以保持工具表精简并防并发争抢浏览器；仅当该工人确需使用外部 MCP（如 `["chrome-devtools"]`）时才显式传入 `mcpServers`。显式指定模型时默认禁用静默换模（`autoFallback: false`）。',
    '4. `team_wait_workers`：批量等待已派发工人完成（`waitAll: true` 或先完成先处理 `waitAll: false`），获取完整回答、`filesModified`、`fileDiffs`，以及运行中工人的实时进度（`live.phaseSummary`、`live.recentThinking`、`idleSec`、`recentTools`、`toolBreakdown`、`signals`）。若某工人遇到硬阻塞或关键决策主动调用了 `ask_main_agent`，会立刻以 `status: "waiting_advisor"` 唤醒返回并附上 `advisorRequest`——常规求助请立即查看提问并通过 `team_continue_worker` 给出指导唤醒续跑；若 `advisorRequest.urgency === "delegate"`（申请拆分子任务或换干净上下文接力），请由你审核文件边界、独占资源（如 LabVIEW 须串行）与用户模型约束后统一裁决：批准并行则自己调 `team_spawn_worker` 拉起平级新工人并用 `team_continue_worker` 缩小原工人范围；批准串行接力则先用 `team_continue_worker({ disableTools: true })` 让原工人收尾交接后再拉起新工人；驳回则直接告知原工人按原范围继续完成。长任务单次等待建议设 `timeoutMs: 180000`–`300000`，切勿以 5–15 秒高频短轮询。',
    '5. `team_continue_worker`：若某工人产出不达标，或在阶段性总结后仍需继续深挖，在原会话与原 worktree 上让它继续执行；需要同时续跑多个工人时传 `async: true` 后统一用 `team_wait_workers` 等待。',
    '6. `team_parallel_review`：对关键方案或高风险补丁，抽选 2–3 个互补模型并发盲评交叉复核。',
    '7. `team_merge_worker`：对开启 `isolateWorktree: true` 的写工人，**必须先 `dryRun: true` 冲突预检**，确认 `canApply`/`ok` 无冲突后再 `dryRun: false, cleanup: true` 合并回主工作区；若冲突则手动裁决并用 `discard: true` 清理。',
    '8. `team_cancel_worker`：由你自主决断对运行中工人的控停方式——若想让它**先停下当前工具循环、基于已有上下文自动临时降推理档位快速交出阶段性总结**（保留原上下文与原推理档位供后续续跑），传 **`requestSummary: true`**（可选 `summaryPrompt`）；若确认长期停滞、方向跑偏或重复空转，直接传 `sessionId` 纯中止。',
    '',
    '## 总管职责与决策原则',
    '- **清楚掌握子代理进展并避免半路误杀健康工人**：不要盲目硬砍轮次，也不要因为单次等待分片 `timedOut=true` 就焦虑强停。通过 `team_list_workers` / `team_wait_workers` 观察其 `idleSec`、`recentTools`、`recentThinking`、`metricsSummary` 与 `signals`：只要 `idleSec` 较低且轮次/工具仍在沿新线索推进，优先继续等待其自然完工（或者先向用户汇报阶段进度，只读子代理不会因你回复用户而被强杀，下一轮随时可接回）；仅当长期停滞（`idleSec≥120s`）、反复同一报错或方向明显跑偏时再控停（用 `team_cancel_worker({ sessionId, requestSummary: true })` 先快速交总结再决定）。同一时间最多并发 1 个 `codex/*` 重型工人，避免共享 5 小时额度池触发 429。',
    '- **分工边界**：当用户明确要求由工人查看代码、修改代码、你负责审核时，请优先拆解范围并派单给工人，自己重点做交接点核对、关键证据抽检、测试验证与最终裁决，**不要抢在工人之前把所有底层文件扫描和几十上百步重复命令全部包办**。',
    `- 工作区：${hasWorkspace && cwd ? cwd : '未绑定本地工作区（仅联网/纯文本讨论）'}`,
    `- ${permNote}`,
    `- ${interviewRule}`,
    '- 所有通过 `team_spawn_worker` / `team_parallel_review` 启动的任务会自动实时同步到主窗口的「内部工人抽屉」，请在最终汇总里清晰列出每个角色的模型、产出摘要、修改文件与验收结论。',
  ].join('\n')
}

function clampReasoningForModel(rawReasoning, modelMeta) {
  const clean = String(rawReasoning || '').trim().toLowerCase()
  if (!clean || !ALLOWED_REASONING.has(clean)) return ''
  const supported = Array.isArray(modelMeta?.reasoningEfforts) ? modelMeta.reasoningEfforts : []
  if (!supported.length) return ''
  if (supported.includes(clean)) return clean
  // Graceful closest downgrade/upgrade
  const order = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  const idx = order.indexOf(clean)
  for (let delta = 1; delta < order.length; delta++) {
    if (idx - delta >= 0 && supported.includes(order[idx - delta])) return order[idx - delta]
    if (idx + delta < order.length && supported.includes(order[idx + delta])) return order[idx + delta]
  }
  return ''
}

function matchConfiguredRoleRef(role, parsed, mixCfg, providers, healthData) {
  const r = String(role || '').trim().toLowerCase()
  if (!r) return ''
  // 1. Prompt explicit role assignments first
  for (const item of (parsed?.roleAssignments || [])) {
    if (!item?.ref) continue
    const k = String(item.role || '').trim().toLowerCase()
    if (k && (k === r || r.includes(k) || k.includes(r))) return item.ref
  }
  // 2. Mix config saved teamworkRoles
  const savedRoles = mixCfg?.teamworkRoles && typeof mixCfg.teamworkRoles === 'object' ? mixCfg.teamworkRoles : {}
  for (const [roleKey, rawRef] of Object.entries(savedRoles)) {
    const k = String(roleKey || '').trim().toLowerCase()
    if (!k || !rawRef) continue
    if (k === r || r.includes(k) || k.includes(r)) {
      const res = resolveTeamModelRef(rawRef, providers, { healthData })
      if (res.ok) return res.ref
    }
  }
  return ''
}

export function createTeamworkToolBundle({
  cwd = '',
  toolsMode = 'web_readonly',
  perms = {},
  providers = loadCatalog(),
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  auditLog,
  conversationId = '',
  mixCfg = {},
  parsed = null,
  signal = null,
  onWorkerChange = null,
  onActivity = null,
} = {}) {
  const writeAllowed = toolsMode === 'full'
  const spawnedIds = []
  let roundRobinCursor = 0
  const touchActivity = () => {
    try { onActivity?.() } catch {}
  }

  const pickDefaultWorkerRef = role => {
    const healthData = loadHealthStore(healthStore)
    const byRole = matchConfiguredRoleRef(role, parsed, mixCfg, providers, healthData)
    if (byRole) return byRole

    const candidates = []
    for (const r of (parsed?.workerRefs || [])) {
      if (r && !candidates.includes(r)) candidates.push(r)
    }
    for (const r of (mixCfg?.teamworkPreferred || [])) {
      const res = resolveTeamModelRef(r, providers, { healthData })
      if (res.ok && !candidates.includes(res.ref)) candidates.push(res.ref)
    }
    const excluded = new Set(mixCfg?.excludeFromAutoMix || [])
    for (const m of sortByHealth(flattenPublicModels(providers), healthData)) {
      if (!excluded.has(m.ref) && !candidates.includes(m.ref)) candidates.push(m.ref)
    }
    if (!candidates.length) return ''
    const now = Date.now()
    const healthy = candidates.filter(r => !isCooling(r, healthData, now))
    const pool = healthy.length ? healthy : candidates
    const chosen = pool[roundRobinCursor % pool.length]
    roundRobinCursor++
    return chosen
  }

  const definitions = [
    {
      name: 'team_list_models',
      description: 'List all available internal worker models with exact ref, protocol, reasoningEfforts, latency/cooldown health, and configured teamwork role/model preferences.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'team_list_workers',
      description: 'Inspect spawned internal worker sessions for this conversation (or a specific sessionId / all conversations) with real sa_* sessionId, status, turn progress, toolBreakdown, recentTools, context usage, recentThinking excerpt, and objective signals so you can judge whether to keep waiting, pause for summary, or cancel.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Optional specific worker sa_* sessionId for deeper live thinking/tool inspection.' },
          includeAll: { type: 'boolean', description: 'Set true to include worker sessions from other conversations (default false: current conversation only).' },
          limit: { type: 'number', description: 'Max number of worker sessions to return (default 16, max 50).' },
        },
        required: [],
      },
    },
    {
      name: 'team_spawn_worker',
      description: 'Spawn an asynchronous internal worker sub-agent in the background (call multiple times in one turn for parallelism). Supports exact ref or short model name/alias; omit ref to auto-pick from role assignments or healthy worker pool.',
      parameters: {
        type: 'object',
        properties: {
          role: { type: 'string', description: 'Worker role label shown in Worker Drawer, e.g. "Frontend Worker", "Backend Worker", "Code Reviewer".' },
          task: { type: 'string', description: 'Clear, self-contained task brief including file ownership and acceptance criteria.' },
          ref: { type: 'string', description: 'Optional model ref or short name (e.g. "minimax-m4", "deepseek-v4-flash", "内部工人1"). Defaults to matching role assignment or healthy pool.' },
          mode: { type: 'string', enum: ['read_only', 'workspace_write'], description: 'read_only for research/review; workspace_write for code edits (requires direct-chat full permission).' },
          allowCommands: { type: 'boolean', description: 'Allow running shell commands/tests inside workspace (requires workspace_write).' },
          isolateWorktree: { type: 'boolean', description: 'Isolate edits in a temporary git worktree (recommended true for parallel workspace_write workers).' },
          mcpServers: { type: 'array', items: { type: 'string' }, description: 'Optional external MCP server names/aliases to mount for this worker (e.g. ["chrome-devtools"] or ["*"]). Defaults to [] to keep worker tool schemas lean and avoid concurrent browser/MCP contention.' },
          autoFallback: { type: 'boolean', description: 'Allow automatic fallback to another healthy model when target is cooling/unavailable. Defaults to false when ref is explicitly pinned, true when auto-picked.' },
          reasoning: { type: 'string', description: 'Optional reasoning effort (minimal/low/medium/high/xhigh/max).' },
          maxTurns: { type: 'number', description: 'Optional max tool rounds (-1 for unlimited, or 1-200; omit to inherit the user Console setting).' },
          advisorRef: { type: 'string', description: 'Optional stronger advisor model for the worker\'s built-in ask_advisor tool (defaults to configured 顾问 role; pass "none" to disable).' },
          advisorReasoning: { type: 'string', description: 'Optional reasoning effort for the advisor model (default high).' },
          advisorMaxUses: { type: 'number', description: 'Optional max ask_advisor calls for this worker (0-10, default 3).' },
          enableAskMain: { type: 'boolean', description: 'Allow worker to call ask_main_agent to pause (waiting_advisor) and escalate to you (default true).' },
          timeoutMs: { type: 'number', description: 'Timeout in ms (default 1800000 / 30m, up to 3600000).' },
        },
        required: ['role', 'task'],
      },
    },
    {
      name: 'team_wait_workers',
      description: 'Wait for spawned internal workers to finish (or wake immediately when any worker enters waiting_advisor) and collect their answers, modified files, and diffs. Defaults to detail="compact" for running workers.',
      parameters: {
        type: 'object',
        properties: {
          sessionIds: { type: 'array', items: { type: 'string' }, description: 'Array of worker sessionIds returned by team_spawn_worker.' },
          waitAll: { type: 'boolean', description: 'true (default) waits for all listed workers; false returns as soon as any finishes.' },
          detail: { type: 'string', enum: ['compact', 'minimal', 'full'], description: 'Running worker payload verbosity: compact (default), minimal, or full.' },
          wakeOnAdvisor: { type: 'boolean', description: 'Wake immediately when any worker enters waiting_advisor (default true).' },
          timeoutMs: { type: 'number', description: 'Wait timeout in ms (default 300000).' },
        },
        required: ['sessionIds'],
      },
    },
    {
      name: 'team_message_worker',
      description: 'Send an in-flight steering, new-requirement, or wrap-up instruction to a running/queued internal worker without cancelling it. Set priority="wrap_up" to ask the worker to stop adding searches/edits and synthesize its final report cleanly.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Running worker sessionId.' },
          message: { type: 'string', description: 'Instruction text delivered before the worker’s next model turn.' },
          priority: { type: 'string', enum: ['normal', 'high', 'wrap_up'], description: 'normal (default), high, or wrap_up.' },
        },
        required: ['sessionId', 'message'],
      },
    },
    {
      name: 'team_continue_worker',
      description: 'Send follow-up feedback or rework instructions to an existing internal worker session (reusing its context and worktree). Pass async: true when continuing multiple workers in parallel, then wait with team_wait_workers.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId to continue.' },
          prompt: { type: 'string', description: 'Follow-up instruction or rework brief.' },
          async: { type: 'boolean', description: 'true to resume asynchronously in background and wait later via team_wait_workers; false (default) waits synchronously.' },
          disableTools: { type: 'boolean', description: 'true to disable tool calls on this continuation and have the worker output a clean wrap-up/handoff summary directly (default false).' },
          maxTurns: { type: 'number', description: 'Optional max tool rounds for this continuation (-1 for unlimited, or 1-200; omit to inherit Console setting).' },
        },
        required: ['sessionId', 'prompt'],
      },
    },
    {
      name: 'team_merge_worker',
      description: 'Dry-run check, merge back to main workspace, or discard an isolated git worktree from a finished worker.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Finished worker sessionId with isolated worktree.' },
          dryRun: { type: 'boolean', description: 'true to preview patch and check conflicts without modifying main workspace.' },
          cleanup: { type: 'boolean', description: 'Remove temporary worktree after successful merge (default true).' },
          discard: { type: 'boolean', description: 'Discard changes and delete temporary worktree without merging.' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'team_cancel_worker',
      description: 'Stop a running internal worker. Set requestSummary=true to gracefully pause its tool loop and immediately synthesize a tool-free checkpoint summary from its preserved context (so you can review and optionally continue later); omit requestSummary for a hard cancel.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Worker sessionId to stop/cancel.' },
          requestSummary: { type: 'boolean', description: 'When true, stop active tool loop and immediately collect a tool-free checkpoint summary from the worker without losing its context.' },
          summaryPrompt: { type: 'string', description: 'Optional custom summary instruction when requestSummary=true.' },
          cleanupWorktree: { type: 'boolean', description: 'Also delete its temporary worktree (ignored when requestSummary=true).' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'team_parallel_review',
      description: 'Ask 2 to 4 internal worker models in parallel for blind review, architecture comparison, or diff cross-check.',
      parameters: {
        type: 'object',
        properties: {
          refs: { type: 'array', items: { type: 'string' }, description: 'Optional list of model refs or short names; omit to auto-pick 2 healthy complementary models.' },
          prompt: { type: 'string', description: 'Review question, plan, or diff to evaluate.' },
          system: { type: 'string', description: 'Optional reviewer system prompt.' },
          reasoning: { type: 'string', description: 'Optional reasoning effort.' },
        },
        required: ['prompt'],
      },
    },
  ]

  const buildAvailableWorkersHint = () => {
    const own = listConversationWorkers({ conversationId, sessionsDir, includeAll: false, limit: 10 })
    const list = own.length ? own : listConversationWorkers({ conversationId: '', sessionsDir, includeAll: true, limit: 10 })
    return list.map(w => ({
      sessionId: w.sessionId,
      role: w.role,
      model: w.model,
      status: w.status,
      currentTurn: w.currentTurn,
      maxTurns: w.maxTurns,
    }))
  }

  const execute = async (name, rawArgs = {}) => {
    const args = normalizeToolArgs(rawArgs)
    try {
      if (name === 'team_list_models') {
        const healthData = loadHealthStore(healthStore)
        const now = Date.now()
        const models = flattenPublicModels(providers).map(m => {
          const h = healthData?.[m.ref]
          return {
            ...m,
            health: h ? {
              status: h.cooldownUntil > now ? 'cooldown' : (h.status || 'ok'),
              ewmaMs: h.ewmaMs || 0,
              cooldownRemainingMs: Math.max(0, (h.cooldownUntil || 0) - now),
            } : { status: 'untested', ewmaMs: 0, cooldownRemainingMs: 0 },
          }
        })
        const out = {
          models,
          writeAllowed,
          cwd,
          promptAssignments: {
            leadRef: parsed?.leadRef || '',
            workerRefs: parsed?.workerRefs || [],
            roleAssignments: parsed?.roleAssignments || [],
          },
          savedConfig: {
            teamworkLead: mixCfg?.teamworkLead || '',
            teamworkPreferred: mixCfg?.teamworkPreferred || [],
            teamworkRoles: mixCfg?.teamworkRoles || {},
          },
        }
        return { ok: true, summary: `${models.length} 个内部模型可用`, output: JSON.stringify(out, null, 2) }
      }

      if (name === 'team_list_workers') {
        const targetSid = String(args.sessionId || '').trim()
        const includeAll = Boolean(args.includeAll)
        const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit) || 16)))
        const workers = listConversationWorkers({
          conversationId,
          sessionsDir,
          includeAll,
          sessionId: targetSid,
          limit,
          detailed: true,
        })
        if (targetSid && workers.length === 0) {
          const out = {
            ok: false,
            sessionId: targetSid,
            availableWorkers: buildAvailableWorkersHint(),
            hint: `未找到会话 ${targetSid}，请改用 availableWorkers 中的真实 sa_* sessionId。`,
          }
          return { ok: false, summary: `未找到会话 ${targetSid}`, output: JSON.stringify(out, null, 2) }
        }
        const runningN = workers.filter(w => w.status === 'running').length
        const doneN = workers.filter(w => w.status === 'completed').length
        const allCount = (!targetSid && !includeAll && conversationId && workers.length === 0)
          ? listConversationWorkers({ conversationId: '', sessionsDir, includeAll: true, limit: 20 }).length
          : workers.length
        const out = {
          conversationId,
          includeAll,
          ...(targetSid ? { sessionId: targetSid } : {}),
          total: workers.length,
          runningCount: runningN,
          completedCount: doneN,
          workers,
          ...(!targetSid && !includeAll && workers.length === 0 && allCount > 0
            ? { hint: `当前会话暂无工人记录，但检测到其他会话有 ${allCount} 条工人记录；如需查看请传 includeAll: true。` }
            : {}),
        }
        const summary = targetSid
          ? `${workers[0].role || targetSid} · ${workers[0].status} (T${workers[0].currentTurn}/${workers[0].maxTurns === -1 ? '∞' : workers[0].maxTurns})`
          : (workers.length
            ? `${includeAll ? '全部' : '当前会话'} ${workers.length} 个工人（运行中 ${runningN} · 已完成 ${doneN}）`
            : `${includeAll ? '暂无' : '当前会话暂无'}内部工人记录`)
        return { ok: true, summary, output: JSON.stringify(out, null, 2) }
      }

      if (name === 'team_spawn_worker') {
        const role = String(args.role || '').trim() || 'Team Worker'
        const task = String(args.task || '').trim()
        if (!task) return { ok: false, summary: 'task 不能为空', output: 'Error: task 不能为空' }

        const healthData = loadHealthStore(healthStore)
        const hasExplicitRef = Boolean(args.ref)
        const hasPromptPin = Boolean(parsed?.workerRefs?.length || parsed?.roleAssignments?.length)
        let targetRef = ''
        if (hasExplicitRef) {
          const resolved = resolveTeamModelRef(args.ref, providers, { healthData })
          if (!resolved.ok) return { ok: false, summary: resolved.error, output: `Error: ${resolved.error}` }
          targetRef = resolved.ref
        } else {
          targetRef = pickDefaultWorkerRef(role)
          if (!targetRef) return { ok: false, summary: '无可用内部工人模型', output: 'Error: 当前无可用内部工人模型' }
        }

        const requestedWrite = args.mode === 'workspace_write'
        const effectiveMode = requestedWrite && writeAllowed ? 'workspace_write' : 'read_only'
        const effectiveCommands = effectiveMode === 'workspace_write' && Boolean(args.allowCommands)
        const effectiveIsolate = effectiveMode === 'workspace_write'
          ? (typeof args.isolateWorktree === 'boolean' ? args.isolateWorktree : perms.isolateWorktree !== false)
          : false
        const effectiveMcpServers = Array.isArray(args.mcpServers)
          ? args.mcpServers.map(s => String(s || '').trim()).filter(Boolean)
          : []
        const effectiveAutoFallback = typeof args.autoFallback === 'boolean'
          ? args.autoFallback
          : !(hasExplicitRef || hasPromptPin)

        const modelMeta = flattenPublicModels(providers).find(m => m.ref === targetRef)
        const requestedReasoning = String(args.reasoning || parsed?.defaultReasoning || '').trim()
        const effectiveReasoning = clampReasoningForModel(requestedReasoning, modelMeta)

        const rawWorkerTurns = args.maxTurns !== undefined && args.maxTurns !== null && args.maxTurns !== ''
          ? args.maxTurns
          : (mixCfg?.maxChatToolTurns || undefined)
        const effectiveMaxTurns = (rawWorkerTurns === -1 || rawWorkerTurns === '-1')
          ? -1
          : (Number(rawWorkerTurns) >= 1 ? Math.max(1, Math.min(200, Math.floor(Number(rawWorkerTurns)))) : undefined)

        let effectiveAdvisorRef = args.advisorRef
        if (effectiveAdvisorRef === undefined && mixCfg?.advisorEnabled !== false) {
          const explicitCfgAdv = String(mixCfg?.advisorRef || '').trim()
          if (explicitCfgAdv) {
            effectiveAdvisorRef = explicitCfgAdv
          } else {
            const matchedAdv = matchConfiguredRoleRef('顾问', parsed, mixCfg, providers, healthData)
              || matchConfiguredRoleRef('advisor', parsed, mixCfg, providers, healthData)
            if (matchedAdv) effectiveAdvisorRef = matchedAdv
          }
        }

        const started = await startSupplierAgent({
          ref: targetRef,
          task,
          role,
          cwd,
          mode: effectiveMode,
          allowCommands: effectiveCommands,
          allowWeb: true,
          allowExternalPaths: effectiveIsolate ? false : Boolean(perms.allowExternalPaths),
          mcpServers: effectiveMcpServers,
          isolateWorktree: effectiveIsolate,
          autoFallback: effectiveAutoFallback,
          reasoning: effectiveReasoning,
          maxTurns: effectiveMaxTurns,
          advisorRef: effectiveAdvisorRef,
          advisorReasoning: args.advisorReasoning ?? mixCfg?.advisorReasoning,
          advisorMaxUses: args.advisorMaxUses ?? mixCfg?.advisorMaxUses,
          enableAskMain: typeof args.enableAskMain === 'boolean' ? args.enableAskMain : mixCfg?.enableAskMain,
          timeoutMs: Math.max(10_000, Math.min(3_600_000, Math.floor(Number(args.timeoutMs) || 1_800_000))),
          conversationId,
          providers,
          onActivity: touchActivity,
          healthStore,
          sessionsDir,
          auditLog,
        })
        spawnedIds.push(started.sessionId)
        onWorkerChange?.()

        const downgradedNote = requestedWrite && !writeAllowed
          ? '注意：当前直连权限非「联网读写」，已自动降级为 read_only。'
          : ''
        const out = { ...started, ...(downgradedNote ? { note: downgradedNote } : {}) }
        return {
          ok: true,
          summary: `${role} (${targetRef.split('::').pop()}) 已启动 [${started.sessionId}]`,
          output: JSON.stringify(out, null, 2),
        }
      }

      if (name === 'team_wait_workers') {
        const ids = Array.isArray(args.sessionIds) ? args.sessionIds.map(String).filter(Boolean) : []
        if (!ids.length) return { ok: false, summary: 'sessionIds 不能为空', output: 'Error: sessionIds 不能为空' }
        const res = await waitSupplierAgents({
          sessionIds: ids,
          waitAll: args.waitAll !== false,
          detail: typeof args.detail === 'string' ? args.detail : 'compact',
          wakeOnAdvisor: args.wakeOnAdvisor !== false,
          timeoutMs: args.timeoutMs,
          sessionsDir,
          signal,
          onActivity: touchActivity,
        })
        onWorkerChange?.()
        const results = res.results || []
        const notFoundIds = results.filter(r => r.status === 'not_found').map(r => r.sessionId)
        const doneN = results.filter(r => r.status === 'completed').length
        const runningBrief = results
          .filter(r => r.status === 'running')
          .slice(0, 3)
          .map(r => {
            const label = String(r.role || r.sessionId).slice(0, 16)
            const phase = r.live?.phaseSummary || (r.lastTool ? `上次 ${r.lastTool}` : '运行中')
            const idle = typeof r.idleSec === 'number' ? ` · ${r.idleSec}s前活跃` : ''
            return `${label} T${r.currentTurn || 0} ${phase}${idle}`
          })
          .join('；')
        if (notFoundIds.length > 0 && notFoundIds.length === results.length) {
          const availableWorkers = buildAvailableWorkersHint()
          const out = {
            ...res,
            ok: false,
            notFoundIds,
            availableWorkers,
            hint: '传入的 sessionIds 均不存在（切勿把角色名当作 sessionId）；请改用 availableWorkers 中的真实 sa_* sessionId 或先调用 team_list_workers。',
          }
          return {
            ok: false,
            summary: `未找到指定 sessionId（共 ${notFoundIds.length} 个，请先调 team_list_workers）`,
            output: JSON.stringify(out, null, 2),
          }
        }
        const out = notFoundIds.length > 0
          ? {
            ...res,
            notFoundIds,
            availableWorkers: buildAvailableWorkersHint(),
            hint: `部分 sessionId 不存在（${notFoundIds.join(', ')}），请核对 availableWorkers 中的真实 sa_* sessionId。`,
          }
          : res
        const notFoundNote = notFoundIds.length > 0 ? ` · 无效 ID ${notFoundIds.length}` : ''
        const waitingAdvList = results.filter(r => r.status === 'waiting_advisor')
        const delegateAdvList = waitingAdvList.filter(r => r.advisorRequest?.urgency === 'delegate' || (Array.isArray(r.advisorRequest?.proposedSubtasks) && r.advisorRequest.proposedSubtasks.length > 0))
        const normalAdvList = waitingAdvList.filter(r => !delegateAdvList.includes(r))
        if (delegateAdvList.length > 0) {
          out.delegateRequestIds = delegateAdvList.map(r => r.sessionId)
          out.delegateGuidance = '检测到工人提交了拆分/接力申请（urgency=delegate）：请审核 proposedSubtasks 的文件冲突、独占资源与用户模型指认；批准并行请调用 team_spawn_worker 拉起平级新工人并用 team_continue_worker 调整原工人范围；批准串行接力请先用 team_continue_worker({ disableTools: true }) 让原工人收尾交接再拉起新工人；驳回请直接用 team_continue_worker 指示其继续完成。'
        }
        const waitingParts = []
        if (delegateAdvList.length > 0) {
          waitingParts.push(`待审批拆分 ${delegateAdvList.length}（${delegateAdvList.map(r => r.role || r.sessionId).slice(0, 2).join('、')}）`)
        }
        if (normalAdvList.length > 0) {
          waitingParts.push(`待主控答复 ${normalAdvList.length}（${normalAdvList.map(r => r.role || r.sessionId).slice(0, 2).join('、')}）`)
        }
        const waitingAdvNote = waitingParts.length > 0 ? ` · ${waitingParts.join(' · ')}` : ''
        return {
          ok: true,
          summary: `完成 ${doneN}/${results.length}${res.stillRunningIds?.length ? `（运行中 ${res.stillRunningIds.length}${runningBrief ? `：${runningBrief}` : ''}）` : ''}${waitingAdvNote}${notFoundNote}`,
          output: JSON.stringify(out, null, 2),
        }
      }

      if (name === 'team_continue_worker') {
        const sessionId = String(args.sessionId || '').trim()
        const prompt = String(args.prompt || '').trim()
        if (!sessionId || !prompt) return { ok: false, summary: '缺少 sessionId 或 prompt', output: 'Error: sessionId 和 prompt 均不能为空' }
        const rawContTurns = args.maxTurns !== undefined && args.maxTurns !== null && args.maxTurns !== ''
          ? args.maxTurns
          : (mixCfg?.maxChatToolTurns || undefined)
        const contMaxTurns = (rawContTurns === -1 || rawContTurns === '-1')
          ? -1
          : (Number(rawContTurns) >= 1 ? Math.max(1, Math.min(200, Math.floor(Number(rawContTurns)))) : undefined)
        const runAsync = Boolean(args.async)
        const res = await continueSupplierAgent({
          sessionId,
          prompt,
          maxTurns: contMaxTurns,
          disableTools: Boolean(args.disableTools),
          timeoutMs: Math.max(10_000, Math.min(3_600_000, Math.floor(Number(args.timeoutMs) || 1_800_000))),
          async: runAsync,
          providers,
          onActivity: touchActivity,
          signal: runAsync ? undefined : signal,
          healthStore,
          sessionsDir,
          auditLog,
        })
        if (runAsync && !spawnedIds.includes(sessionId)) spawnedIds.push(sessionId)
        onWorkerChange?.()
        return {
          ok: true,
          summary: runAsync ? `已异步续跑 [${sessionId}]` : `续跑完成 [${sessionId}] · ${res.status}`,
          output: JSON.stringify(res, null, 2),
        }
      }

      if (name === 'team_merge_worker') {
        const sessionId = String(args.sessionId || '').trim()
        if (!sessionId) return { ok: false, summary: 'sessionId 不能为空', output: 'Error: sessionId 不能为空' }
        if (!writeAllowed && !args.dryRun && !args.discard) {
          return { ok: false, summary: '当前只读权限禁止落盘合并', output: 'Error: 当前直连权限为只读，仅支持 dryRun 预检或 discard；切为「联网读写」后再执行合入。' }
        }
        const res = await mergeSupplierAgentWorktree(sessionId, {
          dryRun: Boolean(args.dryRun),
          cleanup: args.cleanup !== false,
          discard: Boolean(args.discard),
          sessionsDir,
        })
        onWorkerChange?.()
        return {
          ok: Boolean(res.ok),
          summary: args.discard ? `已丢弃 ${sessionId}` : (args.dryRun ? `预检 ${res.ok ? '无冲突' : '冲突'}` : `合并 ${res.ok ? '成功' : '冲突'}`),
          output: JSON.stringify(res, null, 2),
        }
      }

      if (name === 'team_message_worker') {
        const sessionId = String(args.sessionId || '').trim()
        const message = String(args.message || '').trim()
        if (!sessionId || !message) return { ok: false, summary: '缺少 sessionId 或 message', output: 'Error: sessionId 和 message 均不能为空' }
        const res = sendSupplierAgentMessage(sessionId, {
          message,
          priority: args.priority,
          sessionsDir,
        })
        onWorkerChange?.()
        return {
          ok: Boolean(res.ok),
          summary: res.ok ? `已向 ${sessionId} 投递运行中指令 (${res.priority})` : `投递失败: ${res.error || res.status}`,
          output: JSON.stringify(res, null, 2),
        }
      }

      if (name === 'team_cancel_worker') {
        const sessionId = String(args.sessionId || '').trim()
        if (!sessionId) return { ok: false, summary: 'sessionId 不能为空', output: 'Error: sessionId 不能为空' }
        const requestSummary = Boolean(args.requestSummary)
        if (!requestSummary) {
          const res = await cancelSupplierAgent(sessionId, {
            cleanupWorktree: Boolean(args.cleanupWorktree),
            sessionsDir,
          })
          onWorkerChange?.()
          if (res.status === 'not_found') {
            const out = {
              ...res,
              ok: false,
              availableWorkers: buildAvailableWorkersHint(),
              hint: '未找到该 sessionId（切勿传入角色名）；请使用 availableWorkers 中的真实 sa_* sessionId 或先调用 team_list_workers。',
            }
            return { ok: false, summary: `未找到会话 ${sessionId}`, output: JSON.stringify(out, null, 2) }
          }
          return { ok: true, summary: `已中止 ${sessionId}`, output: JSON.stringify(res, null, 2) }
        }
        const summaryPrompt = String(args.summaryPrompt || '').trim() || DEFAULT_PAUSE_SUMMARY_PROMPT
        const sumRes = await pauseAndSummarizeSupplierAgent(sessionId, {
          prompt: summaryPrompt,
          async: Boolean(args.async),
          timeoutMs: 180_000,
          providers,
          onActivity: touchActivity,
          signal,
          healthStore,
          sessionsDir,
          auditLog,
        })
        onWorkerChange?.()
        if (sumRes.status === 'not_found') {
          const out = {
            ...sumRes,
            ok: false,
            availableWorkers: buildAvailableWorkersHint(),
            hint: '未找到该 sessionId（切勿传入角色名）；请使用 availableWorkers 中的真实 sa_* sessionId 或先调用 team_list_workers。',
          }
          return { ok: false, summary: `未找到会话 ${sessionId}`, output: JSON.stringify(out, null, 2) }
        }
        return {
          ok: Boolean(sumRes.ok),
          summary: sumRes.ok
            ? (sumRes.async ? `已进入异步阶段总结 [${sessionId}]` : `已暂停并获取阶段总结 [${sessionId}]`)
            : `暂停总结挂起/待确认 [${sessionId}]`,
          output: JSON.stringify(sumRes, null, 2),
        }
      }

      if (name === 'team_parallel_review') {
        const prompt = String(args.prompt || '').trim()
        if (!prompt) return { ok: false, summary: 'prompt 不能为空', output: 'Error: prompt 不能为空' }
        const healthData = loadHealthStore(healthStore)
        let targetRefs = []
        if (Array.isArray(args.refs) && args.refs.length) {
          for (const rawRef of args.refs.slice(0, 6)) {
            const r = resolveTeamModelRef(rawRef, providers, { healthData })
            if (r.ok && !targetRefs.includes(r.ref)) targetRefs.push(r.ref)
          }
        }
        if (!targetRefs.length) {
          const excludedForReview = new Set(mixCfg?.excludeFromAutoMix || [])
          const all = sortByHealth(flattenPublicModels(providers), healthData).filter(m => !excludedForReview.has(m.ref))
          targetRefs = all.slice(0, Math.min(2, all.length)).map(m => m.ref)
        }
        if (!targetRefs.length) return { ok: false, summary: '无可用评审模型', output: 'Error: 当前没有可用的内部模型用于盲评' }

        const excludeSet = new Set(targetRefs)
        const results = await Promise.all(targetRefs.map(async ref => {
          const startedAt = Date.now()
          const modelMeta = flattenPublicModels(providers).find(m => m.ref === ref)
          const effReasoning = clampReasoningForModel(args.reasoning || parsed?.defaultReasoning || '', modelMeta)
          const askId = `tw_rev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
          const rec = {
            id: askId,
            kind: 'parallel',
            role: 'Team Review',
            ref,
            reasoningEffort: effReasoning,
            status: 'running',
            prompt: prompt.slice(0, 4000),
            parentConversationId: conversationId,
            createdAt: startedAt,
            updatedAt: startedAt,
            live: { turn: 1, phase: 'connecting', thinking: '', text: '', activeTools: [], startedAt, updatedAt: startedAt },
          }
          const liveAsksDir = defaultLiveAsksDir(sessionsDir)
          let revPersistTimer = null
          const flushRev = () => {
            if (revPersistTimer) { clearTimeout(revPersistTimer); revPersistTimer = null }
            rec.updatedAt = Date.now()
            if (rec.live) rec.live.updatedAt = rec.updatedAt
            try { saveLiveAskRecord(rec, liveAsksDir) } catch {}
          }
          const scheduleRev = () => {
            if (revPersistTimer) return
            revPersistTimer = setTimeout(() => {
              revPersistTimer = null
              if (rec.status !== 'running') return
              rec.updatedAt = Date.now()
              if (rec.live) rec.live.updatedAt = rec.updatedAt
              try { saveLiveAskRecord(rec, liveAsksDir) } catch {}
            }, 600)
            revPersistTimer.unref?.()
          }
          flushRev()
          onWorkerChange?.()

          const runOne = async curRef => {
            const provider = resolveModelRef(curRef, providers)
            let usageObj = null
            rec.ref = curRef
            rec.live = { turn: 1, phase: 'connecting', thinking: '', text: '', activeTools: [], startedAt, updatedAt: Date.now() }
            flushRev()
            const text = await streamCompletion({
              ref: curRef,
              messages: [{ role: 'user', content: prompt }],
              system: String(args.system || 'You are an independent reviewer in a multi-agent engineering team. Provide concise, concrete, evidence-based critique and recommendations.'),
              reasoning: effReasoning,
              signal,
              providers,
              onDelta: chunk => {
                touchActivity()
                if (chunk && rec.live) {
                  rec.live.phase = 'responding'
                  if (rec.live.text.length < 32_000) rec.live.text += chunk
                  scheduleRev()
                }
              },
              onReasoning: chunk => {
                touchActivity()
                if (chunk && rec.live) {
                  rec.live.phase = 'thinking'
                  if (rec.live.thinking.length < 16_000) rec.live.thinking += chunk
                  scheduleRev()
                }
              },
              onUsage: u => { usageObj = u; touchActivity() },
            })
            const ms = Date.now() - startedAt
            recordSuccess(curRef, ms, healthStore)
            const usage = usageObj || {}
            const ctxWin = inferContextWindow(provider, provider.model, mixCfg?.contextWindows)
            rec.status = 'completed'
            rec.ref = curRef
            rec.answer = String(text || '').slice(0, 32_000)
            rec.lastAnswer = rec.answer
            rec.live = null
            if (usage.inputTokens || usage.outputTokens) {
              rec.metrics = {
                inputTokens: usage.inputTokens || 0,
                outputTokens: usage.outputTokens || 0,
                contextWindow: ctxWin,
                genMs: ms,
              }
            }
            flushRev()
            return { ref: curRef, ok: true, ms, answer: text || '' }
          }

          try {
            return await runOne(ref)
          } catch (err) {
            const msg = redactText(err?.message || err, providers)
            recordFailure(ref, msg, healthStore)
            if (!signal?.aborted && isAgentFallbackEligible(msg)) {
              const fb = pickFallbackModel(ref, providers, { excludeRefs: excludeSet, storePath: healthStore })
              if (fb) {
                excludeSet.add(fb.ref)
                try { return { ...(await runOne(fb.ref)), fallbackFrom: ref } } catch (fbErr) {
                  const fbMsg = redactText(fbErr?.message || fbErr, providers)
                  rec.status = 'error'; rec.lastError = fbMsg; rec.live = null
                  flushRev()
                  return { ref, ok: false, error: fbMsg }
                }
              }
            }
            rec.status = 'error'; rec.lastError = msg; rec.live = null
            flushRev()
            return { ref, ok: false, error: msg }
          } finally {
            if (revPersistTimer) { clearTimeout(revPersistTimer); revPersistTimer = null }
          }
        }))
        onWorkerChange?.()
        const okCount = results.filter(r => r.ok).length
        return {
          ok: okCount > 0,
          summary: `盲评完成 ${okCount}/${results.length}`,
          output: JSON.stringify({ results }, null, 2),
        }
      }

      return { ok: false, summary: `未知团队工具 ${name}`, output: `Error: unknown teamwork tool ${name}` }
    } catch (error) {
      const msg = redactText(error?.message || error, providers)
      if (/subagent session not found/i.test(msg)) {
        const out = {
          ok: false,
          error: msg,
          availableWorkers: buildAvailableWorkersHint(),
          hint: '未找到该 sessionId；请使用 availableWorkers 中的真实 sa_* sessionId 或先调用 team_list_workers。',
        }
        return { ok: false, summary: msg.slice(0, 120), output: JSON.stringify(out, null, 2) }
      }
      return {
        ok: false,
        summary: msg.slice(0, 120),
        output: `Error: ${msg}`,
      }
    }
  }

  const cancelRunningWorkers = async ({ onlyWritable = false } = {}) => {
    const cancelled = []
    for (const sid of spawnedIds) {
      try {
        const s = getAgentSession(sid, { sessionsDir })
        if (s && s.status === 'running') {
          if (onlyWritable && s.mode !== 'workspace_write') continue
          await cancelSupplierAgent(sid, { cleanupWorktree: false, sessionsDir })
          cancelled.push(sid)
        }
      } catch {}
    }
    if (cancelled.length) onWorkerChange?.()
    return cancelled
  }

  const reconcileRunningWorkersOnTurnEnd = async () => {
    const cancelledWritable = []
    const keptReadOnly = []
    for (const sid of spawnedIds) {
      try {
        const s = getAgentSession(sid, { sessionsDir })
        if (!s || s.status !== 'running') continue
        if (s.mode === 'workspace_write') {
          await cancelSupplierAgent(sid, { cleanupWorktree: false, sessionsDir })
          cancelledWritable.push(sid)
        } else {
          keptReadOnly.push({ sessionId: sid, role: s.role || '', ref: s.ref || '' })
        }
      } catch {}
    }
    if (cancelledWritable.length) onWorkerChange?.()
    return { cancelledWritable, keptReadOnly }
  }

  return {
    definitions,
    execute,
    spawnedIds,
    cancelRunningWorkers,
    reconcileRunningWorkersOnTurnEnd,
    getWorkerStatus: sid => getAgentSession(sid, { sessionsDir }),
  }
}

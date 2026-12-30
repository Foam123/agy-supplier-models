import { pluginDataPath } from './data_paths.mjs'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { createToolExecutor } from './agent_tools.mjs'
import {
  defaultHealthStore,
  formatCooldownHuman,
  inferQuotaGroup,
  isCoolingDown,
  pickFallbackModel,
  recordFailure,
  recordSuccess,
  recordTaskOutcome,
} from './health.mjs'
import {
  defaultActiveBindingsPath,
  loadActiveConversation,
  loadActiveWorkspace,
  loadMixConfig,
  normalizeConversationId,
  resolveEffectivePermissions,
  resolveImplicitConversation,
  resolveWorkspaceForConversation,
} from './mix_settings.mjs'
import { computeCompactionBudget, inferContextWindow, loadCatalog, redactText, resolveModelRef, streamCompletion, streamTurnWithTools } from './provider.mjs'
import { applyWorktreeChanges, createIsolatedWorktree, isTransientArtifactPath, removeIsolatedWorktree, runGit } from './worktree.mjs'

export const ESCALATION_PROTOCOL_SUFFIX = [
  '',
  '[Orchestrator 协作与防断流规范]',
  '1. 大文件合理分段：约 250~500 行以内的常规源码文件可直接一次 `write_file` 完整落盘；仅超长文件（超过 500 行或预计超过 20KB，如大型单页 HTML/SVG 或超长源码）才先用 `write_file` 写主骨架、再用 `edit_file` 分 2～4 次大块补齐，严禁留下大量零散占位符反复小碎步 edit 十几次。',
  '2. 遇难自动退回：若遇到同一编译/测试报错连续尝试 2 次仍未解决、实际代码结构与假设严重冲突、或缺少关键权限，请立即停止盲改，保持代码干净，在最终回复首行输出 `[ESCALATE_TO_MAIN]` 并简述卡点，交回主脑模型接手。',
  '3. 需求歧义反问确认：若并非技术卡死，而是遇到关键需求歧义、破坏性变更或方案二选一需要主脑拍板，切勿盲猜硬改；请保持代码干净，在最终回复首行输出 `[ASK_MAIN]`，简洁列出待确认问题、备选方案与你的推荐项，等待主脑带原会话回复后继续执行。',
  '4. 边界自律与闭环优先：只读取自己负责的文件及任务明确指定的共享契约，非必要不要反复读取其他并行工人正在编写的无关文件以免上下文膨胀；核心功能实现并完成 1 次语法/构建自检闭环后立即简洁汇报交卷，切勿为了微调非关键细节反复编辑已成型文件而耗尽时长。',
].join('\n')

export const REVIEW_PROTOCOL_RUBRIC = [
  '',
  '[代码审查标准（只看不改）]',
  '1. 只审查本次改动及其直接上下文：提出疑点前先核对项目里的调用方、设计取舍、文档与已有检查，勿凭空猜测或报纯代码风格问题。',
  '2. 仅输出真实可触发的问题，按 [高/中/低] 分级，每条写明「文件:行号 + 怎么发生 + 后果/同类位置」，同源问题合并为一条；若未发现问题请明确写“没有发现问题”。',
  '3. 严格保持只读：不得修改文件、不得执行 git commit / checkout / reset。',
].join('\n')

export const AUTO_CONTINUE_PROMPT = '刚才上游流式连接中断（可能是单次输出过长触发网关截断）。请基于当前会话已保存的上下文接着上一步继续完成剩余任务；若需写入体积较大的文件（如长 HTML/SVG/长源码），请先用 write 写入基础骨架，再用 edit 工具分 2~3 次分段补全，避免单次超长输出再次断流。'
export const DEFAULT_AGENT_TIMEOUT_MS = 1_800_000
export const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 180_000
export const DEFAULT_ADVISOR_MAX_USES = 3
const MAX_AUTO_CONTINUES = 3
const DEFAULT_RETRY_BACKOFFS_MS = Object.freeze([2500, 6000, 12000])

export function buildLengthContinuePrompt(previousText = '') {
  const trimmed = String(previousText || '').trimEnd()
  if (!trimmed) return AUTO_CONTINUE_PROMPT
  const tail = trimmed.slice(-140)
  return [
    '刚才上游流式连接中断（上一条回复因达到单次输出长度上限被截断）。严禁从头重写标题、前言或任何已经输出过的内容！',
    '请严格紧接以下末尾锚点之后的下一个字符直接继续输出剩余部分（不要重复锚点本身，也不要重新总结前文）：',
    '<<<',
    tail,
    '>>>',
  ].join('\n')
}

export function stitchContinuationText(existing = '', next = '') {
  const prev = String(existing || '')
  const curr = String(next || '')
  if (!prev) return curr
  if (!curr) return prev
  // Guard against models that ignored the anti-repeat prompt and rewrote the whole document from the exact same heading.
  if (prev.length >= 200) {
    const firstPrevLine = prev.split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
    const firstCurrLine = curr.split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
    if (firstPrevLine.length >= 12 && firstPrevLine === firstCurrLine && curr.length >= prev.length * 0.7) {
      return curr.length >= prev.length ? curr : prev
    }
  }
  const maxOverlap = Math.min(240, prev.length, curr.length)
  for (let len = maxOverlap; len >= 6; len--) {
    if (prev.endsWith(curr.slice(0, len))) {
      return prev + curr.slice(len)
    }
  }
  return prev + curr
}

export function isLocalBudgetTimeoutError(error, reasonText = '') {
  if (error?.isLocalBudgetTimeout) return true
  const msg = String(reasonText || error?.message || error || '')
  if (/空闲超时/.test(msg)) return false
  return /子 Agent (?:运行超时|达到总运行时间上限)/.test(msg)
}

export function isAgentFallbackEligible(errorText) {
  return /\b(?:404|429|500|502|503|504)\b|not_found_error|model_not_found|unrecognized_model|switched off|is not served|no_available_account|冷却|rate[ _-]?limit|overloaded/i.test(String(errorText || ''))
}

function cancelFlagPath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.cancel`)
}

function clearCancelFlag(sessionsDir, sessionId) {
  const flag = cancelFlagPath(sessionsDir, sessionId)
  if (flag && existsSync(flag)) {
    try { unlinkSync(flag) } catch {}
  }
}

export function isRecoverableStreamDrop(errorText) {
  const msg = String(errorText || '')
  if (!msg) return false
  if (/\b40[1234]\b|payment required|invalid.*api[-_ ]?key|unrecognized_model|model_not_found/i.test(msg)) {
    return false
  }
  return /finish_reason:\s*(?:error|length)|connection error|network error|stream.*(?:closed|aborted|error|premature)|terminated|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_[A-Z0-9_]+|fetch failed|502\b|503\b|504\b|overloaded/i.test(msg)
}

const ZOMBIE_RUNNING_STALE_MS = 10 * 60_000
const MAX_LIVE_ASKS = 20
const MAX_LIVE_ASK_AGE_MS = 3 * 86_400_000
const STRAY_TMP_MAX_AGE_MS = 5 * 60_000

const ACTIVE_WORKER_STATUSES = new Set(['running', 'summarizing', 'queued'])
const ARCHIVABLE_SESSION_STATUSES = new Set(['completed', 'max_turns', 'cancelled', 'error', 'interrupted'])
const ARCHIVE_PROTOCOL_MAX_CHARS = 120_000
const ARCHIVE_PROTOCOL_KEEP_RECENT = 8
const ARCHIVE_PROTOCOL_STALE_CHARS = 450
const ARCHIVE_REASONING_KEEP_TURNS = 6
const ARCHIVE_REASONING_RECENT_CHARS = 2500
const ARCHIVE_REASONING_OLD_CHARS = 220
const ARCHIVE_TOOL_ARG_CHARS = 400
const ARCHIVE_TOOL_ARG_FIELD_CHARS = 160
const ARCHIVE_TOOL_SUMMARY_CHARS = 300
const DEFAULT_QUOTA_GROUP_CONCURRENCY = 1

export const DEFAULT_AGENT_PAUSE_SUMMARY_PROMPT = '主代理已请求你暂时停下工具调用并先交出一份阶段性总结。请不要再调用任何工具，直接基于目前已完成的工作简洁汇报：1) 已完成项与具体修改的文件；2) 关键发现与验证结果；3) 尚未完成项与卡点；4) 如后续续跑建议从哪一步接着做。'

export function isActiveWorkerStatus(status) {
  return ACTIVE_WORKER_STATUSES.has(String(status || ''))
}

function controlFilePath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.control.json`)
}

function clearControlFile(sessionsDir, sessionId) {
  const file = controlFilePath(sessionsDir, sessionId)
  if (file && existsSync(file)) {
    try { unlinkSync(file) } catch {}
  }
}

function readControlFile(sessionsDir, sessionId) {
  const file = controlFilePath(sessionsDir, sessionId)
  if (!file || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function inboxFilePath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.inbox.jsonl`)
}

function clearInboxFile(sessionsDir, sessionId) {
  const file = inboxFilePath(sessionsDir, sessionId)
  if (file && existsSync(file)) {
    try { unlinkSync(file) } catch {}
  }
}

function readInboxMessages(sessionsDir, sessionId) {
  const file = inboxFilePath(sessionsDir, sessionId)
  if (!file || !existsSync(file)) return []
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const out = []
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === 'object' && parsed.messageId && parsed.message) {
          out.push(parsed)
        }
      } catch {}
    }
    return out
  } catch {
    return []
  }
}

export function detectMalformedFinalAnswer(text) {
  const raw = String(text || '')
  const trimmed = raw.trim()
  if (!trimmed) {
    return { malformed: true, reason: 'empty_answer', detail: '模型返回空白结果' }
  }
  const hasRawMarkupToken = /<[｜|]DSML[｜|][^>]*>|<(?:tool_call|function_calls|antml:function_calls)\b|<invoke\s+name\s*=/i.test(trimmed)
  if (!hasRawMarkupToken) {
    return { malformed: false, reason: '', detail: '' }
  }
  // Strip fenced code blocks and inline code so code reviews quoting markup tags do not trigger false positives.
  const withoutCode = trimmed
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ')
  const startsWithMarkup = /^\s*(?:<[｜|]DSML[｜|]|<(?:tool_call|function_calls|antml:function_calls)\b|<invoke\s+name\s*=)/i.test(trimmed)
  const strippedProse = withoutCode
    .replace(/<[｜|]DSML[｜|][\s\S]*?<\/[｜|]DSML[｜|][^>]*>/gi, ' ')
    .replace(/<\/?[｜|]DSML[｜|][^>]*>/gi, ' ')
    .replace(/<(tool_call|function_calls|antml:function_calls)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<invoke\b[\s\S]*?<\/invoke>/gi, ' ')
    .replace(/<\/?(?:tool_call|function_calls|antml:function_calls|invoke|parameter)\b[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (startsWithMarkup || (/<[｜|]DSML[｜|]|<(?:tool_call|function_calls|antml:function_calls)\b|<invoke\s+name\s*=/i.test(withoutCode) && strippedProse.length < 24)) {
    return { malformed: true, reason: 'raw_tool_markup', detail: '最终回复包含未执行的原始工具调用标记，缺少有效正文报告' }
  }
  return { malformed: false, reason: '', detail: '' }
}

const VERIFY_NON_EXEC_PREFIX_RE = /^(?:echo|printf|write-output|write-host|cat|type|head|tail|more|less|rg|grep|egrep|fgrep|findstr|select-string|rem|#|::)\b/i
const VERIFY_HARMLESS_PREAMBLE_RE = /^(?:cd|chdir|pushd|popd|set-location|sl|export|set|\$env:[A-Za-z_][A-Za-z0-9_]*\s*=|\[Console\]::[A-Za-z0-9_.]+\s*=|chcp\b)/i
const SOURCE_EDIT_TOOL_SET = new Set(['write_file', 'edit_file', 'delete_file', 'apply_patch', 'multi_edit', 'replace_file_content'])
const activeAdvisorGroupCalls = new Map()
const DEFAULT_ADVISOR_QUOTA_WAIT_MS = 12_000
const MCP_WRITE_TOOL_NAMES = new Set([
  'lvai_generate_vi', 'lvai_edit_vi', 'lvai_replace_controls', 'lvai_graft_diagram',
  'lvai_delete_node', 'lvai_insert_node', 'pylv_rebuild', 'pylv_apply',
])
const MCP_DOMAIN_CHECK_TOOL_NAMES = new Set(['lvai_exec_state', 'lvai_check_wiring', 'lvai_error_list'])
const TMP_DIR_PREFIX = String(tmpdir() || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export function mcpToolLeaf(name) {
  const s = String(name || '')
  const i = Math.max(s.lastIndexOf('.'), s.lastIndexOf('/'))
  return (i >= 0 ? s.slice(i + 1) : s).trim()
}

export function isMcpWriteToolName(name) {
  const leaf = mcpToolLeaf(name).toLowerCase()
  if (!leaf) return false
  if (MCP_WRITE_TOOL_NAMES.has(leaf)) return true
  if (/^lvai_set_/.test(leaf) || /^lvai_create_/.test(leaf)) return true
  return false
}

export function isMcpDomainCheckToolName(name) {
  return MCP_DOMAIN_CHECK_TOOL_NAMES.has(mcpToolLeaf(name).toLowerCase())
}

// Auxiliary analysis/screenshot scripts written to an EXTERNAL Antigravity session scratch or to an
// OS temp/scratch dir OUTSIDE the workspace must never count as business file modifications (nor bump
// the verification revision -> would falsely stale tests). Files that resolve INSIDE workspaceRoot are
// NEVER treated as scratch (protects dev clones living under os.tmpdir() and in-repo scratch-named files).
export function isScratchArtifactPath(rawPath, workspaceRoot = '') {
  const raw = String(rawPath || '').trim()
  if (!raw) return false
  const s = raw.replace(/\\/g, '/')
  const wsRaw = String(workspaceRoot || '').trim()
  if (wsRaw) {
    const wsNorm = path.posix.normalize(wsRaw.replace(/\\/g, '/')).replace(/\/+$/, '')
    const joined = (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw))
      ? s
      : `${wsNorm}/${s}`
    const absNorm = path.posix.normalize(joined).replace(/\/+$/, '')
    const wsCmp = wsNorm.toLowerCase()
    const absCmp = absNorm.toLowerCase()
    const inside = absCmp === wsCmp || absCmp.startsWith(`${wsCmp}/`)
    // Always protect files inside the active workspace (even if the workspace itself lives under
    // os.tmpdir() or under an Antigravity scratch folder, so relative and absolute paths agree).
    if (inside) return false
    // Outside the workspace: explicit Antigravity session scratch or temp/scratch dirs are auxiliary.
    if (/(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+\/scratch(?:\/|$)/i.test(absNorm)) return true
    if (TMP_DIR_PREFIX && (absCmp === TMP_DIR_PREFIX || absCmp.startsWith(`${TMP_DIR_PREFIX}/`))) return true
    if (/(?:^|\/)brain\/[^/]+\/scratch(?:\/|$)/i.test(absNorm)) return true
    return false
  }
  // No workspaceRoot: explicit external Antigravity session scratch or explicit ABSOLUTE brain/<id>/scratch.
  if (/(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+\/scratch(?:\/|$)/i.test(s)) return true
  const isAbs = path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || s.startsWith('/')
  if (isAbs && /(?:^|\/)brain\/[^/]+\/scratch(?:\/|$)/i.test(s)) return true
  return false
}

function coerceNumberOrUndefined(v) {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

// Shared domain verdict used by BOTH the JSON and the plain-text branches. Any explicit non-clean
// state (execState !== 1 / errors > 0 / broken > 0) is ALWAYS failed; a pass needs an explicit ok:true
// plus at least one clean signal; anything else is unconfirmed (never silently passed).
function classifyDomainStatus({ callOk, explicitOk, execState, errors, broken }) {
  const hasErrorSignal = (execState !== undefined && execState !== 1)
    || (errors !== undefined && errors > 0)
    || (broken !== undefined && broken > 0)
  const hasCleanSignal = execState === 1 || errors === 0 || broken === 0
  if (callOk === false || explicitOk === false || hasErrorSignal) return 'failed'
  if (explicitOk === true && hasCleanSignal) return 'passed'
  return 'unconfirmed'
}

// Domain validators (LabVIEW etc.): parse the real status from the tool body/JSON. Only an explicit
// clean state (execState===1 / errors===0 / broken===0 alongside ok:true) counts as passed; never
// treat an arbitrary MCP ok:true as a domain pass.
export function parseMcpDomainCheck(toolName, ok, outputText) {
  const leaf = mcpToolLeaf(toolName).toLowerCase()
  if (!MCP_DOMAIN_CHECK_TOOL_NAMES.has(leaf)) return null
  const raw = String(outputText || '')
  let data = null
  try { data = JSON.parse(raw) } catch {
    const m = raw.match(/\{[\s\S]*\}/)
    if (m) { try { data = JSON.parse(m[0]) } catch {} }
  }
  const record = { tool: leaf, status: 'unconfirmed' }
  let execState
  let errors
  let broken
  let explicitOk
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    execState = coerceNumberOrUndefined(data.execState ?? data.exec_state)
    errors = coerceNumberOrUndefined(data.errors ?? data.errorCount ?? data.error_count)
    broken = coerceNumberOrUndefined(
      data.broken ?? data.brokenCount ?? data.broken_count
      ?? (Array.isArray(data.brokenNodes) ? data.brokenNodes.length : undefined),
    )
    // Explicit failure always takes precedence when a wrapper mixes ok:true with success:false (or vice versa).
    if (data.ok === false || data.success === false) explicitOk = false
    else if (data.ok === true || data.success === true) explicitOk = true
  } else {
    // Text branch: extract structured numbers with FULL digit boundaries (so `execState: 10` is not
    // mistaken for `1`, and `execState: 0` is correctly treated as failed), then share the verdict.
    const mExec = raw.match(/\bexec_?state\s*[:=]\s*(-?\d+)\b/i)
    const mErr = raw.match(/\berrors?(?:_?count)?\s*[:=]\s*(\d+)\b/i)
    const mBroken = raw.match(/\bbroken(?:_?count)?\s*[:=]\s*(\d+)\b/i)
    const mOk = raw.match(/\bok\s*[:=]\s*(true|false)\b/i)
    if (mExec) execState = Number(mExec[1])
    if (mErr) errors = Number(mErr[1])
    if (mBroken) broken = Number(mBroken[1])
    if (mOk) explicitOk = mOk[1].toLowerCase() === 'true'
  }
  if (execState !== undefined) record.execState = execState
  if (errors !== undefined) record.errors = errors
  if (broken !== undefined) record.broken = broken
  record.status = classifyDomainStatus({ callOk: ok !== false, explicitOk, execState, errors, broken })
  return record
}

function extractFileRefsFromText(text) {
  const s = String(text || '')
  const out = new Set()
  const re = /(?:[A-Za-z]:[\\/])?(?:[^\s"'`<>|,;:()\[\]{}]+[\\/])*[^\s"'`<>|,;:()\[\]{}]+\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx|py|ps1|sh|json|md|txt|java|cs|go|rs|c|h|cc|cpp|vhd|ctl|vi|gvi|html|css|svg|vue|yaml|yml)(?::\d+(?:-\d+)?)?/gi
  let m
  while ((m = re.exec(s))) {
    const ref = m[0].replace(/:\d+(?:-\d+)?$/, '').trim()
    if (ref && ref.length <= 300) out.add(ref)
  }
  return [...out]
}

// contextFiles = files the advisor actually received via the question/context (scratch filtered out).
function extractAdvisorContextFiles(question, contextText, workspaceRoot = '') {
  const all = new Set([
    ...extractFileRefsFromText(question),
    ...extractFileRefsFromText(contextText),
  ])
  return [...all].filter(p => !isScratchArtifactPath(p, workspaceRoot)).slice(0, 40)
}

// True only when the attached context actually carries substantive code / diff material (not prose
// length alone and not merely a verbal filename mention). Guards reviewedFiles against false coverage.
function hasSubstantiveReviewEvidence(text) {
  const t = String(text || '')
  if (!t.trim()) return false
  if (/diff --git\s+a\/\S+\s+b\/\S+/i.test(t) && /@@\s*-\d+(?:,\d+)?\s+\+\d+/i.test(t)) return true
  if (/(?:^|\n)[+-]{3}\s+[ab]\/\S+/.test(t) && /@@\s*-\d+(?:,\d+)?\s+\+\d+/i.test(t)) return true
  if (/```[\s\S]+?```/.test(t)) return true
  if (/(?:^|\n)\s*\d+\s*[:|]\s*\S/.test(t)) return true
  return false
}

// Extract ONLY files that actually have attached diff hunks or explicitly bound code blocks —
// NEVER sweep filenames from prose or from import statements inside another file's diff body.
function extractReviewEvidenceFiles(text, workspaceRoot = '') {
  const t = String(text || '')
  const out = new Set()
  const addClean = raw => {
    const cleaned = String(raw || '').trim().replace(/^["'`]|["'`]$/g, '').replace(/^[ab]\//, '')
    if (cleaned && cleaned !== '/dev/null' && !isScratchArtifactPath(cleaned, workspaceRoot)) {
      out.add(cleaned)
    }
  }

  // 1. Unified diff sections: only headers whose diff block actually carries a hunk (@@)
  const diffSections = t.split(/(?=^diff --git\s+a\/\S+\s+b\/\S+)/m)
  let foundUnifiedDiff = false
  for (const sec of diffSections) {
    const hdr = sec.match(/^diff --git\s+a\/(\S+)\s+b\/(\S+)/i)
    if (!hdr) continue
    foundUnifiedDiff = true
    if (/@@\s*-\d+(?:,\d+)?\s+\+\d+/i.test(sec)) {
      addClean(hdr[2] || hdr[1])
    }
  }
  if (!foundUnifiedDiff && /@@\s*-\d+(?:,\d+)?\s+\+\d+/i.test(t)) {
    for (const m of t.matchAll(/(?:^|\n)\+\+\+\s+(?:b\/)?(\S+)/g)) {
      addClean(m[1])
    }
  }

  // 2. Fenced code blocks: only bind a file path declared on the fence info line or immediately
  //    preceding heading/label line (not filenames imported inside the code body).
  const lines = t.split(/\r?\n/)
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!inFence && /^\s*```/.test(line)) {
      inFence = true
      const fenceRefs = extractFileRefsFromText(line)
      if (fenceRefs.length === 1) {
        addClean(fenceRefs[0])
      } else if (i > 0) {
        const prevLine = lines[i - 1].trim()
        if (prevLine && prevLine.length <= 160) {
          const prevRefs = extractFileRefsFromText(prevLine)
          if (prevRefs.length === 1) addClean(prevRefs[0])
        }
      }
    } else if (inFence && /^\s*```\s*$/.test(line)) {
      inFence = false
    }
  }

  // 3. Numbered code listing with an explicit single-file header line immediately above it
  if (!out.size && /(?:^|\n)\s*\d+\s*[:|]\s*\S/.test(t)) {
    for (let i = 1; i < lines.length; i++) {
      if (/^\s*\d+\s*[:|]\s*\S/.test(lines[i]) && !/^\s*\d+\s*[:|]\s*\S/.test(lines[i - 1])) {
        const prevRefs = extractFileRefsFromText(lines[i - 1])
        if (prevRefs.length === 1) addClean(prevRefs[0])
      }
    }
  }

  return [...out].slice(0, 40)
}

function isWeakModelName(model) {
  const m = String(model || '').toLowerCase()
  if (!m) return false
  return /(?:^|[._/-])(?:flash|lite|mini|nano|tiny|small|haiku|cheap|budget|economy|spare|junior)(?:$|[._/-])/.test(m)
}

function isWeakWorkerRole(role) {
  return /(低|普通|一般|初级|廉价|便宜|备用|次要|打杂|杂工|junior|intern|cheap|budget|backup|spare|flash|fast|lite|mini)/i.test(String(role || ''))
}

function isSeniorAdvisorRole(role) {
  return /(高级|顾问|架构|专家|总工|senior|advisor|architect|lead|principal)/i.test(String(role || ''))
}

// A strong-advisor candidate must not be a user-manual-only model, a weak/low-tier model, or a model
// assigned to an obviously low/ordinary worker role. This blocks downgrading an advanced worker to a
// cheap model (e.g. glm-5.3-flash) acting as its senior advisor, while honoring explicit senior/advisor roles.
function isWeakAdvisorRef(ref, mixCfg) {
  const s = String(ref || '')
  if (!s) return false
  const excluded = Array.isArray(mixCfg?.excludeFromAutoMix) ? mixCfg.excludeFromAutoMix.map(String) : []
  if (excluded.includes(s)) return true
  const roles = mixCfg?.teamworkRoles && typeof mixCfg.teamworkRoles === 'object' ? mixCfg.teamworkRoles : {}
  let hasSeniorRole = false
  for (const [role, r] of Object.entries(roles)) {
    if (String(r) !== s) continue
    if (isWeakWorkerRole(role)) return true
    if (isSeniorAdvisorRole(role)) hasSeniorRole = true
  }
  if (hasSeniorRole) return false
  const model = s.includes('::') ? s.slice(s.indexOf('::') + 2) : s
  if (isWeakModelName(model)) return true
  return false
}

function isStrongModelFamily(model) {
  const m = String(model || '').toLowerCase()
  if (!m) return false
  if (/^codex\//.test(m) || /(?:^|\/)codex[-_/]/.test(m)) return true
  if (/gpt-?[5-9](?:$|[._-])/.test(m) || /gpt-?[5-9]\b/.test(m)) return true
  if (/claude-(?:opus|sonnet)\b/.test(m)) return true
  if (/gemini[-_].*pro\b/.test(m) || /\bneon\b/.test(m)) return true
  if (/deepseek-r/.test(m) || /deepseek-v[4-9]/.test(m)) return true
  if (/(?:^|[._/-])smart(?:$|[._/-])/.test(m)) return true
  return false
}

// Positive qualification for auto / same_provider advisor fallback: a candidate must not be weak AND
// must positively qualify as a strong/senior advisor (explicit allowlist, senior advisor role, or a
// known strong model family). Unqualified/ordinary/unknown models (e.g. `general-model`) are filtered.
function isQualifiedStrongAdvisorRef(ref, mixCfg) {
  const s = String(ref || '')
  if (!s) return false
  if (isWeakAdvisorRef(s, mixCfg)) return false
  const allow = Array.isArray(mixCfg?.advisorFallbackAllowlist) ? mixCfg.advisorFallbackAllowlist.map(String) : []
  if (allow.includes(s)) return true
  const roles = mixCfg?.teamworkRoles && typeof mixCfg.teamworkRoles === 'object' ? mixCfg.teamworkRoles : {}
  for (const [role, r] of Object.entries(roles)) {
    if (String(r) === s && isSeniorAdvisorRole(role)) return true
  }
  const model = s.includes('::') ? s.slice(s.indexOf('::') + 2) : s
  if (isStrongModelFamily(model)) return true
  return false
}

function makeAdvisorUnavailableErr(reason) {
  const e = new Error(`advisor_unavailable: ${reason}`)
  e.advisorCode = 'advisor_unavailable'
  return e
}


function stripQuotedText(text) {
  return String(text || '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
}

function splitCommandSegments(cmd) {
  const src = String(cmd || '')
  const out = []
  let cur = ''
  let opBefore = ''
  let inSingle = false
  let inDouble = false
  const pushCur = nextOp => {
    const trimmed = cur.trim()
    if (trimmed) out.push({ text: trimmed, opBefore })
    cur = ''
    opBefore = nextOp
  }
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\\' && inDouble && i + 1 < src.length) {
      cur += ch + src[i + 1]
      i++
      continue
    }
    if (ch === '\'' && !inDouble) {
      inSingle = !inSingle
      cur += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      cur += ch
      continue
    }
    if (!inSingle && !inDouble) {
      if (ch === '&' && src[i + 1] === '&') {
        pushCur('&&')
        i++
        continue
      }
      if (ch === '|' && src[i + 1] === '|') {
        pushCur('||')
        i++
        continue
      }
      if (ch === ';') {
        pushCur(';')
        continue
      }
      if (ch === '\r' || ch === '\n') {
        pushCur('\n')
        continue
      }
    }
    cur += ch
  }
  const tail = cur.trim()
  if (tail) out.push({ text: tail, opBefore })
  return out
}

function normalizeVerifyTarget(kind, rawSegment) {
  const clean = String(rawSegment || '')
    .replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|\$env:[A-Za-z_][A-Za-z0-9_]*=\S+|set\s+\S+|env)\s+)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  const scriptMatch = clean.match(/["']?((?:[A-Za-z]:[/\\])?(?:[^\s"'`]*[/\\])?(?:test|check)[-_.A-Za-z0-9]*\.(?:js|cjs|mjs|py|ps1|sh))["']?/i)
  if (scriptMatch) {
    return `${kind}:${scriptMatch[1].replace(/\\/g, '/').toLowerCase()}`
  }
  return `${kind}:${clean.toLowerCase().slice(0, 80)}`
}

function classifyVerifySegmentDetailed(segment) {
  const trimmed = String(segment || '').trim()
  if (!trimmed) return null
  if (VERIFY_NON_EXEC_PREFIX_RE.test(trimmed)) return null
  const unquoted = stripQuotedText(trimmed)
  // Strip harmless leading env assignments inside a segment
  const core = unquoted.replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|\$env:[A-Za-z_][A-Za-z0-9_]*=\S+|set\s+\S+|env)\s+)+/i, '').trim()
  if (!core || VERIFY_NON_EXEC_PREFIX_RE.test(core)) return null
  const rawCore = trimmed.replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+|\$env:[A-Za-z_][A-Za-z0-9_]*=\S+|set\s+\S+|env)\s+)+/i, '').trim()
  const isNodeScriptTest = /(?:^|\s)(?:[^\s"'`]*[/\\])?node(?:\.exe)?\s+(?:--[a-z-]+(?:=\S+)?\s+)*["']?(?:[^\s"'`]*[/\\])?(?:tools|scripts|test|tests)[/\\](?:test|check)[-_.a-z0-9]*\.(?:js|cjs|mjs)["']?(?:\s|$)/i.test(rawCore)
  const isPyScriptTest = /(?:^|\s|&)(?:["']?[^\s"'`]*[/\\])?python(?:\d+(?:\.\d+)?)?(?:\.exe)?["']?\s+(?:-[A-Za-z]+\s+)*(?:-m\s+(?:unittest|pytest)\b|["']?(?:[^\s"'`]*[/\\])?(?:test|check)[-_.a-z0-9]*\.py["']?(?:\s|$))/i.test(rawCore)
  const isPathPytest = /(?:^|\s|&)(?:["']?[^\s"'`]*[/\\])?pytest(?:\.exe)?["']?(?:\s|$)/i.test(rawCore)
  if (
    isNodeScriptTest
    || isPyScriptTest
    || isPathPytest
    || /(?:^|\s)(?:node\s+--test|npm\s+(?:test|run\s+test(?::\S*)?)|pnpm\s+(?:test|run\s+test(?::\S*)?)|yarn\s+(?:test|run\s+test(?::\S*)?)|pytest|python(?:\d+(?:\.\d+)?)?\s+-m\s+(?:unittest|pytest)|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test|vitest|jest|check_config\.py)\b/i.test(core)
  ) {
    return { kind: 'test', targetKey: normalizeVerifyTarget('test', rawCore) }
  }
  if (/(?:^|\s)(?:npm\s+run\s+build(?::\S*)?|pnpm\s+(?:build|run\s+build(?::\S*)?)|yarn\s+(?:build|run\s+build(?::\S*)?)|cargo\s+build|vite\s+build|webpack\b|mvn\s+(?:compile|package)|gradle\s+build)\b/i.test(core)) {
    return { kind: 'build', targetKey: normalizeVerifyTarget('build', rawCore) }
  }
  if (/(?:^|\s)(?:npm\s+run\s+lint(?::\S*)?|pnpm\s+(?:lint|run\s+lint(?::\S*)?)|yarn\s+(?:lint|run\s+lint(?::\S*)?)|eslint\b|ruff\b|flake8\b|cargo\s+clippy|biome\s+check)\b/i.test(core)) {
    return { kind: 'lint', targetKey: normalizeVerifyTarget('lint', rawCore) }
  }
  if (/(?:^|\s)(?:npm\s+run\s+(?:typecheck|check)(?::\S*)?|pnpm\s+(?:typecheck|check|run\s+(?:typecheck|check)(?::\S*)?)|yarn\s+(?:typecheck|check)|tsc\b|mypy\b|pyright\b|cargo\s+check)\b/i.test(core)) {
    return { kind: 'typecheck', targetKey: normalizeVerifyTarget('typecheck', rawCore) }
  }
  return null
}

function classifyVerifySegment(segment) {
  return classifyVerifySegmentDetailed(segment)?.kind || null
}

function normalizeVerifyErrorSig(output = '') {
  const text = String(output || '').trim()
  if (!text) return 'empty_error'
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const keyLine = lines.find(l => /(?:error|exception|assert|fail|syntaxerror|typeerror|referenceerror|importerror|modulenotfound|enoent|cannot find|traceback|parsererror)/i.test(l))
    || lines[lines.length - 1]
    || text.slice(0, 160)
  return keyLine
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec)\b/gi, '<t>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
    .toLowerCase()
}

export function inferVerificationDetails(toolTrace = [], options = {}) {
  const trace = Array.isArray(toolTrace) ? toolTrace : []
  const workspaceRoot = String(options?.workspaceRoot || '')
  let revision = 0
  const targetsByKind = {
    test: new Map(),
    build: new Map(),
    lint: new Map(),
    typecheck: new Map(),
  }
  let unconfirmedCount = 0
  const domainLatest = new Map()
  for (const tr of trace) {
    if (!tr || typeof tr !== 'object') continue
    const tool = String(tr.tool || '')
    if (SOURCE_EDIT_TOOL_SET.has(tool) && tr.ok !== false) {
      // Scratch/temporary analysis scripts must NOT bump the business verification revision.
      const editedPath = tr.args?.path || tr.args?.file || tr.args?.target || tr.args?.filePath || ''
      if (!isScratchArtifactPath(editedPath, workspaceRoot)) revision += 1
      continue
    }
    if (tool === 'mcp_call_tool') {
      const mcpToolName = tr.args?.tool || tr.args?.name || ''
      // MCP write operations that mutate business artifacts (LabVIEW etc.) invalidate prior verification.
      if (isMcpWriteToolName(mcpToolName) && tr.ok !== false) {
        revision += 1
        continue
      }
      // MCP domain validators contribute checks.domain / domainChecks with their real parsed status.
      // Keyed by tool+target so the LATEST check per target supersedes earlier ones (fail -> fix -> pass).
      if (isMcpDomainCheckToolName(mcpToolName)) {
        const dc = tr.domainCheck || parseMcpDomainCheck(mcpToolName, tr.ok, tr.output || tr.outputText || '')
        if (dc) {
          const target = String(tr.args?.viPath || tr.args?.path || tr.args?.vi || dc.target || '')
          const key = `${dc.tool}::${target}`
          const prev = domainLatest.get(key)
          // Same-target same-revision explicit failure can ONLY be cleared by an explicit pass (or
          // a newer business revision); an unconfirmed check must NEVER overwrite a known failure.
          if (prev && prev.revision === revision && prev.status === 'failed' && dc.status === 'unconfirmed') {
            continue
          }
          domainLatest.set(key, { ...dc, target, revision })
        }
        continue
      }
      continue
    }
    if (tool !== 'run_command') continue
    const cmd = String(tr.args?.command || tr.args?.cmd || tr.summary || '')
    if (!cmd.trim()) continue
    const segments = splitCommandSegments(cmd)
    const effective = segments.filter(s => !VERIFY_HARMLESS_PREAMBLE_RE.test(s.text))
    if (!effective.length) continue
    const matched = []
    for (let idx = 0; idx < effective.length; idx++) {
      const hit = classifyVerifySegmentDetailed(effective[idx].text)
      if (hit) matched.push({ ...hit, idx, opBefore: effective[idx].opBefore })
    }
    if (!matched.length) continue
    const okKnown = typeof tr.ok === 'boolean'
    if (!okKnown) {
      unconfirmedCount += matched.length
      continue
    }
    const hasUncheckedSep = effective.slice(1).some(s => s.opBefore === ';' || s.opBefore === '||' || s.opBefore === '\n')
    if (!hasUncheckedSep) {
      // Single command or pure && chain
      if (tr.ok) {
        for (const m of matched) {
          targetsByKind[m.kind].set(m.targetKey, { status: 'passed', revision })
        }
      } else {
        // On && failure, only the first matched check can be conservatively attributed as failed;
        // subsequent checks after && may never have executed.
        const first = matched[0]
        targetsByKind[first.kind].set(first.targetKey, { status: 'failed', revision })
        if (matched.length > 1) unconfirmedCount += matched.length - 1
      }
      continue
    }
    // Compound command using ';', '||' or newlines: earlier segments' exit codes are masked by later segments.
    const lastIdx = effective.length - 1
    const lastSeg = effective[lastIdx]
    for (const m of matched) {
      const isFinalNonOr = m.idx === lastIdx && lastSeg.opBefore !== '||'
      if (isFinalNonOr) {
        targetsByKind[m.kind].set(m.targetKey, { status: tr.ok ? 'passed' : 'failed', revision })
      } else {
        unconfirmedCount += 1
      }
    }
  }

  const checks = {}
  const failedTargets = []
  let anyRun = false
  let anyFailed = false
  let anyStale = false
  for (const kind of ['test', 'build', 'lint', 'typecheck']) {
    const map = targetsByKind[kind]
    if (!map.size) {
      checks[kind] = 'not_run'
      continue
    }
    anyRun = true
    let kindFailed = false
    let kindStale = false
    for (const [targetKey, rec] of map.entries()) {
      if (rec.status === 'failed') {
        kindFailed = true
        failedTargets.push(targetKey)
      } else if (rec.revision < revision) {
        kindStale = true
      }
    }
    if (kindFailed) {
      checks[kind] = 'failed'
      anyFailed = true
    } else if (kindStale) {
      checks[kind] = 'stale'
      anyStale = true
    } else {
      checks[kind] = 'passed'
    }
  }

  let domainChecks
  let domainFailed = false
  let domainStale = false
  let domainUnconfirmed = false
  let domainPassed = false
  if (domainLatest.size) {
    domainChecks = [...domainLatest.values()].map(d => {
      let status = d.status
      if (status === 'passed' && d.revision < revision) status = 'stale'
      if (status === 'failed') domainFailed = true
      else if (status === 'stale') domainStale = true
      else if (status === 'passed') domainPassed = true
      else domainUnconfirmed = true
      return {
        tool: d.tool,
        status,
        ...(d.target ? { target: d.target } : {}),
        ...(d.execState !== undefined ? { execState: d.execState } : {}),
        ...(d.errors !== undefined ? { errors: d.errors } : {}),
        ...(d.broken !== undefined ? { broken: d.broken } : {}),
      }
    })
    checks.domain = domainFailed ? 'failed' : (domainStale ? 'stale' : (domainUnconfirmed ? 'unconfirmed' : 'passed'))
  }

  // Domain checks participate in overall / stale: failed always wins, then stale, then an explicit
  // pass; an unconfirmed-only domain check is never reported as passed.
  const anyFailedAll = anyFailed || domainFailed
  const anyStaleAll = anyStale || domainStale
  let overall
  if (anyFailedAll) overall = 'failed'
  else if (anyStaleAll) overall = 'stale'
  else if (anyRun || domainPassed) overall = 'passed'
  else if (domainChecks) overall = 'unconfirmed'
  else overall = 'not_run'

  return {
    revision,
    checks,
    stale: anyStaleAll,
    overall,
    ...(unconfirmedCount > 0 ? { unconfirmedCount } : {}),
    ...(failedTargets.length ? { failedTargets } : {}),
    ...(domainChecks ? { domainChecks } : {}),
  }
}

export function buildVerificationId(sessionId, details) {
  const sid = String(sessionId || '').trim()
  const overall = String(details?.overall || '')
  if (!sid || !overall || overall === 'not_run') return ''
  const rev = Number.isFinite(Number(details?.revision)) ? Number(details.revision) : 0
  return `ver:${sid}:r${rev}:${overall}`
}

export function inferVerificationStatus(toolTrace = [], options = {}) {
  return inferVerificationDetails(toolTrace, options).overall
}

function getCurrentBusinessRevision(src) {
  const vd = src?.verificationDetails
  if (vd && Number.isFinite(Number(vd.revision))) return Number(vd.revision)
  return inferVerificationDetails(Array.isArray(src?.toolTrace) ? src.toolTrace : [], { workspaceRoot: src?.cwd || '' }).revision
}

export function summarizeAdvisorReviewScope(src) {
  const history = Array.isArray(src?.advisorHistory) ? src.advisorHistory : []
  const covered = new Set()
  const categories = new Set()
  const currentRevision = getCurrentBusinessRevision(src)
  const workspaceRoot = String(src?.cwd || '')
  for (const entry of history) {
    if (!entry || entry.ok !== true) continue
    const cat = String(entry.category || '').trim().toLowerCase()
    if (cat) categories.add(cat)
    // Only review consultations (or legacy calls with no category) certify file review coverage;
    // architecture / debugging / decision Q&A must never pollute coveredFiles.
    if (cat && cat !== 'review') continue
    if (Array.isArray(entry.reviewedFiles)) {
      for (const rf of entry.reviewedFiles) {
        const p = typeof rf === 'string' ? rf : rf?.path
        if (typeof p !== 'string' || !p.trim() || isScratchArtifactPath(p, workspaceRoot)) continue
        const rev = (rf && typeof rf === 'object' && Number.isFinite(Number(rf.revision))) ? Number(rf.revision) : Number.NaN
        // A file only stays certified if it was not modified again after the review (revision match).
        if (Number.isFinite(rev) && rev !== currentRevision) continue
        covered.add(p.trim())
      }
    } else if (Array.isArray(entry.coveredFiles)) {
      // Legacy entries (pre-v1.9.4) only carried coveredFiles.
      for (const f of entry.coveredFiles) {
        if (typeof f === 'string' && f.trim() && !isScratchArtifactPath(f, workspaceRoot)) covered.add(f.trim())
      }
    }
  }
  return {
    coveredFiles: [...covered].slice(0, 60),
    categories: [...categories].slice(0, 10),
  }
}

function liveStateFilePath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.live.json`)
}

function clearLiveStateFile(sessionsDir, sessionId) {
  const liveFile = liveStateFilePath(sessionsDir, sessionId)
  if (liveFile && existsSync(liveFile)) {
    try { unlinkSync(liveFile) } catch {}
  }
}

function readLiveStateOverlay(sessionId, sessionsDir) {
  const liveFile = liveStateFilePath(sessionsDir, sessionId)
  if (!liveFile || !existsSync(liveFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(liveFile, 'utf8'))
    return parsed && typeof parsed === 'object' && parsed.id === sessionId ? parsed : null
  } catch {
    return null
  }
}

function mergeLiveStateOverlay(raw, overlay) {
  if (!raw || !isActiveWorkerStatus(raw.status) || !overlay || overlay.id !== raw.id) return raw
  const rawTs = Number(raw.updatedAt) || 0
  const liveTs = Number(overlay.updatedAt) || 0
  if (liveTs < rawTs) return raw
  return {
    ...raw,
    ...(overlay.status && isActiveWorkerStatus(overlay.status) ? { status: overlay.status } : {}),
    ...(overlay.ownerPid ? { ownerPid: overlay.ownerPid } : {}),
    currentTurn: overlay.currentTurn ?? raw.currentTurn,
    modelTurns: overlay.modelTurns ?? raw.modelTurns,
    maxTurns: overlay.maxTurns ?? raw.maxTurns,
    lastTool: typeof overlay.lastTool === 'string' ? overlay.lastTool : raw.lastTool,
    live: overlay.live !== undefined ? overlay.live : raw.live,
    ...(overlay.metrics && typeof overlay.metrics === 'object' ? { metrics: overlay.metrics } : {}),
    updatedAt: liveTs,
  }
}

function clipArchiveText(text, maxChars) {
  const s = String(text || '')
  if (s.length <= maxChars) return s
  const marker = `…[已精简存档，原长 ${s.length} 字]`
  return marker.length >= maxChars ? marker.slice(0, maxChars) : s.slice(0, maxChars - marker.length) + marker
}

function compactArchiveToolArgs(args) {
  if (args === null || args === undefined) return args
  if (typeof args === 'string') return clipArchiveText(args, ARCHIVE_TOOL_ARG_CHARS)
  if (typeof args !== 'object') return args
  let raw = ''
  try { raw = JSON.stringify(args) } catch { return {} }
  if (raw.length <= ARCHIVE_TOOL_ARG_CHARS) return args
  if (Array.isArray(args)) {
    return { _truncated: clipArchiveText(raw, ARCHIVE_TOOL_ARG_CHARS) }
  }
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > ARCHIVE_TOOL_ARG_FIELD_CHARS) {
      out[k] = clipArchiveText(v, ARCHIVE_TOOL_ARG_FIELD_CHARS)
    } else if (v && typeof v === 'object') {
      const s = JSON.stringify(v)
      out[k] = s.length > ARCHIVE_TOOL_ARG_FIELD_CHARS ? clipArchiveText(s, ARCHIVE_TOOL_ARG_FIELD_CHARS) : v
    } else {
      out[k] = v
    }
  }
  if (JSON.stringify(out).length > ARCHIVE_TOOL_ARG_CHARS * 1.5) {
    return { _truncated: clipArchiveText(raw, ARCHIVE_TOOL_ARG_CHARS) }
  }
  return out
}

export function compactSessionForArchive(record, {
  maxProtocolChars = ARCHIVE_PROTOCOL_MAX_CHARS,
  keepRecentToolOutputs = ARCHIVE_PROTOCOL_KEEP_RECENT,
  maxStaleToolOutputChars = ARCHIVE_PROTOCOL_STALE_CHARS,
  keepFullReasoningTurns = ARCHIVE_REASONING_KEEP_TURNS,
  recentReasoningChars = ARCHIVE_REASONING_RECENT_CHARS,
  oldReasoningChars = ARCHIVE_REASONING_OLD_CHARS,
} = {}) {
  if (!record || typeof record !== 'object' || !ARCHIVABLE_SESSION_STATUSES.has(record.status)) return record
  const out = { ...record, live: null }
  if (Array.isArray(record.protocolMessages) && record.protocolMessages.length) {
    const msgs = structuredClone(record.protocolMessages)
    compactProtocolToolOutputs(record.protocol, msgs, {
      maxTotalChars: maxProtocolChars,
      keepRecent: keepRecentToolOutputs,
      maxStaleChars: maxStaleToolOutputChars,
    })
    out.protocolMessages = msgs
  }
  if (Array.isArray(record.turnReasonings) && record.turnReasonings.length) {
    const cutoff = Math.max(0, record.turnReasonings.length - keepFullReasoningTurns)
    out.turnReasonings = record.turnReasonings.map((r, i) => {
      const s = String(r || '')
      const limit = i >= cutoff ? recentReasoningChars : oldReasoningChars
      return s.length > limit ? clipArchiveText(s, limit) : s
    })
  }
  if (Array.isArray(record.toolTrace) && record.toolTrace.length) {
    out.toolTrace = record.toolTrace.map(tr => {
      if (!tr || typeof tr !== 'object') return tr
      return {
        ...tr,
        args: compactArchiveToolArgs(tr.args),
        summary: typeof tr.summary === 'string' && tr.summary.length > ARCHIVE_TOOL_SUMMARY_CHARS
          ? clipArchiveText(tr.summary, ARCHIVE_TOOL_SUMMARY_CHARS)
          : tr.summary,
      }
    })
  }
  return out
}

export function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function reconcileZombieRecord(raw, filePath, { now = Date.now() } = {}) {
  if (!raw || !isActiveWorkerStatus(raw.status)) return raw
  if (raw.id && runningTasks.has(raw.id)) return raw
  const pid = Number(raw.ownerPid) || 0
  const updatedAt = Number(raw.updatedAt) || 0
  const stale = updatedAt > 0 && (now - updatedAt) > ZOMBIE_RUNNING_STALE_MS
  const deadPid = pid > 0 && pid !== process.pid && !isPidAlive(pid)
  if (!deadPid && !stale) return raw
  const next = compactSessionForArchive({
    ...raw,
    status: 'interrupted',
    live: null,
    lastError: raw.lastError || (deadPid ? `后台进程 (PID ${pid}) 已退出，任务中断` : '长时间无心跳更新，任务可能已中断'),
    updatedAt: now,
  })
  if (filePath) {
    try {
      const tmp = `${filePath}.${process.pid}.${now}.tmp`
      writeFileSync(tmp, JSON.stringify(next), 'utf8')
      renameSync(tmp, filePath)
    } catch {
      try { writeFileSync(filePath, JSON.stringify(next), 'utf8') } catch {}
    }
    if (raw.id) clearLiveStateFile(path.dirname(filePath), raw.id)
  }
  return next
}

function sleepWithAbort(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('Aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizeAuditPath(p) {
  const s = String(p || '').replace(/^"|"$/g, '').trim()
  return process.platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s
}

export async function captureWorkspaceSnapshot(cwd, { includeFiles = true } = {}) {
  const dir = String(cwd || '').trim()
  if (!dir || !existsSync(dir)) return { skipped: true }
  const probe = await runGit(['-C', dir, 'rev-parse', '--is-inside-work-tree'], { timeoutMs: 8000 })
  if (!probe.ok || probe.stdout.trim() !== 'true') {
    if (probe.code === 'TIMEOUT') return { skipped: false, failed: true, includeFiles, head: '', files: new Map() }
    return { skipped: true }
  }
  const headRes = await runGit(['-C', dir, 'rev-parse', 'HEAD'], { timeoutMs: 8000 })
  if (!headRes.ok) {
    if (headRes.code === 'TIMEOUT') return { skipped: false, failed: true, includeFiles, head: '', files: new Map() }
    return { skipped: false, failed: false, includeFiles, head: '', files: new Map() }
  }
  const head = headRes.stdout.trim()
  const files = new Map()
  if (includeFiles) {
    const statusRes = await runGit(['-C', dir, '-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], { timeoutMs: 10000 })
    if (!statusRes.ok) {
      return { skipped: false, failed: true, includeFiles, head, files }
    }
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (!rawLine || rawLine.length < 4) continue
      const xy = rawLine.slice(0, 2)
      let rel = rawLine.slice(3).trim()
      if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim()
      rel = rel.replace(/^"|"$/g, '')
      if (!rel) continue
      let sig = xy
      try {
        const st = statSync(path.join(dir, rel))
        sig = `${xy}|${st.size}|${Math.round(st.mtimeMs)}`
      } catch {
        sig = `${xy}|missing`
      }
      files.set(rel, sig)
    }
  }
  return { skipped: false, failed: false, includeFiles, head, files }
}

export function diffWorkspaceSnapshots(beforeSnap, afterSnap) {
  if (!beforeSnap || beforeSnap.skipped || !afterSnap || afterSnap.skipped) {
    return { skipped: true, snapshotFailed: false, headChanged: false, beforeHead: '', afterHead: '', changedFiles: [] }
  }
  if (beforeSnap.failed || afterSnap.failed) {
    return {
      skipped: false,
      snapshotFailed: true,
      headChanged: false,
      beforeHead: beforeSnap.head || '',
      afterHead: afterSnap.head || '',
      changedFiles: [],
    }
  }
  const beforeHead = beforeSnap.head || ''
  const afterHead = afterSnap.head || ''
  const headChanged = Boolean(beforeHead && afterHead && beforeHead !== afterHead)
  const changedFiles = []
  if (beforeSnap.includeFiles && afterSnap.includeFiles) {
    const allPaths = new Set([...beforeSnap.files.keys(), ...afterSnap.files.keys()])
    for (const rel of allPaths) {
      if (beforeSnap.files.get(rel) !== afterSnap.files.get(rel)) {
        changedFiles.push(rel)
      }
    }
  }
  return { skipped: false, snapshotFailed: false, headChanged, beforeHead, afterHead, changedFiles }
}

const MAX_SESSIONS = 80
const MAX_SESSIONS_TOTAL_BYTES = 25 * 1024 * 1024
const MAX_SESSION_AGE_MS = 14 * 86_400_000
const MIN_SESSIONS_KEEP = 8
const SESSION_GC_INTERVAL_MS = 60_000
const sessions = new Map()
const runningTasks = new Map()
const sessionSummaryCache = new Map()
const sessionDetailCache = new Map()
const sessionActivityListeners = new Map()
const lastSessionGcAt = new Map()

export function getRunningTaskCount() {
  return runningTasks.size
}

export function subscribeSessionActivity(sessionId, listener) {
  const id = String(sessionId || '').trim()
  if (!id || typeof listener !== 'function') return () => {}
  let set = sessionActivityListeners.get(id)
  if (!set) {
    set = new Set()
    sessionActivityListeners.set(id, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) sessionActivityListeners.delete(id)
  }
}

function notifySessionActivity(sessionId) {
  const set = sessionActivityListeners.get(sessionId)
  if (!set?.size) return
  for (const fn of [...set]) {
    try { fn() } catch {}
  }
}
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
    || pluginDataPath('sessions')
}

export function defaultLiveAsksDir(sessionsDir = '') {
  if (process.env.AGY_SUPPLIER_LIVE_ASKS_DIR) return process.env.AGY_SUPPLIER_LIVE_ASKS_DIR
  const baseSessions = sessionsDir || process.env.AGY_SUPPLIER_SESSIONS_DIR
  if (baseSessions) return path.join(path.dirname(baseSessions), 'live-asks')
  return pluginDataPath('live-asks')
}

export function clearMemorySessionsForTest() {
  sessions.clear()
  runningTasks.clear()
  sessionSummaryCache.clear()
  sessionDetailCache.clear()
  sessionActivityListeners.clear()
  lastSessionGcAt.clear()
}

export function pruneStaleSessionFiles(sessionsDir = defaultSessionsDir(), {
  maxSessions = MAX_SESSIONS,
  maxTotalBytes = MAX_SESSIONS_TOTAL_BYTES,
  maxAgeMs = MAX_SESSION_AGE_MS,
  minKeep = MIN_SESSIONS_KEEP,
  preserveId = '',
  now = Date.now(),
} = {}) {
  let deleted = 0
  try {
    if (!existsSync(sessionsDir)) return 0
    const allNames = readdirSync(sessionsDir)
    const entries = allNames
      .filter(f => f.endsWith('.json') && !f.endsWith('.live.json') && !f.endsWith('.control.json'))
      .map(f => {
        const full = path.join(sessionsDir, f)
        const id = f.slice(0, -5)
        try {
          const st = statSync(full)
          return { full, id, mtime: st.mtimeMs, size: st.size }
        } catch {
          return { full, id, mtime: 0, size: 0 }
        }
      })
      .sort((a, b) => b.mtime - a.mtime)

    const isProtected = e => e.id === preserveId || runningTasks.has(e.id)
    const kept = []
    const keptIds = new Set()
    let totalBytes = 0
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      const mustKeep = isProtected(e)
      const overCount = i >= maxSessions
      const overAge = maxAgeMs > 0 && i >= minKeep && e.mtime > 0 && (now - e.mtime) > maxAgeMs
      const overBytes = maxTotalBytes > 0 && kept.length >= minKeep && (totalBytes + e.size) > maxTotalBytes
      if (!mustKeep && (overCount || overAge || overBytes)) {
        try {
          unlinkSync(e.full)
          deleted++
        } catch {}
        clearCancelFlag(sessionsDir, e.id)
        clearLiveStateFile(sessionsDir, e.id)
        clearControlFile(sessionsDir, e.id)
        clearInboxFile(sessionsDir, e.id)
      } else {
        kept.push(e)
        keptIds.add(e.id)
        totalBytes += e.size
      }
    }
    for (const f of allNames) {
      const full = path.join(sessionsDir, f)
      if (f.endsWith('.tmp')) {
        try {
          const st = statSync(full)
          if (now - st.mtimeMs > STRAY_TMP_MAX_AGE_MS) {
            unlinkSync(full)
            deleted++
          }
        } catch {}
        continue
      }
      if (f.endsWith('.control.json')) {
        const id = f.slice(0, -13)
        if (!keptIds.has(id)) {
          try { unlinkSync(full); deleted++ } catch {}
        }
        continue
      }
      if (f.endsWith('.inbox.jsonl')) {
        const id = f.slice(0, -12)
        if (!keptIds.has(id)) {
          try { unlinkSync(full); deleted++ } catch {}
        }
        continue
      }
      if (f.endsWith('.live.json')) {
        const id = f.slice(0, -10)
        if (!keptIds.has(id)) {
          try { unlinkSync(full); deleted++ } catch {}
          continue
        }
        if (!runningTasks.has(id)) {
          try {
            const jFile = sessionFilePath(sessionsDir, id)
            const raw = jFile && existsSync(jFile) ? JSON.parse(readFileSync(jFile, 'utf8')) : null
            if (!raw || !isActiveWorkerStatus(raw.status)) {
              unlinkSync(full)
              deleted++
            }
          } catch {}
        }
        continue
      }
      if (!f.endsWith('.cancel')) continue
      const id = f.slice(0, -7)
      if (!keptIds.has(id)) {
        try { unlinkSync(full); deleted++ } catch {}
        continue
      }
      if (!runningTasks.has(id)) {
        try {
          const st = statSync(full)
          if (now - st.mtimeMs > 10_000) {
            const jFile = sessionFilePath(sessionsDir, id)
            const raw = jFile && existsSync(jFile) ? JSON.parse(readFileSync(jFile, 'utf8')) : null
            if (!raw || !isActiveWorkerStatus(raw.status)) {
              unlinkSync(full)
              deleted++
            }
          }
        } catch {}
      }
    }
  } catch {}
  return deleted
}

function sessionFilePath(sessionsDir, sessionId) {
  const clean = String(sessionId || '').trim()
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(clean)) return null
  return path.join(sessionsDir, `${clean}.json`)
}

function mergedFilesModified(session) {
  const workspaceRoot = String(session?.cwd || '')
  return [...new Set([...(session.persistedFilesModified || []), ...session.executor.getModifiedFiles()])]
    .filter(p => !isScratchArtifactPath(p, workspaceRoot))
}

function mergedFileDiffs(session) {
  const workspaceRoot = String(session?.cwd || '')
  const map = new Map()
  for (const d of session.persistedFileDiffs || []) { if (d && !isScratchArtifactPath(d.path, workspaceRoot)) map.set(d.path, d) }
  for (const d of session.executor.getFileDiffs()) { if (d && !isScratchArtifactPath(d.path, workspaceRoot)) map.set(d.path, d) }
  return [...map.values()].slice(0, 10)
}

function persistLiveState(session, sessionsDir = defaultSessionsDir()) {
  if (!session || !isActiveWorkerStatus(session.status)) return
  const liveFile = liveStateFilePath(sessionsDir, session.id)
  if (!liveFile) return
  try {
    mkdirSync(sessionsDir, { recursive: true })
    const overlay = {
      id: session.id,
      status: session.status,
      ownerPid: process.pid,
      currentTurn: session.currentTurn || 0,
      modelTurns: Number(session.modelTurns) || session.currentTurn || 0,
      maxTurns: session.maxTurns || 30,
      lastTool: session.lastTool || '',
      live: session.live || null,
      ...(session.metrics ? { metrics: session.metrics } : {}),
      toolCalls: Array.isArray(session.toolTrace) ? session.toolTrace.length : 0,
      updatedAt: session.updatedAt || Date.now(),
    }
    const tmp = `${liveFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
    const payload = JSON.stringify(overlay)
    try {
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, liveFile)
    } catch {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(liveFile, payload, 'utf8')
    }
  } catch {}
}

function persistSession(session, sessionsDir = defaultSessionsDir()) {
  const file = sessionFilePath(sessionsDir, session.id)
  if (!file) return
  try {
    mkdirSync(sessionsDir, { recursive: true })
    const isActive = isActiveWorkerStatus(session.status)
    const rawData = {
      id: session.id,
      ref: session.ref,
      role: session.role || '',
      ...(session.parentConversationId ? { parentConversationId: session.parentConversationId } : {}),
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
      ...(Array.isArray(session.turnReasonings) && session.turnReasonings.length ? { turnReasonings: session.turnReasonings } : {}),
      toolTrace: session.toolTrace,
      filesModified: mergedFilesModified(session),
      fileDiffs: mergedFileDiffs(session),
      ...(Array.isArray(session.guardrailWarnings) && session.guardrailWarnings.length ? { guardrailWarnings: session.guardrailWarnings } : {}),
      ...(session.advisorRef ? { advisorRef: session.advisorRef } : {}),
      advisorEnabled: Boolean(session.advisorRef && (session.advisorMaxUses ?? DEFAULT_ADVISOR_MAX_USES) > 0),
      ...(session.advisorSource ? { advisorSource: session.advisorSource } : {}),
      ...(session.advisorDisabledReason ? { advisorDisabledReason: session.advisorDisabledReason } : {}),
      ...(session.advisorReasoning ? { advisorReasoning: session.advisorReasoning } : {}),
      ...(typeof session.advisorMaxUses === 'number' ? { advisorMaxUses: session.advisorMaxUses } : {}),
      ...(session.advisorFallbackPolicy ? { advisorFallbackPolicy: session.advisorFallbackPolicy } : {}),
      ...(Array.isArray(session.advisorFallbackAllowlist) && session.advisorFallbackAllowlist.length ? { advisorFallbackAllowlist: session.advisorFallbackAllowlist } : {}),
      ...(session.advisorUses > 0 ? { advisorUses: session.advisorUses } : {}),
      ...(session.advisorAttempts > 0 ? { advisorAttempts: session.advisorAttempts } : {}),
      ...(session.advisorFailedUses > 0 ? { advisorFailedUses: session.advisorFailedUses } : {}),
      ...(session.enableAskMain === false ? { enableAskMain: false } : {}),
      ...(session.advisorRequest ? { advisorRequest: session.advisorRequest } : {}),
      ...(Array.isArray(session.advisorHistory) && session.advisorHistory.length ? { advisorHistory: session.advisorHistory.slice(-12) } : {}),
      status: session.status,
      ...(isActive ? { ownerPid: process.pid } : {}),
      currentTurn: session.currentTurn || 0,
      modelTurns: Number(session.modelTurns) || 0,
      runEpoch: Number(session.runEpoch) || 0,
      ...(session.runStartedAt ? { runStartedAt: session.runStartedAt } : {}),
      ...(session.totalActiveMs > 0 ? { totalActiveMs: session.totalActiveMs } : {}),
      maxTurns: session.maxTurns || 30,
      lastTool: session.lastTool || '',
      live: isActive ? (session.live || null) : null,
      ...(session.metrics ? { metrics: session.metrics } : {}),
      ...(session.stopReason ? { stopReason: session.stopReason } : {}),
      ...(session.summaryStatus ? { summaryStatus: session.summaryStatus } : {}),
      ...(session.deliveryQuality ? { deliveryQuality: session.deliveryQuality } : {}),
      ...(session.verificationStatus ? { verificationStatus: session.verificationStatus } : {}),
      ...(session.verificationId ? { verificationId: session.verificationId } : {}),
      ...(session.verificationDetails ? { verificationDetails: session.verificationDetails } : {}),
      ...(session.preserveContextForSummary ? { preserveContextForSummary: true } : {}),
      ...(session.queueInfo ? { queueInfo: session.queueInfo } : {}),
      ...(Array.isArray(session.ackedMessageIds) && session.ackedMessageIds.length ? { ackedMessageIds: session.ackedMessageIds.slice(-64) } : {}),
      ...(Array.isArray(session.messageReceipts) && session.messageReceipts.length ? { messageReceipts: session.messageReceipts.slice(-20) } : {}),
      ...(Array.isArray(session.handledPauseRequestIds) && session.handledPauseRequestIds.length ? { handledPauseRequestIds: session.handledPauseRequestIds.slice(-16) } : {}),
      ...(session.activePauseRequestId ? { activePauseRequestId: session.activePauseRequestId } : {}),
      worktree: session.worktree || null,
      lastAnswer: session.lastAnswer,
      lastError: session.lastError,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }
    const shouldCompact = ARCHIVABLE_SESSION_STATUSES.has(session.status) && !session.preserveContextForSummary
    const data = shouldCompact
      ? compactSessionForArchive(rawData)
      : rawData
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
    const payload = JSON.stringify(data)
    try {
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(file, payload, 'utf8')
    }
    if (!isActive) {
      clearLiveStateFile(sessionsDir, session.id)
    }
    const now = Date.now()
    const lastGc = lastSessionGcAt.get(sessionsDir) || 0
    if (!isActive || (now - lastGc) >= SESSION_GC_INTERVAL_MS) {
      lastSessionGcAt.set(sessionsDir, now)
      pruneStaleSessionFiles(sessionsDir, { preserveId: session.id, now })
    }
  } catch {}
}

function loadRawPersistedSession(sessionId, sessionsDir = defaultSessionsDir()) {
  const file = sessionFilePath(sessionsDir, sessionId)
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return null
    const merged = isActiveWorkerStatus(raw.status)
      ? mergeLiveStateOverlay(raw, readLiveStateOverlay(raw.id || sessionId, sessionsDir))
      : raw
    return reconcileZombieRecord(merged, file)
  } catch {
    return null
  }
}

function hydrateSession(sessionId, { sessionsDir = defaultSessionsDir(), providers = loadCatalog(), auditLog } = {}) {
  const id = String(sessionId || '').trim()
  if (sessions.has(id)) {
    const mem = sessions.get(id)
    if (runningTasks.has(id)) return mem
    const file = sessionFilePath(sessionsDir, id)
    if (file && existsSync(file)) {
      try {
        const st = statSync(file)
        if (st.mtimeMs > (Number(mem.updatedAt) || 0) + 5) {
          const fresh = loadRawPersistedSession(id, sessionsDir)
          if (fresh && (Number(fresh.updatedAt) || 0) > (Number(mem.updatedAt) || 0)) {
            sessions.delete(id)
          } else {
            return mem
          }
        } else {
          return mem
        }
      } catch {
        return mem
      }
    } else {
      return mem
    }
  }
  const raw = loadRawPersistedSession(id, sessionsDir)
  if (!raw) return null
  const provider = resolveModelRef(raw.ref, providers)
  let effectiveCwd = raw.cwd || ''
  let worktree = raw.worktree && typeof raw.worktree === 'object' ? { ...raw.worktree } : null
  if (effectiveCwd && !existsSync(effectiveCwd)) {
    if (worktree?.repoRoot && existsSync(worktree.repoRoot)) {
      effectiveCwd = worktree.repoRoot
      if (worktree.status === 'active') worktree.status = 'missing'
    } else {
      effectiveCwd = ''
    }
  }
  const executor = createToolExecutor({
    cwd: effectiveCwd,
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
    parentConversationId: normalizeConversationId(raw.parentConversationId),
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
    turnReasonings: Array.isArray(raw.turnReasonings) ? raw.turnReasonings : [],
    toolTrace: Array.isArray(raw.toolTrace) ? raw.toolTrace : [],
    persistedFilesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
    persistedFileDiffs: Array.isArray(raw.fileDiffs) ? raw.fileDiffs : [],
    guardrailWarnings: Array.isArray(raw.guardrailWarnings) ? raw.guardrailWarnings : [],
    advisorRef: String(raw.advisorRef || ''),
    advisorEnabled: typeof raw.advisorEnabled === 'boolean' ? raw.advisorEnabled : Boolean(raw.advisorRef),
    advisorSource: String(raw.advisorSource || (raw.advisorRef ? 'explicit' : 'none')),
    advisorDisabledReason: String(raw.advisorDisabledReason || ''),
    advisorReasoning: String(raw.advisorReasoning || ''),
    advisorMaxUses: Number.isFinite(Number(raw.advisorMaxUses)) ? Math.max(0, Math.min(10, Math.floor(Number(raw.advisorMaxUses)))) : DEFAULT_ADVISOR_MAX_USES,
    advisorFallbackPolicy: ['strict', 'same_provider', 'allowlist', 'auto'].includes(String(raw.advisorFallbackPolicy || '')) ? String(raw.advisorFallbackPolicy) : 'strict',
    advisorFallbackAllowlist: Array.isArray(raw.advisorFallbackAllowlist) ? raw.advisorFallbackAllowlist.map(String).filter(Boolean) : [],
    advisorUses: Math.max(0, Math.floor(Number(raw.advisorUses) || 0)),
    advisorAttempts: Math.max(0, Math.floor(Number(raw.advisorAttempts) || 0)),
    advisorFailedUses: Math.max(0, Math.floor(Number(raw.advisorFailedUses) || 0)),
    enableAskMain: raw.enableAskMain !== false,
    advisorRequest: raw.advisorRequest && typeof raw.advisorRequest === 'object' ? raw.advisorRequest : null,
    advisorHistory: Array.isArray(raw.advisorHistory) ? raw.advisorHistory.slice(-12) : [],
    status: raw.status || 'completed',
    currentTurn: Number(raw.currentTurn) || 0,
    modelTurns: Number(raw.modelTurns) || Number(raw.currentTurn) || 0,
    runEpoch: Number(raw.runEpoch) || 0,
    runStartedAt: Number(raw.runStartedAt) || 0,
    totalActiveMs: Number(raw.totalActiveMs) || 0,
    maxTurns: Number(raw.maxTurns) || 30,
    lastTool: String(raw.lastTool || ''),
    live: raw.live && typeof raw.live === 'object' ? raw.live : null,
    metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null,
    stopReason: String(raw.stopReason || ''),
    summaryStatus: String(raw.summaryStatus || ''),
    deliveryQuality: String(raw.deliveryQuality || ''),
    verificationStatus: String(raw.verificationStatus || ''),
    verificationId: String(raw.verificationId || ''),
    verificationDetails: raw.verificationDetails && typeof raw.verificationDetails === 'object' ? raw.verificationDetails : null,
    preserveContextForSummary: Boolean(raw.preserveContextForSummary),
    queueInfo: raw.queueInfo && typeof raw.queueInfo === 'object' ? raw.queueInfo : null,
    ackedMessageIds: Array.isArray(raw.ackedMessageIds) ? raw.ackedMessageIds.slice(-64) : [],
    messageReceipts: Array.isArray(raw.messageReceipts) ? raw.messageReceipts.slice(-20) : [],
    handledPauseRequestIds: Array.isArray(raw.handledPauseRequestIds) ? raw.handledPauseRequestIds.slice(-16) : [],
    activePauseRequestId: String(raw.activePauseRequestId || ''),
    worktree,
    lastAnswer: String(raw.lastAnswer || ''),
    lastError: String(raw.lastError || ''),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  }
  storeSession(session)
  return session
}

export function resolveAdvisorConfig({
  advisorRef,
  advisorReasoning = '',
  advisorMaxUses,
  advisorFallbackPolicy,
  advisorFallbackAllowlist,
  enableAskMain,
  selfRef = '',
  mixCfg = {},
  providers = [],
  healthStore = defaultHealthStore(),
} = {}) {
  const effectiveEnableAskMain = typeof enableAskMain === 'boolean'
    ? enableAskMain
    : (mixCfg?.enableAskMain !== false)
  const cfgMaxUses = mixCfg?.advisorMaxUses !== undefined && mixCfg?.advisorMaxUses !== null && Number.isFinite(Number(mixCfg.advisorMaxUses))
    ? Math.max(0, Math.min(10, Math.floor(Number(mixCfg.advisorMaxUses))))
    : DEFAULT_ADVISOR_MAX_USES
  const clampedMaxUses = advisorMaxUses === undefined || advisorMaxUses === null || advisorMaxUses === ''
    ? cfgMaxUses
    : Math.max(0, Math.min(10, Math.floor(Number(advisorMaxUses) || 0)))

  let rawQuery = ''
  let advisorSource = 'none'
  let advisorDisabledReason = ''

  if (advisorRef === false || advisorRef === '') {
    advisorSource = 'explicit'
    advisorDisabledReason = 'explicit_none'
  } else if (advisorRef !== undefined && advisorRef !== null) {
    const s = String(advisorRef).trim()
    advisorSource = 'explicit'
    if (/^(?:none|off|false|disabled)$/i.test(s)) {
      advisorDisabledReason = 'explicit_none'
    } else {
      rawQuery = s
    }
  } else if (mixCfg?.advisorEnabled === false) {
    advisorSource = 'none'
    advisorDisabledReason = 'global_disabled'
  } else {
    const standalone = String(mixCfg?.advisorRef || '').trim()
    const roles = mixCfg?.teamworkRoles && typeof mixCfg.teamworkRoles === 'object' ? mixCfg.teamworkRoles : {}
    const roleVal = String(roles['顾问'] || roles.advisor || roles.Advisor || '').trim()
    if (standalone) {
      rawQuery = standalone
      advisorSource = 'standalone'
    } else if (roleVal) {
      rawQuery = roleVal
      advisorSource = 'role'
    } else {
      advisorSource = 'none'
      advisorDisabledReason = 'no_model_configured'
    }
  }

  let resolvedAdvisorRef = ''
  if (rawQuery) {
    if (clampedMaxUses <= 0) {
      advisorDisabledReason = 'max_uses_zero'
    } else if (Array.isArray(providers) && providers.length > 0) {
      try {
        const p = resolveModelRef(rawQuery, providers)
        const fullRef = `${p.id}::${p.model}`
        if (fullRef === selfRef) {
          advisorDisabledReason = 'same_as_worker'
        } else {
          const selfGroup = inferQuotaGroup(selfRef, { storePath: healthStore, mixConfig: mixCfg })
          const advGroup = inferQuotaGroup(fullRef, { storePath: healthStore, mixConfig: mixCfg })
          if (selfGroup && advGroup && selfGroup === advGroup && resolveQuotaGroupConcurrencyLimit(advGroup) === 1) {
            advisorDisabledReason = 'same_quota_group'
          } else {
            resolvedAdvisorRef = fullRef
          }
        }
      } catch {
        advisorDisabledReason = 'unresolved_model'
      }
    } else {
      advisorDisabledReason = 'unresolved_model'
    }
  }

  const advisorEnabled = Boolean(resolvedAdvisorRef && clampedMaxUses > 0)
  return {
    advisorRef: resolvedAdvisorRef,
    advisorEnabled,
    advisorSource,
    advisorDisabledReason: advisorEnabled ? '' : advisorDisabledReason,
    advisorReasoning: String(advisorReasoning || mixCfg?.advisorReasoning || '').trim(),
    advisorMaxUses: clampedMaxUses,
    enableAskMain: effectiveEnableAskMain,
  }
}

function buildAdvisorReceipt(src) {
  const maxUses = Number.isFinite(Number(src?.advisorMaxUses)) ? Number(src.advisorMaxUses) : DEFAULT_ADVISOR_MAX_USES
  const enabled = Boolean(src?.advisorRef && maxUses > 0)
  const uses = Number(src?.advisorUses) || 0
  const attempts = Number(src?.advisorAttempts ?? uses) || 0
  const failed = Number(src?.advisorFailedUses) || 0
  const source = String(src?.advisorSource || (src?.advisorRef ? 'explicit' : 'none'))
  const disabledReason = enabled ? '' : String(src?.advisorDisabledReason || (maxUses <= 0 ? 'max_uses_zero' : 'no_model_configured'))
  return {
    advisorEnabled: enabled,
    advisorSource: source,
    ...(disabledReason ? { advisorDisabledReason: disabledReason } : {}),
    ...(src?.advisorRef ? { advisorRef: String(src.advisorRef) } : {}),
    advisorMaxUses: maxUses,
    advisorAttempts: attempts,
    advisorEffectiveUses: uses,
    advisorUses: uses,
    ...(failed > 0 ? { advisorFailedUses: failed } : {}),
    ...(src?.advisorFallbackPolicy ? { advisorFallbackPolicy: String(src.advisorFallbackPolicy) } : {}),
  }
}

function probeWorktreeEnvHint(worktree) {
  if (!worktree || !worktree.worktreePath) return ''
  const wt = worktree.worktreePath
  const root = worktree.repoRoot || ''
  const isWin = process.platform === 'win32'
  const hints = [`shell=${isWin ? 'PowerShell(Windows, 勿用 Bash heredoc <<EOF 或 export)' : 'sh'}`]
  const pyCandidates = isWin
    ? ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe']
    : ['.venv/bin/python', 'venv/bin/python']
  let foundPy = ''
  for (const rel of pyCandidates) {
    if (existsSync(path.join(wt, rel))) { foundPy = path.join(wt, rel); break }
    if (root && existsSync(path.join(root, rel))) { foundPy = path.join(root, rel); break }
  }
  if (foundPy) hints.push(`python=${foundPy}`)
  const nodeModCandidates = ['node_modules', 'tools/node_modules']
  for (const rel of nodeModCandidates) {
    if (!existsSync(path.join(wt, rel)) && root && existsSync(path.join(root, rel))) {
      hints.push(`主仓已有 ${rel}=${path.join(root, rel)}（worktree 中无副本，无需重装）`)
    }
  }
  return `[Worktree 环境探测] ${hints.join(' | ')}`
}

function sanitizeProposedSubtasks(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const task = String(item.task || '').trim().slice(0, 1200)
    if (!task) continue
    const role = String(item.role || '').trim().slice(0, 80) || `Subtask ${out.length + 1}`
    const rawMode = String(item.mode || '').trim()
    const mode = rawMode === 'read_only' || rawMode === 'workspace_write' ? rawMode : ''
    const files = Array.isArray(item.files)
      ? item.files.map(f => String(f || '').trim().slice(0, 200)).filter(Boolean).slice(0, 12)
      : []
    const reason = String(item.reason || '').trim().slice(0, 300)
    out.push({
      role,
      task,
      ...(mode ? { mode } : {}),
      ...(files.length ? { files } : {}),
      ...(reason ? { reason } : {}),
    })
    if (out.length >= 6) break
  }
  return out
}

function buildAdvisorToolDefinitions(session) {
  const defs = []
  if (session?.advisorRef && (session.advisorMaxUses ?? DEFAULT_ADVISOR_MAX_USES) > 0) {
    const shortAdv = String(session.advisorRef).split('::').pop()
    defs.push({
      name: 'ask_advisor',
      description: `Consult the dedicated advisor model (${shortAdv}) for strategic guidance without modifying files. Use sparingly (max ${session.advisorMaxUses} uses per task) for: (1) hard-to-reverse architectural/design decisions, (2) breaking out of a debugging/logic loop after 2 failed attempts, (3) a focused pre-completion review, or (4) whenever the user or orchestrator explicitly instructs you to consult the advisor. Pass concise question and relevant code/error context.`,
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Clear, specific technical question or decision you need advice on.' },
          context: { type: 'string', description: 'Concise supporting context: key file paths, code snippets, error output, and what you already tried.' },
          category: { type: 'string', enum: ['architecture', 'debugging', 'review', 'decision'], description: 'Type of consultation.' },
        },
        required: ['question'],
      },
    })
  }
  if (session?.enableAskMain !== false) {
    defs.push({
      name: 'ask_main_agent',
      description: 'Pause your execution loop (status: waiting_advisor) and escalate directly to the main orchestrator agent for: (A) a genuine hard blocker, requirement ambiguity, destructive/irreversible choice, or an issue the advisor could not resolve (urgency: blocker/ambiguity/decision); OR (B) requesting the main agent to spawn new peer subagents (urgency: delegate + proposedSubtasks) when the workload clearly splits into disjoint modules, requires different permissions/tools, or needs a fresh-context handoff after heavy progress. You CANNOT spawn subagents yourself. Never call this just because a disabled/unavailable tool failed, never use delegate for technical puzzles that ask_advisor can answer or for small tasks, and once the main agent replies (including declining a split or telling you to proceed/stop), follow those instructions directly without re-escalating. Your full context is preserved; the main agent will reply and resume you.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Exact question, blocker, or delegation/handoff proposal summary for the main agent.' },
          context: { type: 'string', description: 'Relevant evidence (completed work, file paths, line numbers, verified facts, failed attempts).' },
          options: { type: 'array', items: { type: 'string' }, description: 'Optional candidate options when asking the main agent to choose.' },
          urgency: { type: 'string', enum: ['decision', 'blocker', 'ambiguity', 'delegate'], description: 'Reason for escalating: decision/blocker/ambiguity for main-agent ruling, or delegate to request new peer subagents / fresh-context handoff.' },
          delegateMode: { type: 'string', enum: ['parallel', 'handoff'], description: 'When urgency="delegate": "parallel" to run new peer workers concurrently on disjoint files, or "handoff" to wrap up and hand remaining work to a fresh-context peer worker (use for heavy context or serialized shared resources).' },
          proposedSubtasks: {
            type: 'array',
            description: 'When urgency="delegate": up to 6 proposed peer subtasks for the main agent to review and optionally spawn. Do NOT pick underlying model IDs—the main agent assigns models.',
            items: {
              type: 'object',
              properties: {
                role: { type: 'string', description: 'Short role title for the proposed peer worker.' },
                task: { type: 'string', description: 'Clear task scope and acceptance criteria for this peer worker.' },
                mode: { type: 'string', enum: ['read_only', 'workspace_write'], description: 'Suggested workspace mode.' },
                files: { type: 'array', items: { type: 'string' }, description: 'Optional disjoint file/directory paths this peer worker would touch.' },
                reason: { type: 'string', description: 'Brief reason why splitting or handing off this subtask helps.' },
              },
              required: ['role', 'task'],
            },
          },
        },
        required: ['question'],
      },
    })
  }
  return defs
}

function formatMainAgentRequestBanner(req) {
  if (!req || typeof req !== 'object') return '[等待主代理答复]'
  const isDelegate = req.urgency === 'delegate' || (Array.isArray(req.proposedSubtasks) && req.proposedSubtasks.length > 0)
  const modeTag = req.delegateMode === 'handoff' ? ' · 串行接力' : (req.delegateMode === 'parallel' ? ' · 并行拆分' : '')
  const lines = [
    isDelegate
      ? `[等待主代理审批拆分/接力${modeTag}]`
      : `[等待主代理答复${req.urgency ? ` · ${req.urgency}` : ''}]`,
    `${isDelegate ? '申请说明' : '问题'}：${req.question || ''}`,
  ]
  if (req.context) lines.push(`背景与证据：${String(req.context).slice(0, 1200)}`)
  if (Array.isArray(req.proposedSubtasks) && req.proposedSubtasks.length) {
    lines.push('建议拆分子任务：')
    req.proposedSubtasks.forEach((st, i) => {
      const modeStr = st.mode ? ` (${st.mode})` : ''
      const filesStr = Array.isArray(st.files) && st.files.length ? ` [${st.files.join(', ')}]` : ''
      const reasonStr = st.reason ? ` — 理由：${st.reason}` : ''
      lines.push(`${i + 1}. ${st.role}${modeStr}${filesStr}：${st.task}${reasonStr}`)
    })
  }
  if (Array.isArray(req.options) && req.options.length) {
    lines.push('备选方案：')
    req.options.forEach((opt, i) => lines.push(`${i + 1}. ${opt}`))
  }
  return lines.join('\n')
}

function buildDefaultSystem({ cwd, hasWorkspace, mode, allowCommands, allowWeb, allowExternalPaths = false, mcpServers = [], role = '', isolated = false, worktreeEnvHint = '', advisorRef = '', advisorMaxUses = DEFAULT_ADVISOR_MAX_USES, enableAskMain = true }) {
  const lines = []
  if (role) {
    lines.push(`Assigned role: ${role}.`)
  }
  if (hasWorkspace) {
    lines.push(`You are a specialized third-party subagent collaborating with Antigravity inside workspace: ${cwd}.`)
    if (isolated) {
      lines.push('You are operating inside an isolated git worktree dedicated to your task; your file edits will be reviewed and merged by the orchestrator.')
      if (worktreeEnvHint) lines.push(worktreeEnvHint)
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
  if (advisorRef && advisorMaxUses > 0) {
    const shortAdv = String(advisorRef).split('::').pop()
    lines.push(`You have an \`ask_advisor\` tool backed by a dedicated advisor model (${shortAdv}, max ${advisorMaxUses} uses). By default, consult it only at high-leverage moments: before hard-to-reverse architectural changes, when stuck on the same error/logic after 2 attempts, or for a final review before completing complex work—never waste advisor calls on trivial lookups. However, if the user or orchestrator explicitly instructs you to consult the advisor, always follow that instruction.`)
  }
  if (enableAskMain !== false) {
    const advisorDistinction = (advisorRef && advisorMaxUses > 0)
      ? 'Distinguish escalation paths cleanly: (1) Technical/design/debugging difficulty where ~300 words of expert advice lets you finish alone -> use `ask_advisor` (do NOT wake the main agent or request new workers). (2) Requirement ambiguity, destructive/irreversible choice, necessary deviation from instructions, or a hard blocker even the advisor could not resolve -> call `ask_main_agent` with urgency `"ambiguity"`, `"decision"`, or `"blocker"`. (3) Workload/scope/permission/context-overload bottleneck (disjoint parallel modules, different required permissions/tools, or fresh-context handoff after heavy progress) -> you CANNOT spawn subagents yourself; call `ask_main_agent` with urgency `"delegate"`, `delegateMode` (`"parallel"` or `"handoff"`), and `proposedSubtasks` so the main agent can decide whether to spawn peer workers.'
      : 'If you hit requirement ambiguity, a destructive/irreversible choice, or a hard blocker you cannot resolve, call `ask_main_agent` with urgency `"ambiguity"`, `"decision"`, or `"blocker"` to pause cleanly and let the main agent answer. You CANNOT spawn subagents yourself; if the workload clearly splits into disjoint modules, requires different permissions/tools, or needs a fresh-context handoff after heavy progress, call `ask_main_agent` with urgency `"delegate"`, `delegateMode` (`"parallel"` or `"handoff"`), and `proposedSubtasks` to request peer workers from the main agent.'
    lines.push(`${advisorDistinction} Never use \`delegate\` for small tasks or technical puzzles; do NOT call \`ask_main_agent\` merely because an optional/disabled tool (such as \`ask_advisor\`) is unavailable; and once the main agent replies (including declining a split or telling you to proceed/finish), follow those instructions directly without re-escalating.`)
  }
  if (hasWorkspace && mode === 'workspace_write') {
    lines.push(ESCALATION_PROTOCOL_SUFFIX)
  }
  return lines.join('\n')
}

export function appendUserMessageToProtocol(protocol, protocolMessages, text) {
  const clean = String(text ?? '')
  const last = Array.isArray(protocolMessages) && protocolMessages.length
    ? protocolMessages[protocolMessages.length - 1]
    : null
  if (protocol === 'gemini') {
    if (last && last.role === 'user' && Array.isArray(last.parts) && last.parts.length > 0 && last.parts.every(p => typeof p?.text === 'string' && !p.functionResponse)) {
      last.parts = [...last.parts, { text: `\n\n[追加指令]\n${clean}` }]
      return
    }
    protocolMessages.push({ role: 'user', parts: [{ text: clean }] })
    return
  }
  if (last && last.role === 'user' && typeof last.content === 'string') {
    last.content = `${last.content}\n\n[追加指令]\n${clean}`
    return
  }
  protocolMessages.push({ role: 'user', content: clean })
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

export function resolveWorkerTurnLimit(rawMaxTurns, mixCfg = null) {
  if (rawMaxTurns === -1 || rawMaxTurns === '-1' || String(rawMaxTurns || '').trim().toLowerCase() === 'unlimited') {
    return -1
  }
  const explicit = Number(rawMaxTurns)
  if (rawMaxTurns !== undefined && rawMaxTurns !== null && rawMaxTurns !== '' && Number.isFinite(explicit) && explicit >= 1) {
    return Math.max(1, Math.min(200, Math.floor(explicit)))
  }
  const cfg = mixCfg || loadMixConfig()
  if (Number(cfg?.maxChatToolTurns) === -1) return -1
  const fromMix = Number(cfg?.maxChatToolTurns)
  if (Number.isFinite(fromMix) && fromMix >= 1) {
    return Math.max(1, Math.min(200, Math.floor(fromMix)))
  }
  return 30
}

export function pickSummaryReasoning(currentReasoning = '', supportedEfforts = []) {
  const cur = String(currentReasoning || '').trim().toLowerCase()
  const supported = Array.isArray(supportedEfforts)
    ? supportedEfforts.map(s => String(s || '').trim().toLowerCase()).filter(Boolean)
    : []
  const preferred = ['low', 'minimal', 'medium']
  if (supported.length) {
    for (const tier of preferred) {
      if (supported.includes(tier)) return tier
    }
    if (cur && supported.includes(cur)) return cur
    return ''
  }
  if (/^(high|xhigh|max|ultra|persistent)$/.test(cur)) return 'low'
  return cur
}

async function executeLoop(session, {
  maxTurns,
  disableTools = false,
  summarizingMode = false,
  reasoning: reasoningOverride,
  timeoutMs = DEFAULT_AGENT_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  softWrapReserveMs,
  providers,
  onProgress,
  onActivity,
  includeReasoning = false,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  controller: externalController,
  pauseBridge = null,
  signal: externalSignal,
  retryBackoffsMs = DEFAULT_RETRY_BACKOFFS_MS,
  maxAutoContinues = MAX_AUTO_CONTINUES,
} = {}) {
  const effectiveReasoning = reasoningOverride !== undefined ? String(reasoningOverride || '') : session.reasoning
  const startedAt = Date.now()
  session.runEpoch = (Number(session.runEpoch) || 0) + 1
  const currentRunEpoch = session.runEpoch
  session.runStartedAt = startedAt
  session.preserveContextForSummary = false
  session.queueInfo = null
  session.stopReason = ''
  session.summaryStatus = ''
  session.deliveryQuality = ''
  if (!Array.isArray(session.ackedMessageIds)) session.ackedMessageIds = []
  if (!Array.isArray(session.messageReceipts)) session.messageReceipts = []
  if (!Array.isArray(session.handledPauseRequestIds)) session.handledPauseRequestIds = []
  session.activePauseRequestId = ''
  let turnLimit = resolveWorkerTurnLimit(maxTurns)
  const isUnlimited = () => turnLimit === -1
  const turnLabel = t => (isUnlimited() ? `${t}/∞` : `${t}/${turnLimit}`)
  const deadlineMs = Math.max(5000, Math.min(3_600_000, Math.floor(Number(timeoutMs) || DEFAULT_AGENT_TIMEOUT_MS)))
  const effectiveIdleMs = idleTimeoutMs === 0
    ? 0
    : Math.max(500, Math.min(deadlineMs, Math.floor(Number(idleTimeoutMs) || DEFAULT_AGENT_IDLE_TIMEOUT_MS)))
  const wrapReserve = softWrapReserveMs !== undefined
    ? Math.max(0, Math.min(Math.floor(deadlineMs * 0.5), Math.floor(Number(softWrapReserveMs) || 0)))
    : (deadlineMs >= 60_000 ? Math.min(45_000, Math.floor(deadlineMs * 0.2)) : 0)
  const softDeadlineAt = wrapReserve > 0 ? (startedAt + deadlineMs - wrapReserve) : 0
  const controller = externalController || new AbortController()
  const loopController = new AbortController()
  const onOuterAbortForLoop = () => {
    if (!loopController.signal.aborted) {
      loopController.abort(controller.signal.reason || new Error('任务中止'))
    }
  }
  if (controller.signal.aborted) {
    onOuterAbortForLoop()
  } else {
    controller.signal.addEventListener('abort', onOuterAbortForLoop, { once: true })
  }
  let unlinkExternalSignal = null
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || new Error('用户停止生成'))
    } else {
      const onExternalAbort = () => controller.abort(externalSignal.reason || new Error('用户停止生成'))
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      unlinkExternalSignal = () => externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
  const timer = setTimeout(() => {
    const err = new Error(`子 Agent 达到总运行时间上限（${Math.round(deadlineMs / 1000)} 秒）`)
    err.isLocalBudgetTimeout = true
    controller.abort(err)
  }, deadlineMs)
  timer.unref?.()
  let idleTimer = null
  const touchIdleTimer = () => {
    if (effectiveIdleMs <= 0 || controller.signal.aborted) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (controller.signal.aborted) return
      controller.abort(new Error(`子 Agent 空闲超时（${Math.round(effectiveIdleMs / 1000)} 秒无新进展）`))
    }, effectiveIdleMs)
    idleTimer.unref?.()
  }
  touchIdleTimer()
  let lastActivityNotifiedAt = 0
  const emitActivity = (force = false) => {
    touchIdleTimer()
    const now = Date.now()
    if (!force && now - lastActivityNotifiedAt < 200) return
    lastActivityNotifiedAt = now
    try { onActivity?.({ sessionId: session.id, at: now }) } catch {}
    notifySessionActivity(session.id)
  }
  const reasoningParts = []
  let turnsUsed = 0
  let lastProgressText = ''
  let stitchedAnswer = ''
  let lastToolSig = ''
  let repeatToolCount = 0
  let smallReadCount = 0
  let unknownToolCount = 0
  let loopStopReason = ''
  let stoppedBySoftTimeout = false
  let stoppedByWrapUpMessage = false
  let pausedByRequest = null
  let malformedAutoRetried = false
  let autoContinueCount = 0
  const retryLimit = Math.max(0, Math.min(5, Math.floor(Number(maxAutoContinues) ?? MAX_AUTO_CONTINUES)))
  const backoffs = Array.isArray(retryBackoffsMs) && retryBackoffsMs.length ? retryBackoffsMs : DEFAULT_RETRY_BACKOFFS_MS

  const prevMetrics = session.metrics && typeof session.metrics === 'object' ? session.metrics : null
  let sumInputTokens = Number(prevMetrics?.inputTokens) || 0
  let sumOutputTokens = Number(prevMetrics?.outputTokens) || 0
  let sumCachedTokens = Number(prevMetrics?.cachedTokens) || 0
  let sumReasoningTokens = Number(prevMetrics?.reasoningTokens) || 0
  let lastInputTokens = Number(prevMetrics?.lastInputTokens) || 0
  let lastOutputTokens = Number(prevMetrics?.lastOutputTokens) || 0
  let knownCacheInputTokens = Number(prevMetrics?.knownCacheInputTokens)
    || (prevMetrics && prevMetrics.cacheHitPct != null ? sumInputTokens : 0)
  let totalGenMs = Number(prevMetrics?.genMs) || 0
  let hasUsage = Boolean(prevMetrics)
  let turnCallStartAt = 0
  let turnFirstTokenAt = 0

  const beginModelCall = () => {
    emitActivity(true)
    turnCallStartAt = Date.now()
    turnFirstTokenAt = 0
  }
  const markFirstToken = () => {
    if (turnCallStartAt && !turnFirstTokenAt) turnFirstTokenAt = Date.now()
  }
  const endModelCall = () => {
    if (turnCallStartAt) {
      const base = turnFirstTokenAt || turnCallStartAt
      totalGenMs += Math.max(1, Date.now() - base)
      turnCallStartAt = 0
      turnFirstTokenAt = 0
    }
  }
  const buildMetrics = () => {
    if (!hasUsage) return null
    const modelName = session.provider?.model || String(session.ref || '').split('::').slice(1).join('::')
    const contextWindow = inferContextWindow(session.provider, modelName, loadMixConfig().contextWindows)
    const contextTokens = lastInputTokens + lastOutputTokens
    const contextPct = contextWindow > 0 && contextTokens > 0
      ? Math.round((contextTokens / contextWindow) * 1000) / 10
      : 0
    const cacheHitPct = knownCacheInputTokens > 0
      ? Math.min(100, Math.round((sumCachedTokens / knownCacheInputTokens) * 1000) / 10)
      : null
    const liveTurnMs = turnCallStartAt ? Math.max(1, Date.now() - (turnFirstTokenAt || turnCallStartAt)) : 0
    const effectiveGenMs = Math.max(1, totalGenMs + liveTurnMs)
    const tokPerSec = sumOutputTokens > 0
      ? Math.round((sumOutputTokens / Math.max(0.05, effectiveGenMs / 1000)) * 10) / 10
      : 0
    return {
      inputTokens: sumInputTokens,
      outputTokens: sumOutputTokens,
      cachedTokens: sumCachedTokens,
      reasoningTokens: sumReasoningTokens,
      lastInputTokens,
      lastOutputTokens,
      knownCacheInputTokens,
      contextTokens,
      contextWindow,
      contextPct,
      cacheHitPct,
      tokPerSec,
      genMs: effectiveGenMs,
    }
  }
  const recordUsage = u => {
    if (!u || typeof u !== 'object') return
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
    if (inp > 0) lastInputTokens = inp
    if (out > 0) lastOutputTokens = out
    session.metrics = buildMetrics()
  }

  const auditFiles = Boolean(session.cwd) && (session.mode !== 'workspace_write' || Boolean(session.worktree))
  const beforeSnap = session.cwd
    ? await captureWorkspaceSnapshot(session.cwd, { includeFiles: auditFiles }).catch(() => ({ skipped: false, failed: true, includeFiles: auditFiles, head: '', files: new Map() }))
    : { skipped: true }

  const runWorkspaceAudit = async () => {
    if (!beforeSnap || beforeSnap.skipped || !session.cwd) return
    const afterSnap = await captureWorkspaceSnapshot(session.cwd, { includeFiles: auditFiles }).catch(() => ({ skipped: false, failed: true, includeFiles: auditFiles, head: '', files: new Map() }))
    const snapDiff = diffWorkspaceSnapshots(beforeSnap, afterSnap)
    if (snapDiff.skipped) return
    const warnings = []
    if (snapDiff.snapshotFailed) {
      warnings.push('工作区快照采集异常，无法完整核验文件变更')
    }
    if (snapDiff.headChanged) {
      warnings.push(`工作区 Git HEAD 发生变动 (${snapDiff.beforeHead.slice(0, 8)} → ${snapDiff.afterHead.slice(0, 8)})`)
    }
    const meaningfulChanges = snapDiff.changedFiles.filter(f => !isTransientArtifactPath(f))
    if (session.mode !== 'workspace_write' && meaningfulChanges.length > 0) {
      warnings.push(`只读模式下工作区文件发生变动: ${meaningfulChanges.slice(0, 12).join(', ')}`)
    } else if (session.mode === 'workspace_write' && Boolean(session.worktree) && meaningfulChanges.length > 0) {
      if (!Array.isArray(session.persistedFilesModified)) session.persistedFilesModified = []
      const existing = new Set(mergedFilesModified(session).map(normalizeAuditPath))
      for (const f of meaningfulChanges) {
        const nf = normalizeAuditPath(f)
        if (!existing.has(nf)) {
          session.persistedFilesModified.push(f)
          existing.add(nf)
        }
      }
    }
    if (warnings.length > 0) {
      const merged = Array.isArray(session.guardrailWarnings) ? [...session.guardrailWarnings] : []
      for (const w of warnings) {
        if (!merged.includes(w)) merged.push(w)
      }
      session.guardrailWarnings = merged
    }
  }

  session.status = summarizingMode ? 'summarizing' : 'running'
  if (!disableTools) session.maxTurns = turnLimit
  session.currentTurn = 0
  session.live = {
    turn: 1,
    phase: 'connecting',
    thinking: '',
    text: '',
    toolName: '',
    toolArgsChars: 0,
    activeTools: [],
    startedAt,
    updatedAt: Date.now(),
  }
  session.updatedAt = Date.now()
  clearCancelFlag(sessionsDir, session.id)
  clearControlFile(sessionsDir, session.id)
  persistSession(session, sessionsDir)

  let livePersistTimer = null
  const flushLivePersist = () => {
    if (livePersistTimer) {
      clearTimeout(livePersistTimer)
      livePersistTimer = null
    }
    session.updatedAt = Date.now()
    if (session.live) session.live.updatedAt = session.updatedAt
    persistSession(session, sessionsDir)
    emitActivity(true)
  }
  // High-frequency streaming / tool-slot updates only write the tiny .live.json sidecar instead of rewriting megabyte session files.
  const flushLiveOverlay = () => {
    if (livePersistTimer) {
      clearTimeout(livePersistTimer)
      livePersistTimer = null
    }
    session.updatedAt = Date.now()
    if (session.live) session.live.updatedAt = session.updatedAt
    persistLiveState(session, sessionsDir)
    emitActivity(true)
  }
  const scheduleLivePersist = () => {
    emitActivity()
    if (livePersistTimer) return
    livePersistTimer = setTimeout(() => {
      livePersistTimer = null
      if (!isActiveWorkerStatus(session.status)) return
      session.updatedAt = Date.now()
      if (session.live) session.live.updatedAt = session.updatedAt
      persistLiveState(session, sessionsDir)
      emitActivity()
    }, 450)
    livePersistTimer.unref?.()
  }

  const triggerPauseSummary = req => {
    if (controller.signal.aborted || pausedByRequest || session.status === 'summarizing') return false
    const reqId = String(req?.requestId || `ps_${Date.now()}`).trim()
    if (session.handledPauseRequestIds.includes(reqId)) return false
    if (req?.runEpoch && Number(req.runEpoch) !== currentRunEpoch) return false
    pausedByRequest = {
      requestId: reqId,
      prompt: String(req?.prompt || '').trim() || DEFAULT_AGENT_PAUSE_SUMMARY_PROMPT,
      requestedAt: Number(req?.requestedAt) || Date.now(),
    }
    session.activePauseRequestId = reqId
    clearControlFile(sessionsDir, session.id)
    if (!loopController.signal.aborted) {
      const pauseErr = new Error('主代理请求暂停并生成阶段性总结')
      pauseErr.isPauseSummary = true
      pauseErr.requestId = reqId
      loopController.abort(pauseErr)
    }
    emitActivity(true)
    return true
  }
  if (pauseBridge && typeof pauseBridge === 'object') {
    pauseBridge.requestPauseSummary = triggerPauseSummary
  }

  const drainInboxMessages = currentTurnNum => {
    const msgs = readInboxMessages(sessionsDir, session.id)
    if (!msgs.length) return { count: 0, wrapUpRequested: false, wrapUpMessage: '' }
    const ackedSet = new Set(session.ackedMessageIds)
    let count = 0
    let wrapUpRequested = false
    let wrapUpMessage = ''
    for (const m of msgs) {
      if (ackedSet.has(m.messageId)) continue
      ackedSet.add(m.messageId)
      session.ackedMessageIds.push(m.messageId)
      if (session.ackedMessageIds.length > 64) session.ackedMessageIds = session.ackedMessageIds.slice(-64)
      const prio = ['normal', 'high', 'wrap_up'].includes(m.priority) ? m.priority : 'normal'
      const body = String(m.message || '').trim()
      if (!body) continue
      const header = prio === 'wrap_up'
        ? `[主代理运行中收尾指令 #${m.messageId} — 请在本轮停止新增调研/改动并直接整理最终报告]`
        : `[主代理运行中指令 (${prio}) #${m.messageId}]`
      appendUserMessageToProtocol(session.protocol, session.protocolMessages, `${header}\n${body}`)
      session.messageReceipts.push({
        messageId: m.messageId,
        priority: prio,
        turn: currentTurnNum,
        ackedAt: Date.now(),
        preview: body.slice(0, 120),
      })
      if (session.messageReceipts.length > 20) session.messageReceipts = session.messageReceipts.slice(-20)
      count++
      if (prio === 'wrap_up') {
        wrapUpRequested = true
        wrapUpMessage = body
      }
    }
    if (count > 0) {
      flushLivePersist()
    }
    return { count, wrapUpRequested, wrapUpMessage }
  }

  const finalizeActiveTiming = status => {
    const runMs = Math.max(0, Date.now() - startedAt)
    session.totalActiveMs = (Number(session.totalActiveMs) || 0) + runMs
    if (['completed', 'incomplete', 'error', 'cancelled'].includes(status)) {
      try {
        recordTaskOutcome(session.ref, {
          status,
          durationMs: runMs,
          inputTokens: Number(session.metrics?.inputTokens) || 0,
          outputTokens: Number(session.metrics?.outputTokens) || 0,
          toolCalls: session.toolTrace.length,
          modelTurns: Number(session.modelTurns) || turnsUsed,
          role: session.role || '',
        }, healthStore)
      } catch {}
    }
    return runMs
  }

  const cancelPollTimer = setInterval(() => {
    if (controller.signal.aborted) return
    const ctrl = readControlFile(sessionsDir, session.id)
    if (ctrl?.action === 'pause_summary') {
      if (ctrl.runEpoch && Number(ctrl.runEpoch) !== currentRunEpoch) {
        clearControlFile(sessionsDir, session.id)
      } else {
        triggerPauseSummary(ctrl)
        return
      }
    }
    const flag = cancelFlagPath(sessionsDir, session.id)
    if (flag && existsSync(flag)) {
      clearCancelFlag(sessionsDir, session.id)
      controller.abort(new Error('用户在对话抽屉中取消了子任务'))
    }
  }, 250)
  cancelPollTimer.unref?.()

  const runToolCall = async (tc, turn, activeSlot = null) => {
    const isMalformedRaw = tc.arguments && typeof tc.arguments === 'object' && '_raw' in tc.arguments && Object.keys(tc.arguments).length === 1
    if (isMalformedRaw) {
      const output = `Error: invalid or truncated JSON arguments for tool "${tc.name}". Please retry with valid JSON.`
      if (activeSlot) {
        activeSlot.status = 'error'
        activeSlot.ms = 0
        activeSlot.summary = '参数JSON无效'
        activeSlot.outputPreview = output.slice(0, 600)
        flushLiveOverlay()
      }
      return {
        entry: { turn, tool: tc.name, args: tc.arguments, ok: false, ms: 0, summary: '参数JSON无效' },
        toolResult: { id: tc.id, name: tc.name, ok: false, output },
      }
    }
    const t0 = Date.now()
    emitActivity(true)
    let result
    if (tc.name === 'ask_advisor') {
      const args = tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}
      const question = String(args.question || '').trim()
      const ctxText = String(args.context || '').trim().slice(0, 16_000)
      const category = String(args.category || '').trim()
      const maxUses = Number.isFinite(Number(session.advisorMaxUses)) ? session.advisorMaxUses : DEFAULT_ADVISOR_MAX_USES
      const used = Number(session.advisorUses) || 0
      if (!session.advisorRef || maxUses <= 0) {
        result = {
          ok: false,
          summary: '未配置顾问模型',
          output: 'Error: 当前子代理已禁用第三方顾问模型（ask_advisor 不可用）。请勿再次调用 ask_advisor，也不要仅因顾问不可用而调用 ask_main_agent；请直接基于自身能力完成当前任务并输出结果。',
        }
      } else if (!question) {
        result = { ok: false, summary: '缺少问题', output: 'Error: ask_advisor 需要提供具体的 question。' }
      } else if (used >= maxUses) {
        result = {
          ok: false,
          summary: `顾问额度已用完 (${used}/${maxUses})`,
          output: `本任务顾问咨询次数已用完（已用 ${used}/${maxUses} 次）。请基于已有证据自行完成，或仅在遇到必须由主代理拍板的硬阻塞/需求歧义时调用 ask_main_agent。`,
        }
      } else {
        const recentTrace = (session.toolTrace || []).slice(-10)
          .map(tr => `T${tr.turn} ${tr.tool}(${tr.ok ? 'ok' : 'err'}): ${String(tr.summary || '').slice(0, 100)}`)
          .join('\n')
        const advisorPrompt = [
          `[执行子代理角色] ${session.role || session.ref} (${session.mode})`,
          session.cwd ? `[工作区] ${session.cwd}` : '',
          session.initialTask ? `[原始任务摘要]\n${String(session.initialTask).slice(0, 1500)}` : '',
          recentTrace ? `[子代理近期工具轨迹]\n${recentTrace}` : '',
          category ? `[咨询类别] ${category}` : '',
          `[子代理提问]\n${question}`,
          ctxText ? `[子代理补充上下文]\n${ctxText}` : '',
        ].filter(Boolean).join('\n\n')
        const advisorSystem = [
          '你是资深技术顾问（Advisor），负责在执行子代理遇到架构决策、排障卡壳或最终复核时提供高密度、直接可执行的专家建议。',
          '要求：不要寒暄，不要重复背景，直接给出：1) 核心判断/根因；2) 具体可执行方案或修复步骤；3) 关键风险与验证点（控制在 150–450 字内，直击要害）。',
        ].join('\n')
        const selfQuotaGroup = inferQuotaGroup(session.ref, { storePath: healthStore })
        const advisorQuotaWaitMs = Number.isFinite(Number(session.advisorQuotaWaitMs))
          ? Math.max(0, Math.floor(Number(session.advisorQuotaWaitMs)))
          : DEFAULT_ADVISOR_QUOTA_WAIT_MS
        const triedRefs = []
        let lastTriedRef = session.advisorRef
        let fallbackUsed = false
        let actualRequestAttempts = 0
        let fallbackReason = ''
        const skippedRefs = []
        const normCat = String(category || '').trim().toLowerCase()
        const contextFiles = extractAdvisorContextFiles(question, ctxText, session.cwd)
        const reviewRevision = inferVerificationDetails(session.toolTrace, { workspaceRoot: session.cwd }).revision
        // reviewedFiles only count when the review actually received substantive code/diff evidence AND
        // the file genuinely appears in that evidence — never from a bare filename mentioned in the question.
        const reviewHasEvidence = normCat === 'review' && hasSubstantiveReviewEvidence(ctxText)
        const reviewedFiles = reviewHasEvidence
          ? extractReviewEvidenceFiles(ctxText, session.cwd).map(f => ({ path: f, revision: reviewRevision }))
          : []
        const runAdvisorOnce = async targetRef => {
          lastTriedRef = targetRef
          triedRefs.push(targetRef)
          const targetGroup = inferQuotaGroup(targetRef, { storePath: healthStore })
          const groupLimit = resolveQuotaGroupConcurrencyLimit(targetGroup)
          if (targetGroup && selfQuotaGroup && targetGroup === selfQuotaGroup && groupLimit === 1) {
            const err = new Error(`same_quota_group: 顾问 ${targetRef} 与当前工人共享同一限流额度组 (${targetGroup}, 并发=1)，已阻止以防死锁`)
            err.advisorCode = 'same_quota_group'
            throw err
          }
          const cd = isCoolingDown(targetRef, healthStore)
          if (cd.cooling) {
            const err = new Error(`cooling: 顾问 ${targetRef} 正在冷却（${cd.humanRemaining || formatCooldownHuman(cd.until) || '稍后恢复'}）`)
            err.advisorCode = 'cooling'
            throw err
          }
          if (targetGroup && groupLimit > 0) {
            const waitDeadline = Date.now() + advisorQuotaWaitMs
            while (!controller.signal.aborted) {
              const activeWorkers = listActiveSessionsInQuotaGroup(targetGroup, sessionsDir, session.id, { healthStore }).length
              const activeAdvisors = activeAdvisorGroupCalls.get(targetGroup) || 0
              if ((activeWorkers + activeAdvisors) < groupLimit) break
              if (Date.now() >= waitDeadline) {
                const err = new Error(`quota_busy: 顾问共享额度组 (${targetGroup}) 当前并发已满，等待 ${Math.round(advisorQuotaWaitMs / 1000)}s 后仍繁忙`)
                err.advisorCode = 'quota_busy'
                throw err
              }
              await sleepWithAbort(Math.min(250, Math.max(20, waitDeadline - Date.now())), controller.signal)
            }
          }
          if (targetGroup && groupLimit > 0) {
            activeAdvisorGroupCalls.set(targetGroup, (activeAdvisorGroupCalls.get(targetGroup) || 0) + 1)
          }
          try {
            actualRequestAttempts += 1
            const startedAdv = Date.now()
            const advice = await streamCompletion({
              ref: targetRef,
              messages: [{ role: 'user', content: advisorPrompt }],
              system: advisorSystem,
              reasoning: session.advisorReasoning || 'high',
              signal: controller.signal,
              providers,
              onDelta: () => emitActivity(),
              onReasoning: () => emitActivity(),
            })
            const ms = Date.now() - startedAdv
            const trimmedAdvice = String(advice || '').trim()
            if (trimmedAdvice) {
              recordSuccess(targetRef, ms, healthStore)
            }
            return { advice: trimmedAdvice, usedRef: targetRef, ms }
          } finally {
            if (targetGroup && groupLimit > 0) {
              const nextCnt = (activeAdvisorGroupCalls.get(targetGroup) || 1) - 1
              if (nextCnt <= 0) activeAdvisorGroupCalls.delete(targetGroup)
              else activeAdvisorGroupCalls.set(targetGroup, nextCnt)
            }
          }
        }
        try {
          session.advisorAttempts = (Number(session.advisorAttempts) || 0) + 1
          let advOut
          const advPolicy = ['strict', 'same_provider', 'allowlist', 'auto'].includes(session.advisorFallbackPolicy)
            ? session.advisorFallbackPolicy
            : 'strict'
          let advMixCfg = {}
          try { advMixCfg = loadMixConfig() } catch {}
          try {
            advOut = await runAdvisorOnce(session.advisorRef)
          } catch (advErr) {
            const errMsg = redactText(advErr?.message || advErr, providers)
            const advCode = String(advErr?.advisorCode || '')
            fallbackReason = advCode || 'error'
            if (!advCode) {
              recordFailure(session.advisorRef, errMsg, healthStore)
            }
            const canFallback = !controller.signal.aborted
              && advPolicy !== 'strict'
              && (advCode === 'cooling' || advCode === 'same_quota_group' || advCode === 'quota_busy' || isAgentFallbackEligible(errMsg))
            if (!canFallback) throw advErr
            if (advPolicy === 'allowlist') {
              // Strict ordered degradation: try allowlist entries IN USER-SPECIFIED ORDER, never reordering
              // via latency; skip & record any unhealthy / same-model / same-exclusive-quota-group candidate.
              const allowOrder = Array.isArray(session.advisorFallbackAllowlist) ? session.advisorFallbackAllowlist.map(String).filter(Boolean) : []
              let lastFbErr = null
              for (const rawCand of allowOrder) {
                if (controller.signal.aborted) break
                let fullCand = ''
                try {
                  const r = resolveModelRef(rawCand, providers)
                  fullCand = `${r.id}::${r.model}`
                } catch {
                  skippedRefs.push({ ref: rawCand, reason: 'unresolved' })
                  continue
                }
                if (fullCand === session.advisorRef) { skippedRefs.push({ ref: fullCand, reason: 'same_as_advisor' }); continue }
                if (fullCand === session.ref) { skippedRefs.push({ ref: fullCand, reason: 'same_as_worker' }); continue }
                const cdCand = isCoolingDown(fullCand, healthStore)
                if (cdCand.cooling) { skippedRefs.push({ ref: fullCand, reason: 'cooling' }); continue }
                const candGroup = inferQuotaGroup(fullCand, { storePath: healthStore })
                if (candGroup && selfQuotaGroup && candGroup === selfQuotaGroup && resolveQuotaGroupConcurrencyLimit(selfQuotaGroup) === 1) {
                  skippedRefs.push({ ref: fullCand, reason: 'same_quota_group' })
                  continue
                }
                if (isWeakAdvisorRef(fullCand, advMixCfg)) { skippedRefs.push({ ref: fullCand, reason: 'weak_worker_role' }); continue }
                try {
                  fallbackUsed = true
                  advOut = await runAdvisorOnce(fullCand)
                  lastFbErr = null
                  break
                } catch (fbErr) {
                  const fbCode = String(fbErr?.advisorCode || '')
                  skippedRefs.push({ ref: fullCand, reason: fbCode || 'error' })
                  lastFbErr = fbErr
                  if (controller.signal.aborted) throw fbErr
                }
              }
              if (!advOut) {
                if (lastFbErr && !skippedRefs.length) throw lastFbErr
                throw makeAdvisorUnavailableErr(allowOrder.length ? 'no_qualified_allowlist_candidate' : 'allowlist_empty')
              }
            } else {
              // auto / same_provider: never downgrade to excluded / weak / low-role models; if no qualified
              // strong candidate exists, fail with advisor_unavailable instead of letting a cheap worker advise.
              let candidateProviders = providers
              if (advPolicy === 'same_provider') {
                const reqPid = String(session.advisorRef || '').split('::')[0]
                candidateProviders = (providers || []).filter(p => p.id === reqPid)
              }
              const filteredProviders = (candidateProviders || [])
                .map(p => ({
                  ...p,
                  models: (p.models || []).filter(m => isQualifiedStrongAdvisorRef(`${p.id}::${m}`, advMixCfg)),
                }))
                .filter(p => p.models.length > 0)
              const excludeRefs = new Set([session.ref, session.advisorRef])
              if (selfQuotaGroup && resolveQuotaGroupConcurrencyLimit(selfQuotaGroup) === 1) {
                for (const p of filteredProviders || []) {
                  for (const m of p.models || []) {
                    const candRef = `${p.id}::${m}`
                    if (inferQuotaGroup(candRef, { storePath: healthStore }) === selfQuotaGroup) {
                      excludeRefs.add(candRef)
                    }
                  }
                }
              }
              const fb = pickFallbackModel(session.advisorRef, filteredProviders, {
                excludeRefs,
                storePath: healthStore,
              })
              if (fb?.ref) {
                fallbackUsed = true
                try {
                  advOut = await runAdvisorOnce(fb.ref)
                } catch (fbErr) {
                  const fbCode = String(fbErr?.advisorCode || '')
                  skippedRefs.push({ ref: fb.ref, reason: fbCode || 'error' })
                  throw fbErr
                }
              } else {
                throw makeAdvisorUnavailableErr('no_qualified_strong_candidate')
              }
            }
          }
          const shortAdv = String(advOut.usedRef).split('::').pop()
          if (!Array.isArray(session.advisorHistory)) session.advisorHistory = []
          if (!advOut.advice) {
            session.advisorFailedUses = (Number(session.advisorFailedUses) || 0) + 1
            session.advisorHistory.push({
              turn,
              requestedRef: session.advisorRef,
              advisorRef: advOut.usedRef,
              fallbackUsed,
              triedRefs: [...triedRefs],
              requestAttempts: triedRefs.length,
              fallbackPolicy: advPolicy,
              category: category || 'general',
              question: question.slice(0, 600),
              advice: '',
              contextFiles,
              reviewedFiles,
              actualRequestAttempts,
              ...(skippedRefs.length ? { skippedRefs } : {}),
              fallbackReason,
              emptyReply: true,
              error: '顾问模型未返回正文建议（可能仅输出思考过程）',
              ms: advOut.ms,
              ok: false,
            })
            if (session.advisorHistory.length > 12) session.advisorHistory = session.advisorHistory.slice(-12)
            result = {
              ok: false,
              summary: `顾问未返回正文 (${shortAdv} · 未扣有效额度)`,
              output: `Error: 顾问模型 ${shortAdv} 未返回有效正文建议（可能仅输出思考过程），本次不计入有效咨询次数（已用有效 ${used}/${maxUses}）。请精简问题重试，或在硬阻塞时调用 ask_main_agent。`,
            }
          } else {
            session.advisorUses = used + 1
            session.advisorHistory.push({
              turn,
              requestedRef: session.advisorRef,
              advisorRef: advOut.usedRef,
              fallbackUsed,
              triedRefs: [...triedRefs],
              requestAttempts: triedRefs.length,
              fallbackPolicy: advPolicy,
              category: category || 'general',
              question: question.slice(0, 600),
              advice: advOut.advice.slice(0, 2000),
              contextFiles,
              reviewedFiles,
              actualRequestAttempts,
              ...(skippedRefs.length ? { skippedRefs } : {}),
              fallbackReason,
              ms: advOut.ms,
              ok: true,
            })
            if (session.advisorHistory.length > 12) session.advisorHistory = session.advisorHistory.slice(-12)
            result = {
              ok: true,
              summary: `顾问已答复 (${session.advisorUses}/${maxUses} · ${shortAdv}${fallbackUsed ? ' · 已降级' : ''})`,
              output: `[顾问建议 · ${shortAdv} · 第 ${session.advisorUses}/${maxUses} 次]\n${advOut.advice}`,
            }
          }
        } catch (advFatal) {
          session.advisorFailedUses = (Number(session.advisorFailedUses) || 0) + 1
          const msg = redactText(advFatal?.message || advFatal, providers)
          const fatalCode = String(advFatal?.advisorCode || '')
          if (!fatalCode && fallbackUsed && lastTriedRef && lastTriedRef !== session.advisorRef) {
            recordFailure(lastTriedRef, msg, healthStore)
          }
          if (!Array.isArray(session.advisorHistory)) session.advisorHistory = []
          session.advisorHistory.push({
            turn,
            requestedRef: session.advisorRef,
            advisorRef: lastTriedRef || session.advisorRef,
            fallbackUsed,
            triedRefs: [...triedRefs],
            requestAttempts: triedRefs.length,
            ...(fatalCode ? { reasonCode: fatalCode } : {}),
            fallbackReason: fallbackReason || fatalCode || 'error',
            actualRequestAttempts,
            ...(skippedRefs.length ? { skippedRefs } : {}),
            contextFiles,
            reviewedFiles,
            fallbackPolicy: session.advisorFallbackPolicy || 'strict',
            category: category || 'general',
            question: question.slice(0, 600),
            advice: '',
            error: msg.slice(0, 300),
            ms: Date.now() - t0,
            ok: false,
          })
          if (session.advisorHistory.length > 12) session.advisorHistory = session.advisorHistory.slice(-12)
          result = {
            ok: false,
            summary: fatalCode === 'advisor_unavailable' ? '顾问暂不可用 (advisor_unavailable)' : (fatalCode ? `顾问暂不可用 (${fatalCode})` : '顾问调用失败'),
            output: fatalCode === 'advisor_unavailable'
              ? `Error: advisor_unavailable —— 未找到符合条件的强顾问备选（策略=${session.advisorFallbackPolicy || 'strict'}；已拒绝降级到低级/普通工人模型以防越级指导；跳过候选：${skippedRefs.map(s => `${s.ref}(${s.reason})`).join(', ') || '无'}）。请基于自身能力继续，或改派同级以上强模型；如确属硬阻塞可调用 ask_main_agent。`
              : `Error: 顾问模型调用失败（${msg}；切换策略=${session.advisorFallbackPolicy || 'strict'}，未扣有效额度）。请自行继续排查，或如遇硬阻塞可调用 ask_main_agent 求助主代理。`,
          }
        }
      }
    } else if (tc.name === 'ask_main_agent') {
      const args = tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}
      const question = String(args.question || '').trim()
      if (session.enableAskMain === false) {
        result = { ok: false, summary: '未启用主代理求助', output: 'Error: 当前子代理已禁用 ask_main_agent。' }
      } else if (!question) {
        result = { ok: false, summary: '缺少问题', output: 'Error: ask_main_agent 需要提供具体的 question。' }
      } else {
        const options = Array.isArray(args.options) ? args.options.map(x => String(x || '').trim()).filter(Boolean).slice(0, 6) : []
        const proposedSubtasks = sanitizeProposedSubtasks(args.proposedSubtasks)
        const rawUrgency = String(args.urgency || '').trim()
        const urgency = ['decision', 'blocker', 'ambiguity', 'delegate'].includes(rawUrgency)
          ? rawUrgency
          : (proposedSubtasks.length > 0 ? 'delegate' : 'blocker')
        const rawDelegateMode = String(args.delegateMode || '').trim()
        const delegateMode = (urgency === 'delegate' || proposedSubtasks.length > 0) && ['parallel', 'handoff'].includes(rawDelegateMode)
          ? rawDelegateMode
          : ''
        pendingMainAgentRequest = {
          turn,
          question: question.slice(0, 2000),
          ...(args.context ? { context: String(args.context).trim().slice(0, 6000) } : {}),
          ...(options.length ? { options } : {}),
          urgency,
          ...(delegateMode ? { delegateMode } : {}),
          ...(proposedSubtasks.length ? { proposedSubtasks } : {}),
          requestedAt: Date.now(),
        }
        const isDelegate = urgency === 'delegate' || proposedSubtasks.length > 0
        result = {
          ok: true,
          summary: isDelegate ? `已挂起等待主代理审批拆分 (${proposedSubtasks.length || 1}项)` : '已挂起等待主代理答复',
          output: isDelegate
            ? '已将拆分子任务/接力申请提交给主代理并暂停当前执行循环，保留全部上下文，等待主代理审批并指示后续范围或收尾交接。'
            : '已将求助请求提交给主代理并暂停当前执行循环，保留全部上下文，等待主代理答复后恢复。',
        }
      }
    } else {
      result = await session.executor.execute(tc.name, tc.arguments)
    }
    const elapsedMs = Date.now() - t0
    emitActivity(true)
    if (activeSlot) {
      activeSlot.status = result.ok ? 'ok' : 'error'
      activeSlot.ms = elapsedMs
      activeSlot.summary = result.summary || ''
      activeSlot.outputPreview = String(result.output || '').slice(0, 800)
      flushLiveOverlay()
    }
    return {
      entry: {
        turn,
        tool: tc.name,
        args: tc.arguments,
        ok: result.ok,
        ms: elapsedMs,
        summary: result.summary,
        // Attach parsed domain-validator status for MCP validators so verification can record checks.domain.
        ...(tc.name === 'mcp_call_tool'
          ? (() => {
            const mcpToolName = tc.arguments?.tool || tc.arguments?.name || ''
            if (!isMcpDomainCheckToolName(mcpToolName)) return {}
            const dc = parseMcpDomainCheck(mcpToolName, result.ok, result.output)
            return dc ? { domainCheck: dc } : {}
          })()
          : {}),
      },
      toolResult: { id: tc.id, name: tc.name, ok: result.ok, output: result.output },
    }
  }

  let pendingMainAgentRequest = null
  const verifyFailureTracker = { targetKey: '', errorSig: '', count: 0, nudged: false }
  try {
    const loopLimit = disableTools ? 1 : turnLimit
    for (let turn = 1; (!disableTools && isUnlimited()) || turn <= loopLimit; turn++) {
      if (pausedByRequest) {
        loopStopReason = '收到主代理暂停并总结请求，已停止工具循环并转入无工具汇总'
        break
      }
      if (!disableTools) {
        const inboxPre = drainInboxMessages(turn)
        if (inboxPre.wrapUpRequested) {
          stoppedByWrapUpMessage = true
          loopStopReason = '收到主代理运行中收尾指令，已转入无工具最终汇总'
          break
        }
      }
      if (turn > 1 && softDeadlineAt > 0 && Date.now() >= softDeadlineAt && !controller.signal.aborted) {
        stoppedBySoftTimeout = true
        loopStopReason = `已接近总运行时间上限（${Math.round(deadlineMs / 1000)} 秒），自动转入无工具最终汇总`
        break
      }
      turnsUsed = turn
      session.currentTurn = turn
      session.modelTurns = (Number(session.modelTurns) || 0) + 1
      session.live = {
        turn,
        phase: 'connecting',
        thinking: '',
        text: '',
        toolName: '',
        toolArgsChars: 0,
        activeTools: [],
        startedAt,
        updatedAt: Date.now(),
      }
      flushLiveOverlay()
      if (turn > 1) {
        const ctxWin = inferContextWindow(session.provider, session.provider?.model, loadMixConfig().contextWindows)
        compactProtocolToolOutputs(session.protocol, session.protocolMessages, computeCompactionBudget(ctxWin))
      }
      const dynamicNudges = []
      if (disableTools) {
        dynamicNudges.push('[阶段性总结模式：当前已暂停工具调用，请勿尝试调用任何工具，直接基于已有上下文输出结构化总结。]')
      } else {
        if (unknownToolCount >= 2) {
          dynamicNudges.push('[工具纠偏：你多次调用了当前工具集中不存在的工具（如 Task）。你没有派生子代理的能力，请严格只使用已声明的工具。]')
        }
        if (smallReadCount >= 20) {
          dynamicNudges.push(`[效率建议：你已累计发起 ${smallReadCount} 次小行段 read_file 读取。读取关键文件时建议一次读取更大连续区间（如 150–300 行），减少来回碎片读取。]`)
        }
      }
      const turnSystem = dynamicNudges.length
        ? `${session.system}\n\n${dynamicNudges.join('\n')}`
        : session.system
      onProgress?.({ progress: turn, total: isUnlimited() ? turn : turnLimit, message: `第 ${turnLabel(turn)} 轮：请求 ${session.ref}` })
      const turnStart = Date.now()
      let res
      while (true) {
        session.live.phase = 'connecting'
        session.live.thinking = ''
        session.live.text = ''
        session.live.toolName = ''
        session.live.toolArgsChars = 0
        try {
          beginModelCall()
          res = await streamTurnWithTools({
            ref: session.provider,
            messages: session.protocolMessages,
            system: turnSystem,
            reasoning: effectiveReasoning,
            tools: disableTools ? [] : [...session.executor.definitions, ...buildAdvisorToolDefinitions(session)],
            signal: loopController.signal,
            idleTimeoutMs: effectiveIdleMs > 0 ? Math.min(effectiveIdleMs, deadlineMs) : Math.min(240_000, deadlineMs),
            providers,
            onUsage: u => {
              recordUsage(u)
              scheduleLivePersist()
            },
            onReasoning: chunk => {
              if (!chunk || !session.live) return
              markFirstToken()
              session.live.phase = 'thinking'
              if (session.live.thinking.length < 16_000) {
                session.live.thinking += chunk
              }
              scheduleLivePersist()
            },
            onDelta: chunk => {
              if (!chunk || !session.live) return
              markFirstToken()
              session.live.phase = 'responding'
              if (session.live.text.length < 32_000) {
                session.live.text += chunk
              }
              scheduleLivePersist()
            },
            onToolDelta: info => {
              if (!info?.name || !session.live) return
              markFirstToken()
              session.live.phase = 'tool_args'
              session.live.toolName = info.name
              session.live.toolArgsChars = Number(info.argsChars) || 0
              scheduleLivePersist()
            },
            // gm-task: SSE 保活心跳也算活动，避免首轮被外层空闲计时器提前误杀
            onKeepalive: () => emitActivity(),
          })
          endModelCall()
          if (hasUsage) session.metrics = buildMetrics()
          break
        } catch (turnErr) {
          endModelCall()
          if (hasUsage) session.metrics = buildMetrics()
          if (pausedByRequest && !controller.signal.aborted) {
            res = null
            break
          }
          const errMsg = redactText(turnErr?.message || turnErr || '', providers)
          if (
            turn === 1
            && session.toolTrace.length === 0
            && session.autoFallback
            && !session.fallbackFrom
            && !controller.signal.aborted
            && isAgentFallbackEligible(errMsg)
          ) {
            recordFailure(session.ref, errMsg, healthStore)
            const fb = pickFallbackModel(session.ref, providers, { storePath: healthStore })
            if (fb && fb.ref !== session.ref) {
              session.fallbackFrom = session.ref
              session.provider = fb
              session.ref = fb.ref
              // Worker model switched via autoFallback: re-check advisor conflicts against the NEW worker.
              if (session.advisorRef) {
                const newSelfGroup = inferQuotaGroup(session.ref, { storePath: healthStore })
                const advGroup = inferQuotaGroup(session.advisorRef, { storePath: healthStore })
                let advisorConflict = ''
                if (session.advisorRef === session.ref) advisorConflict = 'same_as_worker'
                else if (newSelfGroup && advGroup && newSelfGroup === advGroup && resolveQuotaGroupConcurrencyLimit(advGroup) === 1) advisorConflict = 'same_quota_group'
                if (advisorConflict) {
                  session.advisorEnabled = false
                  session.advisorDisabledReason = advisorConflict
                  session.advisorRef = ''
                }
              }
              if (session.protocol !== fb.protocol) {
                session.protocol = fb.protocol
                session.protocolMessages = []
                if (session.initialTask) {
                  appendUserMessageToProtocol(session.protocol, session.protocolMessages, session.initialTask)
                }
              }
              onProgress?.({
                progress: turn,
                total: turnLimit,
                message: `模型 ${session.fallbackFrom} 不可用，已自动降级为 ${session.ref} 重试`,
              })
              flushLivePersist()
              continue
            }
          }
          if (controller.signal.aborted || !isRecoverableStreamDrop(errMsg) || autoContinueCount >= retryLimit) {
            throw turnErr
          }
          const delayMs = backoffs[Math.min(autoContinueCount, backoffs.length - 1)]
          autoContinueCount++
          onProgress?.({
            progress: turn,
            total: isUnlimited() ? turn : turnLimit,
            message: `第 ${turnLabel(turn)} 轮遇到可恢复流式中断，${Math.round(delayMs / 1000)}s 后第 ${autoContinueCount}/${retryLimit} 次自动续跑`,
          })
          await sleepWithAbort(delayMs, loopController.signal)
          if (pausedByRequest && !controller.signal.aborted) {
            res = null
            break
          }
        }
      }
      if (!res && pausedByRequest && !controller.signal.aborted) {
        loopStopReason = '收到主代理暂停并总结请求，已停止工具循环并转入无工具汇总'
        break
      }
      recordSuccess(session.ref, Date.now() - turnStart, healthStore)
      if (!Array.isArray(session.turnReasonings)) session.turnReasonings = []
      session.turnReasonings.push(String(res.reasoning || '').slice(0, 16_000))
      if (res.reasoning) reasoningParts.push(res.reasoning)
      if (res.text && res.toolCalls.length > 0) lastProgressText = res.text

      const isLengthTruncated = ['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens'].includes(res.finishReason)
      if (isLengthTruncated && res.toolCalls.length > 0) {
        throw new Error('供应商达到长度限制，未完成工具调用，已中止以防写入残缺内容。')
      }

      if (!res.toolCalls.length && isLengthTruncated && autoContinueCount < retryLimit && !controller.signal.aborted) {
        stitchedAnswer = stitchContinuationText(stitchedAnswer, res.text || '')
        appendAssistantFinal(session, res)
        appendUserMessageToProtocol(session.protocol, session.protocolMessages, buildLengthContinuePrompt(res.text || stitchedAnswer))
        autoContinueCount++
        if (!isUnlimited() && turn >= turnLimit && turnLimit < 200) {
          turnLimit++
          session.maxTurns = turnLimit
        }
        onProgress?.({
          progress: turn,
          total: isUnlimited() ? turn : turnLimit,
          message: `第 ${turnLabel(turn)} 轮输出触发长度截断，正在同会话第 ${autoContinueCount}/${retryLimit} 次锚点续写`,
        })
        flushLivePersist()
        continue
      }

      if (!res.toolCalls.length) {
        let finalAnswer = stitchedAnswer ? stitchContinuationText(stitchedAnswer, res.text || '') : (res.text || '')
        appendAssistantFinal(session, res)
        let answerCheck = detectMalformedFinalAnswer(finalAnswer)
        if (answerCheck.malformed && !malformedAutoRetried && !disableTools && !controller.signal.aborted) {
          malformedAutoRetried = true
          session.status = 'summarizing'
          session.live = {
            turn: turn + 1,
            phase: 'responding',
            thinking: '',
            text: '',
            toolName: '',
            toolArgsChars: 0,
            activeTools: [],
            startedAt,
            updatedAt: Date.now(),
          }
          flushLivePersist()
          appendUserMessageToProtocol(
            session.protocol,
            session.protocolMessages,
            '[系统补交校验] 你上一条回复为空或包含未执行的原始工具调用标记（如 DSML / XML 标签），请勿输出任何原始工具标签，直接基于已完成的工作与已有证据输出清晰完整的最终交付报告。',
          )
          try {
            beginModelCall()
            const recoveryRes = await streamTurnWithTools({
              ref: session.provider,
              messages: session.protocolMessages,
              system: `${session.system}\n\n[最终补交模式：严禁调用工具或输出原始工具标记，直接用纯正文给出完整交付报告。]`,
              reasoning: pickSummaryReasoning(effectiveReasoning, session.provider?.reasoningEfforts),
              tools: [],
              signal: controller.signal,
              idleTimeoutMs: effectiveIdleMs > 0 ? Math.min(effectiveIdleMs, deadlineMs) : Math.min(240_000, deadlineMs),
              providers,
              onDelta: chunk => {
                if (chunk && session.live) {
                  markFirstToken()
                  session.live.phase = 'responding'
                  if (session.live.text.length < 32_000) session.live.text += chunk
                  scheduleLivePersist()
                } else {
                  emitActivity()
                }
              },
              onReasoning: chunk => {
                if (chunk && session.live) {
                  markFirstToken()
                  session.live.phase = 'thinking'
                  if (session.live.thinking.length < 16_000) session.live.thinking += chunk
                  scheduleLivePersist()
                } else {
                  emitActivity()
                }
              },
              onKeepalive: () => emitActivity(),
              onUsage: recordUsage,
            })
            endModelCall()
            if (recoveryRes?.reasoning) {
              session.turnReasonings.push(String(recoveryRes.reasoning).slice(0, 16_000))
              reasoningParts.push(recoveryRes.reasoning)
            }
            if (recoveryRes?.text !== undefined) {
              finalAnswer = recoveryRes.text || ''
              appendAssistantFinal(session, recoveryRes)
              answerCheck = detectMalformedFinalAnswer(finalAnswer)
            }
          } catch (recErr) {
            endModelCall()
            if (controller.signal.aborted) throw recErr
          }
        }
        await runWorkspaceAudit()
        const verificationDetails = inferVerificationDetails(session.toolTrace, { workspaceRoot: session.cwd })
        const verificationStatus = verificationDetails.overall
        const verificationId = buildVerificationId(session.id, verificationDetails)
        session.verificationDetails = verificationDetails
        session.verificationStatus = verificationStatus
        session.verificationId = verificationId
        if (answerCheck.malformed) {
          const merged = Array.isArray(session.guardrailWarnings) ? [...session.guardrailWarnings] : []
          const note = `交付报告校验未通过（${answerCheck.detail}），已标记为 incomplete 并保留完整上下文与工作树；请调用 continue({ disableTools: true }) 补交报告或核查已改文件。`
          if (!merged.includes(note)) merged.push(note)
          session.guardrailWarnings = merged
          session.status = 'incomplete'
          session.stopReason = answerCheck.reason
          session.summaryStatus = 'malformed'
          session.deliveryQuality = 'incomplete'
          session.preserveContextForSummary = true
        } else {
          session.status = 'completed'
          session.stopReason = summarizingMode ? 'paused_summary' : 'completed'
          session.summaryStatus = 'ok'
          session.deliveryQuality = 'complete'
          session.preserveContextForSummary = false
        }
        session.live = null
        session.lastAnswer = finalAnswer
        const runMs = finalizeActiveTiming(session.status)
        flushLivePersist()
        const fullReasoning = reasoningParts.join('\n\n')
        return {
          sessionId: session.id,
          ...(session.role ? { role: session.role } : {}),
          ref: session.ref,
          ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
          status: session.status,
          stopReason: session.stopReason,
          summaryStatus: session.summaryStatus,
          deliveryQuality: session.deliveryQuality,
          verificationStatus,
          ...(verificationId ? { verificationId } : {}),
          verification: verificationDetails,
          answer: finalAnswer,
          ...(includeReasoning ? { reasoning: fullReasoning } : {}),
          reasoningChars: fullReasoning.length,
          turns: turnsUsed,
          modelTurns: Number(session.modelTurns) || turnsUsed,
          toolCallCount: session.toolTrace.length,
          filesModified: mergedFilesModified(session),
          fileDiffs: mergedFileDiffs(session),
          toolTrace: session.toolTrace,
          ...(session.metrics ? { metrics: session.metrics } : {}),
          ...(session.guardrailWarnings?.length ? { guardrailWarnings: session.guardrailWarnings } : {}),
          ...buildAdvisorReceipt(session),
          ...(autoContinueCount > 0 ? { autoContinues: autoContinueCount } : {}),
          ...(session.worktree ? { isolated: true, worktreePath: session.worktree.worktreePath, worktreeStatus: session.worktree.status } : {}),
          ms: runMs,
        }
      }
      stitchedAnswer = ''

      const activeTools = res.toolCalls.map((tc, idx) => ({
        id: tc.id || `t_${turn}_${idx}`,
        name: tc.name,
        args: JSON.stringify(tc.arguments || {}).slice(0, 600),
        status: 'running',
        ms: 0,
        summary: '',
        outputPreview: '',
      }))
      session.live = {
        turn,
        phase: 'running_tool',
        thinking: String(res.reasoning || '').slice(0, 16_000),
        text: String(res.text || '').slice(0, 16_000),
        toolName: res.toolCalls[0]?.name || '',
        toolArgsChars: 0,
        activeTools,
        startedAt,
        updatedAt: Date.now(),
      }
      session.lastTool = res.toolCalls[0]?.name || session.lastTool
      flushLiveOverlay()

      const canParallelReadOnly = res.toolCalls.length > 1 && res.toolCalls.every(tc => READ_ONLY_TOOLS.has(tc.name))
      const outcomes = canParallelReadOnly
        ? await Promise.all(res.toolCalls.map((tc, idx) => runToolCall(tc, turn, activeTools[idx])))
        : []
      if (!canParallelReadOnly) {
        for (let idx = 0; idx < res.toolCalls.length; idx++) {
          const tc = res.toolCalls[idx]
          session.lastTool = tc.name
          if (session.live) session.live.toolName = tc.name
          outcomes.push(await runToolCall(tc, turn, activeTools[idx]))
        }
      }

      const toolResults = []
      for (let i = 0; i < res.toolCalls.length; i++) {
        const tc = res.toolCalls[i]
        const { entry, toolResult } = outcomes[i]
        if (tc.name === 'read_file') {
          const sLine = Number(tc.arguments?.startLine)
          const eLine = Number(tc.arguments?.endLine)
          if (Number.isFinite(sLine) && Number.isFinite(eLine) && (eLine - sLine) <= 45) {
            smallReadCount++
          }
        }
        if (!toolResult.ok && String(toolResult.output || '').startsWith('Unknown tool:')) {
          unknownToolCount++
        }
        if (tc.name === 'run_command') {
          const cmdStr = String(tc.arguments?.command || tc.arguments?.cmd || '')
          const effSegs = splitCommandSegments(cmdStr).filter(s => !VERIFY_HARMLESS_PREAMBLE_RE.test(s.text))
          const verifyHits = effSegs.map(s => classifyVerifySegmentDetailed(s.text)).filter(Boolean)
          if (verifyHits.length > 0) {
            const targetKey = verifyHits[0].targetKey
            if (toolResult.ok) {
              verifyFailureTracker.targetKey = ''
              verifyFailureTracker.errorSig = ''
              verifyFailureTracker.count = 0
              verifyFailureTracker.nudged = false
            } else {
              const errSig = normalizeVerifyErrorSig(toolResult.output)
              if (verifyFailureTracker.targetKey === targetKey && verifyFailureTracker.errorSig === errSig) {
                verifyFailureTracker.count += 1
              } else {
                verifyFailureTracker.targetKey = targetKey
                verifyFailureTracker.errorSig = errSig
                verifyFailureTracker.count = 1
                verifyFailureTracker.nudged = false
              }
              if (verifyFailureTracker.count === 2 && !verifyFailureTracker.nudged) {
                verifyFailureTracker.nudged = true
                const maxAdv = Number.isFinite(Number(session.advisorMaxUses)) ? Number(session.advisorMaxUses) : DEFAULT_ADVISOR_MAX_USES
                const usedAdv = Number(session.advisorUses) || 0
                const canAskAdv = Boolean(session.advisorRef && maxAdv > 0 && usedAdv < maxAdv)
                const hint = canAskAdv
                  ? `\n\n[排障软提醒] 同一验证目标 (${targetKey}) 已连续 2 次报同源错误。建议暂停盲试，优先调用一次 \`ask_advisor\` 携带报错与已尝试方案获取定点思路（剩余 ${maxAdv - usedAdv}/${maxAdv} 次）。`
                  : `\n\n[排障软提醒] 同一验证目标 (${targetKey}) 已连续 2 次报同源错误。建议停下来重读相关源码与报错根因，勿盲目重复修改；仅在确属需求歧义或硬阻塞时再调用 \`ask_main_agent\`。`
                toolResult.output = `${String(toolResult.output || '')}${hint}`
              }
            }
          }
        }
        session.lastTool = tc.name
        session.toolTrace.push(entry)
        toolResults.push(toolResult)
        onProgress?.({ progress: turn, total: isUnlimited() ? turn : turnLimit, message: `第 ${turnLabel(turn)} 轮：完成 ${tc.name} (${entry.summary})` })
      }
      appendToolRoundToProtocol(session.protocol, session.protocolMessages, res, toolResults)
      if (pendingMainAgentRequest) {
        const banner = formatMainAgentRequestBanner(pendingMainAgentRequest)
        session.status = 'waiting_advisor'
        session.advisorRequest = pendingMainAgentRequest
        session.live = null
        session.lastAnswer = banner
        const runMs = finalizeActiveTiming('waiting_advisor')
        flushLivePersist()
        const fullReasoning = reasoningParts.join('\n\n')
        return {
          sessionId: session.id,
          ...(session.role ? { role: session.role } : {}),
          ref: session.ref,
          ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
          status: 'waiting_advisor',
          advisorRequest: pendingMainAgentRequest,
          ...(session.advisorRef ? { advisorRef: session.advisorRef, advisorUses: session.advisorUses || 0, advisorMaxUses: session.advisorMaxUses ?? DEFAULT_ADVISOR_MAX_USES } : {}),
          answer: banner,
          ...(includeReasoning ? { reasoning: fullReasoning } : {}),
          reasoningChars: fullReasoning.length,
          turns: turnsUsed,
          modelTurns: Number(session.modelTurns) || turnsUsed,
          toolCallCount: session.toolTrace.length,
          filesModified: mergedFilesModified(session),
          fileDiffs: mergedFileDiffs(session),
          toolTrace: session.toolTrace,
          ...(session.metrics ? { metrics: session.metrics } : {}),
          ...(session.guardrailWarnings?.length ? { guardrailWarnings: session.guardrailWarnings } : {}),
          ...(session.worktree ? { isolated: true, worktreePath: session.worktree.worktreePath, worktreeStatus: session.worktree.status } : {}),
          ms: runMs,
        }
      }
      const sig = JSON.stringify(toolResults.map((r, i) => [r.name, res.toolCalls[i]?.arguments || {}, r.ok, String(r.output || '').slice(0, 300)]))
      if (sig === lastToolSig) repeatToolCount++
      else { lastToolSig = sig; repeatToolCount = 1 }
      flushLivePersist()
      if (pausedByRequest && !controller.signal.aborted) {
        loopStopReason = '收到主代理暂停并总结请求，已停止工具循环并转入无工具汇总'
        break
      }
      const inboxPost = drainInboxMessages(turn)
      if (inboxPost.wrapUpRequested) {
        stoppedByWrapUpMessage = true
        loopStopReason = '收到主代理运行中收尾指令，已转入无工具最终汇总'
        break
      }
      if (repeatToolCount >= 6) {
        loopStopReason = '检测到连续重复工具调用，已进入最终汇总。'
        break
      }
      if (softDeadlineAt > 0 && Date.now() >= softDeadlineAt && !controller.signal.aborted) {
        stoppedBySoftTimeout = true
        loopStopReason = `已接近总运行时间上限（${Math.round(deadlineMs / 1000)} 秒），自动转入无工具最终汇总`
        break
      }
    }

    let wrapUpAnswer = ''
    let wrapUpSucceeded = false
    let wrapUpError = ''
    const cancelFlag = cancelFlagPath(sessionsDir, session.id)
    if (!controller.signal.aborted && !(cancelFlag && existsSync(cancelFlag))) {
      session.status = 'summarizing'
      session.live = {
        turn: turnsUsed + 1,
        phase: 'responding',
        thinking: '',
        text: '',
        toolName: '',
        toolArgsChars: 0,
        activeTools: [],
        startedAt,
        updatedAt: Date.now(),
      }
      // Persist full uncompacted session with status='summarizing' so callers immediately see ack.
      flushLivePersist()
      try {
        const ctxWin = inferContextWindow(session.provider, session.provider?.model, loadMixConfig().contextWindows)
        compactProtocolToolOutputs(session.protocol, session.protocolMessages, computeCompactionBudget(ctxWin))
        if (pausedByRequest?.prompt) {
          appendUserMessageToProtocol(session.protocol, session.protocolMessages, pausedByRequest.prompt)
        }
        const wrapLimitDesc = loopStopReason || `已达到最大工具轮次上限 (${turnLimit})`
        const wrapReasoning = (stoppedBySoftTimeout || pausedByRequest || stoppedByWrapUpMessage) && reasoningOverride === undefined
          ? pickSummaryReasoning(effectiveReasoning, session.provider?.reasoningEfforts)
          : effectiveReasoning
        session.modelTurns = (Number(session.modelTurns) || 0) + 1
        beginModelCall()
        const wrapRes = await streamTurnWithTools({
          ref: session.provider,
          messages: session.protocolMessages,
          system: `${session.system}\n\n[${wrapLimitDesc}. Do NOT call any more tools or output raw tool markup. Synthesize and return all concrete findings, file paths, interfaces, completed work, verification status, and remaining items gathered from the tool outputs above.]`,
          reasoning: wrapReasoning,
          tools: [],
          signal: controller.signal,
          idleTimeoutMs: effectiveIdleMs > 0 ? Math.min(effectiveIdleMs, deadlineMs) : Math.min(240_000, deadlineMs),
          providers,
          onDelta: chunk => {
            if (chunk && session.live) {
              markFirstToken()
              session.live.phase = 'responding'
              if (session.live.text.length < 32_000) session.live.text += chunk
              scheduleLivePersist()
            } else {
              emitActivity()
            }
          },
          onReasoning: chunk => {
            if (chunk && session.live) {
              markFirstToken()
              session.live.phase = 'thinking'
              if (session.live.thinking.length < 16_000) session.live.thinking += chunk
              scheduleLivePersist()
            } else {
              emitActivity()
            }
          },
          onKeepalive: () => emitActivity(),
          onUsage: recordUsage,
        })
        endModelCall()
        if (wrapRes?.reasoning) {
          session.turnReasonings.push(String(wrapRes.reasoning).slice(0, 16_000))
          reasoningParts.push(wrapRes.reasoning)
        }
        const check = detectMalformedFinalAnswer(wrapRes?.text || '')
        if (!check.malformed) {
          wrapUpAnswer = wrapRes.text
          wrapUpSucceeded = true
          appendAssistantFinal(session, wrapRes)
        } else {
          wrapUpError = check.detail
          // Bounded single automatic retry: a blank/raw-markup wrap-up is frequently a transient single
          // packet failure. Retry ONCE with tools disabled + a concise prompt before declaring incomplete.
          try {
            beginModelCall()
            const retryRes = await streamTurnWithTools({
              ref: session.provider,
              messages: session.protocolMessages,
              system: `${session.system}\n\n[最终收尾补交：严禁调用任何工具或输出原始工具标记，仅用纯正文简洁给出已完成工作、修改文件、验证结果与剩余事项。]`,
              reasoning: pickSummaryReasoning(effectiveReasoning, session.provider?.reasoningEfforts),
              tools: [],
              signal: controller.signal,
              idleTimeoutMs: Math.min(effectiveIdleMs > 0 ? effectiveIdleMs : 60_000, 60_000),
              providers,
              onDelta: chunk => {
                if (chunk && session.live) {
                  markFirstToken()
                  session.live.phase = 'responding'
                  if (session.live.text.length < 32_000) session.live.text += chunk
                  scheduleLivePersist()
                } else {
                  emitActivity()
                }
              },
              onReasoning: chunk => {
                if (chunk && session.live) {
                  markFirstToken()
                  session.live.phase = 'thinking'
                  if (session.live.thinking.length < 16_000) session.live.thinking += chunk
                  scheduleLivePersist()
                } else {
                  emitActivity()
                }
              },
              onKeepalive: () => emitActivity(),
              onUsage: recordUsage,
            })
            endModelCall()
            if (retryRes?.reasoning) {
              session.turnReasonings.push(String(retryRes.reasoning).slice(0, 16_000))
              reasoningParts.push(retryRes.reasoning)
            }
            const retryCheck = detectMalformedFinalAnswer(retryRes?.text || '')
            if (!retryCheck.malformed) {
              wrapUpAnswer = retryRes.text
              wrapUpSucceeded = true
              wrapUpError = ''
              appendAssistantFinal(session, retryRes)
            } else {
              wrapUpError = retryCheck.detail || wrapUpError
            }
          } catch (retryErr) {
            endModelCall()
            if (controller.signal.aborted) throw retryErr
            wrapUpError = redactText(retryErr?.message || retryErr || '收尾补交失败', providers)
          }
        }
      } catch (wrapErr) {
        endModelCall()
        if (controller.signal.aborted) throw wrapErr
        wrapUpError = redactText(wrapErr?.message || wrapErr || '总结请求失败', providers)
      }
    }

    await runWorkspaceAudit()
    const verificationDetails = inferVerificationDetails(session.toolTrace, { workspaceRoot: session.cwd })
    const verificationStatus = verificationDetails.overall
    const verificationId = buildVerificationId(session.id, verificationDetails)
    session.verificationDetails = verificationDetails
    session.verificationStatus = verificationStatus
    session.verificationId = verificationId
    if (pausedByRequest?.requestId) {
      if (!session.handledPauseRequestIds.includes(pausedByRequest.requestId)) {
        session.handledPauseRequestIds.push(pausedByRequest.requestId)
        if (session.handledPauseRequestIds.length > 16) session.handledPauseRequestIds = session.handledPauseRequestIds.slice(-16)
      }
      session.activePauseRequestId = ''
    }
    if (stoppedBySoftTimeout) {
      const merged = Array.isArray(session.guardrailWarnings) ? [...session.guardrailWarnings] : []
      const note = wrapUpSucceeded
        ? `已接近总运行时间上限（${Math.round(deadlineMs / 1000)} 秒），已触发优雅收尾汇总`
        : `已接近总运行时间上限（${Math.round(deadlineMs / 1000)} 秒），但收尾汇总失败（${wrapUpError || '无有效正文'}）；已保留完整上下文与工作树，请调用 continue({ disableTools: true }) 补交报告`
      if (!merged.includes(note)) merged.push(note)
      session.guardrailWarnings = merged
    } else if (!wrapUpSucceeded) {
      const merged = Array.isArray(session.guardrailWarnings) ? [...session.guardrailWarnings] : []
      const note = `收尾汇总未成功（${wrapUpError || '无有效正文'}），已标记为 incomplete 并保留完整上下文与工作树；请调用 continue({ disableTools: true }) 补交报告。`
      if (!merged.includes(note)) merged.push(note)
      session.guardrailWarnings = merged
    }

    if (wrapUpSucceeded) {
      const isMaxTurnsCap = !pausedByRequest && !stoppedByWrapUpMessage && !stoppedBySoftTimeout
      session.status = isMaxTurnsCap ? 'max_turns' : 'completed'
      session.stopReason = pausedByRequest
        ? 'paused_summary'
        : (stoppedByWrapUpMessage ? 'wrap_up_message' : (stoppedBySoftTimeout ? 'soft_timeout_summary' : 'max_turns_summary'))
      session.summaryStatus = 'ok'
      session.deliveryQuality = isMaxTurnsCap ? 'partial_summary' : 'complete'
      session.preserveContextForSummary = isMaxTurnsCap
      session.lastAnswer = wrapUpAnswer
    } else {
      const isMaxTurnsCap = !pausedByRequest && !stoppedByWrapUpMessage && !stoppedBySoftTimeout
      session.status = isMaxTurnsCap ? 'max_turns' : 'incomplete'
      session.stopReason = pausedByRequest
        ? 'paused_summary_failed'
        : (stoppedBySoftTimeout ? 'soft_timeout_summary_failed' : (stoppedByWrapUpMessage ? 'wrap_up_summary_failed' : 'max_turns_summary_failed'))
      session.summaryStatus = wrapUpError ? 'failed' : 'malformed'
      session.deliveryQuality = 'incomplete'
      session.preserveContextForSummary = true
      session.lastAnswer = ''
    }
    session.live = null
    const runMs = finalizeActiveTiming(session.status)
    flushLivePersist()
    const fullReasoning = reasoningParts.join('\n\n')
    const fallbackMsg = loopStopReason
      ? `${loopStopReason}（汇总未成功：${wrapUpError || '无有效正文'}；已保留工作树与完整上下文，请调用 continue({ disableTools: true }) 补交报告）`
      : `收尾汇总未成功（${wrapUpError || '无有效正文'}），请调用 continue({ disableTools: true }) 补交报告。`
    return {
      sessionId: session.id,
      ...(session.role ? { role: session.role } : {}),
      ref: session.ref,
      ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
      status: session.status,
      stopReason: session.stopReason,
      summaryStatus: session.summaryStatus,
      deliveryQuality: session.deliveryQuality,
      verificationStatus,
      ...(verificationId ? { verificationId } : {}),
      verification: verificationDetails,
      ...(stoppedBySoftTimeout ? { timedOutWrapUp: true } : {}),
      ...(pausedByRequest ? { stoppedAndSummarized: wrapUpSucceeded, pauseRequestId: pausedByRequest.requestId } : {}),
      answer: wrapUpSucceeded ? wrapUpAnswer : fallbackMsg,
      ...(includeReasoning ? { reasoning: fullReasoning } : {}),
      reasoningChars: fullReasoning.length,
      turns: turnsUsed,
      modelTurns: Number(session.modelTurns) || turnsUsed,
      toolCallCount: session.toolTrace.length,
      filesModified: mergedFilesModified(session),
      fileDiffs: mergedFileDiffs(session),
      toolTrace: session.toolTrace,
      ...(session.metrics ? { metrics: session.metrics } : {}),
      ...(session.guardrailWarnings?.length ? { guardrailWarnings: session.guardrailWarnings } : {}),
      ...(autoContinueCount > 0 ? { autoContinues: autoContinueCount } : {}),
      ...(session.worktree ? { isolated: true, worktreePath: session.worktree.worktreePath, worktreeStatus: session.worktree.status } : {}),
      ms: runMs,
    }
  } catch (error) {
    const reasonText = String(controller.signal.reason?.message || error?.message || error || '')
    const isCancelled = controller.signal.aborted && (reasonText.includes('取消') || reasonText.includes('用户停止'))
    const isBudgetTimeout = controller.signal.aborted && isLocalBudgetTimeoutError(controller.signal.reason || error, reasonText)
    session.status = isCancelled ? 'cancelled' : 'error'
    session.stopReason = isCancelled ? 'cancelled' : (isBudgetTimeout ? 'budget_timeout' : 'error')
    session.deliveryQuality = 'incomplete'
    session.preserveContextForSummary = Boolean(isCancelled || isBudgetTimeout)
    session.live = null
    session.lastError = redactText(reasonText, providers)
    if (stitchedAnswer || lastProgressText) {
      session.lastAnswer = stitchedAnswer || lastProgressText
    }
    if (!isCancelled && !isBudgetTimeout) {
      recordFailure(session.ref, session.lastError, healthStore)
    }
    const runMs = finalizeActiveTiming(session.status)
    flushLivePersist()
    if (isCancelled) {
      return {
        sessionId: session.id,
        ...(session.role ? { role: session.role } : {}),
        ref: session.ref,
        status: 'cancelled',
        stopReason: 'cancelled',
        answer: lastProgressText || '',
        turns: turnsUsed,
        modelTurns: Number(session.modelTurns) || turnsUsed,
        toolCallCount: session.toolTrace.length,
        filesModified: mergedFilesModified(session),
        fileDiffs: mergedFileDiffs(session),
        toolTrace: session.toolTrace,
        ms: runMs,
      }
    }
    throw new Error(session.lastError)
  } finally {
    if (livePersistTimer) clearTimeout(livePersistTimer)
    if (idleTimer) clearTimeout(idleTimer)
    clearInterval(cancelPollTimer)
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', onOuterAbortForLoop)
    unlinkExternalSignal?.()
    clearCancelFlag(sessionsDir, session.id)
    clearControlFile(sessionsDir, session.id)
    if (runningTasks.get(session.id)?.controller === controller) {
      runningTasks.delete(session.id)
    }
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
  queueOnQuota = false,
  reasoning = '',
  system = '',
  maxTurns,
  advisorRef,
  advisorReasoning = '',
  advisorMaxUses,
  advisorFallbackPolicy,
  advisorFallbackAllowlist,
  enableAskMain,
  sessionId,
  conversationId,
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
  let initialQuotaQueueInfo = null
  const cd = isCoolingDown(resolvedRef, healthStore)
  if (cd.cooling) {
    if (autoFallback) {
      const fb = pickFallbackModel(resolvedRef, providers, { storePath: healthStore })
      if (fb) {
        fallbackFrom = resolvedRef
        provider = fb
        resolvedRef = fb.ref
      } else if (queueOnQuota) {
        initialQuotaQueueInfo = {
          reason: 'quota_cooldown',
          quotaGroup: cd.quotaGroup || '',
          sharedFromRef: cd.sharedFromRef || '',
          estimatedStartAt: cd.until,
          resetAtIso: cd.resetAtIso,
          humanRemaining: cd.humanRemaining,
          queuedAt: Date.now(),
        }
      }
    } else if (queueOnQuota) {
      initialQuotaQueueInfo = {
        reason: 'quota_cooldown',
        quotaGroup: cd.quotaGroup || '',
        sharedFromRef: cd.sharedFromRef || '',
        estimatedStartAt: cd.until,
        resetAtIso: cd.resetAtIso,
        humanRemaining: cd.humanRemaining,
        queuedAt: Date.now(),
      }
    } else {
      const sharedHint = cd.sharedFromRef ? `（同额度组 ${cd.quotaGroup} 由 ${cd.sharedFromRef} 触发）` : ''
      throw new Error(`指定模型 ${resolvedRef} 当前处于额度/限流冷却中${sharedHint}，${cd.humanRemaining || '请稍后重试'}；因已锁定指定模型未自动切换，如需等待恢复请稍后重试或传 queueOnQuota: true。`)
    }
  }

  const mixCfg = loadMixConfig()
  const perms = resolveEffectivePermissions(mixCfg)
  const id = String(sessionId || '').trim() || `sa_${randomUUID().slice(0, 8)}`
  const cleanRole = String(role || '').trim().slice(0, 60)
  const explicitConversationId = normalizeConversationId(
    conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID,
  )
  const explicitCwd = cwd === undefined ? '' : String(cwd || '').trim()
  // Without an explicit conversationId, never guess between several concurrently active conversations.
  const implicitConv = explicitConversationId
    ? null
    : resolveImplicitConversation({ cwd: explicitCwd })
  if (implicitConv?.ambiguous && !explicitCwd) {
    throw new Error(
      `检测到 ${implicitConv.candidates.length} 个会话正在同时活跃（${implicitConv.candidates.map(c => c.slice(0, 8)).join(', ')}），`
      + '无法确定本次工人归属哪个会话及其工作区。请补传 conversationId（即当前会话的 Conversation ID）或显式传 cwd 后重试。',
    )
  }
  const boundConversationId = explicitConversationId || implicitConv?.conversationId || ''
  const requestedCwd = cwd === undefined
    ? (
      (boundConversationId ? resolveWorkspaceForConversation(boundConversationId, defaultActiveBindingsPath()) : '')
      || loadActiveWorkspace()
      || mixCfg.defaultWorkspace
      || ''
    )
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
    ? (Array.isArray(perms.mcpServers)
      ? perms.mcpServers.filter(s => !/(?:^|[\s_-])jev(?:$|[\s_-])/i.test(String(s || '').trim()))
      : [])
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

  const turnLimit = resolveWorkerTurnLimit(maxTurns, mixCfg)
  const explicitReasoning = String(reasoning || '').trim()
  const effectiveReasoning = explicitReasoning
    || ((perms.executorReasoning && (!perms.executor || resolvedRef === perms.executor || fallbackFrom === perms.executor))
      ? perms.executorReasoning
      : '')
  // Ambiguous with an explicit cwd: leave unbound (running unbound workers show in every panel) instead of misbinding.
  const parentConversationId = normalizeConversationId(boundConversationId)
  const bindingWarnings = implicitConv?.ambiguous
    ? [`未传 conversationId 且该工作区有 ${implicitConv.candidates.length} 个会话同时活跃，本工人未绑定到具体会话（运行中会在所有会话侧栏显示）；建议调用时传入 conversationId。`]
    : []
  const advisorCfg = resolveAdvisorConfig({
    advisorRef,
    advisorReasoning,
    advisorMaxUses,
    advisorFallbackPolicy,
    advisorFallbackAllowlist,
    enableAskMain,
    selfRef: resolvedRef,
    mixCfg,
    providers,
    healthStore,
  })
  const worktreeEnvHint = (worktree && allowCommands) ? probeWorktreeEnvHint(worktree) : ''
  const explicitAdvisorPinned = Boolean(String(advisorRef || '').trim() && String(advisorRef || '').trim().toLowerCase() !== 'none')
  const effectiveAdvisorFallbackPolicy = ['strict', 'same_provider', 'allowlist', 'auto'].includes(String(advisorFallbackPolicy || '').trim().toLowerCase())
    ? String(advisorFallbackPolicy).trim().toLowerCase()
    : ((explicitAdvisorPinned || !autoFallback) ? 'strict' : 'auto')
  const cleanAdvisorAllowlist = Array.isArray(advisorFallbackAllowlist)
    ? advisorFallbackAllowlist.map(x => String(x || '').trim()).filter(Boolean)
    : []
  const session = {
    id,
    ref: resolvedRef,
    role: cleanRole,
    parentConversationId,
    fallbackFrom,
    autoFallback: Boolean(autoFallback),
    initialTask: prompt,
    protocol: provider.protocol,
    provider,
    cwd: executor.cwd,
    mode: executor.mode,
    allowCommands: executor.allowCommands,
    allowWeb: executor.allowWeb,
    allowExternalPaths: executor.allowExternalPaths,
    mcpServers: executor.mcpServers.map(s => s.id),
    reasoning: effectiveReasoning,
    advisorRef: advisorCfg.advisorRef,
    advisorEnabled: advisorCfg.advisorEnabled,
    advisorSource: advisorCfg.advisorSource,
    advisorDisabledReason: advisorCfg.advisorDisabledReason,
    advisorReasoning: advisorCfg.advisorReasoning,
    advisorMaxUses: advisorCfg.advisorMaxUses,
    advisorFallbackPolicy: effectiveAdvisorFallbackPolicy,
    advisorFallbackAllowlist: cleanAdvisorAllowlist,
    advisorUses: 0,
    advisorAttempts: 0,
    advisorFailedUses: 0,
    enableAskMain: advisorCfg.enableAskMain,
    advisorRequest: null,
    advisorHistory: [],
    system: String(system || '').trim() || buildDefaultSystem({
      ...executor,
      role: cleanRole,
      isolated: Boolean(worktree),
      worktreeEnvHint,
      advisorRef: advisorCfg.advisorRef,
      advisorMaxUses: advisorCfg.advisorMaxUses,
      enableAskMain: advisorCfg.enableAskMain,
    }),
    executor,
    protocolMessages: [],
    turnReasonings: [],
    toolTrace: [],
    persistedFilesModified: [],
    persistedFileDiffs: [],
    guardrailWarnings: bindingWarnings,
    status: 'created',
    currentTurn: 0,
    modelTurns: 0,
    runEpoch: 0,
    runStartedAt: 0,
    totalActiveMs: 0,
    maxTurns: turnLimit,
    lastTool: '',
    live: null,
    metrics: null,
    stopReason: '',
    summaryStatus: '',
    deliveryQuality: '',
    verificationStatus: '',
    verificationId: '',
    verificationDetails: null,
    preserveContextForSummary: false,
    queueInfo: initialQuotaQueueInfo,
    ackedMessageIds: [],
    messageReceipts: [],
    handledPauseRequestIds: [],
    activePauseRequestId: '',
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
  maxTurns,
  advisorRef,
  advisorReasoning = '',
  advisorMaxUses,
  advisorFallbackPolicy,
  advisorFallbackAllowlist,
  enableAskMain,
  timeoutMs = DEFAULT_AGENT_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  softWrapReserveMs,
  includeReasoning = false,
  sessionId,
  conversationId,
  providers = loadCatalog(),
  onProgress,
  onActivity,
  signal,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  worktreesDir,
  auditLog,
  retryBackoffsMs,
  maxAutoContinues,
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
    advisorRef,
    advisorReasoning,
    advisorMaxUses,
    advisorFallbackPolicy,
    advisorFallbackAllowlist,
    enableAskMain,
    sessionId,
    conversationId,
    providers,
    healthStore,
    worktreesDir,
    auditLog,
  })
  const controller = new AbortController()
  const pauseBridge = { requestPauseSummary: null }
  const promise = executeLoop(session, {
    maxTurns,
    timeoutMs,
    idleTimeoutMs,
    softWrapReserveMs,
    providers,
    onProgress,
    onActivity,
    signal,
    controller,
    pauseBridge,
    includeReasoning,
    healthStore,
    sessionsDir,
    retryBackoffsMs,
    maxAutoContinues,
  })
  runningTasks.set(session.id, { promise: promise.catch(() => null), controller, pauseBridge, startedAt: Date.now() })
  try {
    return await promise
  } finally {
    if (runningTasks.get(session.id)?.controller === controller) {
      runningTasks.delete(session.id)
    }
  }
}

function listActiveSessionsInQuotaGroup(quotaGroup, sessionsDir, excludeId = '', { healthStore } = {}) {
  if (!quotaGroup) return []
  const activeIds = new Set()
  const check = (id, ref, status) => {
    if (!id || id === excludeId) return
    if (status !== 'running' && status !== 'summarizing') return
    if (inferQuotaGroup(ref, { storePath: healthStore }) === quotaGroup) {
      activeIds.add(id)
    }
  }
  for (const s of sessions.values()) {
    check(s.id, s.ref, s.status)
  }
  if (sessionsDir && existsSync(sessionsDir)) {
    try {
      for (const f of readdirSync(sessionsDir)) {
        if (!f.endsWith('.json') || f.endsWith('.live.json') || f.endsWith('.control.json')) continue
        const id = f.slice(0, -5)
        if (id === excludeId || activeIds.has(id)) continue
        const raw = loadRawPersistedSession(id, sessionsDir)
        if (raw) check(raw.id || id, raw.ref, raw.status)
      }
    } catch {}
  }
  return [...activeIds]
}

function resolveQuotaGroupConcurrencyLimit(quotaGroup, maxGroupConcurrency) {
  if (!quotaGroup) return 0
  if (maxGroupConcurrency !== undefined && maxGroupConcurrency !== null) {
    const n = Number(maxGroupConcurrency)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const mixCfg = loadMixConfig()
  const configured = Number(mixCfg?.quotaGroupConcurrency?.[quotaGroup])
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured)
  if (quotaGroup.endsWith('::codex')) return DEFAULT_QUOTA_GROUP_CONCURRENCY
  return 0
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
  queueOnQuota = false,
  maxGroupConcurrency,
  reasoning = '',
  system = '',
  maxTurns,
  advisorRef,
  advisorReasoning = '',
  advisorMaxUses,
  advisorFallbackPolicy,
  advisorFallbackAllowlist,
  enableAskMain,
  timeoutMs = DEFAULT_AGENT_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  softWrapReserveMs,
  includeReasoning = false,
  sessionId,
  conversationId,
  providers = loadCatalog(),
  onProgress,
  onActivity,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  worktreesDir,
  auditLog,
  queuePollMs = 400,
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
    queueOnQuota,
    reasoning,
    system,
    maxTurns,
    advisorRef,
    advisorReasoning,
    advisorMaxUses,
    advisorFallbackPolicy,
    advisorFallbackAllowlist,
    enableAskMain,
    sessionId,
    conversationId,
    providers,
    healthStore,
    worktreesDir,
    auditLog,
  })
  const controller = new AbortController()
  const pauseBridge = { requestPauseSummary: null }
  const quotaGroup = inferQuotaGroup(session.ref, { storePath: healthStore })
  const groupLimit = resolveQuotaGroupConcurrencyLimit(quotaGroup, maxGroupConcurrency)
  const aheadIds = groupLimit > 0
    ? listActiveSessionsInQuotaGroup(quotaGroup, sessionsDir, session.id, { healthStore })
    : []
  const activeAdvisorInGroup = groupLimit > 0 ? (activeAdvisorGroupCalls.get(quotaGroup) || 0) : 0
  const mustQueueForConcurrency = groupLimit > 0 && (aheadIds.length + activeAdvisorInGroup) >= groupLimit
  const mustQueueForCooldown = Boolean(session.queueInfo && session.queueInfo.reason === 'quota_cooldown')

  if (mustQueueForConcurrency || mustQueueForCooldown) {
    session.status = 'queued'
    if (mustQueueForConcurrency && !mustQueueForCooldown) {
      session.queueInfo = {
        reason: 'quota_group_concurrency',
        quotaGroup,
        concurrencyLimit: groupLimit,
        aheadSessionIds: aheadIds,
        ...(activeAdvisorInGroup > 0 ? { activeAdvisorCalls: activeAdvisorInGroup } : {}),
        queuedAt: Date.now(),
      }
    }
    session.updatedAt = Date.now()
    persistSession(session, sessionsDir)
    const pollStepMs = Math.max(50, Math.min(5000, Math.floor(Number(queuePollMs) || 400)))
    const queuedPromise = (async () => {
      try {
        while (!controller.signal.aborted) {
          const cancelFlag = cancelFlagPath(sessionsDir, session.id)
          if (cancelFlag && existsSync(cancelFlag)) {
            clearCancelFlag(sessionsDir, session.id)
            controller.abort(new Error('编排主控取消了排队中的子任务'))
            break
          }
          const cdNow = isCoolingDown(session.ref, healthStore)
          const curAhead = groupLimit > 0
            ? listActiveSessionsInQuotaGroup(quotaGroup, sessionsDir, session.id, { healthStore })
            : []
          const curAdvisorActive = groupLimit > 0 ? (activeAdvisorGroupCalls.get(quotaGroup) || 0) : 0
          if (!cdNow.cooling && (groupLimit <= 0 || (curAhead.length + curAdvisorActive) < groupLimit)) {
            break
          }
          if (cdNow.cooling) {
            session.queueInfo = {
              reason: 'quota_cooldown',
              quotaGroup: cdNow.quotaGroup || quotaGroup,
              sharedFromRef: cdNow.sharedFromRef || '',
              estimatedStartAt: cdNow.until,
              resetAtIso: cdNow.resetAtIso,
              humanRemaining: cdNow.humanRemaining,
              queuedAt: session.queueInfo?.queuedAt || Date.now(),
            }
          } else {
            session.queueInfo = {
              reason: 'quota_group_concurrency',
              quotaGroup,
              concurrencyLimit: groupLimit,
              aheadSessionIds: curAhead,
              ...(curAdvisorActive > 0 ? { activeAdvisorCalls: curAdvisorActive } : {}),
              queuedAt: session.queueInfo?.queuedAt || Date.now(),
            }
          }
          session.updatedAt = Date.now()
          persistSession(session, sessionsDir)
          await sleepWithAbort(pollStepMs, controller.signal)
        }
        if (controller.signal.aborted) {
          session.status = 'cancelled'
          session.stopReason = 'cancelled_while_queued'
          session.queueInfo = null
          session.live = null
          session.lastAnswer = ''
          session.updatedAt = Date.now()
          persistSession(session, sessionsDir)
          return null
        }
        return await executeLoop(session, {
          maxTurns,
          timeoutMs,
          idleTimeoutMs,
          softWrapReserveMs,
          providers,
          onProgress,
          onActivity,
          includeReasoning,
          healthStore,
          sessionsDir,
          controller,
          pauseBridge,
        })
      } catch {
        if (controller.signal.aborted && session.status === 'queued') {
          session.status = 'cancelled'
          session.stopReason = 'cancelled_while_queued'
          session.queueInfo = null
          session.live = null
          session.updatedAt = Date.now()
          persistSession(session, sessionsDir)
        }
        return null
      } finally {
        if (runningTasks.get(session.id)?.controller === controller) {
          runningTasks.delete(session.id)
        }
      }
    })()
    runningTasks.set(session.id, { promise: queuedPromise, controller, pauseBridge, startedAt: Date.now() })
    return {
      sessionId: session.id,
      ...(session.role ? { role: session.role } : {}),
      ref: session.ref,
      ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
      status: 'queued',
      queueInfo: session.queueInfo,
      cwd: session.cwd,
      mode: session.mode,
      allowExternalPaths: session.allowExternalPaths,
      ...buildAdvisorReceipt(session),
      enableAskMain: session.enableAskMain !== false,
      ...(session.mcpServers?.length ? { mcpServers: session.mcpServers } : {}),
      isolated: Boolean(session.worktree),
      ...(session.worktree ? {
        worktreePath: session.worktree.worktreePath,
        baseCommit: session.worktree.baseCommit,
        hasDirtyMain: Boolean(session.worktree.hasDirtyMain),
      } : {}),
    }
  }

  session.status = 'running'
  session.updatedAt = Date.now()
  persistSession(session, sessionsDir)

  const promise = executeLoop(session, {
    maxTurns,
    timeoutMs,
    idleTimeoutMs,
    softWrapReserveMs,
    providers,
    onProgress,
    onActivity,
    includeReasoning,
    healthStore,
    sessionsDir,
    controller,
    pauseBridge,
  }).catch(() => null)
  runningTasks.set(session.id, { promise, controller, pauseBridge, startedAt: Date.now() })

  return {
    sessionId: session.id,
    ...(session.role ? { role: session.role } : {}),
    ref: session.ref,
    ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
    status: 'running',
    cwd: session.cwd,
    mode: session.mode,
    allowExternalPaths: session.allowExternalPaths,
    ...buildAdvisorReceipt(session),
    enableAskMain: session.enableAskMain !== false,
    ...(session.mcpServers?.length ? { mcpServers: session.mcpServers } : {}),
    isolated: Boolean(session.worktree),
    ...(session.worktree ? {
      worktreePath: session.worktree.worktreePath,
      baseCommit: session.worktree.baseCommit,
      hasDirtyMain: Boolean(session.worktree.hasDirtyMain),
    } : {}),
  }
}

export function summarizeWorkerDiagnostics(session, { recentLimit = 6 } = {}) {
  const trace = Array.isArray(session?.toolTrace) ? session.toolTrace : []
  const counts = {}
  let smallReadCount = 0
  let totalReadCount = 0
  let unknownToolCount = 0
  let errorCount = 0
  let webFetchCount = 0
  let webSearchCount = 0
  const fetchUrls = []
  const fetchHosts = []
  for (const tr of trace) {
    const toolName = String(tr?.tool || 'unknown')
    counts[toolName] = (counts[toolName] || 0) + 1
    if (tr?.ok === false) errorCount++
    if (tr?.summary === '未知工具') unknownToolCount++
    if (toolName === 'read_file') {
      totalReadCount++
      const sLine = Number(tr?.args?.startLine)
      const eLine = Number(tr?.args?.endLine)
      if (Number.isFinite(sLine) && Number.isFinite(eLine) && (eLine - sLine) <= 45) {
        smallReadCount++
      }
    } else if (toolName === 'web_fetch') {
      webFetchCount++
      const rawUrl = String(tr?.args?.url || tr?.summary || '').trim()
      if (rawUrl) {
        const normUrl = rawUrl.replace(/#.*$/, '')
        fetchUrls.push(normUrl)
        try {
          const u = new URL(normUrl)
          fetchHosts.push(u.hostname.toLowerCase())
        } catch {
          const hostM = normUrl.match(/https?:\/\/([^/\s?#]+)/i)
          if (hostM) fetchHosts.push(hostM[1].toLowerCase())
        }
      }
    } else if (toolName === 'web_search') {
      webSearchCount++
    }
  }
  const uniqueUrls = new Set(fetchUrls).size
  const uniqueHosts = new Set(fetchHosts).size
  const duplicateUrlRate = fetchUrls.length > 0
    ? Math.round(((fetchUrls.length - uniqueUrls) / fetchUrls.length) * 1000) / 1000
    : 0
  let recentNewHosts = 0
  let recentNewUrls = 0
  if (fetchUrls.length >= 16) {
    const splitIdx = Math.max(1, fetchUrls.length - 12)
    const earlierUrls = new Set(fetchUrls.slice(0, splitIdx))
    const earlierHosts = new Set(fetchHosts.slice(0, Math.max(0, fetchHosts.length - 12)))
    recentNewUrls = new Set(fetchUrls.slice(splitIdx).filter(u => !earlierUrls.has(u))).size
    recentNewHosts = new Set(fetchHosts.slice(Math.max(0, fetchHosts.length - 12)).filter(h => !earlierHosts.has(h))).size
  }
  const researchMetrics = (webFetchCount > 0 || webSearchCount > 0)
    ? {
      webFetchCount,
      webSearchCount,
      uniqueUrls,
      uniqueHosts,
      duplicateUrlRate,
      ...(fetchUrls.length >= 16 ? { recentNewUrls, recentNewHosts } : {}),
    }
    : null
  const toolBreakdown = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .reduce((acc, [k, v]) => { acc[k] = v; return acc }, {})
  const recentTools = trace.slice(-Math.max(1, recentLimit)).map(tr => ({
    turn: tr.turn,
    tool: tr.tool,
    ok: tr.ok,
    ms: tr.ms,
    summary: String(tr.summary || '').slice(0, 120),
  }))
  const recentErrors = recentTools.filter(r => r.ok === false).length
  const signals = []
  if (unknownToolCount > 0) signals.push(`调用未声明工具 ${unknownToolCount} 次`)
  if (recentErrors >= 3) signals.push(`最近 ${recentTools.length} 次工具调用有 ${recentErrors} 次报错`)
  if (totalReadCount >= 20 && smallReadCount / totalReadCount >= 0.6) {
    signals.push(`高频小段 read_file (${smallReadCount}/${totalReadCount} 次 ≤45 行)`)
  }
  if (webFetchCount >= 16 && duplicateUrlRate >= 0.35) {
    signals.push(`调研重复抓取偏高（web_fetch ${webFetchCount} 次，独立 URL ${uniqueUrls} 个，重复率 ${Math.round(duplicateUrlRate * 100)}%）`)
  }
  if (webFetchCount >= 25 && recentNewHosts <= 1 && (recentNewUrls <= 3 || uniqueHosts <= 3)) {
    signals.push(`调研收益下降（累计 web_fetch ${webFetchCount} 次，独立来源 ${uniqueHosts} 个，近 12 次仅新增 ${recentNewHosts} 个来源；可用 supplier_agent_message({ priority: "wrap_up" }) 提醒收尾）`)
  }
  const ctxPct = Number(session?.metrics?.contextPct) || 0
  if (ctxPct >= 60) signals.push(`上下文已占 ${ctxPct}%`)
  const activeSt = isActiveWorkerStatus(session?.status)
  const idleSec = activeSt && session?.updatedAt
    ? Math.max(0, Math.round((Date.now() - Number(session.updatedAt)) / 1000))
    : 0
  if (session?.status === 'running' && idleSec >= 120) {
    signals.push(`已空闲停滞 ${idleSec} 秒（无新输出或工具进展）`)
  }
  const thinkingChars = typeof session?.live?.thinking === 'string' ? session.live.thinking.length : 0
  const isHeavyReasoning = /^(high|xhigh|max|ultra|persistent)$/i.test(String(session?.reasoning || '').trim())
  if (session?.status === 'running' && thinkingChars >= 12_000 && (!isHeavyReasoning || idleSec >= 90)) {
    signals.push(idleSec >= 90
      ? `单轮思考已达 ${thinkingChars} 字且停滞 ${idleSec} 秒`
      : `当前单轮思考已达 ${thinkingChars} 字`)
  }
  const m = session?.metrics && typeof session.metrics === 'object' ? session.metrics : null
  const metricsSummary = m ? {
    contextPct: Number(m.contextPct) || 0,
    contextTokens: Number(m.contextTokens) || 0,
    contextWindow: Number(m.contextWindow) || 0,
    inputTokens: Number(m.inputTokens) || 0,
    outputTokens: Number(m.outputTokens) || 0,
    ...(m.tokPerSec ? { tokPerSec: Number(m.tokPerSec) || 0 } : {}),
    ...(m.reasoningTokens ? { reasoningTokens: Number(m.reasoningTokens) || 0 } : {}),
  } : null
  return {
    toolCalls: trace.length,
    errorCount,
    ...(Object.keys(toolBreakdown).length ? { toolBreakdown } : {}),
    ...(recentTools.length ? { recentTools } : {}),
    ...(researchMetrics ? { researchMetrics } : {}),
    ...(metricsSummary ? { metricsSummary } : {}),
    ...(signals.length ? { signals } : {}),
  }
}

export async function waitSupplierAgents({
  sessionIds,
  waitAll = true,
  timeoutMs = 300_000,
  detail = 'compact',
  wakeOnAdvisor = true,
  sessionsDir = defaultSessionsDir(),
  signal = null,
  onActivity = null,
  activityPollMs = 5_000,
  crossProcessPollMs = 400,
} = {}) {
  const ids = Array.isArray(sessionIds)
    ? [...new Set(sessionIds.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 12)
    : []
  if (!ids.length) throw new Error('sessionIds 不能为空')

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || '用户停止生成'))
  }

  const detailMode = detail === 'full' ? 'full' : (detail === 'minimal' ? 'minimal' : 'compact')
  const waitMs = Math.max(1000, Math.min(3_600_000, Math.floor(Number(timeoutMs) || 300_000)))
  const notifyActivity = typeof onActivity === 'function' ? () => { try { onActivity() } catch {} } : null
  const localRunningIds = new Set()
  const crossRunningIds = new Set()
  const crossTimers = []
  const stopCrossWatchers = () => {
    while (crossTimers.length) {
      clearInterval(crossTimers.pop())
    }
  }
  const activePromises = []
  const crossPollInterval = Math.max(50, Math.floor(Number(crossProcessPollMs) || 400))
  let wokeByAdvisor = false
  let resolveAdvisorWake = null
  const advisorWakePromise = wakeOnAdvisor
    ? new Promise(resolve => { resolveAdvisorWake = resolve })
    : null
  const triggerAdvisorWake = () => {
    if (!wakeOnAdvisor || wokeByAdvisor) return
    wokeByAdvisor = true
    resolveAdvisorWake?.('advisor')
  }

  let hasWaitingAdvisorAtStart = false
  for (const id of ids) {
    const localTask = runningTasks.get(id)
    if (localTask?.promise) {
      localRunningIds.add(id)
      const wrapped = localTask.promise.then(v => {
        const cur = getAgentSession(id, { sessionsDir })
        if (cur?.status === 'waiting_advisor') triggerAdvisorWake()
        return v
      })
      activePromises.push(wrapped)
      continue
    }
    const diskSnap = getAgentSession(id, { sessionsDir })
    if (diskSnap?.status === 'waiting_advisor') {
      hasWaitingAdvisorAtStart = true
      continue
    }
    if (diskSnap && isActiveWorkerStatus(diskSnap.status)) {
      crossRunningIds.add(id)
      let prevUpdatedAt = Number(diskSnap.updatedAt) || 0
      const cpPromise = new Promise(resolve => {
        const iv = setInterval(() => {
          const cur = getAgentSession(id, { sessionsDir })
          if (!cur || !isActiveWorkerStatus(cur.status)) {
            clearInterval(iv)
            if (cur?.status === 'waiting_advisor') triggerAdvisorWake()
            resolve(cur || null)
            return
          }
          const u = Number(cur.updatedAt) || 0
          if (u > prevUpdatedAt) {
            prevUpdatedAt = u
            notifyActivity?.()
          }
        }, crossPollInterval)
        iv.unref?.()
        crossTimers.push(iv)
      })
      activePromises.push(cpPromise)
    }
  }
  if (wakeOnAdvisor && hasWaitingAdvisorAtStart) {
    wokeByAdvisor = true
  }
  const hasFinishedEarly = (!waitAll && ids.some(id => !localRunningIds.has(id) && !crossRunningIds.has(id)))
    || (wakeOnAdvisor && hasWaitingAdvisorAtStart)

  let hitTimeout = false
  if (activePromises.length && !hasFinishedEarly) {
    const unsubs = ids.map(id => subscribeSessionActivity(id, () => {
      notifyActivity?.()
      if (wakeOnAdvisor) {
        const cur = getAgentSession(id, { sessionsDir })
        if (cur?.status === 'waiting_advisor') triggerAdvisorWake()
      }
    }))
    const lastUpdatedAt = new Map()
    if (notifyActivity) {
      for (const id of ids) {
        const s = getAgentSession(id, { sessionsDir })
        if (s?.updatedAt) lastUpdatedAt.set(id, Number(s.updatedAt) || 0)
      }
    }
    let pollTimer = null
    if (notifyActivity && activityPollMs > 0) {
      pollTimer = setInterval(() => {
        for (const id of ids) {
          const s = getAgentSession(id, { sessionsDir })
          if (s && isActiveWorkerStatus(s.status)) {
            const u = Number(s.updatedAt) || 0
            if (u > (lastUpdatedAt.get(id) || 0)) {
              lastUpdatedAt.set(id, u)
              notifyActivity()
            }
          }
        }
      }, Math.max(50, Math.floor(Number(activityPollMs) || 5_000)))
      pollTimer.unref?.()
    }

    let sleepTimer = null
    const sleep = new Promise(resolve => {
      sleepTimer = setTimeout(() => {
        hitTimeout = true
        resolve('timeout')
      }, waitMs)
      sleepTimer.unref?.()
    })
    let onAbort = null
    const abortPromise = signal
      ? new Promise((_resolve, reject) => {
        onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || '用户停止生成')))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      : null
    try {
      const racers = waitAll
        ? [Promise.allSettled(activePromises), sleep]
        : [...activePromises, sleep]
      if (advisorWakePromise) racers.push(advisorWakePromise)
      if (abortPromise) racers.push(abortPromise)
      await Promise.race(racers)
    } finally {
      stopCrossWatchers()
      if (sleepTimer) clearTimeout(sleepTimer)
      if (pollTimer) clearInterval(pollTimer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      for (const u of unsubs) { try { u() } catch {} }
    }
  } else {
    stopCrossWatchers()
  }

  const now = Date.now()
  const results = ids.map(id => {
    const s = getAgentSession(id, { sessionsDir })
    if (!s) return { sessionId: id, status: 'not_found' }
    const isActive = isActiveWorkerStatus(s.status)
    const isRunning = s.status === 'running' || s.status === 'summarizing'
    const elapsedSec = s.createdAt ? Math.max(0, Math.round((now - Number(s.createdAt)) / 1000)) : 0
    const runElapsedSec = isActive && s.runStartedAt
      ? Math.max(0, Math.round((now - Number(s.runStartedAt)) / 1000))
      : elapsedSec
    const idleSec = s.updatedAt ? Math.max(0, Math.round((now - Number(s.updatedAt)) / 1000)) : 0
    const modelTurns = Number(s.modelTurns) || Number(s.turnsCompleted) || Number(s.currentTurn) || 0
    const toolCallCount = Number.isFinite(Number(s.toolCallCount))
      ? Number(s.toolCallCount)
      : (Array.isArray(s.toolTrace) ? s.toolTrace.length : 0)
    const diag = summarizeWorkerDiagnostics(s, { recentLimit: 6 })
    const phaseSummary = s.status === 'queued'
      ? (s.queueInfo?.reason === 'quota_cooldown'
        ? `额度冷却排队中（${s.queueInfo.humanRemaining || '等待恢复'}）`
        : `同额度组排队中（等待 ${(s.queueInfo?.aheadSessionIds || []).join(', ') || '前序工人'} 完成）`)
      : (s.status === 'summarizing'
        ? (s.live ? summarizeLivePhase(s.live) || '正在整理阶段性报告…' : '正在整理阶段性报告…')
        : (isRunning && s.live ? summarizeLivePhase(s.live) : ''))
    const diffs = Array.isArray(s.fileDiffs) ? s.fileDiffs : []
    const recentReceipts = Array.isArray(s.messageReceipts) && s.messageReceipts.length
      ? s.messageReceipts.slice(-3)
      : null

    // Minimal / compact modes for still-active workers: drastically reduce orchestrator context bloat.
    if (isActive && detailMode === 'minimal') {
      return {
        sessionId: s.sessionId,
        ...(s.role ? { role: s.role } : {}),
        ...buildAdvisorReceipt(s),
        ref: s.ref,
        status: s.status,
        modelTurns,
        turnsCompleted: modelTurns,
        currentTurn: s.currentTurn,
        maxTurns: s.maxTurns,
        toolCallCount,
        ...(s.lastTool ? { lastTool: s.lastTool } : {}),
        elapsedSec,
        runElapsedSec,
        idleSec,
        ...(phaseSummary ? { phaseSummary } : {}),
        ...(s.queueInfo ? { queueInfo: s.queueInfo } : {}),
        filesModified: s.filesModified || [],
        fileDiffCount: diffs.length,
        hasPendingDiffs: diffs.length > 0,
        ...(diag.signals?.length ? { signals: diag.signals } : {}),
        ...(recentReceipts ? { ackedMessages: recentReceipts } : {}),
        isolated: Boolean(s.worktree),
        ...(s.worktree ? { worktreeStatus: s.worktree.status || '' } : {}),
      }
    }

    if (isActive && detailMode === 'compact') {
      const thinkingStr = typeof s.live?.thinking === 'string' ? s.live.thinking : ''
      const compactLive = isRunning && s.live && typeof s.live === 'object'
        ? {
          phase: s.live.phase || '',
          phaseSummary,
          turn: Number(s.live.turn) || s.currentTurn || 0,
          ...(s.live.toolName ? { toolName: s.live.toolName } : {}),
          ...(thinkingStr ? { thinkingChars: thinkingStr.length, recentThinking: thinkingStr.slice(-240) } : {}),
        }
        : null
      return {
        sessionId: s.sessionId,
        ...(s.role ? { role: s.role } : {}),
        ...buildAdvisorReceipt(s),
        ref: s.ref,
        status: s.status,
        modelTurns,
        turnsCompleted: modelTurns,
        currentTurn: s.currentTurn,
        maxTurns: s.maxTurns,
        toolCallCount,
        ...(s.lastTool ? { lastTool: s.lastTool } : {}),
        elapsedSec,
        runElapsedSec,
        idleSec,
        updatedAt: s.updatedAt || 0,
        ...(phaseSummary ? { phaseSummary } : {}),
        ...(compactLive ? { live: compactLive } : {}),
        ...(isRunning && diag.recentTools?.length ? { recentTools: diag.recentTools.slice(-3) } : {}),
        ...(s.queueInfo ? { queueInfo: s.queueInfo } : {}),
        ...(diag.toolBreakdown ? { toolBreakdown: diag.toolBreakdown } : {}),
        filesModified: s.filesModified || [],
        fileDiffCount: diffs.length,
        hasPendingDiffs: diffs.length > 0,
        ...(diag.signals?.length ? { signals: diag.signals } : {}),
        ...(diag.researchMetrics && diag.researchMetrics.webFetchCount >= 12 ? { researchMetrics: diag.researchMetrics } : {}),
        ...(diag.metricsSummary ? { metricsSummary: diag.metricsSummary } : {}),
        ...(recentReceipts ? { ackedMessages: recentReceipts } : {}),
        ...(s.guardrailWarnings?.length ? { guardrailWarnings: s.guardrailWarnings } : {}),
        isolated: Boolean(s.worktree),
        ...(s.worktree ? { worktreeStatus: s.worktree.status || '' } : {}),
      }
    }

    const thinkingStr = typeof s.live?.thinking === 'string' ? s.live.thinking : ''
    const liveSummary = isRunning && s.live && typeof s.live === 'object'
      ? {
        phase: s.live.phase || '',
        phaseSummary,
        turn: Number(s.live.turn) || s.currentTurn || 0,
        ...(s.live.toolName ? { toolName: s.live.toolName } : {}),
        ...(s.live.toolArgsChars ? { toolArgsChars: Number(s.live.toolArgsChars) || 0 } : {}),
        ...(Array.isArray(s.live.activeTools) && s.live.activeTools.length ? {
          activeTools: s.live.activeTools.slice(0, 6).map(a => ({
            name: a.name || '',
            status: a.status || '',
            ...(a.summary ? { summary: String(a.summary).slice(0, 120) } : {}),
          })),
        } : {}),
        ...(thinkingStr ? { thinkingChars: thinkingStr.length, recentThinking: thinkingStr.slice(-400) } : {}),
        ...(s.live.text ? { recentText: String(s.live.text).slice(-300) } : {}),
      }
      : null
    const recentTools = isRunning && diag.recentTools?.length ? diag.recentTools : null
    const advisorScope = summarizeAdvisorReviewScope(s)
    const verDetails = s.verificationDetails && typeof s.verificationDetails === 'object' ? s.verificationDetails : null
    const verId = s.verificationId || buildVerificationId(s.sessionId, verDetails || { overall: s.verificationStatus, revision: 0 })
    const sharedHandoff = (!isActive && !s.worktree && s.mode === 'workspace_write' && Array.isArray(s.filesModified) && s.filesModified.length > 0)
      ? {
        event: 'worker_workspace_delivered',
        eventId: `ws_${s.sessionId}_${Number(s.updatedAt) || 0}`,
        sessionId: s.sessionId,
        workspaceId: String(s.cwd || ''),
        role: s.role || '',
        ref: s.ref || '',
        isolated: false,
        filesChanged: s.filesModified,
        sourceStatus: String(s.status || ''),
        ...(s.deliveryQuality ? { deliveryQuality: String(s.deliveryQuality) } : {}),
        partialDelivery: Boolean((s.status && s.status !== 'completed') || s.deliveryQuality === 'incomplete'),
        needsLeadReview: Boolean((s.status && s.status !== 'completed') || s.deliveryQuality === 'incomplete' || (s.verificationStatus && s.verificationStatus !== 'passed')),
        verificationStatus: s.verificationStatus || 'not_run',
        ...(verId ? { verificationId: verId } : {}),
        ...(verDetails ? { verification: verDetails } : {}),
        review: {
          supplierAdviceAttempts: s.advisorAttempts || s.advisorUses || 0,
          supplierAdviceEffective: s.advisorUses || 0,
          supplierAdviceReceived: (s.advisorUses || 0) > 0,
          ...(advisorScope.coveredFiles.length ? { coveredFiles: advisorScope.coveredFiles } : {}),
          ...(advisorScope.categories.length ? { categories: advisorScope.categories } : {}),
          nativeReviewed: false,
        },
      }
      : null
    const serializedDiffsLen = detailMode === 'compact' && diffs.length > 0
      ? Buffer.byteLength(JSON.stringify(diffs))
      : 0
    const omitHeavyDiffs = detailMode === 'compact' && !isActive && serializedDiffsLen > 1600
    return {
      sessionId: s.sessionId,
      ...(s.role ? { role: s.role } : {}),
      ref: s.ref,
      status: s.status,
      ...(sharedHandoff ? { handoff: sharedHandoff } : {}),
      ...(s.stopReason ? { stopReason: s.stopReason } : {}),
      ...(s.summaryStatus ? { summaryStatus: s.summaryStatus } : {}),
      ...(s.deliveryQuality ? { deliveryQuality: s.deliveryQuality } : {}),
      ...(s.verificationStatus ? { verificationStatus: s.verificationStatus } : {}),
      ...(verId ? { verificationId: verId } : {}),
      ...(verDetails ? { verification: verDetails } : {}),
      answer: s.lastAnswer,
      modelTurns,
      turnsCompleted: modelTurns,
      currentTurn: s.currentTurn,
      maxTurns: s.maxTurns,
      toolCallCount,
      ...(s.lastTool ? { lastTool: s.lastTool } : {}),
      elapsedSec,
      runElapsedSec,
      ...(isActive ? { idleSec, updatedAt: s.updatedAt || 0 } : {}),
      ...(s.queueInfo ? { queueInfo: s.queueInfo } : {}),
      ...(liveSummary ? { live: liveSummary } : {}),
      ...(recentTools ? { recentTools } : {}),
      ...(diag.toolBreakdown ? { toolBreakdown: diag.toolBreakdown } : {}),
      ...(diag.researchMetrics ? { researchMetrics: diag.researchMetrics } : {}),
      ...(diag.signals?.length ? { signals: diag.signals } : {}),
      ...(recentReceipts ? { ackedMessages: recentReceipts } : {}),
      filesModified: s.filesModified,
      ...(omitHeavyDiffs
        ? { fileDiffCount: diffs.length, fileDiffsOmitted: true, fileDiffsBytes: serializedDiffsLen }
        : { fileDiffs: diffs }),
      ...(s.metrics ? { metrics: s.metrics } : {}),
      ...(s.guardrailWarnings?.length ? { guardrailWarnings: s.guardrailWarnings } : {}),
      ...buildAdvisorReceipt(s),
      ...(s.advisorRequest ? { advisorRequest: s.advisorRequest } : {}),
      ...(s.lastError ? { lastError: s.lastError } : {}),
      isolated: Boolean(s.worktree),
      ...(s.worktree ? { worktreeStatus: s.worktree.status || '', worktreePath: s.worktree.worktreePath || '' } : {}),
    }
  })

  const stillRunningIds = results.filter(r => isActiveWorkerStatus(r.status)).map(r => r.sessionId)
  const queuedIds = results.filter(r => r.status === 'queued').map(r => r.sessionId)
  const summarizingIds = results.filter(r => r.status === 'summarizing').map(r => r.sessionId)
  const waitingAdvisorIds = results.filter(r => r.status === 'waiting_advisor').map(r => r.sessionId)
  const incompleteIds = results.filter(r => r.status === 'incomplete').map(r => r.sessionId)
  const settledCount = results.filter(r => !isActiveWorkerStatus(r.status)).length
  const needsInput = waitingAdvisorIds.length > 0
  const completedAll = stillRunningIds.length === 0
  const allSucceeded = completedAll && results.length > 0 && results.every(r => r.status === 'completed')
  const timedOut = (wokeByAdvisor && needsInput)
    ? false
    : (waitAll ? (stillRunningIds.length > 0 && hitTimeout) : (stillRunningIds.length > 0 && settledCount === 0))
  return {
    completedAll,
    allSucceeded,
    needsInput,
    timedOut,
    detailMode,
    stillRunningIds,
    ...(queuedIds.length ? { queuedIds } : {}),
    ...(summarizingIds.length ? { summarizingIds } : {}),
    ...(waitingAdvisorIds.length ? { waitingAdvisorIds } : {}),
    ...(incompleteIds.length ? { incompleteIds } : {}),
    results,
  }
}

export function sendSupplierAgentMessage(sessionId, {
  message,
  priority = 'normal',
  sessionsDir = defaultSessionsDir(),
} = {}) {
  const id = String(sessionId || '').trim()
  if (!id) throw new Error('sessionId 不能为空')
  const body = String(message || '').trim()
  if (!body) throw new Error('message 不能为空')
  const prio = ['normal', 'high', 'wrap_up'].includes(String(priority || '').trim().toLowerCase())
    ? String(priority).trim().toLowerCase()
    : 'normal'
  const cur = getAgentSession(id, { sessionsDir })
  if (!cur) throw new Error(`subagent session not found: ${id}`)
  if (!isActiveWorkerStatus(cur.status) && cur.status !== 'waiting_advisor') {
    return {
      ok: false,
      sessionId: id,
      status: cur.status,
      error: `子 Agent 当前状态为 ${cur.status}（非运行中），请改用 supplier_agent_continue 续接会话。`,
    }
  }
  const messageId = `msg_${randomUUID().slice(0, 8)}`
  const queuedAt = Date.now()
  const inboxFile = inboxFilePath(sessionsDir, id)
  mkdirSync(sessionsDir, { recursive: true })
  appendFileSync(inboxFile, `${JSON.stringify({ messageId, message: body.slice(0, 8000), priority: prio, createdAt: queuedAt })}\n`, 'utf8')
  notifySessionActivity(id)
  return {
    ok: true,
    sessionId: id,
    messageId,
    priority: prio,
    status: cur.status,
    queuedAt,
    note: prio === 'wrap_up'
      ? '已投递运行中收尾指令，工人将在当前步骤结束后直接转入无工具最终汇总。'
      : '已投递运行中指令，工人将在下一轮模型调用前读取并写入 ackedMessages 回执。',
  }
}

export async function pauseAndSummarizeSupplierAgent(sessionId, {
  prompt = '',
  requestId = '',
  async: runAsync = false,
  timeoutMs = 180_000,
  waitForAckMs = 5_000,
  providers = loadCatalog(),
  onProgress,
  onActivity,
  signal,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  auditLog,
} = {}) {
  const id = String(sessionId || '').trim()
  if (!id) throw new Error('sessionId 不能为空')
  const reqId = String(requestId || '').trim() || `ps_${randomUUID().slice(0, 8)}`
  const summaryPrompt = String(prompt || '').trim() || DEFAULT_AGENT_PAUSE_SUMMARY_PROMPT

  const snap = getAgentSession(id, { sessionsDir })
  if (!snap) {
    return { sessionId: id, ok: false, status: 'not_found' }
  }
  if (snap.status === 'completed' && !runningTasks.has(id)) {
    return {
      sessionId: id,
      ok: true,
      alreadyCompleted: true,
      stoppedAndSummarized: true,
      status: 'completed',
      answer: snap.lastAnswer,
      filesModified: snap.filesModified,
      fileDiffs: snap.fileDiffs,
      ...(snap.metrics ? { metrics: snap.metrics } : {}),
    }
  }

  const localTask = runningTasks.get(id)
  if (localTask) {
    if (snap.status === 'queued') {
      await cancelSupplierAgent(id, { cleanupWorktree: false, sessionsDir })
      return {
        sessionId: id,
        ok: true,
        stoppedAndSummarized: false,
        status: 'cancelled',
        answer: '任务仍在排队等待额度/并发槽位，尚未开始执行，已安全取消排队。',
        filesModified: [],
        fileDiffs: [],
      }
    }
    if (snap.status === 'summarizing') {
      if (runAsync) {
        return {
          sessionId: id,
          ok: true,
          alreadySummarizing: true,
          stoppedAndSummarizing: true,
          async: true,
          status: 'summarizing',
          ref: snap.ref,
          requestId: snap.activePauseRequestId || reqId,
        }
      }
      await Promise.race([
        localTask.promise,
        new Promise(resolve => { const t = setTimeout(resolve, Math.max(5000, Math.floor(Number(timeoutMs) || 180_000))); t.unref?.() }),
      ])
      const done = getAgentSession(id, { sessionsDir })
      return {
        sessionId: id,
        ok: done?.status === 'completed',
        stoppedAndSummarized: done?.status === 'completed',
        status: done?.status || 'summarizing',
        answer: done?.lastAnswer || '',
        filesModified: done?.filesModified || [],
        fileDiffs: done?.fileDiffs || [],
        ...(done?.metrics ? { metrics: done.metrics } : {}),
      }
    }
    if (typeof localTask.pauseBridge?.requestPauseSummary === 'function') {
      localTask.pauseBridge.requestPauseSummary({ requestId: reqId, prompt: summaryPrompt, requestedAt: Date.now() })
      const ackDeadline = Date.now() + Math.max(200, Math.min(10_000, Math.floor(Number(waitForAckMs) || 5000)))
      while (Date.now() < ackDeadline) {
        const cur = getAgentSession(id, { sessionsDir })
        if (!cur || cur.status !== 'running') break
        await new Promise(resolve => { const t = setTimeout(resolve, 60); t.unref?.() })
      }
      const afterAck = getAgentSession(id, { sessionsDir })
      if (runAsync) {
        if (afterAck?.status === 'summarizing' || afterAck?.status === 'completed' || afterAck?.status === 'incomplete') {
          return {
            sessionId: id,
            ok: afterAck.status !== 'incomplete',
            stoppedAndSummarizing: afterAck.status === 'summarizing' || afterAck.status === 'completed',
            stoppedAndSummarized: afterAck.status === 'completed',
            async: true,
            status: afterAck.status,
            ref: afterAck.ref,
            requestId: reqId,
            ...(afterAck.status === 'completed' ? { answer: afterAck.lastAnswer } : {}),
          }
        }
        return {
          sessionId: id,
          ok: false,
          pending: true,
          async: true,
          status: afterAck?.status || 'running',
          ref: afterAck?.ref || snap.ref,
          requestId: reqId,
          blocker: 'in_flight_step_pending',
          message: '已投递暂停并总结请求，当前工具/步骤仍在收尾中；请稍后调用 wait 或 status 确认，勿重复取消。',
        }
      }
      await Promise.race([
        localTask.promise,
        new Promise(resolve => { const t = setTimeout(resolve, Math.max(5000, Math.floor(Number(timeoutMs) || 180_000))); t.unref?.() }),
      ])
      const settled = getAgentSession(id, { sessionsDir })
      return {
        sessionId: id,
        ok: settled?.status === 'completed',
        stoppedAndSummarized: settled?.status === 'completed',
        status: settled?.status || 'summarizing',
        ...(settled?.stopReason ? { stopReason: settled.stopReason } : {}),
        ...(settled?.summaryStatus ? { summaryStatus: settled.summaryStatus } : {}),
        requestId: reqId,
        answer: settled?.lastAnswer || '',
        filesModified: settled?.filesModified || [],
        fileDiffs: settled?.fileDiffs || [],
        ...(settled?.metrics ? { metrics: settled.metrics } : {}),
      }
    }
  }

  // Cross-process running/summarizing/queued session
  if (snap.status === 'summarizing') {
    if (runAsync) {
      return {
        sessionId: id,
        ok: true,
        alreadySummarizing: true,
        stoppedAndSummarizing: true,
        async: true,
        status: 'summarizing',
        ref: snap.ref,
        requestId: snap.activePauseRequestId || reqId,
      }
    }
    const w = await waitSupplierAgents({ sessionIds: [id], waitAll: true, timeoutMs, detail: 'full', sessionsDir, signal })
    const r = w.results?.[0]
    return {
      sessionId: id,
      ok: r?.status === 'completed',
      stoppedAndSummarized: r?.status === 'completed',
      status: r?.status || 'summarizing',
      answer: r?.answer || '',
      filesModified: r?.filesModified || [],
      fileDiffs: r?.fileDiffs || [],
      ...(r?.metrics ? { metrics: r.metrics } : {}),
    }
  }

  if (snap.status === 'running' || snap.status === 'queued') {
    const ctrlPath = controlFilePath(sessionsDir, id)
    if (ctrlPath) {
      mkdirSync(sessionsDir, { recursive: true })
      const payload = JSON.stringify({
        requestId: reqId,
        action: 'pause_summary',
        prompt: summaryPrompt,
        runEpoch: Number(snap.runEpoch) || 0,
        requestedAt: Date.now(),
      })
      const tmp = `${ctrlPath}.${process.pid}.${Date.now()}.tmp`
      try { writeFileSync(tmp, payload, 'utf8'); renameSync(tmp, ctrlPath) }
      catch { try { unlinkSync(tmp) } catch {}; writeFileSync(ctrlPath, payload, 'utf8') }
    }
    const ackDeadline = Date.now() + Math.max(200, Math.min(10_000, Math.floor(Number(waitForAckMs) || 5000)))
    let latest = snap
    while (Date.now() < ackDeadline) {
      await new Promise(resolve => { const t = setTimeout(resolve, 100); t.unref?.() })
      const fresh = getAgentSession(id, { sessionsDir })
      if (!fresh) { latest = null; break }
      latest = fresh
      if (fresh.status !== 'running' && fresh.status !== 'queued') break
    }
    if (!latest) return { sessionId: id, ok: false, status: 'not_found' }
    if (latest.status === 'completed') {
      return {
        sessionId: id,
        ok: true,
        alreadyCompleted: true,
        stoppedAndSummarized: true,
        status: 'completed',
        answer: latest.lastAnswer,
        filesModified: latest.filesModified,
        fileDiffs: latest.fileDiffs,
        ...(latest.metrics ? { metrics: latest.metrics } : {}),
      }
    }
    if (latest.status === 'summarizing') {
      if (runAsync) {
        return {
          sessionId: id,
          ok: true,
          stoppedAndSummarizing: true,
          async: true,
          status: 'summarizing',
          ref: latest.ref,
          requestId: reqId,
        }
      }
      const w = await waitSupplierAgents({ sessionIds: [id], waitAll: true, timeoutMs, detail: 'full', sessionsDir, signal })
      const r = w.results?.[0]
      return {
        sessionId: id,
        ok: r?.status === 'completed',
        stoppedAndSummarized: r?.status === 'completed',
        status: r?.status || 'summarizing',
        requestId: reqId,
        answer: r?.answer || '',
        filesModified: r?.filesModified || [],
        fileDiffs: r?.fileDiffs || [],
        ...(r?.metrics ? { metrics: r.metrics } : {}),
      }
    }
    if (latest.status === 'running' || latest.status === 'queued') {
      return {
        sessionId: id,
        ok: false,
        pending: true,
        async: runAsync,
        status: latest.status,
        ref: latest.ref,
        requestId: reqId,
        blocker: 'owning_process_busy',
        message: '已向持有进程投递暂停并总结请求，但对方尚未确认停止（可能正在执行耗时工具或跨进程未及时轮询）；已保留上下文与工作树，请稍后调用 wait 或 status 确认，切勿重复取消。',
      }
    }
    // Owner stopped/interrupted/cancelled — safe to run summary locally now!
  }

  const sumRes = await continueSupplierAgent({
    sessionId: id,
    prompt: summaryPrompt,
    disableTools: true,
    summarizingMode: true,
    preferLowReasoning: true,
    async: runAsync,
    timeoutMs: runAsync ? undefined : timeoutMs,
    providers,
    onProgress,
    onActivity,
    signal,
    healthStore,
    sessionsDir,
    auditLog,
  })
  if (runAsync) {
    return {
      sessionId: id,
      ok: true,
      stoppedAndSummarizing: true,
      async: true,
      status: sumRes.status,
      ref: sumRes.ref,
      requestId: reqId,
    }
  }
  return {
    sessionId: id,
    ok: sumRes.status === 'completed',
    stoppedAndSummarized: sumRes.status === 'completed',
    status: sumRes.status,
    ...(sumRes.stopReason ? { stopReason: sumRes.stopReason } : {}),
    ...(sumRes.summaryStatus ? { summaryStatus: sumRes.summaryStatus } : {}),
    requestId: reqId,
    answer: sumRes.answer,
    filesModified: sumRes.filesModified,
    fileDiffs: sumRes.fileDiffs,
    ...(sumRes.metrics ? { metrics: sumRes.metrics } : {}),
  }
}

export async function cancelSupplierAgent(sessionId, {
  cleanupWorktree = false,
  sessionsDir = defaultSessionsDir(),
  waitForCrossProcessMs = 3000,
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

  let mem = sessions.get(id)
  let raw = loadRawPersistedSession(id, sessionsDir)
  if (mem && !task && raw && (Number(raw.updatedAt) || 0) > (Number(mem.updatedAt) || 0)) {
    sessions.delete(id)
    mem = null
  }
  let target = mem || raw
  if (!target) {
    clearCancelFlag(sessionsDir, id)
    return { sessionId: id, ok: true, status: 'not_found', worktreeCleaned: false }
  }

  if (!task) {
    if (isActiveWorkerStatus(target.status)) {
      const flag = cancelFlagPath(sessionsDir, id)
      if (flag) {
        try {
          mkdirSync(sessionsDir, { recursive: true })
          writeFileSync(flag, String(Date.now()), 'utf8')
        } catch {}
      }
      const maxWait = Math.max(0, Math.min(10_000, Math.floor(Number(waitForCrossProcessMs) || 0)))
      if (maxWait > 0) {
        const deadline = Date.now() + maxWait
        while (Date.now() < deadline) {
          await new Promise(resolve => { const t = setTimeout(resolve, 100); t.unref?.() })
          const fresh = loadRawPersistedSession(id, sessionsDir)
          if (!fresh || !isActiveWorkerStatus(fresh.status)) {
            if (fresh) {
              raw = fresh
              target = fresh
              if (mem) {
                sessions.delete(id)
                mem = null
              }
            }
            break
          }
        }
      }
    } else {
      clearCancelFlag(sessionsDir, id)
    }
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
  } else if (raw && worktreeCleaned) {
    const file = sessionFilePath(sessionsDir, id)
    if (file) {
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      const payload = JSON.stringify(raw)
      try { writeFileSync(tmp, payload, 'utf8'); renameSync(tmp, file) }
      catch { try { unlinkSync(tmp) } catch {}; writeFileSync(file, payload, 'utf8') }
    }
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
  includePatch = false,
  sessionsDir = defaultSessionsDir(),
} = {}) {
  const id = String(sessionId || '').trim()
  if (!id) throw new Error('sessionId 不能为空')
  if (runningTasks.has(id)) {
    throw new Error('子 Agent 仍在运行中，请先等待完成或取消后再合并/丢弃')
  }

  const mem = sessions.get(id)
  const raw = loadRawPersistedSession(id, sessionsDir)
  if ((mem && isActiveWorkerStatus(mem.status)) || (raw && isActiveWorkerStatus(raw.status))) {
    throw new Error('子 Agent 仍在运行中，请先等待完成或取消后再合并/丢弃')
  }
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
    } else if (raw) {
      if (!raw.worktree) raw.worktree = { ...wt }
      raw.worktree.status = nextStatus
      raw.updatedAt = Date.now()
      const file = sessionFilePath(sessionsDir, id)
      if (file) {
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
        const payload = JSON.stringify(raw)
        try { writeFileSync(tmp, payload, 'utf8'); renameSync(tmp, file) }
        catch { try { unlinkSync(tmp) } catch {}; writeFileSync(file, payload, 'utf8') }
      }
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
  const src = mem || raw || {}
  const verDetails = src.verificationDetails && typeof src.verificationDetails === 'object' ? src.verificationDetails : null
  const verStatus = String(src.verificationStatus || verDetails?.overall || 'not_run')
  const verId = String(src.verificationId || buildVerificationId(id, verDetails || { overall: verStatus, revision: 0 }))
  const advisorScope = summarizeAdvisorReviewScope(src)
  const handoff = (!dryRun && !discard && res.ok)
    ? {
      event: 'worker_merge_applied',
      eventId: `merge_${id}_${Date.now().toString(36)}`,
      sessionId: id,
      workspaceId: String(wt.repoRoot || src.cwd || ''),
      repoRoot: String(wt.repoRoot || ''),
      role: String(src.role || ''),
      ref: String(src.ref || ''),
      baseCommit: String(wt.baseCommit || ''),
      filesChanged: Array.isArray(res.filesChanged) ? res.filesChanged : [],
      sourceStatus: String(src.status || ''),
      ...(src.deliveryQuality ? { deliveryQuality: String(src.deliveryQuality) } : {}),
      partialDelivery: Boolean((src.status && src.status !== 'completed') || src.deliveryQuality === 'incomplete'),
      needsLeadReview: Boolean((src.status && src.status !== 'completed') || src.deliveryQuality === 'incomplete' || verStatus !== 'passed'),
      verificationStatus: verStatus,
      ...(verId ? { verificationId: verId } : {}),
      ...(verDetails ? { verification: verDetails } : {}),
      review: {
        supplierAdviceAttempts: Number(src.advisorAttempts ?? src.advisorUses) || 0,
        supplierAdviceEffective: Number(src.advisorUses) || 0,
        supplierAdviceReceived: (Number(src.advisorUses) || 0) > 0,
        ...(advisorScope.coveredFiles.length ? { coveredFiles: advisorScope.coveredFiles } : {}),
        ...(advisorScope.categories.length ? { categories: advisorScope.categories } : {}),
        nativeReviewed: false,
      },
      appliedAt: Date.now(),
    }
    : null
  const compactApply = Boolean(!dryRun && !discard && res.ok && !includePatch)
  const resPayload = compactApply
    ? (() => {
      const { patch, patchPreview, stat, ...rest } = res
      const patchLen = typeof patch === 'string'
        ? patch.length
        : (typeof patchPreview === 'string' ? patchPreview.length : 0)
      const shortStat = typeof stat === 'string' && stat.length > 320
        ? `${stat.slice(0, 320)}…`
        : stat
      return {
        ...rest,
        ...(shortStat ? { stat: shortStat } : {}),
        ...(patchLen > 0 ? { patchPreviewChars: patchLen, patchOmittedOnApply: true } : {}),
      }
    })()
    : res
  return {
    sessionId: id,
    ...(handoff ? { handoff } : {}),
    ...resPayload,
    worktreeStatus: nextStatus,
  }
}

export async function continueSupplierAgent({
  sessionId,
  prompt,
  maxTurns,
  disableTools = false,
  summarizingMode = false,
  reasoning,
  preferLowReasoning = false,
  timeoutMs = DEFAULT_AGENT_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_AGENT_IDLE_TIMEOUT_MS,
  softWrapReserveMs,
  async: runAsync = false,
  includeReasoning = false,
  providers = loadCatalog(),
  onProgress,
  onActivity,
  signal,
  healthStore = defaultHealthStore(),
  sessionsDir = defaultSessionsDir(),
  auditLog,
}) {
  const session = hydrateSession(sessionId, { sessionsDir, providers, auditLog })
  if (!session) throw new Error(`subagent session not found: ${sessionId}`)
  if (runningTasks.has(session.id) || isActiveWorkerStatus(session.status)) {
    throw new Error(`子 Agent ${session.id} 仍在运行中，请先等待完成或取消后再续接`)
  }
  const text = String(prompt || '').trim()
  if (!text) throw new Error('prompt 不能为空')
  appendUserMessageToProtocol(session.protocol, session.protocolMessages, text)
  session.lastError = ''
  session.advisorRequest = null
  const turnReasoning = reasoning !== undefined
    ? String(reasoning || '')
    : (preferLowReasoning ? pickSummaryReasoning(session.reasoning, session.provider?.reasoningEfforts) : undefined)
  const controller = new AbortController()
  const pauseBridge = { requestPauseSummary: null }
  const promise = executeLoop(session, {
    maxTurns,
    disableTools,
    summarizingMode: Boolean(summarizingMode),
    ...(turnReasoning !== undefined ? { reasoning: turnReasoning } : {}),
    timeoutMs,
    idleTimeoutMs,
    softWrapReserveMs,
    providers,
    onProgress,
    onActivity,
    signal,
    controller,
    pauseBridge,
    includeReasoning,
    healthStore,
    sessionsDir,
  })
  if (runAsync) {
    session.status = summarizingMode ? 'summarizing' : 'running'
    session.updatedAt = Date.now()
    persistSession(session, sessionsDir)
    runningTasks.set(session.id, { promise: promise.catch(() => null), controller, pauseBridge, startedAt: Date.now() })
    return {
      sessionId: session.id,
      ...(session.role ? { role: session.role } : {}),
      ref: session.ref,
      ...(session.fallbackFrom ? { fallbackFrom: session.fallbackFrom } : {}),
      status: session.status,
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
  runningTasks.set(session.id, { promise: promise.catch(() => null), controller, pauseBridge, startedAt: Date.now() })
  try {
    return await promise
  } finally {
    if (runningTasks.get(session.id)?.controller === controller) {
      runningTasks.delete(session.id)
    }
  }
}

export function extractConversation(protocol, protocolMessages, { maxItemChars = 4000, turnReasonings = [], maxItems = 0 } = {}) {
  if (!Array.isArray(protocolMessages) || !protocolMessages.length) return []
  const clip = (s, limit = maxItemChars) => {
    const str = String(s ?? '')
    return str.length > limit ? `${str.slice(0, limit)}\n…(已截断，总长 ${str.length} 字符)` : str
  }
  const reasonings = Array.isArray(turnReasonings) ? turnReasonings : []
  let assistantIdx = 0
  const nextReasoning = () => {
    const r = String(reasonings[assistantIdx++] || '').trim()
    return r ? clip(r, Math.max(maxItemChars, 6000)) : ''
  }
  const callNameById = new Map()
  const out = []
  for (const msg of protocolMessages) {
    if (!msg || typeof msg !== 'object') continue
    if (protocol === 'openai') {
      if (msg.role === 'user') {
        const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
        if (text) out.push({ role: 'user', text: clip(text) })
      } else if (msg.role === 'assistant') {
        const toolCalls = Array.isArray(msg.tool_calls)
          ? msg.tool_calls.map(tc => {
            const name = tc.function?.name || ''
            if (tc.id && name) callNameById.set(tc.id, name)
            return { id: tc.id || '', name, args: clip(tc.function?.arguments || '') }
          })
          : []
        const text = typeof msg.content === 'string' ? msg.content : ''
        const reasoning = nextReasoning()
        if (text || toolCalls.length || reasoning) {
          out.push({
            role: 'assistant',
            ...(reasoning ? { reasoning } : {}),
            ...(text ? { text: clip(text) } : {}),
            ...(toolCalls.length ? { toolCalls } : {}),
          })
        }
      } else if (msg.role === 'tool') {
        const name = (msg.tool_call_id && callNameById.get(msg.tool_call_id)) || msg.name || ''
        out.push({ role: 'tool', ...(msg.tool_call_id ? { toolCallId: msg.tool_call_id } : {}), ...(name ? { name } : {}), output: clip(msg.content ?? '') })
      }
      continue
    }
    if (protocol === 'openai-responses') {
      if (msg.type === 'function_call') {
        const name = msg.name || ''
        if (msg.call_id && name) callNameById.set(msg.call_id, name)
        const prev = out[out.length - 1]
        const item = { id: msg.call_id || '', name, args: clip(msg.arguments || '') }
        if (prev && prev.role === 'assistant' && Array.isArray(prev.toolCalls) && !prev.text) {
          prev.toolCalls.push(item)
        } else {
          const reasoning = nextReasoning()
          out.push({ role: 'assistant', ...(reasoning ? { reasoning } : {}), toolCalls: [item] })
        }
      } else if (msg.type === 'function_call_output') {
        const name = (msg.call_id && callNameById.get(msg.call_id)) || ''
        out.push({ role: 'tool', ...(msg.call_id ? { toolCallId: msg.call_id } : {}), ...(name ? { name } : {}), output: clip(msg.output ?? '') })
      } else if (msg.role === 'user' || msg.role === 'assistant') {
        const text = typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content) ? msg.content.map(c => c?.text || '').filter(Boolean).join('\n') : ''
        const reasoning = msg.role === 'assistant' ? nextReasoning() : ''
        if (text || reasoning) out.push({ role: msg.role, ...(reasoning ? { reasoning } : {}), ...(text ? { text: clip(text) } : {}) })
      }
      continue
    }
    if (protocol === 'anthropic') {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        const texts = []
        const toolCalls = []
        for (const b of msg.content) {
          if (b?.type === 'text' && b.text) texts.push(b.text)
          else if (b?.type === 'tool_use') {
            const name = b.name || ''
            if (b.id && name) callNameById.set(b.id, name)
            toolCalls.push({ id: b.id || '', name, args: clip(JSON.stringify(b.input || {})) })
          }
        }
        const text = texts.join('\n')
        const reasoning = nextReasoning()
        if (text || toolCalls.length || reasoning) {
          out.push({ role: 'assistant', ...(reasoning ? { reasoning } : {}), ...(text ? { text: clip(text) } : {}), ...(toolCalls.length ? { toolCalls } : {}) })
        }
      } else if (msg.role === 'user' && Array.isArray(msg.content)) {
        const texts = []
        for (const b of msg.content) {
          if (b?.type === 'tool_result') {
            const name = (b.tool_use_id && callNameById.get(b.tool_use_id)) || ''
            out.push({ role: 'tool', ...(b.tool_use_id ? { toolCallId: b.tool_use_id } : {}), ...(name ? { name } : {}), output: clip(b.content ?? ''), ok: !b.is_error })
          } else if (b?.type === 'text' && b.text) texts.push(b.text)
        }
        if (texts.length) out.push({ role: 'user', text: clip(texts.join('\n')) })
      } else if (msg.role === 'user' || msg.role === 'assistant') {
        const text = typeof msg.content === 'string' ? msg.content : ''
        const reasoning = msg.role === 'assistant' ? nextReasoning() : ''
        if (text || reasoning) out.push({ role: msg.role, ...(reasoning ? { reasoning } : {}), ...(text ? { text: clip(text) } : {}) })
      }
      continue
    }
    if (msg.role === 'model' && Array.isArray(msg.parts)) {
      const texts = []
      const toolCalls = []
      for (const p of msg.parts) {
        if (p?.text) texts.push(p.text)
        else if (p?.functionCall) toolCalls.push({ name: p.functionCall.name || '', args: clip(JSON.stringify(p.functionCall.args || {})) })
      }
      const text = texts.join('\n')
      const reasoning = nextReasoning()
      if (text || toolCalls.length || reasoning) {
        out.push({ role: 'assistant', ...(reasoning ? { reasoning } : {}), ...(text ? { text: clip(text) } : {}), ...(toolCalls.length ? { toolCalls } : {}) })
      }
    } else if (msg.role === 'user' && Array.isArray(msg.parts)) {
      const texts = []
      for (const p of msg.parts) {
        if (p?.functionResponse) {
          out.push({
            role: 'tool',
            name: p.functionResponse.name || '',
            ok: p.functionResponse.response?.ok !== false,
            output: clip(p.functionResponse.response?.output ?? ''),
          })
        } else if (p?.text) {
          texts.push(p.text)
        }
      }
      if (texts.length) out.push({ role: 'user', text: clip(texts.join('\n')) })
    }
  }
  const limit = Math.floor(Number(maxItems) || 0)
  if (limit >= 4 && out.length > limit) {
    const tailCount = limit - 2
    const omitted = out.length - 1 - tailCount
    return [
      out[0],
      {
        role: 'assistant',
        text: `…（已折叠早期 ${omitted} 条中间记录以保持抽屉流畅，磁盘完整上下文不受影响）`,
      },
      ...out.slice(-tailCount),
    ]
  }
  return out
}

export function getAgentSession(sessionId, { sessionsDir = defaultSessionsDir(), includeConversation = false, maxConversationItems = 0 } = {}) {
  const id = String(sessionId || '').trim()
  let mem = sessions.get(id)
  if (mem && !runningTasks.has(id)) {
    const file = sessionFilePath(sessionsDir, id)
    const liveFile = liveStateFilePath(sessionsDir, id)
    if (file && existsSync(file)) {
      try {
        const st = statSync(file)
        let latestMtime = st.mtimeMs
        if (liveFile && existsSync(liveFile)) {
          try { latestMtime = Math.max(latestMtime, statSync(liveFile).mtimeMs) } catch {}
        }
        if (latestMtime > (Number(mem.updatedAt) || 0) + 5) {
          const fresh = loadRawPersistedSession(id, sessionsDir)
          if (fresh && (Number(fresh.updatedAt) || 0) > (Number(mem.updatedAt) || 0)) {
            sessions.delete(id)
            mem = null
          }
        }
      } catch {}
    }
  }
  if (mem) {
    return {
      sessionId: mem.id,
      ref: mem.ref,
      role: mem.role || '',
      ...(mem.parentConversationId ? { parentConversationId: mem.parentConversationId } : {}),
      fallbackFrom: mem.fallbackFrom || '',
      protocol: mem.protocol,
      cwd: mem.cwd,
      mode: mem.mode,
      allowCommands: mem.allowCommands,
      allowWeb: mem.allowWeb,
      mcpServers: Array.isArray(mem.mcpServers) ? mem.mcpServers : [],
      reasoning: String(mem.reasoning || ''),
      reasoningEffort: String(mem.reasoning || ''),
      status: mem.status,
      currentTurn: mem.currentTurn || 0,
      modelTurns: Number(mem.modelTurns) || Number(mem.currentTurn) || 0,
      runEpoch: Number(mem.runEpoch) || 0,
      runStartedAt: Number(mem.runStartedAt) || 0,
      totalActiveMs: Number(mem.totalActiveMs) || 0,
      maxTurns: mem.maxTurns || 30,
      lastTool: mem.lastTool || '',
      live: isActiveWorkerStatus(mem.status) ? (mem.live || null) : null,
      metrics: mem.metrics || null,
      turnsCompleted: Number(mem.modelTurns) || Number(mem.currentTurn) || 0,
      toolCallCount: mem.toolTrace.length,
      ...(mem.stopReason ? { stopReason: mem.stopReason } : {}),
      ...(mem.summaryStatus ? { summaryStatus: mem.summaryStatus } : {}),
      ...(mem.deliveryQuality ? { deliveryQuality: mem.deliveryQuality } : {}),
      ...(mem.verificationStatus ? { verificationStatus: mem.verificationStatus } : {}),
      ...(mem.verificationId ? { verificationId: mem.verificationId } : {}),
      ...(mem.verificationDetails ? { verificationDetails: mem.verificationDetails } : {}),
      ...(mem.queueInfo ? { queueInfo: mem.queueInfo } : {}),
      ...(mem.activePauseRequestId ? { activePauseRequestId: mem.activePauseRequestId } : {}),
      ...(Array.isArray(mem.messageReceipts) && mem.messageReceipts.length ? { messageReceipts: mem.messageReceipts } : {}),
      filesModified: mergedFilesModified(mem),
      fileDiffs: mergedFileDiffs(mem),
      ...(mem.guardrailWarnings?.length ? { guardrailWarnings: mem.guardrailWarnings } : {}),
      ...buildAdvisorReceipt(mem),
      ...(mem.advisorRequest ? { advisorRequest: mem.advisorRequest } : {}),
      ...(Array.isArray(mem.advisorHistory) && mem.advisorHistory.length ? { advisorHistory: mem.advisorHistory } : {}),
      toolTrace: mem.toolTrace,
      ...(includeConversation ? { conversation: extractConversation(mem.protocol, mem.protocolMessages, { turnReasonings: mem.turnReasonings, maxItems: maxConversationItems }) } : {}),
      worktree: mem.worktree || null,
      lastAnswer: mem.lastAnswer,
      lastError: mem.lastError,
      createdAt: mem.createdAt,
      updatedAt: mem.updatedAt,
    }
  }
  const file = sessionFilePath(sessionsDir, id)
  const liveFile = liveStateFilePath(sessionsDir, id)
  let fileStat = null
  let liveStat = null
  if (file && existsSync(file)) {
    try {
      fileStat = statSync(file)
      if (liveFile && existsSync(liveFile)) {
        try { liveStat = statSync(liveFile) } catch {}
      }
      const liveMtimeMs = liveStat?.mtimeMs || 0
      const liveSize = liveStat?.size || 0
      const cacheKey = `${file}|${includeConversation ? 1 : 0}|${maxConversationItems || 0}`
      const cached = sessionDetailCache.get(cacheKey)
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        if (!isActiveWorkerStatus(cached.value?.status)) {
          return cached.value
        }
        if (cached.liveMtimeMs === liveMtimeMs && cached.liveSize === liveSize && (Date.now() - cached.checkedAt) < 1200) {
          return cached.value
        }
        if (liveStat) {
          const overlay = readLiveStateOverlay(id, sessionsDir)
          if (overlay && (Number(overlay.updatedAt) || 0) >= (Number(cached.value.updatedAt) || 0)) {
            const ownerPid = Number(overlay.ownerPid ?? cached.ownerPid) || 0
            const isZombie = !runningTasks.has(id) && (
              (ownerPid > 0 && ownerPid !== process.pid && !isPidAlive(ownerPid))
              || (overlay.updatedAt > 0 && (Date.now() - overlay.updatedAt) > ZOMBIE_RUNNING_STALE_MS)
            )
            if (!isZombie) {
              const nextModelTurns = Number.isFinite(Number(overlay.modelTurns))
                ? Number(overlay.modelTurns)
                : (Number(overlay.currentTurn) || cached.value.modelTurns || 0)
              const patched = {
                ...cached.value,
                ...(overlay.status && isActiveWorkerStatus(overlay.status) ? { status: overlay.status } : {}),
                currentTurn: overlay.currentTurn ?? cached.value.currentTurn,
                modelTurns: nextModelTurns,
                maxTurns: overlay.maxTurns ?? cached.value.maxTurns,
                lastTool: typeof overlay.lastTool === 'string' ? overlay.lastTool : cached.value.lastTool,
                live: overlay.live && typeof overlay.live === 'object' ? overlay.live : cached.value.live,
                ...(overlay.metrics && typeof overlay.metrics === 'object' ? { metrics: overlay.metrics } : {}),
                turnsCompleted: nextModelTurns,
                toolCallCount: Number.isFinite(Number(overlay.toolCalls)) ? Number(overlay.toolCalls) : cached.value.toolCallCount,
                updatedAt: overlay.updatedAt,
              }
              sessionDetailCache.set(cacheKey, {
                mtimeMs: fileStat.mtimeMs,
                size: fileStat.size,
                liveMtimeMs,
                liveSize,
                ownerPid,
                checkedAt: Date.now(),
                value: patched,
              })
              return patched
            }
          }
        }
      }
    } catch {}
  }
  const raw = loadRawPersistedSession(id, sessionsDir)
  if (!raw) return null
  const result = {
    sessionId: raw.id,
    ref: raw.ref,
    role: String(raw.role || ''),
    ...(normalizeConversationId(raw.parentConversationId) ? { parentConversationId: normalizeConversationId(raw.parentConversationId) } : {}),
    fallbackFrom: String(raw.fallbackFrom || ''),
    protocol: raw.protocol,
    cwd: raw.cwd,
    mode: raw.mode,
    allowCommands: Boolean(raw.allowCommands),
    allowWeb: raw.allowWeb !== false,
    mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers : [],
    reasoning: String(raw.reasoning || ''),
    reasoningEffort: String(raw.reasoning || ''),
    status: raw.status,
    currentTurn: Number(raw.currentTurn) || 0,
    modelTurns: Number(raw.modelTurns) || Number(raw.currentTurn) || 0,
    runEpoch: Number(raw.runEpoch) || 0,
    runStartedAt: Number(raw.runStartedAt) || 0,
    totalActiveMs: Number(raw.totalActiveMs) || 0,
    maxTurns: Number(raw.maxTurns) || 30,
    lastTool: String(raw.lastTool || ''),
    live: isActiveWorkerStatus(raw.status) && raw.live && typeof raw.live === 'object' ? raw.live : null,
    metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null,
    turnsCompleted: Number(raw.modelTurns) || Number(raw.currentTurn) || 0,
    toolCallCount: Array.isArray(raw.toolTrace) ? raw.toolTrace.length : 0,
    ...(raw.stopReason ? { stopReason: String(raw.stopReason) } : {}),
    ...(raw.summaryStatus ? { summaryStatus: String(raw.summaryStatus) } : {}),
    ...(raw.deliveryQuality ? { deliveryQuality: String(raw.deliveryQuality) } : {}),
    ...(raw.verificationStatus ? { verificationStatus: String(raw.verificationStatus) } : {}),
    ...(raw.verificationId ? { verificationId: String(raw.verificationId) } : {}),
    ...(raw.verificationDetails && typeof raw.verificationDetails === 'object' ? { verificationDetails: raw.verificationDetails } : {}),
    ...(raw.queueInfo && typeof raw.queueInfo === 'object' ? { queueInfo: raw.queueInfo } : {}),
    ...(raw.activePauseRequestId ? { activePauseRequestId: String(raw.activePauseRequestId) } : {}),
    ...(Array.isArray(raw.messageReceipts) && raw.messageReceipts.length ? { messageReceipts: raw.messageReceipts } : {}),
    filesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
    fileDiffs: Array.isArray(raw.fileDiffs) ? raw.fileDiffs : [],
    ...(Array.isArray(raw.guardrailWarnings) && raw.guardrailWarnings.length ? { guardrailWarnings: raw.guardrailWarnings } : {}),
    ...buildAdvisorReceipt(raw),
    ...(raw.advisorRequest && typeof raw.advisorRequest === 'object' ? { advisorRequest: raw.advisorRequest } : {}),
    ...(Array.isArray(raw.advisorHistory) && raw.advisorHistory.length ? { advisorHistory: raw.advisorHistory } : {}),
    toolTrace: Array.isArray(raw.toolTrace) ? raw.toolTrace : [],
    ...(includeConversation ? { conversation: extractConversation(raw.protocol, raw.protocolMessages, { turnReasonings: raw.turnReasonings, maxItems: maxConversationItems }) } : {}),
    worktree: raw.worktree || null,
    lastAnswer: String(raw.lastAnswer || ''),
    lastError: String(raw.lastError || ''),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
  if (file && fileStat) {
    const cacheKey = `${file}|${includeConversation ? 1 : 0}|${maxConversationItems || 0}`
    sessionDetailCache.set(cacheKey, {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      liveMtimeMs: liveStat?.mtimeMs || 0,
      liveSize: liveStat?.size || 0,
      ownerPid: Number(raw.ownerPid) || 0,
      checkedAt: Date.now(),
      value: result,
    })
    if (sessionDetailCache.size > 48) {
      const oldest = sessionDetailCache.keys().next().value
      if (oldest) sessionDetailCache.delete(oldest)
    }
  }
  return result
}

function summarizeLivePhase(live) {
  if (!live || typeof live !== 'object') return ''
  if (live.phase === 'thinking') return `思考中 (${(live.thinking || '').length}字)`
  if (live.phase === 'responding') return `回复中 (${(live.text || '').length}字)`
  if (live.phase === 'tool_args') return `准备 ${live.toolName || '工具'}…`
  if (live.phase === 'running_tool') return `执行 ${live.toolName || '工具'}…`
  if (live.phase === 'connecting') return '请求模型…'
  return ''
}

function compareWorkerSessions(a, b) {
  const rank = s => (isActiveWorkerStatus(s?.status) ? 2 : ((s?.status === 'waiting_advisor' || s?.status === 'incomplete') ? 1 : 0))
  const ra = rank(a)
  const rb = rank(b)
  if (ra !== rb) return rb - ra
  if (ra === 2) {
    const ca = Number(a?.createdAt) || 0
    const cb = Number(b?.createdAt) || 0
    if (ca !== cb) return ca - cb
    return String(a?.sessionId || '').localeCompare(String(b?.sessionId || ''))
  }
  const ua = Number(a?.updatedAt) || 0
  const ub = Number(b?.updatedAt) || 0
  if (ua !== ub) return ub - ua
  const ca = Number(a?.createdAt) || 0
  const cb = Number(b?.createdAt) || 0
  if (ca !== cb) return cb - ca
  return String(a?.sessionId || '').localeCompare(String(b?.sessionId || ''))
}

function effectiveWorktreeStatus(wt) {
  if (!wt || typeof wt !== 'object') return ''
  const st = String(wt.status || '')
  if (st === 'active' && wt.worktreePath && !existsSync(wt.worktreePath)) {
    return 'missing'
  }
  return st
}

export function listAgentSessions({ limit = 20, sessionsDir = defaultSessionsDir() } = {}) {
  const map = new Map()
  const activeFiles = new Set()
  if (existsSync(sessionsDir)) {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith('.json') || f.endsWith('.live.json') || f.endsWith('.control.json')) continue
      const full = path.join(sessionsDir, f)
      activeFiles.add(full)
      try {
        const st = statSync(full)
        const idFromName = f.slice(0, -5)
        const liveFile = liveStateFilePath(sessionsDir, idFromName)
        let liveStat = null
        if (liveFile && existsSync(liveFile)) {
          try { liveStat = statSync(liveFile) } catch {}
        }
        const liveMtimeMs = liveStat?.mtimeMs || 0
        const liveSize = liveStat?.size || 0
        const cached = sessionSummaryCache.get(full)
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          if (!isActiveWorkerStatus(cached.summary.status)) {
            map.set(cached.summary.sessionId, cached.summary)
            continue
          }
          if (cached.liveMtimeMs === liveMtimeMs && cached.liveSize === liveSize && (Date.now() - (cached.checkedAt || 0)) < 1200) {
            map.set(cached.summary.sessionId, cached.summary)
            continue
          }
          if (liveStat) {
            const overlay = readLiveStateOverlay(idFromName, sessionsDir)
            if (overlay && (Number(overlay.updatedAt) || 0) >= (Number(cached.summary.updatedAt) || 0)) {
              const ownerPid = Number(overlay.ownerPid ?? cached.ownerPid) || 0
              const isZombie = !runningTasks.has(idFromName) && (
                (ownerPid > 0 && ownerPid !== process.pid && !isPidAlive(ownerPid))
                || (overlay.updatedAt > 0 && (Date.now() - overlay.updatedAt) > ZOMBIE_RUNNING_STALE_MS)
              )
              if (!isZombie) {
                const nextSummary = {
                  ...cached.summary,
                  ...(overlay.status && isActiveWorkerStatus(overlay.status) ? { status: overlay.status } : {}),
                  currentTurn: overlay.currentTurn ?? cached.summary.currentTurn,
                  modelTurns: Number.isFinite(Number(overlay.modelTurns)) ? Number(overlay.modelTurns) : cached.summary.modelTurns,
                  maxTurns: overlay.maxTurns ?? cached.summary.maxTurns,
                  lastTool: typeof overlay.lastTool === 'string' ? overlay.lastTool : cached.summary.lastTool,
                  livePhase: summarizeLivePhase(overlay.live),
                  ...(overlay.metrics && typeof overlay.metrics === 'object' ? { metrics: overlay.metrics } : {}),
                  toolCalls: Number.isFinite(Number(overlay.toolCalls)) ? Number(overlay.toolCalls) : cached.summary.toolCalls,
                  updatedAt: overlay.updatedAt,
                }
                sessionSummaryCache.set(full, {
                  mtimeMs: st.mtimeMs,
                  size: st.size,
                  liveMtimeMs,
                  liveSize,
                  ownerPid,
                  checkedAt: Date.now(),
                  summary: nextSummary,
                })
                map.set(nextSummary.sessionId, nextSummary)
                continue
              }
            }
          }
        }
        const parsed = JSON.parse(readFileSync(full, 'utf8'))
        const merged = isActiveWorkerStatus(parsed?.status)
          ? mergeLiveStateOverlay(parsed, liveStat ? readLiveStateOverlay(parsed.id || idFromName, sessionsDir) : null)
          : parsed
        const raw = reconcileZombieRecord(merged, full)
        if (raw?.id) {
          const summary = {
            sessionId: raw.id,
            kind: 'agent',
            ref: raw.ref,
            role: String(raw.role || ''),
            parentConversationId: normalizeConversationId(raw.parentConversationId),
            cwd: raw.cwd,
            mode: raw.mode,
            reasoning: String(raw.reasoning || ''),
            reasoningEffort: String(raw.reasoning || ''),
            status: raw.status,
            ...(raw.stopReason ? { stopReason: String(raw.stopReason) } : {}),
            ...(raw.summaryStatus ? { summaryStatus: String(raw.summaryStatus) } : {}),
            ...(raw.deliveryQuality ? { deliveryQuality: String(raw.deliveryQuality) } : {}),
            ...(raw.verificationStatus ? { verificationStatus: String(raw.verificationStatus) } : {}),
    ...(raw.verificationId ? { verificationId: String(raw.verificationId) } : {}),
    ...(raw.verificationDetails && typeof raw.verificationDetails === 'object' ? { verificationDetails: raw.verificationDetails } : {}),
            ...(raw.queueInfo && typeof raw.queueInfo === 'object' ? { queueInfo: raw.queueInfo } : {}),
            currentTurn: Number(raw.currentTurn) || 0,
            modelTurns: Number(raw.modelTurns) || Number(raw.currentTurn) || 0,
            runStartedAt: Number(raw.runStartedAt) || 0,
            totalActiveMs: Number(raw.totalActiveMs) || 0,
            maxTurns: Number(raw.maxTurns) || 30,
            lastTool: String(raw.lastTool || ''),
            livePhase: raw.status === 'running'
              ? summarizeLivePhase(raw.live)
              : (raw.status === 'summarizing'
                ? (summarizeLivePhase(raw.live) || '正在整理阶段报告…')
                : (raw.status === 'queued'
                  ? (raw.queueInfo?.humanRemaining ? `排队中（${raw.queueInfo.humanRemaining}）` : '排队等待同额度组槽位')
                  : (raw.status === 'waiting_advisor'
                    ? (raw.advisorRequest?.urgency === 'delegate' ? '等待主代理审批拆分' : '等待主代理答复')
                    : (raw.status === 'incomplete' ? '报告缺失待补交' : '')))),
            ...(raw.advisorRef ? {
      advisorRef: String(raw.advisorRef),
      advisorUses: Number(raw.advisorUses) || 0,
      advisorAttempts: Number(raw.advisorAttempts ?? raw.advisorUses) || 0,
      advisorFailedUses: Number(raw.advisorFailedUses) || 0,
      advisorMaxUses: Number.isFinite(Number(raw.advisorMaxUses)) ? Number(raw.advisorMaxUses) : DEFAULT_ADVISOR_MAX_USES,
      advisorFallbackPolicy: String(raw.advisorFallbackPolicy || 'strict'),
    } : {}),
            ...(raw.status === 'waiting_advisor' && raw.advisorRequest ? {
              advisorRequest: {
                question: String(raw.advisorRequest.question || '').slice(0, 200),
                urgency: raw.advisorRequest.urgency || 'blocker',
                ...(raw.advisorRequest.delegateMode ? { delegateMode: raw.advisorRequest.delegateMode } : {}),
                ...(Array.isArray(raw.advisorRequest.proposedSubtasks) && raw.advisorRequest.proposedSubtasks.length ? { proposedSubtasksCount: raw.advisorRequest.proposedSubtasks.length } : {}),
                requestedAt: raw.advisorRequest.requestedAt || 0,
              },
            } : {}),
            metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null,
            isolated: Boolean(raw.worktree),
            worktreeStatus: effectiveWorktreeStatus(raw.worktree),
            toolCalls: Array.isArray(raw.toolTrace) ? raw.toolTrace.length : 0,
            filesModified: Array.isArray(raw.filesModified) ? raw.filesModified : [],
            createdAt: Number(raw.createdAt) || 0,
            updatedAt: Number(raw.updatedAt) || 0,
          }
          sessionSummaryCache.set(full, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            liveMtimeMs,
            liveSize,
            ownerPid: Number(raw.ownerPid) || 0,
            checkedAt: Date.now(),
            summary,
          })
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
      kind: 'agent',
      ref: s.ref,
      role: s.role || '',
      parentConversationId: normalizeConversationId(s.parentConversationId),
      cwd: s.cwd,
      mode: s.mode,
      reasoning: String(s.reasoning || ''),
      reasoningEffort: String(s.reasoning || ''),
      status: s.status,
      ...(s.stopReason ? { stopReason: s.stopReason } : {}),
      ...(s.summaryStatus ? { summaryStatus: s.summaryStatus } : {}),
      ...(s.deliveryQuality ? { deliveryQuality: s.deliveryQuality } : {}),
      ...(s.verificationStatus ? { verificationStatus: s.verificationStatus } : {}),
      ...(s.queueInfo ? { queueInfo: s.queueInfo } : {}),
      currentTurn: s.currentTurn || 0,
      modelTurns: Number(s.modelTurns) || Number(s.currentTurn) || 0,
      runStartedAt: Number(s.runStartedAt) || 0,
      totalActiveMs: Number(s.totalActiveMs) || 0,
      maxTurns: s.maxTurns || 30,
      lastTool: s.lastTool || '',
      livePhase: s.status === 'running'
        ? summarizeLivePhase(s.live)
        : (s.status === 'summarizing'
          ? (summarizeLivePhase(s.live) || '正在整理阶段报告…')
          : (s.status === 'queued'
            ? (s.queueInfo?.humanRemaining ? `排队中（${s.queueInfo.humanRemaining}）` : '排队等待同额度组槽位')
            : (s.status === 'waiting_advisor'
              ? (s.advisorRequest?.urgency === 'delegate' ? '等待主代理审批拆分' : '等待主代理答复')
              : (s.status === 'incomplete' ? '报告缺失待补交' : '')))),
      ...(s.advisorRef ? {
        advisorRef: s.advisorRef,
        advisorUses: s.advisorUses || 0,
        advisorEffectiveUses: s.advisorUses || 0,
        advisorAttempts: s.advisorAttempts || s.advisorUses || 0,
        ...(s.advisorFailedUses > 0 ? { advisorFailedUses: s.advisorFailedUses } : {}),
        advisorMaxUses: s.advisorMaxUses ?? DEFAULT_ADVISOR_MAX_USES,
        ...(s.advisorFallbackPolicy ? { advisorFallbackPolicy: s.advisorFallbackPolicy } : {}),
      } : {}),
      ...(s.status === 'waiting_advisor' && s.advisorRequest ? {
        advisorRequest: {
          question: String(s.advisorRequest.question || '').slice(0, 200),
          urgency: s.advisorRequest.urgency || 'blocker',
          ...(s.advisorRequest.delegateMode ? { delegateMode: s.advisorRequest.delegateMode } : {}),
          ...(Array.isArray(s.advisorRequest.proposedSubtasks) && s.advisorRequest.proposedSubtasks.length ? { proposedSubtasksCount: s.advisorRequest.proposedSubtasks.length } : {}),
          requestedAt: s.advisorRequest.requestedAt || 0,
        },
      } : {}),
      metrics: s.metrics || null,
      isolated: Boolean(s.worktree),
      worktreeStatus: effectiveWorktreeStatus(s.worktree),
      toolCalls: s.toolTrace.length,
      filesModified: mergedFilesModified(s),
      createdAt: s.createdAt || 0,
      updatedAt: s.updatedAt,
    })
  }
  return [...map.values()]
    .sort(compareWorkerSessions)
    .slice(0, Math.max(1, limit))
}

export function pruneStaleLiveAskFiles(liveAsksDir = defaultLiveAsksDir(), {
  maxEntries = MAX_LIVE_ASKS,
  maxAgeMs = MAX_LIVE_ASK_AGE_MS,
  preserveId = '',
  now = Date.now(),
} = {}) {
  let deleted = 0
  try {
    if (!liveAsksDir || !existsSync(liveAsksDir)) return 0
    const allNames = readdirSync(liveAsksDir)
    for (const f of allNames) {
      if (!f.endsWith('.tmp')) continue
      const full = path.join(liveAsksDir, f)
      try {
        const st = statSync(full)
        if (now - st.mtimeMs > STRAY_TMP_MAX_AGE_MS) {
          unlinkSync(full)
          deleted++
        }
      } catch {}
    }
    const entries = allNames
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = path.join(liveAsksDir, f)
        const id = f.slice(0, -5)
        try { return { full, id, mtime: statSync(full).mtimeMs } } catch { return { full, id, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)

    let keptCount = 0
    for (const e of entries) {
      if (e.id === preserveId) {
        keptCount++
        continue
      }
      const overCount = keptCount >= maxEntries
      const overAge = maxAgeMs > 0 && e.mtime > 0 && (now - e.mtime) > maxAgeMs
      if (overCount || overAge) {
        let isRunning = false
        try {
          const parsed = JSON.parse(readFileSync(e.full, 'utf8'))
          const raw = reconcileZombieRecord(parsed, e.full, { now })
          isRunning = raw?.status === 'running'
        } catch {}
        if (!isRunning) {
          try {
            unlinkSync(e.full)
            deleted++
            continue
          } catch {}
        }
      }
      keptCount++
    }
  } catch {}
  return deleted
}

export function saveLiveAskRecord(record, liveAsksDir = defaultLiveAsksDir()) {
  if (!record?.id) return
  const file = sessionFilePath(liveAsksDir, record.id)
  if (!file) return
  try {
    mkdirSync(liveAsksDir, { recursive: true })
    const data = {
      ...record,
      ...(record.status === 'running' ? { ownerPid: process.pid } : {}),
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
    const payload = JSON.stringify(data)
    try {
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(file, payload, 'utf8')
    }
    pruneStaleLiveAskFiles(liveAsksDir, { preserveId: record.id })
  } catch {}
}

export function getLiveAsk(id, { liveAsksDir = defaultLiveAsksDir() } = {}) {
  const file = sessionFilePath(liveAsksDir, id)
  if (!file || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const raw = reconcileZombieRecord(parsed, file)
    if (!raw?.id) return null
    const conv = []
    if (raw.prompt) conv.push({ role: 'user', text: String(raw.prompt) })
    if (raw.status !== 'running' && (raw.answer || raw.reasoning)) {
      conv.push({
        role: 'assistant',
        ...(raw.reasoning ? { reasoning: String(raw.reasoning) } : {}),
        ...(raw.answer ? { text: String(raw.answer) } : {}),
      })
    }
    return {
      sessionId: raw.id,
      kind: raw.kind === 'parallel' ? 'parallel' : 'ask',
      ref: raw.ref || '',
      role: String(raw.role || (raw.kind === 'parallel' ? '并发盲评' : '直答')),
      ...(normalizeConversationId(raw.parentConversationId) ? { parentConversationId: normalizeConversationId(raw.parentConversationId) } : {}),
      fallbackFrom: String(raw.fallbackFrom || ''),
      cwd: '',
      mode: 'read_only',
      reasoningEffort: String(raw.reasoningEffort || ''),
      status: raw.status || 'completed',
      currentTurn: 1,
      maxTurns: 1,
      lastTool: '',
      live: raw.status === 'running' && raw.live && typeof raw.live === 'object' ? raw.live : null,
      metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null,
      turnsCompleted: raw.status === 'running' ? 0 : 1,
      filesModified: [],
      fileDiffs: [],
      toolTrace: [],
      conversation: conv,
      worktree: null,
      lastAnswer: String(raw.answer || ''),
      lastError: String(raw.lastError || ''),
      createdAt: Number(raw.createdAt) || 0,
      updatedAt: Number(raw.updatedAt) || 0,
    }
  } catch {
    return null
  }
}

export function listLiveAsks({ limit = 12, liveAsksDir = defaultLiveAsksDir() } = {}) {
  const out = []
  if (!existsSync(liveAsksDir)) return out
  for (const f of readdirSync(liveAsksDir)) {
    if (!f.endsWith('.json')) continue
    const full = path.join(liveAsksDir, f)
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8'))
      const raw = reconcileZombieRecord(parsed, full)
      if (!raw?.id) continue
      out.push({
        sessionId: raw.id,
        kind: raw.kind === 'parallel' ? 'parallel' : 'ask',
        ref: raw.ref || '',
        role: String(raw.role || (raw.kind === 'parallel' ? '并发盲评' : '直答')),
        parentConversationId: normalizeConversationId(raw.parentConversationId),
        cwd: '',
        mode: 'read_only',
        reasoningEffort: String(raw.reasoningEffort || ''),
        status: raw.status || 'completed',
        currentTurn: 1,
        maxTurns: 1,
        lastTool: '',
        livePhase: raw.status === 'running' ? summarizeLivePhase(raw.live) : '',
        metrics: raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null,
        isolated: false,
        worktreeStatus: '',
        toolCalls: 0,
        filesModified: [],
        createdAt: Number(raw.createdAt) || 0,
        updatedAt: Number(raw.updatedAt) || 0,
      })
    } catch {}
  }
  return out
    .sort(compareWorkerSessions)
    .slice(0, Math.max(1, limit))
}

export function listAllWorkerSessions({ limit = 16, sessionsDir = defaultSessionsDir(), liveAsksDir = defaultLiveAsksDir(sessionsDir) } = {}) {
  const agents = listAgentSessions({ limit, sessionsDir })
  const asks = listLiveAsks({ limit, liveAsksDir })
  return [...agents, ...asks]
    .sort(compareWorkerSessions)
    .slice(0, Math.max(1, limit))
}

export function getAnyWorkerSession(sessionId, { sessionsDir = defaultSessionsDir(), liveAsksDir = defaultLiveAsksDir(sessionsDir), includeConversation = true, maxConversationItems = 0 } = {}) {
  const id = String(sessionId || '').trim()
  if (!id) return null
  if (id.startsWith('ask_')) {
    return getLiveAsk(id, { liveAsksDir })
  }
  return getAgentSession(id, { sessionsDir, includeConversation, maxConversationItems }) || getLiveAsk(id, { liveAsksDir })
}

export function clearFinishedAgentSessions({ conversationId = '', sessionsDir = defaultSessionsDir(), liveAsksDir = defaultLiveAsksDir(sessionsDir) } = {}) {
  const scopeCid = normalizeConversationId(conversationId)
  let removed = 0
  const cleanDir = (dir, isMemSessions) => {
    if (!dir || !existsSync(dir)) return
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json') || f.endsWith('.live.json')) continue
      const full = path.join(dir, f)
      try {
        const raw = reconcileZombieRecord(JSON.parse(readFileSync(full, 'utf8')), full)
        if (!raw || raw.status === 'running' || raw.status === 'waiting_advisor') continue
        if (scopeCid && normalizeConversationId(raw.parentConversationId) !== scopeCid) continue
        unlinkSync(full)
        if (isMemSessions && raw.id) {
          clearCancelFlag(dir, raw.id)
          clearLiveStateFile(dir, raw.id)
        }
        sessionSummaryCache.delete(full)
        for (const k of [...sessionDetailCache.keys()]) {
          if (k.startsWith(`${full}|`)) sessionDetailCache.delete(k)
        }
        if (isMemSessions && raw.id && !runningTasks.has(raw.id)) sessions.delete(raw.id)
        removed++
      } catch {}
    }
  }
  cleanDir(sessionsDir, true)
  cleanDir(liveAsksDir, false)
  for (const [id, s] of [...sessions.entries()]) {
    if (s.status === 'running' || s.status === 'waiting_advisor' || runningTasks.has(id)) continue
    if (scopeCid && normalizeConversationId(s.parentConversationId) !== scopeCid) continue
    sessions.delete(id)
  }
  return { ok: true, removed }
}

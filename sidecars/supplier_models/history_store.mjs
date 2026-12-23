import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_PERSISTED_CONVS = 200
const MAX_TURNS_PER_CONV = 80
const MAX_TURN_TOOLS = 120
const HEAD_KEEP_TOOLS = 20
const MAX_TURN_PROMPT_CHARS = 32_000
const MAX_TURN_TRACE_CHARS = 24_000
const MAX_TURN_ANSWER_CHARS = 80_000
const MAX_HISTORY_TOTAL_CHARS = 600_000
const HISTORY_GC_INTERVAL_MS = 60_000
const CONV_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/
const lastHistoryGcAt = new Map()

function clipField(text, maxChars) {
  const s = String(text || '')
  if (s.length <= maxChars) return s
  const marker = `\n…[已截断，原长 ${s.length} 字符]`
  return s.slice(0, Math.max(0, maxChars - marker.length)) + marker
}

function compactToolEntry(tool) {
  if (!tool || typeof tool !== 'object') return tool
  const out = { ...tool }
  if (typeof out.summary === 'string' && out.summary.length > 300) out.summary = out.summary.slice(0, 300)
  if (typeof out.args === 'string' && out.args.length > 600) out.args = `${out.args.slice(0, 600)}…`
  else if (out.args && typeof out.args === 'object') {
    const raw = JSON.stringify(out.args)
    if (raw.length > 600) out.args = `${raw.slice(0, 600)}…`
  }
  return out
}

export function defaultHistoryDir() {
  return process.env.AGY_SUPPLIER_HISTORY_DIR
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'history')
}

export function defaultUiStatePath() {
  return process.env.AGY_SUPPLIER_UI_STATE
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'ui-state.json')
}

function safeConvFile(historyDir, convId) {
  const clean = String(convId || '').trim()
  if (!CONV_ID_RE.test(clean)) return ''
  return join(historyDir, `${clean}.json`)
}

function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  const payload = JSON.stringify(data)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, filePath)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(filePath, payload, 'utf8')
  }
}

export function compactTurns(turns) {
  if (!Array.isArray(turns)) return []
  const list = turns.slice(-MAX_TURNS_PER_CONV).filter(t => t && typeof t === 'object').map(turn => {
    const out = {
      id: String(turn.id || ''),
      prompt: clipField(turn.prompt, MAX_TURN_PROMPT_CHARS),
      label: String(turn.label || ''),
      ref: String(turn.ref || ''),
      effort: String(turn.effort || ''),
      trace: clipField(turn.trace, MAX_TURN_TRACE_CHARS),
      answer: clipField(turn.answer, MAX_TURN_ANSWER_CHARS),
      at: Number(turn.at || 0),
    }
    if (typeof turn.nativeCountAtSend === 'number') out.nativeCountAtSend = turn.nativeCountAtSend
    if (turn.pending) out.pending = true
    if (turn.stopped) out.stopped = true
    if (turn.error) out.error = clipField(turn.error, 4000)
    if (typeof turn.durationMs === 'number') out.durationMs = turn.durationMs
    if (typeof turn.thinkMs === 'number') out.thinkMs = turn.thinkMs
    if (turn.metrics && typeof turn.metrics === 'object' && !Array.isArray(turn.metrics)) out.metrics = turn.metrics
    if (Array.isArray(turn.tools) && turn.tools.length) {
      if (turn.tools.length <= MAX_TURN_TOOLS) {
        out.tools = turn.tools.map(compactToolEntry)
      } else {
        const tailKeep = MAX_TURN_TOOLS - HEAD_KEEP_TOOLS
        const omitted = turn.tools.length - MAX_TURN_TOOLS
        out.tools = [
          ...turn.tools.slice(0, HEAD_KEEP_TOOLS).map(compactToolEntry),
          {
            id: `omitted_${omitted}`,
            name: '…',
            status: 'ok',
            summary: `已省略中间 ${omitted} 条工具调用记录（共 ${turn.tools.length} 条）`,
          },
          ...turn.tools.slice(-tailKeep).map(compactToolEntry),
        ]
      }
    }
    if (Array.isArray(turn.images) && turn.images.length) out.imageCount = turn.images.length
    else if (typeof turn.imageCount === 'number' && turn.imageCount > 0) out.imageCount = turn.imageCount
    return out
  }).filter(t => t.id)

  // Keep total serialized payload within a safe budget so browser localStorage never overflows.
  let total = JSON.stringify(list).length
  if (total > MAX_HISTORY_TOTAL_CHARS) {
    for (let i = 0; i < Math.max(0, list.length - 4) && total > MAX_HISTORY_TOTAL_CHARS; i++) {
      const t = list[i]
      if (t.trace && t.trace.length > 800) {
        total -= t.trace.length - 800
        t.trace = clipField(t.trace, 800)
      }
      if (Array.isArray(t.tools) && t.tools.length > 8) {
        const beforeLen = JSON.stringify(t.tools).length
        t.tools = t.tools.slice(-8)
        total -= Math.max(0, beforeLen - JSON.stringify(t.tools).length)
      }
      if (total > MAX_HISTORY_TOTAL_CHARS && t.answer && t.answer.length > 4000) {
        total -= t.answer.length - 4000
        t.answer = clipField(t.answer, 4000)
      }
    }
  }
  return list
}

export function loadConversationHistory(convId, historyDir = defaultHistoryDir()) {
  const file = safeConvFile(historyDir, convId)
  if (!file || !existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return compactTurns(parsed)
  } catch {
    return []
  }
}

export function saveConversationHistory(convId, turns, historyDir = defaultHistoryDir()) {
  const file = safeConvFile(historyDir, convId)
  if (!file) return []
  const compact = compactTurns(turns)
  if (!compact.length) {
    try { if (existsSync(file)) unlinkSync(file) } catch {}
    return []
  }
  try {
    atomicWriteJson(file, compact)
    const now = Date.now()
    const lastGc = lastHistoryGcAt.get(historyDir) || 0
    if (now - lastGc >= HISTORY_GC_INTERVAL_MS) {
      lastHistoryGcAt.set(historyDir, now)
      const files = readdirSync(historyDir)
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const full = join(historyDir, f)
          try { return { full, mtime: statSync(full).mtimeMs } } catch { return { full, mtime: 0 } }
        })
        .sort((a, b) => b.mtime - a.mtime)
      for (const stale of files.slice(MAX_PERSISTED_CONVS)) {
        try { unlinkSync(stale.full) } catch {}
      }
    }
  } catch {}
  return compact
}

export function loadUiState(uiStatePath = defaultUiStatePath()) {
  const empty = { lastSelection: '', selections: {}, reasoning: {} }
  try {
    if (!existsSync(uiStatePath)) return empty
    const parsed = JSON.parse(readFileSync(uiStatePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return empty
    return {
      lastSelection: typeof parsed.lastSelection === 'string' ? parsed.lastSelection : '',
      selections: parsed.selections && typeof parsed.selections === 'object' && !Array.isArray(parsed.selections) ? { ...parsed.selections } : {},
      reasoning: parsed.reasoning && typeof parsed.reasoning === 'object' && !Array.isArray(parsed.reasoning) ? { ...parsed.reasoning } : {},
    }
  } catch {
    return empty
  }
}

export function saveUiState(patch = {}, uiStatePath = defaultUiStatePath()) {
  const cur = loadUiState(uiStatePath)
  if (typeof patch.lastSelection === 'string') cur.lastSelection = patch.lastSelection.trim()
  if (typeof patch.conversationId === 'string') {
    const convId = patch.conversationId.trim()
    if (CONV_ID_RE.test(convId) && typeof patch.selectedRef === 'string') {
      const ref = patch.selectedRef.trim()
      delete cur.selections[convId]
      if (ref) cur.selections[convId] = ref
      const keys = Object.keys(cur.selections)
      if (keys.length > MAX_PERSISTED_CONVS) {
        for (const oldKey of keys.slice(0, keys.length - MAX_PERSISTED_CONVS)) delete cur.selections[oldKey]
      }
    }
  }
  if (typeof patch.reasoningRef === 'string' && patch.reasoningRef.trim() && typeof patch.reasoning === 'string') {
    const ref = patch.reasoningRef.trim()
    const val = patch.reasoning.trim()
    if (val) cur.reasoning[ref] = val
    else delete cur.reasoning[ref]
  }
  try { atomicWriteJson(uiStatePath, cur) } catch {}
  return cur
}

export function pruneOrphanUiState(catalog = [], uiStatePath = defaultUiStatePath()) {
  const activeProviderIds = new Set(
    (Array.isArray(catalog) ? catalog : [])
      .map(p => String(p?.id || '').trim())
      .filter(Boolean),
  )
  if (!activeProviderIds.size || !existsSync(uiStatePath)) return { removed: 0 }
  const cur = loadUiState(uiStatePath)
  const isOrphanRef = ref => {
    const s = String(ref || '')
    const sep = s.indexOf('::')
    return sep > 0 && !activeProviderIds.has(s.slice(0, sep))
  }
  let removed = 0
  if (cur.lastSelection && isOrphanRef(cur.lastSelection)) {
    cur.lastSelection = ''
    removed++
  }
  for (const [cid, ref] of Object.entries(cur.selections)) {
    if (isOrphanRef(ref)) {
      delete cur.selections[cid]
      removed++
    }
  }
  for (const ref of Object.keys(cur.reasoning)) {
    if (isOrphanRef(ref)) {
      delete cur.reasoning[ref]
      removed++
    }
  }
  if (removed > 0) {
    try { atomicWriteJson(uiStatePath, cur) } catch {}
  }
  return { removed }
}

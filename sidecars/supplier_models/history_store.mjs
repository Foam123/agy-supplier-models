import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_PERSISTED_CONVS = 200
const MAX_TURNS_PER_CONV = 80
const CONV_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/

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
  return turns.slice(-MAX_TURNS_PER_CONV).filter(t => t && typeof t === 'object').map(turn => {
    const out = {
      id: String(turn.id || ''),
      prompt: String(turn.prompt || ''),
      label: String(turn.label || ''),
      ref: String(turn.ref || ''),
      effort: String(turn.effort || ''),
      trace: String(turn.trace || ''),
      answer: String(turn.answer || ''),
      at: Number(turn.at || 0),
    }
    if (typeof turn.nativeCountAtSend === 'number') out.nativeCountAtSend = turn.nativeCountAtSend
    if (turn.pending) out.pending = true
    if (turn.stopped) out.stopped = true
    if (turn.error) out.error = String(turn.error)
    if (typeof turn.durationMs === 'number') out.durationMs = turn.durationMs
    if (typeof turn.thinkMs === 'number') out.thinkMs = turn.thinkMs
    if (turn.metrics && typeof turn.metrics === 'object' && !Array.isArray(turn.metrics)) out.metrics = turn.metrics
    if (Array.isArray(turn.tools) && turn.tools.length) out.tools = turn.tools.slice(0, 60)
    if (Array.isArray(turn.images) && turn.images.length) out.imageCount = turn.images.length
    else if (typeof turn.imageCount === 'number' && turn.imageCount > 0) out.imageCount = turn.imageCount
    return out
  }).filter(t => t.id)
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

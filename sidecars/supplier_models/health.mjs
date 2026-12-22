import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_HEALTH_ENTRIES = 200
const DEFAULT_COOLDOWN_MS = 300_000
const CONSECUTIVE_ERR_COOLDOWN_MS = 120_000
export const MAX_HEALTH_LATENCY_SAMPLE_MS = 120_000

export function defaultHealthStore() {
  return process.env.AGY_SUPPLIER_HEALTH_STORE
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'model-health.json')
}

export function loadHealthStore(storePath = defaultHealthStore()) {
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

export function saveHealthStore(data, storePath = defaultHealthStore(), { replace = false } = {}) {
  const incoming = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  const merged = replace ? { ...incoming } : { ...loadHealthStore(storePath) }
  if (!replace) {
    for (const [ref, entry] of Object.entries(incoming)) {
      if (!entry || typeof entry !== 'object') continue
      const existing = merged[ref]
      if (!existing || (Number(entry.updatedAt) || 0) >= (Number(existing.updatedAt) || 0)) {
        merged[ref] = entry
      }
    }
  }
  const entries = Object.entries(merged)
    .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
    .slice(0, MAX_HEALTH_ENTRIES)
  const pruned = Object.fromEntries(entries)
  mkdirSync(dirname(storePath), { recursive: true })
  const tmp = `${storePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  const payload = JSON.stringify(pruned, null, 2)
  let renamed = false
  try {
    writeFileSync(tmp, payload, 'utf8')
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tmp, storePath)
        renamed = true
        break
      } catch {}
    }
    if (!renamed) {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(storePath, payload, 'utf8')
    }
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(storePath, payload, 'utf8')
  }
  return pruned
}

export function parseCooldownUntil(errorText, now = Date.now()) {
  const text = String(errorText || '')
  const recoverMatch = text.match(/最早恢复[=:]\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/)
  if (recoverMatch) {
    const ts = Date.parse(recoverMatch[1].replace(' ', 'T'))
    if (Number.isFinite(ts) && ts > now && ts - now <= 6 * 3600_000) return ts
  }
  const retryAfterMatch = text.match(/retry[- ]after[:=\s]+(\d+)/i)
  if (retryAfterMatch) {
    const sec = Math.max(1, Math.min(7200, Number(retryAfterMatch[1])))
    return now + sec * 1000
  }
  if (/\b(?:429|503)\b|no_available_account|冷却|rate[ _-]?limit|overloaded|too many requests|quota/i.test(text)) {
    return now + DEFAULT_COOLDOWN_MS
  }
  if (/\b404\b|not_found_error|model_not_found|unrecognized_model|switched off|is not served/i.test(text)) {
    return now + DEFAULT_COOLDOWN_MS
  }
  return 0
}

export function recordSuccess(ref, latencyMs, storePath = defaultHealthStore()) {
  if (!ref) return null
  const store = loadHealthStore(storePath)
  const prev = store[ref] || {}
  const rawMs = Math.max(0, Math.round(Number(latencyMs) || 0))
  const ms = Math.min(rawMs, MAX_HEALTH_LATENCY_SAMPLE_MS)
  const prevEwma = prev.ewmaMs ? Math.min(Number(prev.ewmaMs) || 0, MAX_HEALTH_LATENCY_SAMPLE_MS) : 0
  const ewmaMs = prevEwma ? Math.round(prevEwma * 0.7 + ms * 0.3) : ms
  store[ref] = {
    status: 'ok',
    latencyMs: ms,
    ewmaMs,
    okCount: (prev.okCount || 0) + 1,
    errorCount: prev.errorCount || 0,
    consecutiveErrors: 0,
    cooldownUntil: 0,
    lastError: '',
    updatedAt: Date.now(),
  }
  saveHealthStore(store, storePath)
  return store[ref]
}

export function recordFailure(ref, errorMessage, storePath = defaultHealthStore()) {
  if (!ref) return null
  const now = Date.now()
  const store = loadHealthStore(storePath)
  const prev = store[ref] || {}
  const consecutiveErrors = (prev.consecutiveErrors || 0) + 1
  const errStr = String(errorMessage || '').slice(0, 300)
  let cooldownUntil = parseCooldownUntil(errStr, now)
  if (!cooldownUntil && consecutiveErrors >= 3) {
    cooldownUntil = now + CONSECUTIVE_ERR_COOLDOWN_MS
  }
  store[ref] = {
    status: cooldownUntil > now ? 'cooldown' : 'error',
    latencyMs: prev.latencyMs || 0,
    ewmaMs: prev.ewmaMs || 0,
    okCount: prev.okCount || 0,
    errorCount: (prev.errorCount || 0) + 1,
    consecutiveErrors,
    cooldownUntil,
    lastError: errStr,
    updatedAt: now,
  }
  saveHealthStore(store, storePath)
  return store[ref]
}

export function isCoolingDown(ref, storePath = defaultHealthStore(), now = Date.now()) {
  const entry = loadHealthStore(storePath)[ref]
  if (!entry) return { cooling: false, remainingMs: 0, until: 0, lastError: '' }
  const until = Number(entry.cooldownUntil) || 0
  const remainingMs = Math.max(0, until - now)
  return {
    cooling: until > now,
    remainingMs,
    until,
    lastError: entry.lastError || '',
  }
}

export function resetHealth(ref = '', storePath = defaultHealthStore()) {
  if (!ref) {
    return saveHealthStore({}, storePath, { replace: true })
  }
  const store = loadHealthStore(storePath)
  delete store[ref]
  return saveHealthStore(store, storePath, { replace: true })
}

export function pruneOrphanHealthEntries(catalog = [], storePath = defaultHealthStore()) {
  const activeProviderIds = new Set(
    (Array.isArray(catalog) ? catalog : [])
      .map(p => String(p?.id || '').trim())
      .filter(Boolean),
  )
  if (!activeProviderIds.size) return { removed: 0, store: loadHealthStore(storePath) }
  const store = loadHealthStore(storePath)
  let removed = 0
  for (const ref of Object.keys(store)) {
    const sep = ref.indexOf('::')
    if (sep <= 0) continue
    const pid = ref.slice(0, sep)
    if (!activeProviderIds.has(pid)) {
      delete store[ref]
      removed++
    }
  }
  if (removed > 0) {
    return { removed, store: saveHealthStore(store, storePath, { replace: true }) }
  }
  return { removed: 0, store }
}

export function normalizeFamily(modelName) {
  const lower = String(modelName || '').toLowerCase()
  const known = lower.match(/(kimi|glm|deepseek|qwen|minimax|claude|gemini|gpt|o1|o3|o4|hy)/)
  if (known) return known[1]
  const tok = lower.match(/([a-z]+)/)
  return tok ? tok[1] : lower
}

// gm-task: 手动点名专用的模型（excludeFromAutoMix）不应被自动降级选中。mix-settings.json 与健康库同目录。
function autoMixExcludedRefs(storePath) {
  try {
    const raw = JSON.parse(readFileSync(join(dirname(storePath), 'mix-settings.json'), 'utf8'))
    return new Set(Array.isArray(raw?.excludeFromAutoMix) ? raw.excludeFromAutoMix.map(String) : [])
  } catch {
    return new Set()
  }
}

export function pickFallbackModel(failedRef, providers, { excludeRefs = new Set(), storePath = defaultHealthStore(), now = Date.now() } = {}) {
  const store = loadHealthStore(storePath)
  const mixExcluded = autoMixExcludedRefs(storePath)
  const failedModel = String(failedRef || '').includes('::')
    ? String(failedRef).slice(String(failedRef).indexOf('::') + 2)
    : String(failedRef || '')
  const targetFamily = normalizeFamily(failedModel)

  const candidates = []
  for (const p of providers || []) {
    for (const model of p.models || []) {
      const ref = `${p.id}::${model}`
      if (ref === failedRef || excludeRefs.has(ref) || mixExcluded.has(ref)) continue
      const h = store[ref]
      if (h?.cooldownUntil > now) continue
      if (h?.status === 'error' && /\b(?:401|403|404)\b|not_found|model_not_found|unrecognized_model|switched off|is not served/i.test(String(h.lastError || ''))) {
        continue
      }
      candidates.push({
        ...p,
        model,
        ref,
        notError: h?.status !== 'error',
        sameFamily: normalizeFamily(model) === targetFamily,
        healthy: h?.status === 'ok',
        ewmaMs: h?.ewmaMs > 0 ? h.ewmaMs : 999_999,
      })
    }
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => {
    if (a.notError !== b.notError) return a.notError ? -1 : 1
    if (a.sameFamily !== b.sameFamily) return a.sameFamily ? -1 : 1
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1
    return a.ewmaMs - b.ewmaMs
  })
  const best = candidates[0]
  const { notError: _ne, sameFamily: _sf, healthy: _h, ewmaMs: _ew, ref: _r, ...providerModel } = best
  return { ...providerModel, ref: best.ref }
}

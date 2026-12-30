import { pluginDataPath } from './data_paths.mjs'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_HEALTH_ENTRIES = 200
const DEFAULT_COOLDOWN_MS = 300_000
const CONSECUTIVE_ERR_COOLDOWN_MS = 120_000
const MAX_COOLDOWN_WINDOW_MS = 24 * 3600_000
const QUOTA_GROUPS_KEY = '__quotaGroups'
export const MAX_HEALTH_LATENCY_SAMPLE_MS = 120_000

export function defaultHealthStore() {
  return process.env.AGY_SUPPLIER_HEALTH_STORE
    || pluginDataPath('model-health.json')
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
      if (ref === QUOTA_GROUPS_KEY) {
        const prevGroups = merged[QUOTA_GROUPS_KEY] && typeof merged[QUOTA_GROUPS_KEY] === 'object'
          ? { ...merged[QUOTA_GROUPS_KEY] }
          : {}
        for (const [gk, gv] of Object.entries(entry)) {
          if (!gv || typeof gv !== 'object') continue
          const existingG = prevGroups[gk]
          if (!existingG || (Number(gv.updatedAt) || 0) >= (Number(existingG.updatedAt) || 0)) {
            prevGroups[gk] = gv
          }
        }
        merged[QUOTA_GROUPS_KEY] = prevGroups
        continue
      }
      const existing = merged[ref]
      if (!existing || (Number(entry.updatedAt) || 0) >= (Number(existing.updatedAt) || 0)) {
        merged[ref] = entry
      }
    }
  }
  const quotaGroups = merged[QUOTA_GROUPS_KEY] && typeof merged[QUOTA_GROUPS_KEY] === 'object'
    ? merged[QUOTA_GROUPS_KEY]
    : null
  const entries = Object.entries(merged)
    .filter(([k]) => k !== QUOTA_GROUPS_KEY)
    .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
    .slice(0, MAX_HEALTH_ENTRIES)
  const pruned = Object.fromEntries(entries)
  if (quotaGroups && Object.keys(quotaGroups).length) {
    pruned[QUOTA_GROUPS_KEY] = quotaGroups
  }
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

function readMixSettingsNear(storePath) {
  try {
    const raw = JSON.parse(readFileSync(join(dirname(storePath), 'mix-settings.json'), 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

export function inferQuotaGroup(ref, { storePath, mixConfig } = {}) {
  const s = String(ref || '').trim()
  const sep = s.indexOf('::')
  if (sep <= 0) return ''
  const providerId = s.slice(0, sep)
  const model = s.slice(sep + 2)
  if (!providerId || !model) return ''
  const cfg = mixConfig || (storePath ? readMixSettingsNear(storePath) : null)
  if (cfg?.quotaGroups && typeof cfg.quotaGroups === 'object') {
    for (const [groupName, members] of Object.entries(cfg.quotaGroups)) {
      if (!Array.isArray(members)) continue
      if (members.some(m => String(m || '').trim() === s)) {
        return `${providerId}::group:${groupName}`
      }
    }
  }
  if (/^codex\//i.test(model) || /(?:^|\/)codex[-_/]/i.test(model)) {
    return `${providerId}::codex`
  }
  return ''
}

export function parseCooldownInfo(errorText, now = Date.now()) {
  const text = String(errorText || '')
  const windowMatch = text.match(/["']?limit_window_minutes["']?\s*[:=]\s*(\d+)/i)
  const limitWindowMinutes = windowMatch ? Math.max(1, Math.min(10_080, Number(windowMatch[1]))) : 0
  const isQuotaError = /insufficient_quota|quota_exceeded|usage[_ ]?limit|limit_window_minutes|resets_in_seconds|resets_at|\bquota\b/i.test(text)
  const isRateLimit = /\b429\b|rate[ _-]?limit|too many requests|冷却/i.test(text)

  const recoverMatch = text.match(/最早恢复[=:]\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/)
  if (recoverMatch) {
    const ts = Date.parse(recoverMatch[1].replace(' ', 'T'))
    if (Number.isFinite(ts) && ts > now && ts - now <= MAX_COOLDOWN_WINDOW_MS) {
      return {
        cooldownUntil: ts,
        cooldownKind: isQuotaError ? 'quota_exhausted' : 'rate_limit',
        limitWindowMinutes,
        resetSource: 'zh_timestamp',
      }
    }
  }

  // Prefer relative resets_in_seconds over absolute resets_at when both exist to avoid local clock skew.
  const resetsInMatch = text.match(/["']?resets_in_seconds["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i)
  if (resetsInMatch) {
    const rawSec = Number(resetsInMatch[1])
    if (Number.isFinite(rawSec) && rawSec > 0) {
      const sec = Math.max(1, Math.min(Math.floor(MAX_COOLDOWN_WINDOW_MS / 1000), Math.ceil(rawSec)))
      return {
        cooldownUntil: now + sec * 1000,
        cooldownKind: isQuotaError || sec >= 900 ? 'quota_exhausted' : 'rate_limit',
        limitWindowMinutes,
        resetSource: 'resets_in_seconds',
      }
    }
  }

  const resetsAtNumMatch = text.match(/["']?resets_at["']?\s*[:=]\s*(\d{10,13})\b/i)
  if (resetsAtNumMatch) {
    const num = Number(resetsAtNumMatch[1])
    const ts = num < 1e12 ? num * 1000 : num
    if (Number.isFinite(ts) && ts > now && ts - now <= MAX_COOLDOWN_WINDOW_MS) {
      return {
        cooldownUntil: ts,
        cooldownKind: isQuotaError || (ts - now) >= 900_000 ? 'quota_exhausted' : 'rate_limit',
        limitWindowMinutes,
        resetSource: 'resets_at_epoch',
      }
    }
  }

  const resetsAtIsoMatch = text.match(/["']?resets_at["']?\s*[:=]\s*["'](\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)["']/i)
  if (resetsAtIsoMatch) {
    const ts = Date.parse(resetsAtIsoMatch[1].replace(' ', 'T'))
    if (Number.isFinite(ts) && ts > now && ts - now <= MAX_COOLDOWN_WINDOW_MS) {
      return {
        cooldownUntil: ts,
        cooldownKind: isQuotaError || (ts - now) >= 900_000 ? 'quota_exhausted' : 'rate_limit',
        limitWindowMinutes,
        resetSource: 'resets_at_iso',
      }
    }
  }

  const retryAfterMatch = text.match(/retry[- ]after[:=\s]+(\d+)/i)
  if (retryAfterMatch) {
    const sec = Math.max(1, Math.min(Math.floor(MAX_COOLDOWN_WINDOW_MS / 1000), Number(retryAfterMatch[1])))
    return {
      cooldownUntil: now + sec * 1000,
      cooldownKind: isQuotaError ? 'quota_exhausted' : 'rate_limit',
      limitWindowMinutes,
      resetSource: 'retry_after',
    }
  }

  if (/\b(?:429|503)\b|no_available_account|冷却|rate[ _-]?limit|overloaded|too many requests|quota/i.test(text)) {
    return {
      cooldownUntil: now + DEFAULT_COOLDOWN_MS,
      cooldownKind: isQuotaError ? 'quota_exhausted' : (isRateLimit ? 'rate_limit' : 'overloaded'),
      limitWindowMinutes,
      resetSource: 'default',
    }
  }
  if (/\b404\b|not_found_error|model_not_found|unrecognized_model|switched off|is not served/i.test(text)) {
    return {
      cooldownUntil: now + DEFAULT_COOLDOWN_MS,
      cooldownKind: 'not_found',
      limitWindowMinutes: 0,
      resetSource: 'default',
    }
  }
  return { cooldownUntil: 0, cooldownKind: '', limitWindowMinutes: 0, resetSource: '' }
}

export function parseCooldownUntil(errorText, now = Date.now()) {
  return parseCooldownInfo(errorText, now).cooldownUntil
}

export function formatClockHHMM(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatCooldownHuman(cooldownUntil, now = Date.now()) {
  const rem = Math.max(0, (Number(cooldownUntil) || 0) - now)
  if (rem <= 0) return ''
  const hhmm = formatClockHHMM(cooldownUntil)
  if (rem >= 3600_000) {
    const hrs = (rem / 3600_000).toFixed(1)
    return hhmm ? `约${hrs}小时后恢复（预计 ${hhmm}）` : `约${hrs}小时后恢复`
  }
  const mins = Math.max(1, Math.ceil(rem / 60_000))
  return hhmm ? `约${mins}分钟后恢复（预计 ${hhmm}）` : `约${mins}分钟后恢复`
}

export function formatCooldownShort(cooldownUntil, now = Date.now()) {
  const rem = Math.max(0, (Number(cooldownUntil) || 0) - now)
  if (rem <= 0) return ''
  const hhmm = formatClockHHMM(cooldownUntil)
  if (rem >= 3600_000) {
    const hrs = (rem / 3600_000).toFixed(1)
    return hhmm ? `冷却 ${hrs}h (${hhmm})` : `冷却 ${hrs}h`
  }
  const mins = Math.max(1, Math.ceil(rem / 60_000))
  return `冷却 ${mins}m`
}

export function recordSuccess(ref, latencyMs, storePath = defaultHealthStore()) {
  if (!ref) return null
  const now = Date.now()
  const store = loadHealthStore(storePath)
  const prev = store[ref] || {}
  const rawMs = Math.max(0, Math.round(Number(latencyMs) || 0))
  const ms = Math.min(rawMs, MAX_HEALTH_LATENCY_SAMPLE_MS)
  const prevEwma = prev.ewmaMs ? Math.min(Number(prev.ewmaMs) || 0, MAX_HEALTH_LATENCY_SAMPLE_MS) : 0
  const ewmaMs = prevEwma ? Math.round(prevEwma * 0.7 + ms * 0.3) : ms
  store[ref] = {
    ...prev,
    status: 'ok',
    latencyMs: ms,
    ewmaMs,
    okCount: (prev.okCount || 0) + 1,
    errorCount: prev.errorCount || 0,
    consecutiveErrors: 0,
    cooldownUntil: 0,
    cooldownKind: '',
    lastError: '',
    updatedAt: now,
  }
  const group = inferQuotaGroup(ref, { storePath })
  if (group && store[QUOTA_GROUPS_KEY]?.[group]) {
    const nextGroups = { ...store[QUOTA_GROUPS_KEY] }
    delete nextGroups[group]
    store[QUOTA_GROUPS_KEY] = nextGroups
    saveHealthStore(store, storePath, { replace: true })
    return store[ref]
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
  const fullErrStr = String(errorMessage || '')
  // Parse cooldown metadata from the full error message BEFORE truncating lastError to 300 chars.
  const info = parseCooldownInfo(fullErrStr, now)
  const errStr = fullErrStr.slice(0, 300)
  let cooldownUntil = info.cooldownUntil
  let cooldownKind = info.cooldownKind
  if (!cooldownUntil && consecutiveErrors >= 3) {
    cooldownUntil = now + CONSECUTIVE_ERR_COOLDOWN_MS
    cooldownKind = 'consecutive_errors'
  }
  const group = inferQuotaGroup(ref, { storePath })
  store[ref] = {
    ...prev,
    status: cooldownUntil > now ? 'cooldown' : 'error',
    latencyMs: prev.latencyMs || 0,
    ewmaMs: prev.ewmaMs || 0,
    okCount: prev.okCount || 0,
    errorCount: (prev.errorCount || 0) + 1,
    consecutiveErrors,
    cooldownUntil,
    cooldownKind: cooldownUntil > now ? cooldownKind : '',
    ...(info.limitWindowMinutes ? { limitWindowMinutes: info.limitWindowMinutes } : {}),
    ...(group ? { quotaGroup: group } : {}),
    lastError: errStr,
    updatedAt: now,
  }
  if (group && cooldownUntil > now && cooldownKind === 'quota_exhausted') {
    const groups = store[QUOTA_GROUPS_KEY] && typeof store[QUOTA_GROUPS_KEY] === 'object'
      ? { ...store[QUOTA_GROUPS_KEY] }
      : {}
    groups[group] = {
      cooldownUntil,
      cooldownKind,
      sourceRef: ref,
      reason: errStr,
      ...(info.limitWindowMinutes ? { limitWindowMinutes: info.limitWindowMinutes } : {}),
      updatedAt: now,
    }
    store[QUOTA_GROUPS_KEY] = groups
  }
  saveHealthStore(store, storePath)
  return store[ref]
}

export function recordTaskOutcome(ref, {
  status = '',
  durationMs = 0,
  inputTokens = 0,
  outputTokens = 0,
  toolCalls = 0,
  modelTurns = 0,
  role = '',
} = {}, storePath = defaultHealthStore()) {
  if (!ref) return null
  const now = Date.now()
  const store = loadHealthStore(storePath)
  const prev = store[ref] || {}
  const ts = prev.taskStats && typeof prev.taskStats === 'object' ? { ...prev.taskStats } : {}
  const total = (Number(ts.total) || 0) + 1
  const dur = Math.max(0, Math.round(Number(durationMs) || 0))
  const totalDurationMs = (Number(ts.totalDurationMs) || 0) + dur
  const nextStats = {
    total,
    completed: (Number(ts.completed) || 0) + (status === 'completed' ? 1 : 0),
    incomplete: (Number(ts.incomplete) || 0) + (status === 'incomplete' ? 1 : 0),
    failed: (Number(ts.failed) || 0) + (status === 'error' ? 1 : 0),
    cancelled: (Number(ts.cancelled) || 0) + (status === 'cancelled' || status === 'interrupted' ? 1 : 0),
    totalDurationMs,
    avgDurationMs: Math.round(totalDurationMs / total),
    totalInputTokens: (Number(ts.totalInputTokens) || 0) + Math.max(0, Math.round(Number(inputTokens) || 0)),
    totalOutputTokens: (Number(ts.totalOutputTokens) || 0) + Math.max(0, Math.round(Number(outputTokens) || 0)),
    totalToolCalls: (Number(ts.totalToolCalls) || 0) + Math.max(0, Math.round(Number(toolCalls) || 0)),
    totalModelTurns: (Number(ts.totalModelTurns) || 0) + Math.max(0, Math.round(Number(modelTurns) || 0)),
    lastStatus: String(status || ''),
    lastRole: String(role || ts.lastRole || '').slice(0, 40),
    lastTaskAt: now,
  }
  store[ref] = {
    ...prev,
    taskStats: nextStats,
    updatedAt: Math.max(Number(prev.updatedAt) || 0, now),
  }
  saveHealthStore(store, storePath)
  return nextStats
}

export function getEffectiveHealthEntry(ref, store = {}, { storePath, now = Date.now() } = {}) {
  const entry = store?.[ref] || null
  const directUntil = Number(entry?.cooldownUntil) || 0
  const group = inferQuotaGroup(ref, { storePath })
  const groupEntry = group ? store?.[QUOTA_GROUPS_KEY]?.[group] : null
  const groupUntil = Number(groupEntry?.cooldownUntil) || 0
  const effectiveUntil = Math.max(directUntil, groupUntil)
  const fromGroup = groupUntil > now && groupUntil >= directUntil
  const cooling = effectiveUntil > now
  return {
    cooling,
    remainingMs: Math.max(0, effectiveUntil - now),
    until: cooling ? effectiveUntil : 0,
    resetAtIso: cooling ? new Date(effectiveUntil).toISOString() : '',
    humanRemaining: cooling ? formatCooldownHuman(effectiveUntil, now) : '',
    cooldownKind: cooling ? (fromGroup ? (groupEntry.cooldownKind || 'quota_exhausted') : (entry?.cooldownKind || '')) : '',
    quotaGroup: group || entry?.quotaGroup || '',
    sharedFromRef: fromGroup && groupEntry?.sourceRef && groupEntry.sourceRef !== ref ? groupEntry.sourceRef : '',
    limitWindowMinutes: Number(fromGroup ? groupEntry?.limitWindowMinutes : entry?.limitWindowMinutes) || 0,
    lastError: (fromGroup ? groupEntry?.reason : entry?.lastError) || entry?.lastError || '',
  }
}

export function isCoolingDown(ref, storePath = defaultHealthStore(), now = Date.now()) {
  const store = loadHealthStore(storePath)
  return getEffectiveHealthEntry(ref, store, { storePath, now })
}

export function resetHealth(ref = '', storePath = defaultHealthStore()) {
  if (!ref) {
    return saveHealthStore({}, storePath, { replace: true })
  }
  const store = loadHealthStore(storePath)
  delete store[ref]
  const group = inferQuotaGroup(ref, { storePath })
  if (group && store[QUOTA_GROUPS_KEY]?.[group]) {
    const nextGroups = { ...store[QUOTA_GROUPS_KEY] }
    delete nextGroups[group]
    if (Object.keys(nextGroups).length) store[QUOTA_GROUPS_KEY] = nextGroups
    else delete store[QUOTA_GROUPS_KEY]
  }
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
    if (ref === QUOTA_GROUPS_KEY) {
      const groups = store[QUOTA_GROUPS_KEY]
      if (groups && typeof groups === 'object') {
        for (const gk of Object.keys(groups)) {
          const gSep = gk.indexOf('::')
          if (gSep > 0 && !activeProviderIds.has(gk.slice(0, gSep))) {
            delete groups[gk]
            removed++
          }
        }
      }
      continue
    }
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
  const raw = readMixSettingsNear(storePath)
  return new Set(Array.isArray(raw?.excludeFromAutoMix) ? raw.excludeFromAutoMix.map(String) : [])
}

export function pickFallbackModel(failedRef, providers, { excludeRefs = new Set(), storePath = defaultHealthStore(), now = Date.now(), avoidFailedQuotaGroup = true } = {}) {
  const store = loadHealthStore(storePath)
  const mixExcluded = autoMixExcludedRefs(storePath)
  const failedModel = String(failedRef || '').includes('::')
    ? String(failedRef).slice(String(failedRef).indexOf('::') + 2)
    : String(failedRef || '')
  const targetFamily = normalizeFamily(failedModel)
  const failedGroup = inferQuotaGroup(failedRef, { storePath })
  const failedGroupCooling = Boolean(
    failedGroup
    && (
      (store[QUOTA_GROUPS_KEY]?.[failedGroup]?.cooldownUntil || 0) > now
      || (store[failedRef]?.cooldownKind === 'quota_exhausted' && (store[failedRef]?.cooldownUntil || 0) > now)
    ),
  )

  const candidates = []
  for (const p of providers || []) {
    for (const model of p.models || []) {
      const ref = `${p.id}::${model}`
      if (ref === failedRef || excludeRefs.has(ref) || mixExcluded.has(ref)) continue
      const eff = getEffectiveHealthEntry(ref, store, { storePath, now })
      if (eff.cooling) continue
      if (avoidFailedQuotaGroup && failedGroup && failedGroupCooling && inferQuotaGroup(ref, { storePath }) === failedGroup) {
        continue
      }
      const h = store[ref]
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

export function summarizeHealthTelemetry(storePath = defaultHealthStore(), now = Date.now()) {
  const store = loadHealthStore(storePath)
  const models = []
  let totalTasks = 0
  let totalCompleted = 0
  let totalIncomplete = 0
  let totalFailed = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalDurationMs = 0
  for (const [ref, entry] of Object.entries(store)) {
    if (ref === QUOTA_GROUPS_KEY || !entry || typeof entry !== 'object') continue
    const ts = entry.taskStats
    const eff = getEffectiveHealthEntry(ref, store, { storePath, now })
    if (ts && Number(ts.total) > 0) {
      totalTasks += Number(ts.total) || 0
      totalCompleted += Number(ts.completed) || 0
      totalIncomplete += Number(ts.incomplete) || 0
      totalFailed += Number(ts.failed) || 0
      totalInputTokens += Number(ts.totalInputTokens) || 0
      totalOutputTokens += Number(ts.totalOutputTokens) || 0
      totalDurationMs += Number(ts.totalDurationMs) || 0
      models.push({
        ref,
        total: Number(ts.total) || 0,
        completed: Number(ts.completed) || 0,
        incomplete: Number(ts.incomplete) || 0,
        failed: Number(ts.failed) || 0,
        completionRatePct: Math.round(((Number(ts.completed) || 0) / Math.max(1, Number(ts.total) || 1)) * 1000) / 10,
        avgDurationMs: Number(ts.avgDurationMs) || 0,
        totalInputTokens: Number(ts.totalInputTokens) || 0,
        totalOutputTokens: Number(ts.totalOutputTokens) || 0,
        totalToolCalls: Number(ts.totalToolCalls) || 0,
        totalModelTurns: Number(ts.totalModelTurns) || 0,
        ewmaMs: Number(entry.ewmaMs) || 0,
        cooling: eff.cooling,
        ...(eff.cooling ? { resetAtIso: eff.resetAtIso, humanRemaining: eff.humanRemaining, quotaGroup: eff.quotaGroup } : {}),
      })
    }
  }
  models.sort((a, b) => b.total - a.total)
  const activeQuotaGroups = []
  for (const [group, g] of Object.entries(store[QUOTA_GROUPS_KEY] || {})) {
    if ((Number(g?.cooldownUntil) || 0) > now) {
      activeQuotaGroups.push({
        quotaGroup: group,
        sourceRef: g.sourceRef || '',
        cooldownUntil: g.cooldownUntil,
        resetAtIso: new Date(g.cooldownUntil).toISOString(),
        humanRemaining: formatCooldownHuman(g.cooldownUntil, now),
        ...(g.limitWindowMinutes ? { limitWindowMinutes: g.limitWindowMinutes } : {}),
      })
    }
  }
  return {
    totals: {
      tasks: totalTasks,
      completed: totalCompleted,
      incomplete: totalIncomplete,
      failed: totalFailed,
      completionRatePct: totalTasks > 0 ? Math.round((totalCompleted / totalTasks) * 1000) / 10 : 0,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      durationMs: totalDurationMs,
    },
    activeQuotaGroups,
    models,
  }
}

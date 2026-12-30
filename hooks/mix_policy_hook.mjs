import { pluginDataPath } from '../sidecars/supplier_models/data_paths.mjs'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildMixPolicyMessage, loadMixConfig, normalizeConversationId, recordConversationWorkspace, saveActiveConversation } from '../sidecars/supplier_models/mix_settings.mjs'
import { loadCatalog } from '../sidecars/supplier_models/provider.mjs'

function hookStatePath(input = {}) {
  if (process.env.AGY_SUPPLIER_HOOK_STATE) return process.env.AGY_SUPPLIER_HOOK_STATE
  const artifactDir = typeof input?.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath.trim() : ''
  if (artifactDir) return join(artifactDir, 'scratch', '.agy_supplier_hook_state.json')
  if (process.env.PLUGIN_DATA) return join(process.env.PLUGIN_DATA, 'hook-state.json')
  return pluginDataPath('hook-state.json')
}

function readHookState(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

function writeHookState(file, stateObj) {
  const entries = Object.entries(stateObj)
    .sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0))
    .slice(0, 50)
  const pruned = Object.fromEntries(entries)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(pruned, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(file, payload, 'utf8')
  }
}

async function readStdinText() {
  return new Promise(resolve => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { data += chunk })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

async function main() {
  let raw = ''
  try {
    raw = await readStdinText()
  } catch {
    process.stdout.write('{}')
    return
  }
  let input = {}
  try {
    input = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    process.stdout.write('{}')
    return
  }

  const rawConvId = normalizeConversationId(input?.conversationId)
  if (rawConvId && !process.env.AGY_SUPPLIER_HOOK_STATE) {
    const rawCwd = String(
      input?.cwd
      || input?.workspaceRoot
      || input?.workspacePath
      || input?.workspacePaths?.[0]
      || input?.workspaceFolders?.[0]?.uri
      || input?.workspaceFolders?.[0]
      || '',
    ).trim()
    if (rawCwd) {
      try { recordConversationWorkspace({ conversationId: rawConvId, cwd: rawCwd }) } catch {}
    }
    try { saveActiveConversation(rawConvId) } catch {}
  }

  if (typeof input?.invocationNum === 'number' && input.invocationNum > 0) {
    process.stdout.write('{}')
    return
  }

  const convId = String(input?.conversationId || 'default')
  const mix = loadMixConfig()
  const active = Boolean(mix.blindReviewMix || mix.swarmMix || mix.teamworkMix)
  const stateFile = hookStatePath(input)
  const allState = readHookState(stateFile)
  const prev = allState[convId]

  if (!active && (!prev || !prev.active)) {
    process.stdout.write('{}')
    return
  }

  const catalog = active ? loadCatalog() : []
  const sig = active
    ? JSON.stringify({
      b: mix.blindReviewMix,
      s: mix.swarmMix,
      tw: Boolean(mix.teamworkMix),
      twl: mix.teamworkLead || '',
      twp: mix.teamworkPreferred || [],
      twr: mix.teamworkRoles || {},
      bp: mix.blindReviewPreferred || [],
      sp: mix.swarmPreferred || [],
      ex: mix.excludeFromAutoMix || [],
      adv: mix.advisorRef || '',
      adve: mix.advisorEnabled !== false,
      advu: mix.advisorMaxUses ?? '',
      advr: mix.advisorReasoning || '',
      advp: mix.advisorFallbackPolicy || '',
      advl: Array.isArray(mix.advisorFallbackAllowlist) ? mix.advisorFallbackAllowlist : [],
      m: catalog.map(p => `${p.id}:${p.models.join(',')}`),
    })
    : 'off'
  if (prev && prev.sig === sig) {
    process.stdout.write('{}')
    return
  }

  if (active) {
    const policyText = buildMixPolicyMessage(mix, catalog)
    allState[convId] = { sig, active: true, ts: Date.now() }
    writeHookState(stateFile, allState)
    process.stdout.write(JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: policyText } }],
    }))
    return
  }

  allState[convId] = { sig: 'off', active: false, ts: Date.now() }
  writeHookState(stateFile, allState)
  process.stdout.write(JSON.stringify({
    injectSteps: [{
      systemMessage: {
        systemMessage: '[供应商混合协作开关更新] 用户已关闭第三方模型混合协作开关（多模型并发盲评混合第三方：关闭；蜂群模式混合启用第三方：关闭；团队协作混合第三方：关闭）。后续请恢复仅使用原生模型，除非用户明确点名调用第三方模型。',
      },
    }],
  }))
}

main().catch(() => {
  process.stdout.write('{}')
})

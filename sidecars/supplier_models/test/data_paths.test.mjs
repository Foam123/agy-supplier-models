import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isTestRun, pluginDataPath, pluginDataRoot, siblingPluginDataPath, testDataRoot } from '../data_paths.mjs'
import { defaultAuditLog } from '../agent_tools.mjs'
import { defaultLiveAsksDir, defaultSessionsDir } from '../agent.mjs'
import { defaultHealthStore } from '../health.mjs'
import { defaultHistoryDir, defaultUiStatePath } from '../history_store.mjs'
import { defaultLocalConfigPath } from '../i18n.mjs'
import {
  defaultActiveBindingsPath,
  defaultActiveConversationPath,
  defaultActiveWorkspacePath,
  defaultExecutorRulePath,
  defaultMixStore,
} from '../mix_settings.mjs'

const realRoot = path.join(homedir(), '.gemini').toLowerCase()
const isUnder = (child, parent) => {
  const rel = path.relative(parent.toLowerCase(), String(child).toLowerCase())
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

test('data_paths: test runs never resolve default data paths into the real ~/.gemini tree', () => {
  assert.equal(isTestRun(), true)
  assert.equal(pluginDataRoot(), testDataRoot())
  assert.ok(isUnder(pluginDataRoot(), tmpdir()))
  assert.ok(isUnder(siblingPluginDataPath('agy-powertools', 'ai-providers.json'), tmpdir()))

  const saved = {}
  const keys = Object.keys(process.env).filter(k => k.startsWith('AGY_SUPPLIER_') && k !== 'AGY_SUPPLIER_ALLOW_REAL_DATA')
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k] }
  try {
    const defaults = {
      audit: defaultAuditLog(),
      sessions: defaultSessionsDir(),
      liveAsks: defaultLiveAsksDir(),
      health: defaultHealthStore(),
      history: defaultHistoryDir(),
      uiState: defaultUiStatePath(),
      localConfig: defaultLocalConfigPath(),
      mix: defaultMixStore(),
      activeWorkspace: defaultActiveWorkspacePath(),
      activeConversation: defaultActiveConversationPath(),
      activeBindings: defaultActiveBindingsPath(),
      executorRule: defaultExecutorRulePath(),
    }
    for (const [name, p] of Object.entries(defaults)) {
      assert.ok(!isUnder(p, realRoot), `${name} default leaked into real data: ${p}`)
      assert.ok(isUnder(p, testDataRoot()), `${name} default not under test root: ${p}`)
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) process.env[k] = v
  }
})

test('data_paths: AGY_SUPPLIER_DATA_DIR overrides the root', () => {
  const prev = process.env.AGY_SUPPLIER_DATA_DIR
  process.env.AGY_SUPPLIER_DATA_DIR = path.join(tmpdir(), 'agy-custom-root')
  try {
    assert.equal(pluginDataPath('x.json'), path.join(tmpdir(), 'agy-custom-root', 'x.json'))
  } finally {
    if (prev === undefined) delete process.env.AGY_SUPPLIER_DATA_DIR
    else process.env.AGY_SUPPLIER_DATA_DIR = prev
  }
})

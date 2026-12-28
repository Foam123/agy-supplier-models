import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const PLUGIN_ID = 'agy-supplier-models'

// Detect a Node test run so that any default data path that a test forgot to override
// lands in a throwaway temp directory instead of the user's real plugin_data.
// - NODE_TEST_CONTEXT: set by `node --test` in every per-file child process (inherited by grandchildren).
// - --test in execArgv: `node --test --test-isolation=none`.
// - argv[1] *.test.mjs under test/: running a single test file directly with `node test/x.test.mjs`.
// Escape hatch: AGY_SUPPLIER_ALLOW_REAL_DATA=1.
export function isTestRun() {
  if (process.env.AGY_SUPPLIER_ALLOW_REAL_DATA === '1') return false
  if (process.env.NODE_TEST_CONTEXT) return true
  if (Array.isArray(process.execArgv) && process.execArgv.some(a => a === '--test' || a.startsWith('--test='))) return true
  const entry = String(process.argv?.[1] || '')
  return /\.test\.[cm]?js$/i.test(entry) && basename(dirname(entry)).toLowerCase() === 'test'
}

export function testDataRoot() {
  if (process.env.AGY_SUPPLIER_TEST_DATA_DIR) return process.env.AGY_SUPPLIER_TEST_DATA_DIR
  return join(tmpdir(), `${PLUGIN_ID}-test-data-${process.pid}`)
}

// Root of this plugin's writable data. AGY_SUPPLIER_DATA_DIR overrides everything;
// individual AGY_SUPPLIER_* path variables still take precedence at each call site.
export function pluginDataRoot() {
  if (process.env.AGY_SUPPLIER_DATA_DIR) return process.env.AGY_SUPPLIER_DATA_DIR
  if (isTestRun()) return testDataRoot()
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID)
}

export function pluginDataPath(...parts) {
  return join(pluginDataRoot(), ...parts)
}

// Data owned by sibling plugins (e.g. agy-powertools/ai-providers.json). Isolated under tests too.
export function siblingPluginDataPath(pluginId, ...parts) {
  if (isTestRun()) return join(testDataRoot(), 'siblings', pluginId, ...parts)
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', pluginId, ...parts)
}

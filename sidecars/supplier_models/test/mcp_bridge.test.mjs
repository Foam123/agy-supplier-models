import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createToolExecutor } from '../agent_tools.mjs'
import { createMcpBridge, discoverMcpServers, resolveMcpServerList } from '../mcp_bridge.mjs'
import { loadMixConfig, saveMixConfig } from '../mix_settings.mjs'

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'agy-supplier-mcp-bridge-'))
}

test('mcp_bridge.mjs discovers enabled plugin & global MCP servers and blocks recursive servers', () => {
  const tmp = makeTempDir()
  try {
    const configDir = path.join(tmp, 'config')
    const dataRoot = path.join(tmp, 'plugin_data')
    mkdirSync(path.join(configDir, 'plugins', 'labview-mcp'), { recursive: true })
    mkdirSync(path.join(configDir, 'plugins', 'disabled-plugin'), { recursive: true })
    mkdirSync(path.join(configDir, 'plugins', 'agy-supplier-models'), { recursive: true })
    mkdirSync(path.join(configDir, 'plugins', 'agy-powertools'), { recursive: true })

    writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
      plugins: {
        'labview-mcp': { enabled: true },
        'disabled-plugin': { enabled: false },
      },
    }), 'utf8')

    writeFileSync(path.join(configDir, 'plugins', 'labview-mcp', 'mcp_config.json'), JSON.stringify({
      mcpServers: {
        labview: { command: 'node', args: ['${PLUGIN_ROOT}/srv.mjs', '--data', '${PLUGIN_DATA}'] },
      },
    }), 'utf8')

    writeFileSync(path.join(configDir, 'plugins', 'disabled-plugin', 'mcp_config.json'), JSON.stringify({
      mcpServers: { hidden: { command: 'node', args: ['hidden.mjs'] } },
    }), 'utf8')

    writeFileSync(path.join(configDir, 'plugins', 'agy-supplier-models', 'mcp_config.json'), JSON.stringify({
      mcpServers: { supplier_models: { command: 'node', args: ['mcp.mjs'] } },
    }), 'utf8')

    writeFileSync(path.join(configDir, 'plugins', 'agy-powertools', 'mcp_config.json'), JSON.stringify({
      mcpServers: { external: { command: 'node', args: ['ext.mjs'] } },
    }), 'utf8')

    writeFileSync(path.join(configDir, 'mcp_config.json'), JSON.stringify({
      mcpServers: { jev: { command: 'node', args: ['jev.mjs'] } },
    }), 'utf8')

    const list = discoverMcpServers({ configDir, pluginDataRoot: dataRoot })
    const ids = list.map(s => s.id)
    assert.deepEqual(ids, ['labview-mcp_labview', 'jev'])
    const lv = list.find(s => s.id === 'labview-mcp_labview')
    assert.equal(lv.alias, 'labview')
    assert.equal(lv.args[0], `${path.join(configDir, 'plugins', 'labview-mcp')}/srv.mjs`)
    assert.equal(lv.args[2], path.join(dataRoot, 'labview-mcp'))

    assert.equal(resolveMcpServerList(['labview'], list).length, 1)
    assert.equal(resolveMcpServerList(['labview-mcp_labview'], list).length, 1)
    assert.equal(resolveMcpServerList(['*'], list).length, 2)
    assert.equal(resolveMcpServerList([], list).length, 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('mcp_bridge.mjs connects over stdio JSON-RPC, pools connection, filters tools, inspects schemas, and calls tools via agent_tools', async () => {
  const tmp = makeTempDir()
  const mockServerScript = path.join(tmp, 'mock-mcp.mjs')
  writeFileSync(mockServerScript, `
let buf = '';
const tools = [
  { name: 'lvai_status', description: 'Check LabVIEW status\\nSecond line', inputSchema: { type: 'object', properties: {} } },
  { name: 'lvai_describe_vi', description: 'Describe a VI file', inputSchema: { type: 'object', properties: { viPath: { type: 'string' } }, required: ['viPath'] } },
];
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-lv', version: '3.8.5' } } }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      if (name === 'lvai_status') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ running: true, pid: process.pid }) }], isError: false } }) + '\\n');
      } else if (name === 'lvai_describe_vi') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'VI=' + args.viPath + ' SECRET_TOKEN_123' }], isError: false } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'unknown tool' }], isError: true } }) + '\\n');
      }
    }
  }
});
`, 'utf8')

  const mockServers = [{
    id: 'labview-mcp_labview',
    alias: 'labview',
    source: 'plugin',
    pluginName: 'labview-mcp',
    command: process.execPath,
    args: [mockServerScript],
    env: {},
    cwd: tmp,
  }]
  const bridge = createMcpBridge({ discover: () => mockServers, idleTimeoutMs: 60_000 })

  try {
    const exec = createToolExecutor({
      cwd: tmp,
      mode: 'read_only',
      allowWeb: false,
      mcpServers: ['labview'],
      mcpBridge: bridge,
      redact: s => s.replaceAll('SECRET_TOKEN_123', '[REDACTED]'),
    })

    const toolNames = exec.definitions.map(d => d.name)
    assert.ok(toolNames.includes('mcp_list_servers'))
    assert.ok(toolNames.includes('mcp_list_tools'))
    assert.ok(toolNames.includes('mcp_tool_schema'))
    assert.ok(toolNames.includes('mcp_call_tool'))

    const listed = await exec.execute('mcp_list_tools', { server: 'labview', query: 'describe' })
    assert.equal(listed.ok, true)
    assert.match(listed.output, /lvai_describe_vi/)
    assert.doesNotMatch(listed.output, /lvai_status/)

    const schema = await exec.execute('mcp_tool_schema', { server: 'labview', tool: 'lvai_describe_vi' })
    assert.equal(schema.ok, true)
    assert.match(schema.output, /viPath/)

    const call1 = await exec.execute('mcp_call_tool', { server: 'labview', tool: 'lvai_status', arguments: {} })
    const call2 = await exec.execute('mcp_call_tool', { server: 'labview', tool: 'lvai_status', arguments: {} })
    assert.equal(call1.ok, true)
    assert.equal(call2.ok, true)
    // Pooled connection should reuse the same child PID across calls
    assert.equal(JSON.parse(call1.output).pid, JSON.parse(call2.output).pid)

    const call3 = await exec.execute('mcp_call_tool', { server: 'labview', tool: 'lvai_describe_vi', arguments: { viPath: 'Main.vi' } })
    assert.equal(call3.ok, true)
    assert.match(call3.output, /VI=Main\.vi \[REDACTED\]/)

    // Mix settings persistence of mcpServers & hideMenuControls
    const mixFile = path.join(tmp, 'mix.json')
    saveMixConfig({ mcpServers: ['labview-mcp_labview'], hideMenuControls: true }, mixFile, { skipRuleSync: true })
    const savedMix = loadMixConfig(mixFile)
    assert.deepEqual(savedMix.mcpServers, ['labview-mcp_labview'])
    assert.equal(savedMix.hideMenuControls, true)
  } finally {
    bridge.closeAll()
    await new Promise(r => setTimeout(r, 80))
    rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 })
  }
})

test('mcp.mjs exposes global + aux_pane MCP App console resource and app-only tools', async () => {
  const { spawn } = await import('node:child_process')
  const mcpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'mcp.mjs')
  const child = spawn(process.execPath, [mcpPath], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let buf = ''
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (pending.has(msg.id)) {
        const res = pending.get(msg.id)
        pending.delete(msg.id)
        res(msg)
      }
    }
  })
  const req = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 8000)
    pending.set(id, msg => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    const init = await req(1, 'initialize', { protocolVersion: '2024-11-05' })
    assert.ok(init.result.capabilities.resources)

    const toolsRes = await req(2, 'tools/list')
    const openTool = toolsRes.result.tools.find(t => t.name === 'supplier_open_console')
    assert.ok(openTool)
    assert.equal(openTool._meta.ui.resourceUri, 'ui://agy-supplier-models/console.html')
    const entryTypes = openTool._meta['com.google.antigravity/ui'].entrypoints.map(e => e.type)
    assert.deepEqual(entryTypes, ['global', 'aux_pane'])

    const appStatusTool = toolsRes.result.tools.find(t => t.name === 'supplier_app_status')
    assert.deepEqual(appStatusTool._meta.ui.visibility, ['app'])

    const resList = await req(3, 'resources/list')
    assert.equal(resList.result.resources[0].uri, 'ui://agy-supplier-models/console.html')
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app')

    const resRead = await req(4, 'resources/read', { uri: 'ui://agy-supplier-models/console.html' })
    assert.match(resRead.result.contents[0].text, /供应商模型控制台/)
    assert.match(resRead.result.contents[0].text, /ui\/initialize/)

    const openCall = await req(5, 'tools/call', { name: 'supplier_open_console', arguments: {} })
    assert.equal(openCall.result.isError, false)
    assert.ok(openCall.result.structuredContent.version)
  } finally {
    try { child.stdin.end() } catch {}
    try { child.kill() } catch {}
  }
})

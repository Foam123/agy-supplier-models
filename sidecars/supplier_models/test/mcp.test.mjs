import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runGit } from '../worktree.mjs'

const MCP_PATH = fileURLToPath(new URL('../mcp.mjs', import.meta.url))

function createMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...envOverrides },
  })
  let buf = Buffer.alloc(0)
  const pending = new Map()
  const notifications = []
  let seq = 0

  const resolveMsg = msg => {
    if (msg.id === undefined || msg.id === null) {
      notifications.push(msg)
      return
    }
    const p = pending.get(msg.id)
    if (p) {
      pending.delete(msg.id)
      p.resolve(msg)
    }
  }

  child.stdout.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length > 0) {
      let start = 0
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++
      if (start > 0) buf = buf.subarray(start)
      if (!buf.length) break

      if (buf.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sep = buf.indexOf('\r\n\r\n')
        if (sep === -1) return
        const hdr = buf.subarray(0, sep).toString('ascii')
        const len = Number(hdr.match(/content-length:\s*(\d+)/i)[1])
        const total = sep + 4 + len
        if (buf.length < total) return
        const body = buf.subarray(sep + 4, total).toString('utf8')
        buf = buf.subarray(total)
        resolveMsg(JSON.parse(body))
        continue
      }

      const nl = buf.indexOf(0x0a)
      if (nl === -1) return
      const line = buf.subarray(0, nl).toString('utf8').trim()
      buf = buf.subarray(nl + 1)
      if (line) resolveMsg(JSON.parse(line))
    }
  })

  const request = (method, params = {}, framing = 'line') => {
    const id = ++seq
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP timeout for ${method}`))
      }, 10000)
      pending.set(id, {
        resolve: msg => { clearTimeout(t); resolve(msg) },
      })
      if (framing === 'cl') {
        const b = Buffer.from(payload, 'utf8')
        child.stdin.write(`Content-Length: ${b.length}\r\n\r\n`)
        child.stdin.write(b)
      } else {
        child.stdin.write(`${payload}\n`)
      }
    })
  }

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  const close = () => new Promise(resolve => {
    child.once('exit', resolve)
    child.stdin.end()
  })

  return { request, notify, close, notifications }
}

describe('mcp.mjs stdio MCP server end-to-end (v1.5.0)', () => {
  let server
  let baseUrl = ''
  let tmpDir = ''
  let workDir = ''
  let client = null
  let agentTurn = 0

  before(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        if (parsed.model === 'fail-model') {
          res.writeHead(401)
          res.end('unauthorized sk-mcp-secret-9999')
          return
        }
        if (parsed.model === 'cool-model') {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 503, message: 'no_available_account 最早恢复=2026-11-29 05:00:00' } }))
          return
        }
        if (parsed.model === 'slow-model') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Too slow' } }] }))
            }
          }, 450)
          return
        }
        if (parsed.model === 'orch-worker') {
          res.writeHead(200, { 'content-type': 'application/json' })
          const msgs = parsed.messages || []
          const firstUser = String(msgs.find(m => m?.role === 'user')?.content || '')
          const hasToolResult = msgs.some(m => m?.role === 'tool')
          if (!hasToolResult) {
            const targetFile = firstUser.includes('MODULE_B') ? 'b.js' : 'a.js'
            const newContent = firstUser.includes('MODULE_B') ? 'exports.b = 22;\n' : 'exports.a = 11;\n'
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'orch_w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: targetFile, content: newContent }) } },
                  ],
                },
              }],
            }))
            return
          }
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: `Worker finished ${firstUser.includes('MODULE_B') ? 'B' : 'A'}` } }],
          }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        const msgs = parsed.messages || []
        const last = msgs.at(-1)
        const promptText = String(last?.content || '')

        if (parsed.tools?.length) {
          if (last?.role === 'user' && promptText.includes('follow-up mcp')) {
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Agent continued via MCP' } }] }))
            return
          }
          agentTurn++
          if (agentTurn === 1) {
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 't1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'calc.js' }) } },
                  ],
                },
              }],
            }))
            return
          }
          if (agentTurn === 2) {
            res.end(JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 't2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'calc.js', target: 'a - b', replacement: 'a + b' }) } },
                    { id: 't3', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(require(\'./calc.js\').add(2,3))"' }) } },
                  ],
                },
              }],
            }))
            return
          }
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: `MCP Agent fixed calc.js (${promptText.includes('5') ? 'TEST=5' : 'NO5'})`,
              },
            }],
          }))
          return
        }

        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              reasoning_content: 'long internal chain of thought',
              content: `Reply from ${parsed.model}: ${promptText}`,
            },
          }],
        }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-'))
    workDir = path.join(tmpDir, 'repo')
    fs.mkdirSync(workDir)
    fs.writeFileSync(path.join(workDir, 'calc.js'), 'exports.add = (a, b) => a - b;\n')

    const localCfg = path.join(tmpDir, 'local.json')
    const missingSharedCfg = path.join(tmpDir, 'nonexistent-shared.json')
    fs.writeFileSync(localCfg, JSON.stringify({
      providers: [
        {
          id: 'mockp',
          name: 'MockSupplier',
          protocol: 'openai',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'sk-mcp-secret-9999',
          models: ['good-model', 'fail-model'],
        },
        {
          id: 'mock2',
          name: 'MockBackup',
          protocol: 'openai',
          baseUrl: `${baseUrl}/v1`,
          apiKey: 'sk-mcp-backup-1111',
          models: ['cool-model', 'cool-backup', 'slow-model', 'orch-worker'],
        },
      ],
    }))

    client = createMcpClient({
      AGY_SUPPLIER_LOCAL_STORE: localCfg,
      AGY_SUPPLIER_SHARED_STORE: missingSharedCfg,
      AGY_SUPPLIER_MIX_STORE: path.join(tmpDir, 'mix.json'),
      AGY_SUPPLIER_HEALTH_STORE: path.join(tmpDir, 'health.json'),
      AGY_SUPPLIER_SESSIONS_DIR: path.join(tmpDir, 'sessions'),
      AGY_SUPPLIER_WORKTREES_DIR: path.join(tmpDir, 'worktrees'),
      AGY_SUPPLIER_AUDIT_LOG: path.join(tmpDir, 'audit.jsonl'),
    })
  })

  after(async () => {
    await client?.close()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('supports slim reasoning, health list, autoFallback on 503 cooldown, and quorum early-stop', async () => {
    const init = await client.request('initialize', { protocolVersion: '2024-11-05' })
    assert.equal(init.result.serverInfo.name, 'agy-supplier-models')
    client.notify('notifications/initialized', {})

    const list = await client.request('tools/list')
    assert.deepEqual(list.result.tools.map(t => t.name), [
      'supplier_open_console',
      'supplier_list_models',
      'supplier_ask',
      'supplier_parallel',
      'supplier_agent_run',
      'supplier_agent_continue',
      'supplier_agent_status',
      'supplier_agent_start',
      'supplier_agent_wait',
      'supplier_agent_message',
      'supplier_agent_merge',
      'supplier_agent_cancel',
      'supplier_app_status',
      'supplier_app_mix',
      'supplier_app_probe',
      'app_health_reset',
      'app_session_detail',
      'app_session_merge',
      'app_session_discard',
      'app_session_cancel',
    ])
    for (const tool of list.result.tools) {
      const fullName = `mcp_agy-supplier-models_supplier_models_${tool.name}`
      assert.match(fullName, /^[a-zA-Z0-9_-]{1,64}$/, `MCP tool full name exceeds Antigravity 64-char limit: ${fullName} (${fullName.length})`)
    }

    // Default slim output omits reasoning string but returns reasoningChars
    const askRes = await client.request('tools/call', {
      name: 'supplier_ask',
      arguments: { ref: 'good-model', prompt: 'hello' },
    })
    const askJson = JSON.parse(askRes.result.content[0].text)
    assert.equal(askJson.answer, 'Reply from good-model: hello')
    assert.equal('reasoning' in askJson, false)
    assert.equal(askJson.reasoningChars, 'long internal chain of thought'.length)

    // Auto-fallback on 503 cooldown (cool-model -> cool-backup in same family!)
    const fbRes = await client.request('tools/call', {
      name: 'supplier_ask',
      arguments: { ref: 'mock2::cool-model', prompt: 'fallback test' },
    })
    const fbJson = JSON.parse(fbRes.result.content[0].text)
    assert.equal(fbJson.ok, true)
    assert.equal(fbJson.fallbackFrom, 'mock2::cool-model')
    assert.equal(fbJson.ref, 'mock2::cool-backup')

    // Quorum early-stop: 2 fast models vs 1 slow 450ms model with quorum=1
    const t0 = Date.now()
    const quorumRes = await client.request('tools/call', {
      name: 'supplier_parallel',
      arguments: { refs: ['mockp::good-model', 'mock2::slow-model'], prompt: 'fast quorum', quorum: 1 },
    })
    const elapsed = Date.now() - t0
    const quorumJson = JSON.parse(quorumRes.result.content[0].text)
    assert.equal(quorumJson.quorumReached, true)
    assert.equal(quorumJson.results[0].ok, true)
    assert.equal(quorumJson.results[1].skipped, 'quorum_reached')
    assert.ok(elapsed < 350, `Expected quorum early-stop < 350ms, took ${elapsed}ms`)

    // supplier_list_models exposes health status without leaking secrets
    const modelsRes = await client.request('tools/call', { name: 'supplier_list_models', arguments: {} })
    const modelsJson = JSON.parse(modelsRes.result.content[0].text)
    assert.equal(modelsJson.models, 6)
    assert.equal(modelsRes.result.content[0].text.includes('sk-mcp-secret'), false)
    const coolEntry = modelsJson.catalog.find(p => p.id === 'mock2').models.find(m => m.model === 'cool-model')
    assert.equal(coolEntry.health.status, 'cooldown')

    // Redaction when autoFallback is disabled on fail-model
    const failRes = await client.request('tools/call', {
      name: 'supplier_ask',
      arguments: { ref: 'mockp::fail-model', prompt: 'fail', autoFallback: false },
    })
    assert.equal(failRes.result.isError, true)
    assert.ok(failRes.result.content[0].text.includes('[REDACTED]'))
    assert.equal(failRes.result.content[0].text.includes('sk-mcp-secret'), false)
  })

  it('emits MCP notifications/progress, returns fileDiffs, and supports Content-Length framing', async () => {
    client.notifications.length = 0
    const runRes = await client.request('tools/call', {
      name: 'supplier_agent_run',
      arguments: {
        ref: 'mockp::good-model',
        task: 'Fix calc.js bug and run node test',
        cwd: workDir,
        mode: 'workspace_write',
        allowCommands: true,
      },
      _meta: { progressToken: 'prog-1' },
    })
    assert.equal(runRes.result.isError, false)
    const runJson = JSON.parse(runRes.result.content[0].text)
    assert.equal(runJson.status, 'completed')
    assert.equal(runJson.answer, 'MCP Agent fixed calc.js (TEST=5)')
    assert.deepEqual(runJson.filesModified, ['calc.js'])
    assert.equal(runJson.fileDiffs.length, 1)
    assert.match(runJson.fileDiffs[0].preview, /\+ exports\.add = \(a, b\) => a \+ b;/)
    assert.ok(client.notifications.some(n => n.method === 'notifications/progress' && n.params.progressToken === 'prog-1'))

    const contRes = await client.request('tools/call', {
      name: 'supplier_agent_continue',
      arguments: { sessionId: runJson.sessionId, prompt: 'follow-up mcp' },
    })
    assert.equal(JSON.parse(contRes.result.content[0].text).answer, 'Agent continued via MCP')

    const statusOne = await client.request('tools/call', {
      name: 'supplier_agent_status',
      arguments: { sessionId: runJson.sessionId },
    })
    assert.equal(JSON.parse(statusOne.result.content[0].text).sessionId, runJson.sessionId)

    const pingRes = await client.request('ping', {}, 'cl')
    assert.deepEqual(pingRes.result, {})
    const statusAll = await client.request('tools/call', {
      name: 'supplier_agent_status',
      arguments: {},
    }, 'cl')
    assert.equal(JSON.parse(statusAll.result.content[0].text).sessions.length, 1)
  })

  it('orchestrates parallel async workers in isolated git worktrees, previews & merges diffs, and cancels slow workers', async () => {
    const gitRepo = path.join(tmpDir, 'orch-repo')
    fs.mkdirSync(gitRepo)
    await runGit(['init'], { cwd: gitRepo })
    await runGit(['config', 'user.name', 'Orch Test'], { cwd: gitRepo })
    await runGit(['config', 'user.email', 'orch@example.com'], { cwd: gitRepo })
    fs.writeFileSync(path.join(gitRepo, 'a.js'), 'exports.a = 1;\n')
    fs.writeFileSync(path.join(gitRepo, 'b.js'), 'exports.b = 2;\n')
    await runGit(['add', '-A'], { cwd: gitRepo })
    await runGit(['commit', '-m', 'init'], { cwd: gitRepo })

    const startA = await client.request('tools/call', {
      name: 'supplier_agent_start',
      arguments: {
        ref: 'mock2::orch-worker',
        role: 'Worker A',
        task: 'Update MODULE_A in a.js',
        cwd: gitRepo,
        mode: 'workspace_write',
        isolateWorktree: true,
      },
    })
    const startB = await client.request('tools/call', {
      name: 'supplier_agent_start',
      arguments: {
        ref: 'mock2::orch-worker',
        role: 'Worker B',
        task: 'Update MODULE_B in b.js',
        cwd: gitRepo,
        mode: 'workspace_write',
        isolateWorktree: true,
      },
    })
    const aJson = JSON.parse(startA.result.content[0].text)
    const bJson = JSON.parse(startB.result.content[0].text)
    assert.equal(aJson.status, 'running')
    assert.equal(aJson.isolated, true)
    assert.equal(bJson.isolated, true)
    assert.notEqual(aJson.worktreePath, bJson.worktreePath)

    const waitRes = await client.request('tools/call', {
      name: 'supplier_agent_wait',
      arguments: { sessionIds: [aJson.sessionId, bJson.sessionId], waitAll: true },
    })
    const waitJson = JSON.parse(waitRes.result.content[0].text)
    assert.equal(waitJson.completedAll, true)
    assert.equal(waitJson.results[0].status, 'completed')
    assert.equal(waitJson.results[1].status, 'completed')
    // Main repo untouched before merge!
    assert.equal(fs.readFileSync(path.join(gitRepo, 'a.js'), 'utf8'), 'exports.a = 1;\n')
    assert.equal(fs.readFileSync(path.join(gitRepo, 'b.js'), 'utf8'), 'exports.b = 2;\n')

    const dryA = JSON.parse((await client.request('tools/call', {
      name: 'supplier_agent_merge',
      arguments: { sessionId: aJson.sessionId, dryRun: true },
    })).result.content[0].text)
    assert.equal(dryA.ok, true)
    assert.equal(dryA.canApply, true)
    assert.equal(fs.readFileSync(path.join(gitRepo, 'a.js'), 'utf8'), 'exports.a = 1;\n')

    const mergeA = JSON.parse((await client.request('tools/call', {
      name: 'supplier_agent_merge',
      arguments: { sessionId: aJson.sessionId, dryRun: false, cleanup: true },
    })).result.content[0].text)
    const mergeB = JSON.parse((await client.request('tools/call', {
      name: 'supplier_agent_merge',
      arguments: { sessionId: bJson.sessionId, dryRun: false, cleanup: true },
    })).result.content[0].text)
    assert.equal(mergeA.ok, true)
    assert.equal(mergeA.cleaned, true)
    assert.equal(mergeB.ok, true)
    assert.equal(mergeB.cleaned, true)
    assert.equal(fs.readFileSync(path.join(gitRepo, 'a.js'), 'utf8').replace(/\r\n/g, '\n'), 'exports.a = 11;\n')
    assert.equal(fs.readFileSync(path.join(gitRepo, 'b.js'), 'utf8').replace(/\r\n/g, '\n'), 'exports.b = 22;\n')
    assert.equal(fs.existsSync(aJson.worktreePath), false)
    assert.equal(fs.existsSync(bJson.worktreePath), false)

    // Cancel a slow background worker cleanly
    const startSlow = JSON.parse((await client.request('tools/call', {
      name: 'supplier_agent_start',
      arguments: { ref: 'mock2::slow-model', role: 'Slow Worker', task: 'Hang briefly' },
    })).result.content[0].text)
    const cancelRes = JSON.parse((await client.request('tools/call', {
      name: 'supplier_agent_cancel',
      arguments: { sessionId: startSlow.sessionId },
    })).result.content[0].text)
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelRes.status, 'cancelled')
  })

  it('boots via portable mcp_config.json command/args with PLUGIN_ROOT', async () => {
    const pluginRoot = fileURLToPath(new URL('../../..', import.meta.url))
    const cfg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'mcp_config.json'), 'utf8')).mcpServers.supplier_models
    const child = spawn(cfg.command, cfg.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PLUGIN_ROOT: pluginRoot },
    })
    const reply = await new Promise((resolve, reject) => {
      let out = ''
      const t = setTimeout(() => { child.kill(); reject(new Error('portable mcp_config boot timeout')) }, 5000)
      child.stdout.on('data', d => {
        out += d.toString('utf8')
        const nl = out.indexOf('\n')
        if (nl !== -1) {
          clearTimeout(t)
          resolve(JSON.parse(out.slice(0, nl)))
        }
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n')
    })
    assert.equal(reply.result.serverInfo.name, 'agy-supplier-models')
    await new Promise(resolve => { child.once('exit', resolve); child.stdin.end() })
  })

  it('exposes live thinking/diagnostics in supplier_agent_status and supports supplier_agent_cancel(requestSummary=true)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-pause-sum-'))
    const ws = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const cfgPath = path.join(tmp, 'local.json')
    const healthPath = path.join(tmp, 'health.json')
    fs.mkdirSync(ws, { recursive: true })

    let pendingSlowRes = null
    let summarySawNoTools = false
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const users = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const lastUser = users[users.length - 1] || ''
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (lastUser.includes('阶段性总结')) {
          summarySawNoTools = !payload.tools || payload.tools.length === 0
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'MCP阶段总结：已定位核心问题。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        pendingSlowRes = res
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'MCP worker thinking: found interlock issue in VI...' }, finish_reason: null }] })}\n\n`)
        res.flushHeaders?.()
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    fs.writeFileSync(cfgPath, JSON.stringify({
      providers: [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-mcp-test',
        models: ['kimi-k3.2-flash'],
      }],
    }))

    const client = createMcpClient({
      AGY_SUPPLIER_LOCAL_STORE: cfgPath,
      AGY_SUPPLIER_SHARED_STORE: path.join(tmp, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: healthPath,
      AGY_SUPPLIER_SESSIONS_DIR: sessionsDir,
      AGY_SUPPLIER_MIX_STORE: path.join(tmp, 'mix.json'),
    })

    try {
      await client.request('initialize', { protocolVersion: '2024-11-05' })
      const startResp = await client.request('tools/call', {
        name: 'supplier_agent_start',
        arguments: { ref: 'mock::kimi-k3.2-flash', task: '检查联锁逻辑', cwd: ws, mode: 'read_only' },
      })
      const started = JSON.parse(startResp.result.content[0].text)
      const sid = started.sessionId

      // Wait briefly until reasoning chunk lands
      await new Promise(r => setTimeout(r, 250))

      const stResp = await client.request('tools/call', {
        name: 'supplier_agent_status',
        arguments: { sessionId: sid },
      })
      const st = JSON.parse(stResp.result.content[0].text)
      assert.equal(st.status, 'running')
      assert.match(st.recentThinking || '', /found interlock issue/)
      assert.ok(st.diagnostics && typeof st.diagnostics.toolCalls === 'number')

      const cancelSumResp = await client.request('tools/call', {
        name: 'supplier_agent_cancel',
        arguments: { sessionId: sid, requestSummary: true },
      })
      const cancelSum = JSON.parse(cancelSumResp.result.content[0].text)
      assert.equal(cancelSum.stoppedAndSummarized, true)
      assert.equal(summarySawNoTools, true)
      assert.match(cancelSum.answer, /MCP阶段总结/)
    } finally {
      try { pendingSlowRes?.end() } catch {}
      await client.close()
      server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('wakes native host via supplier_agent_wait when subagent calls ask_main_agent and resumes via supplier_agent_continue', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-askmain-'))
    const ws = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const cfgPath = path.join(tmp, 'local.json')
    const healthPath = path.join(tmp, 'health.json')
    fs.mkdirSync(ws, { recursive: true })

    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const users = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const lastUser = users[users.length - 1] || ''
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (lastUser.includes('原生主代理回复')) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到原生主代理指导，已完成最终处理。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'mcp_ask_main',
                type: 'function',
                function: {
                  name: 'ask_main_agent',
                  arguments: JSON.stringify({ question: '这个 PLC 联锁阈值是否允许覆盖？', urgency: 'ambiguity' }),
                },
              }],
            },
            finish_reason: null,
          }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    fs.writeFileSync(cfgPath, JSON.stringify({
      providers: [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-mcp-ask',
        models: ['deepseek-v4-flash'],
      }],
    }))

    const client = createMcpClient({
      AGY_SUPPLIER_LOCAL_STORE: cfgPath,
      AGY_SUPPLIER_SHARED_STORE: path.join(tmp, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: healthPath,
      AGY_SUPPLIER_SESSIONS_DIR: sessionsDir,
      AGY_SUPPLIER_MIX_STORE: path.join(tmp, 'mix.json'),
    })

    try {
      await client.request('initialize', { protocolVersion: '2024-11-05' })
      const startResp = await client.request('tools/call', {
        name: 'supplier_agent_start',
        arguments: { ref: 'mock::deepseek-v4-flash', task: '核查阈值', cwd: ws, mode: 'read_only', advisorRef: 'none' },
      })
      const sid = JSON.parse(startResp.result.content[0].text).sessionId

      const waitResp = await client.request('tools/call', {
        name: 'supplier_agent_wait',
        arguments: { sessionIds: [sid], waitAll: true, timeoutMs: 5000 },
      })
      const waitData = JSON.parse(waitResp.result.content[0].text)
      assert.deepEqual(waitData.waitingAdvisorIds, [sid])
      assert.equal(waitData.results[0].status, 'waiting_advisor')
      assert.match(waitData.results[0].advisorRequest.question, /PLC 联锁阈值/)
      assert.match(waitData.nextAction || '', /waiting_advisor/)

      const contResp = await client.request('tools/call', {
        name: 'supplier_agent_continue',
        arguments: { sessionId: sid, prompt: '原生主代理回复：禁止覆盖，只做只读校验。' },
      })
      const contData = JSON.parse(contResp.result.content[0].text)
      assert.equal(contData.status, 'completed')
      assert.match(contData.answer, /收到原生主代理指导/)
    } finally {
      await client.close()
      server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('surfaces delegateRequestIds and delegation SOP in supplier_agent_wait when worker submits urgency="delegate" with proposedSubtasks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-delegate-'))
    const ws = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const cfgPath = path.join(tmp, 'local.json')
    const healthPath = path.join(tmp, 'health.json')
    fs.mkdirSync(ws, { recursive: true })

    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const users = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const lastUser = users[users.length - 1] || ''
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (lastUser.includes('已将测试模块拆给新工人')) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '明白，我仅聚焦核心模块修改，已完成交付。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (lastUser.includes('负责独立单测模块')) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '平级测试工人已完成全部单测。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'mcp_delegate_req',
                type: 'function',
                function: {
                  name: 'ask_main_agent',
                  arguments: JSON.stringify({
                    urgency: 'delegate',
                    delegateMode: 'parallel',
                    question: '核心模块与单测目录完全解耦，建议并行拆分 1 个平级测试工人。',
                    proposedSubtasks: [
                      { role: '单测工人', mode: 'workspace_write', files: ['test/'], task: '补齐边界单测', reason: '与 src/ 互不冲突' },
                    ],
                  }),
                },
              }],
            },
            finish_reason: null,
          }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    fs.writeFileSync(cfgPath, JSON.stringify({
      providers: [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-mcp-del',
        models: ['deepseek-v4-flash'],
      }],
    }))

    const client = createMcpClient({
      AGY_SUPPLIER_LOCAL_STORE: cfgPath,
      AGY_SUPPLIER_SHARED_STORE: path.join(tmp, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: healthPath,
      AGY_SUPPLIER_SESSIONS_DIR: sessionsDir,
      AGY_SUPPLIER_MIX_STORE: path.join(tmp, 'mix.json'),
    })

    try {
      await client.request('initialize', { protocolVersion: '2024-11-05' })
      const startResp = await client.request('tools/call', {
        name: 'supplier_agent_start',
        arguments: { ref: 'mock::deepseek-v4-flash', task: '改造核心模块并补单测', cwd: ws, mode: 'workspace_write', advisorRef: 'none' },
      })
      const sid1 = JSON.parse(startResp.result.content[0].text).sessionId

      const waitResp = await client.request('tools/call', {
        name: 'supplier_agent_wait',
        arguments: { sessionIds: [sid1], waitAll: true, timeoutMs: 5000 },
      })
      const waitData = JSON.parse(waitResp.result.content[0].text)
      assert.deepEqual(waitData.waitingAdvisorIds, [sid1])
      assert.deepEqual(waitData.delegateRequestIds, [sid1])
      assert.equal(waitData.results[0].advisorRequest.urgency, 'delegate')
      assert.equal(waitData.results[0].advisorRequest.delegateMode, 'parallel')
      assert.equal(waitData.results[0].advisorRequest.proposedSubtasks.length, 1)
      assert.match(waitData.nextAction || '', /拆分\/接力子代理申请/)
      assert.match(waitData.nextAction || '', /supplier_agent_start/)

      // Main host spawns peer worker and resumes original worker with narrowed scope
      const peerStart = await client.request('tools/call', {
        name: 'supplier_agent_start',
        arguments: { ref: 'mock::deepseek-v4-flash', role: '单测工人', task: '负责独立单测模块', cwd: ws, mode: 'workspace_write', advisorRef: 'none' },
      })
      const sid2 = JSON.parse(peerStart.result.content[0].text).sessionId

      const contResp = await client.request('tools/call', {
        name: 'supplier_agent_continue',
        arguments: { sessionId: sid1, prompt: '已将测试模块拆给新工人并行处理，你只需完成 src/ 核心模块。' },
      })
      assert.equal(JSON.parse(contResp.result.content[0].text).status, 'completed')

      const peerWait = await client.request('tools/call', {
        name: 'supplier_agent_wait',
        arguments: { sessionIds: [sid2], waitAll: true, timeoutMs: 5000 },
      })
      const peerData = JSON.parse(peerWait.result.content[0].text)
      assert.equal(peerData.results[0].status, 'completed')
      assert.match(peerData.results[0].answer, /平级测试工人已完成/)
    } finally {
      await client.close()
      server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('suppresses false thinking-length signals on active high-reasoning workers, downgrades reasoning on async requestSummary, and preserves original reasoning on continue', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-lowsum-'))
    const ws = path.join(tmp, 'ws')
    const sessionsDir = path.join(tmp, 'sessions')
    const cfgPath = path.join(tmp, 'local.json')
    const healthPath = path.join(tmp, 'health.json')
    fs.mkdirSync(ws, { recursive: true })

    let pendingSlowRes = null
    const seenEfforts = { initial: null, summary: null, resumed: null }
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const payload = JSON.parse(body || '{}')
        const users = (payload.messages || []).filter(m => m.role === 'user').map(m => String(m.content || ''))
        const lastUser = users[users.length - 1] || ''
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (lastUser.includes('阶段性总结')) {
          seenEfforts.summary = payload.reasoning_effort || null
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '快速降档总结完成。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        if (lastUser.includes('继续深挖')) {
          seenEfforts.resumed = payload.reasoning_effort || null
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '按原高推理档位续跑完成。' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }
        seenEfforts.initial = payload.reasoning_effort || null
        pendingSlowRes = res
        // Stream 13k thinking chars while staying active (low idleSec)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '深度核查中...'.repeat(1800) }, finish_reason: null }] })}\n\n`)
        res.flushHeaders?.()
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    fs.writeFileSync(cfgPath, JSON.stringify({
      providers: [{
        id: 'mock',
        name: 'Mock',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-lowsum',
        models: ['deepseek-v4-flash'],
        modelMeta: {
          'deepseek-v4-flash': { reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'max'] },
        },
      }],
    }))

    const client = createMcpClient({
      AGY_SUPPLIER_LOCAL_STORE: cfgPath,
      AGY_SUPPLIER_SHARED_STORE: path.join(tmp, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: healthPath,
      AGY_SUPPLIER_SESSIONS_DIR: sessionsDir,
      AGY_SUPPLIER_MIX_STORE: path.join(tmp, 'mix.json'),
    })

    try {
      await client.request('initialize', { protocolVersion: '2024-11-05' })
      const startResp = await client.request('tools/call', {
        name: 'supplier_agent_start',
        arguments: {
          ref: 'mock::deepseek-v4-flash',
          task: '深度只读审查后端',
          cwd: ws,
          mode: 'read_only',
          reasoning: 'high',
          mcpServers: [],
        },
      })
      const sid = JSON.parse(startResp.result.content[0].text).sessionId
      await new Promise(r => setTimeout(r, 250))

      const stResp = await client.request('tools/call', {
        name: 'supplier_agent_status',
        arguments: { sessionId: sid },
      })
      const st = JSON.parse(stResp.result.content[0].text)
      assert.equal(st.status, 'running')
      assert.ok((st.thinkingChars || 0) >= 12000)
      assert.ok(!(st.diagnostics?.signals || []).some(s => s.includes('思考')), 'active high-reasoning worker should not emit false thinking alarm')

      const waitSlice = await client.request('tools/call', {
        name: 'supplier_agent_wait',
        arguments: { sessionIds: [sid], waitAll: true, timeoutMs: 1000 },
      })
      const waitData = JSON.parse(waitSlice.result.content[0].text)
      assert.equal(waitData.timedOut, true)
      assert.ok((waitData.results[0].live?.thinkingChars || 0) >= 12000)
      assert.ok(!(waitData.results[0].signals || []).some(s => s.includes('思考')))
      assert.match(waitData.nextAction || '', /勿半路打断健康工人/)

      // Async requestSummary should return immediately and run at downgraded 'low' effort
      const cancelAsyncResp = await client.request('tools/call', {
        name: 'supplier_agent_cancel',
        arguments: { sessionId: sid, requestSummary: true, async: true },
      })
      const cancelAsync = JSON.parse(cancelAsyncResp.result.content[0].text)
      assert.equal(cancelAsync.stoppedAndSummarizing, true)
      assert.equal(cancelAsync.async, true)

      const sumWaitResp = await client.request('tools/call', {
        name: 'supplier_agent_wait',
        arguments: { sessionIds: [sid], waitAll: true, timeoutMs: 5000 },
      })
      const sumWait = JSON.parse(sumWaitResp.result.content[0].text)
      assert.equal(sumWait.results[0].status, 'completed')
      assert.match(sumWait.results[0].answer, /快速降档总结完成/)

      // Continuing afterwards must preserve original 'high' reasoning
      const contResp = await client.request('tools/call', {
        name: 'supplier_agent_continue',
        arguments: { sessionId: sid, prompt: '继续深挖剩余文件' },
      })
      const contData = JSON.parse(contResp.result.content[0].text)
      assert.equal(contData.status, 'completed')
      assert.equal(seenEfforts.initial, 'high')
      assert.equal(seenEfforts.summary, 'low')
      assert.equal(seenEfforts.resumed, 'high')
    } finally {
      try { pendingSlowRes?.end() } catch {}
      await client.close()
      server.close()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
